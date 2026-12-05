import { env } from '../config/env';
import { logger } from '../config/logger';
import { getAdapter } from '../adapters/factory';
import { budgetUsedThisMinute } from '../adapters/http/rateLimiter';
import type { VariantRef } from '../adapters/types';
import { Product, type IProductVariant } from '../models/Product';
import { AdapterError, describeError } from '../utils/errors';
import { enqueueVariantLookups } from '../queues';
import { getDecryptedSession } from './marketplaceSession.service';

/**
 * Prices for a tracked product's other variants.
 *
 * A product page lists its variants but only prices the one it shows, so each
 * variant costs one more page fetch. These lookups are background work: they
 * run once when a variant is first seen (and again when the user asks), and
 * they only use what is left of the marketplace's request budget, so they never
 * crowd out the price checks people are waiting on.
 */

/** Lookups wait while price checks have already used this share of the minute's budget. */
const BACKGROUND_BUDGET_SHARE = 0.5;

export type VariantLookupOutcome =
  | { result: 'success'; price: number | null }
  | { result: 'failed'; message: string }
  | { result: 'skipped'; reason: string };

/**
 * Folds the variants a check found into the stored list: keeps what was already
 * looked up for variants still listed, adds new ones, drops ones that are gone.
 * Returns null when the list is unchanged, so the caller can leave it alone.
 */
export function mergeVariants(
  stored: IProductVariant[] | undefined,
  found: VariantRef[],
): IProductVariant[] | null {
  const previous = stored ?? [];
  const byId = new Map(previous.map((variant) => [variant.externalProductId, variant]));

  const merged = found.map((ref): IProductVariant => {
    const known = byId.get(ref.externalProductId);
    return known
      ? { ...plain(known), label: ref.label, productUrl: ref.canonicalUrl }
      : { externalProductId: ref.externalProductId, productUrl: ref.canonicalUrl, label: ref.label };
  });

  const unchanged =
    merged.length === previous.length &&
    merged.every(
      (variant, i) =>
        variant.externalProductId === previous[i]!.externalProductId &&
        variant.label === previous[i]!.label &&
        variant.productUrl === previous[i]!.productUrl,
    );
  return unchanged ? null : merged;
}

/** Mongoose subdocuments carry internals; spread only the stored fields. */
function plain(variant: IProductVariant): IProductVariant {
  const source =
    typeof (variant as { toObject?: () => IProductVariant }).toObject === 'function'
      ? (variant as unknown as { toObject: () => IProductVariant }).toObject()
      : variant;
  return { ...source };
}

/** Variants that have never been priced and have not failed: the ones to look up. */
export function pendingVariantIds(variants: IProductVariant[] | undefined): string[] {
  return (variants ?? [])
    .filter((variant) => !variant.checkedAt && !variant.lookupError)
    .map((variant) => variant.externalProductId);
}

/**
 * Looks up one variant's price from its own page and stores it on the product.
 *
 * Throws a retryable error to have the queue try again later (budget busy, or
 * the marketplace not answering); on the last attempt the failure is recorded
 * on the variant instead, so the page can say so rather than wait forever.
 */
export async function runVariantLookup(
  productId: string,
  variantId: string,
  options: { jobId: string; finalAttempt: boolean; bypassCache?: boolean },
): Promise<VariantLookupOutcome> {
  const product = await Product.findById(productId).lean();
  if (!product || product.deletedAt) return { result: 'skipped', reason: 'product no longer exists' };

  const variant = product.variants?.find((v) => v.externalProductId === variantId);
  if (!variant) return { result: 'skipped', reason: 'variant is no longer listed' };

  const log = logger.child({
    jobId: options.jobId,
    productId,
    variantId,
    marketplace: product.marketplace,
  });

  try {
    const used = await budgetUsedThisMinute(product.marketplace);
    if (used >= Math.max(1, Math.floor(env.MARKETPLACE_RPM * BACKGROUND_BUDGET_SHARE))) {
      throw new AdapterError(
        'temporary_error',
        'Leaving the request budget to price checks; the variant will be looked up later',
        { retryable: true },
      );
    }

    const userSession = await getDecryptedSession(product.userId.toString(), product.marketplace);
    const snapshot = await getAdapter(product.marketplace).getProductDetails(
      {
        marketplace: product.marketplace,
        externalProductId: variant.externalProductId,
        canonicalUrl: variant.productUrl,
      },
      { jobId: options.jobId, bypassCache: options.bypassCache, userSession },
    );

    const set: Record<string, unknown> = {
      'variants.$.availability': snapshot.availability,
      'variants.$.checkedAt': snapshot.fetchedAt,
    };
    const unset: Record<string, ''> = { 'variants.$.lookupError': '' };
    const assign = (field: keyof IProductVariant, value: unknown) => {
      if (value === undefined || value === null || value === '') unset[`variants.$.${field}`] = '';
      else set[`variants.$.${field}`] = value;
    };
    assign('title', snapshot.title);
    assign('imageUrl', snapshot.imageUrl);
    assign('price', snapshot.price);
    assign('bestOfferPrice', snapshot.price === null ? undefined : snapshot.bestOffer?.price);
    assign('bestOfferLabel', snapshot.price === null ? undefined : snapshot.bestOffer?.label);

    // Positional update: touches this variant only, so it cannot undo a price
    // check that saved the product in the meantime.
    await Product.updateOne(
      { _id: product._id, 'variants.externalProductId': variantId },
      { $set: set, $unset: unset },
    );
    log.info(
      { price: snapshot.price, bestOfferPrice: snapshot.bestOffer?.price ?? null },
      'variant price recorded',
    );
    return { result: 'success', price: snapshot.price };
  } catch (err) {
    const error =
      err instanceof AdapterError
        ? err
        : new AdapterError('temporary_error', 'Variant lookup failed unexpectedly', {
            retryable: true,
            cause: err,
          });

    if (error.retryable && !options.finalAttempt) {
      log.info({ ...describeError(error) }, 'variant lookup deferred');
      throw error;
    }

    await Product.updateOne(
      { _id: product._id, 'variants.externalProductId': variantId },
      { $set: { 'variants.$.lookupError': error.message.slice(0, 512) } },
    );
    log.warn({ ...describeError(error) }, 'variant lookup failed');
    return { result: 'failed', message: error.message };
  }
}

/**
 * The user's "refresh variant prices": forgets past failures and looks every
 * variant up again, skipping the cache. Prices already shown stay until the
 * new ones arrive.
 */
export async function refreshVariantPrices(productId: string): Promise<number> {
  const product = await Product.findById(productId);
  if (!product?.variants?.length) return 0;

  await Product.updateOne({ _id: product._id }, { $unset: { 'variants.$[].lookupError': '' } });
  return enqueueVariantLookups(
    {
      productId: product._id.toString(),
      userId: product.userId.toString(),
      marketplace: product.marketplace,
    },
    product.variants.map((variant) => variant.externalProductId),
    { refresh: true },
  );
}
