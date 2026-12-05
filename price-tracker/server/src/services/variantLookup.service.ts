import { MAX_VARIANTS } from '../config/constants';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { getAdapter } from '../adapters/factory';
import { budgetUsedThisMinute } from '../adapters/http/rateLimiter';
import type { VariantRef } from '../adapters/types';
import { Product, type IProduct, type IProductVariant } from '../models/Product';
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
 * Folds the variants the product's page lists into the stored list: keeps what
 * was already looked up, adds new ones, and drops ones the page no longer
 * lists. Variants found through another variant's page are kept: the product's
 * page never lists them (it links one step away in each row).
 *
 * Returns null when the list is unchanged, so the caller can leave it alone.
 * `stored` must be plain objects (a document's `toObject()`), not subdocuments.
 */
export function mergeVariants(
  stored: IProductVariant[] | undefined,
  found: VariantRef[],
): IProductVariant[] | null {
  const previous = stored ?? [];
  const byId = new Map(previous.map((variant) => [variant.externalProductId, variant]));
  const foundIds = new Set(found.map((ref) => ref.externalProductId));

  const listed = found.map((ref): IProductVariant => {
    const known = byId.get(ref.externalProductId);
    if (!known) {
      return { externalProductId: ref.externalProductId, productUrl: ref.canonicalUrl, label: ref.label };
    }
    // Listed on the product's own page now, so no longer "discovered".
    const { discovered: _discovered, ...rest } = known;
    return { ...rest, label: ref.label, productUrl: ref.canonicalUrl };
  });
  const linked = previous.filter((v) => v.discovered && !foundIds.has(v.externalProductId));
  const merged = [...listed, ...linked].slice(0, MAX_VARIANTS);

  const unchanged =
    merged.length === previous.length &&
    merged.every(
      (variant, i) =>
        variant.externalProductId === previous[i]!.externalProductId &&
        variant.label === previous[i]!.label &&
        variant.productUrl === previous[i]!.productUrl &&
        Boolean(variant.discovered) === Boolean(previous[i]!.discovered),
    );
  return unchanged ? null : merged;
}

/**
 * Adds the variants a variant's page links to that the product does not have
 * yet (White 44 mm, linked from White 40 mm), up to MAX_VARIANTS, and queues
 * their lookups. Each push is conditional, so two lookups finishing together
 * cannot add the same variant twice or overshoot the cap.
 */
async function addLinkedVariants(
  product: { _id: unknown; userId: { toString(): string }; marketplace: IProduct['marketplace'] } &
    Pick<IProduct, 'externalProductId' | 'pageProductId' | 'variants'>,
  refs: VariantRef[],
): Promise<string[]> {
  const known = new Set([
    product.externalProductId,
    ...(product.pageProductId ? [product.pageProductId] : []),
    ...(product.variants ?? []).map((v) => v.externalProductId),
  ]);

  const added: string[] = [];
  for (const ref of refs) {
    if (known.has(ref.externalProductId)) continue;
    known.add(ref.externalProductId);

    const result = await Product.updateOne(
      {
        _id: product._id,
        'variants.externalProductId': { $ne: ref.externalProductId },
        [`variants.${MAX_VARIANTS - 1}`]: { $exists: false },
      },
      {
        $push: {
          variants: {
            externalProductId: ref.externalProductId,
            productUrl: ref.canonicalUrl,
            label: ref.label,
            discovered: true,
          },
        },
      },
    );
    if (result.modifiedCount > 0) added.push(ref.externalProductId);
  }

  if (added.length > 0) {
    await enqueueVariantLookups(
      { productId: String(product._id), userId: product.userId.toString(), marketplace: product.marketplace },
      added,
    );
  }
  return added;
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
    assign('pageLabel', snapshot.variantLabel);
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
    // Not fatal: the price is already stored.
    const linked = await addLinkedVariants(product, snapshot.variants ?? []).catch((err) => {
      log.warn({ err }, 'could not add the variants this page links to');
      return [];
    });
    log.info(
      {
        price: snapshot.price,
        bestOfferPrice: snapshot.bestOffer?.price ?? null,
        variantLabel: snapshot.variantLabel ?? null,
        linkedVariantsAdded: linked.length,
      },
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
