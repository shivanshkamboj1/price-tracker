import { MAX_VARIANTS } from '../../config/constants';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { AdapterError } from '../../utils/errors';
import { detectCurrency, parsePriceToMinor } from '../../utils/money';
import { HttpClient } from '../http/HttpClient';
import {
  decodeJsonString,
  extractMetaProduct,
  extractStructuredProduct,
  firstAttr,
  firstText,
} from '../parsing';
import type {
  BestOffer,
  FetchContext,
  ProductDataProvider,
  ProductIdentity,
  ProductSnapshot,
  VariantRef,
} from '../types';
import { normalizeFlipkartUrl } from './urls';

/**
 * Reads the publicly reachable Flipkart product page.
 *
 * Flipkart publishes schema.org JSON-LD on product pages, so structured data is
 * the primary path and CSS selectors are only a fallback. The same politeness
 * rules as every other public source apply (robots.txt, shared rate budget,
 * jitter, circuit breaker) — see `HttpClient`.
 */
const TITLE_SELECTORS = ['span.B_NuCI', 'h1 span', 'h1'];
const PRICE_SELECTORS = ['div._30jeq3._16Jk6d', 'div._30jeq3', 'div._25b18c ._30jeq3'];
const MRP_SELECTORS = ['div._3I9_wc._2p6lqe', 'div._3I9_wc'];
const OUT_OF_STOCK_MARKERS = /sold out|out of stock|currently unavailable|coming soon/i;

/** The page's pricing summary for the product: `{"fsp":…,"finalPrice":…,"mrp":…,"nepPrice":…}`. */
const PRICING_SUMMARY = /"ppd":(\{[^{}]*\})/;
/** The "Buy at ₹X" banner, as markup text or inside the page's JSON state. */
const BUY_AT_TEXT = /Buy at\s*(?:₹|&#8377;|\\u20b9|Rs\.?)\s*([\d,]+(?:\.\d{1,2})?)/i;

/**
 * Flipkart's "Buy at ₹X" price: what the product costs once Flipkart applies
 * the best bank, payment and coupon offers it has for it. Flipkart works this
 * out itself (its "net effective price"), so we read it rather than add offers up.
 *
 * Exchange offers are not part of it. Returns null when there is no such price
 * or it does not beat the listed price.
 */
export function extractFlipkartBestOffer(html: string, listedPrice: number): BestOffer | null {
  let offerPrice: number | null = null;

  const summary = PRICING_SUMMARY.exec(html)?.[1];
  if (summary) {
    try {
      const nep = (JSON.parse(summary) as { nepPrice?: unknown }).nepPrice;
      if (typeof nep === 'number' && nep > 0) offerPrice = parsePriceToMinor(nep);
    } catch {
      // Not the shape we expect; fall through to the banner text.
    }
  }
  if (offerPrice === null) {
    const banner = BUY_AT_TEXT.exec(html);
    if (banner) offerPrice = parsePriceToMinor(banner[1]);
  }

  if (offerPrice === null || offerPrice >= listedPrice) return null;
  return { price: offerPrice, label: 'with offers' };
}

/** A swatch's tracking data: `"contentType":"InStock:Variant","productId":"MOB…",…,"contentTitle":"Black"`. */
const SWATCH_NAME = /"contentType":"\w+:Variant","productId":"([A-Z0-9]+)"[^{}]*?"contentTitle":"((?:[^"\\]|\\.)*)"/g;
/** A swatch's link: `"url":"/…/p/itm…?pid=…","params":{…"isSwatch":true…}`. */
const SWATCH_LINK = /"url":"((?:[^"\\]|\\.)*)","params":\{[^{}]*"isSwatch":true/g;
/** The product the page is about (its FSN, which is the pid). */
const PAGE_FSN = /"fsn":"([A-Z0-9]+)"/;

/**
 * The product's other variants, from the swatches on its page (colour,
 * storage, size…). Each swatch links to its variant's page; the page itself
 * carries no prices for them.
 */
export function extractFlipkartVariants(html: string, current: ProductIdentity): VariantRef[] {
  const names = new Map<string, string>();
  for (const [, pid, title] of html.matchAll(SWATCH_NAME)) {
    const name = decodeJsonString(title ?? '').trim();
    if (pid && name && !names.has(pid)) names.set(pid, name);
  }

  // The variant being viewed has a swatch too; it is not "another" variant.
  const seen = new Set([current.externalProductId]);
  const pageFsn = PAGE_FSN.exec(html)?.[1];
  if (pageFsn) seen.add(pageFsn);

  const variants: VariantRef[] = [];
  for (const [, rawUrl] of html.matchAll(SWATCH_LINK)) {
    if (variants.length >= MAX_VARIANTS) break;

    let identity: ProductIdentity;
    try {
      const url = new URL(decodeJsonString(rawUrl ?? ''), 'https://www.flipkart.com');
      identity = normalizeFlipkartUrl(url.toString());
    } catch {
      continue;
    }
    if (seen.has(identity.externalProductId)) continue;
    seen.add(identity.externalProductId);

    variants.push({
      externalProductId: identity.externalProductId,
      canonicalUrl: identity.canonicalUrl,
      label: names.get(identity.externalProductId) ?? identity.externalProductId,
    });
  }
  return variants;
}

export class FlipkartPublicPageProvider implements ProductDataProvider {
  readonly name = 'flipkart-public-page';
  readonly source = 'public_page' as const;

  private readonly http = new HttpClient({
    marketplace: 'flipkart',
    enforceRobots: true,
  });

  isConfigured(): boolean {
    return env.FLIPKART_DATA_SOURCE === 'public';
  }

  async fetchProduct(identity: ProductIdentity, ctx: FetchContext): Promise<ProductSnapshot> {
    const log = logger.child({ jobId: ctx.jobId, provider: this.name });
    const res = await this.http.get(identity.canonicalUrl, {
      cookie: ctx.userSession,
      jobId: ctx.jobId,
    });

    const structured = extractStructuredProduct(res.body);
    const meta = extractMetaProduct(res.body);

    const priceText = firstText(res.body, PRICE_SELECTORS);
    const selectorPrice = parsePriceToMinor(priceText ?? null);
    const price = structured?.price ?? meta.price ?? selectorPrice;
    const bestOffer = price === null ? null : extractFlipkartBestOffer(res.body, price);

    const title =
      structured?.title ??
      firstText(res.body, TITLE_SELECTORS) ??
      meta.title ??
      identity.externalProductId;

    let availability = structured?.availability ?? meta.availability ?? 'unknown';
    if (availability === 'unknown') {
      const bodyText = res.body.slice(0, 200_000);
      availability = OUT_OF_STOCK_MARKERS.test(bodyText)
        ? 'out_of_stock'
        : price !== null
          ? 'in_stock'
          : 'unknown';
    }

    log.info(
      {
        finalUrl: res.finalUrl,
        redirects: res.redirects,
        pageTitle: meta.title,
        canonicalUrl: firstAttr(res.body, [
          ['link[rel="canonical"]', 'href'],
          ['meta[property="og:url"]', 'content'],
        ]),
        structuredData: structured !== null,
        priceFrom:
          structured?.price !== undefined
            ? 'json-ld'
            : meta.price !== undefined
              ? 'meta'
              : selectorPrice !== null
                ? 'selector'
                : null,
        price,
        bestOfferPrice: bestOffer?.price ?? null,
        availability,
      },
      'parsed product page',
    );

    // Every Flipkart product page carries schema.org Product data. A 200 with
    // neither that nor a price is some other page — the homepage, an error
    // shell — and must not be recorded as a successful check of this product.
    if (!structured && price === null) {
      const landedOn = res.redirects > 0 ? ` after redirecting to ${res.finalUrl}` : '';
      throw new AdapterError(
        'blocked',
        `Flipkart returned a page without product details${landedOn} (page title: "${meta.title ?? 'none'}")`,
        { retryable: true, statusCode: res.status },
      );
    }

    if (price === null && availability === 'in_stock') {
      throw new AdapterError(
        'parse_error',
        'The product page did not expose a price in a readable form',
        { retryable: false },
      );
    }

    const mrp = parsePriceToMinor(firstText(res.body, MRP_SELECTORS) ?? null);

    return {
      identity,
      title: title.replace(/\s+/g, ' ').trim().slice(0, 512),
      imageUrl:
        structured?.imageUrl ??
        meta.imageUrl ??
        firstAttr(res.body, [
          ['img._396cs4', 'src'],
          ['img._2r_T1I', 'src'],
        ]),
      price,
      ...(bestOffer ? { bestOffer } : {}),
      variants: extractFlipkartVariants(res.body, identity),
      currency: structured?.currency ?? meta.currency ?? detectCurrency(priceText ?? '₹'),
      availability,
      source: this.source,
      fetchedAt: new Date(),
      metadata: {
        seller: structured?.seller,
        rating: structured?.rating,
        mrp: mrp ?? undefined,
        discountPercent:
          mrp && price && mrp > price ? Math.round(((mrp - price) / mrp) * 100) : undefined,
        provider: this.name,
      },
    };
  }
}
