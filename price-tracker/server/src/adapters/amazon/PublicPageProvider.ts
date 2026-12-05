import * as cheerio from 'cheerio';
import { MAX_VARIANTS } from '../../config/constants';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { AdapterError } from '../../utils/errors';
import { detectCurrency, formatMoney, parsePriceToMinor } from '../../utils/money';
import { HttpClient } from '../http/HttpClient';
import { extractMetaProduct, extractStructuredProduct, firstAttr, firstText } from '../parsing';
import type {
  BestOffer,
  FetchContext,
  ProductDataProvider,
  ProductIdentity,
  ProductSnapshot,
  VariantRef,
} from '../types';
import { normalizeAmazonUrl } from './urls';

/**
 * Reads the publicly reachable product page.
 *
 * Constraints this provider operates under, all enforced by `HttpClient`:
 *   - robots.txt is checked first and honoured
 *   - one honest, contactable User-Agent, no spoofing or rotation
 *   - a cluster-wide request budget, a minimum gap and random jitter
 *   - a circuit breaker that stops asking after repeated refusals
 *
 * If Amazon answers with a verification challenge the check is recorded as
 * `blocked` and the product backs off. There is no attempt to work around it.
 * Operators who need higher volume should configure PA-API or a licensed
 * provider instead — that is a config change, not a code change.
 */
const PRICE_SELECTORS = [
  '#corePriceDisplay_desktop_feature_div .a-price .a-offscreen',
  '#corePrice_feature_div .a-price .a-offscreen',
  '#priceblock_ourprice',
  '#priceblock_dealprice',
  '.a-price .a-offscreen',
];

const TITLE_SELECTORS = ['#productTitle', 'h1#title', 'h1.a-size-large'];

const AVAILABILITY_SELECTORS = ['#availability span', '#availability', '#outOfStock'];

const MRP_SELECTORS = [
  '.basisPrice .a-price .a-offscreen',
  '#corePriceDisplay_desktop_feature_div .a-text-price .a-offscreen',
  '.priceBlockStrikePriceString',
];

/** The coupon line in the price block, e.g. "Apply 3% coupon" or "Apply ₹100 coupon". */
const COUPON_SELECTORS = [
  '#promoPriceBlockMessage_feature_div .couponLabelText',
  '#promoPriceBlockMessage_feature_div',
];
const COUPON_TEXT = /(?:apply|save)\s+(?:(₹|Rs\.?)\s*([\d,]+(?:\.\d{1,2})?)|(\d+(?:\.\d+)?)\s*%)(?:\s*off)?(?:\s*with)?\s+coupon/i;

/**
 * Amazon's best offer price: the listed price with the product's coupon applied.
 *
 * Amazon does not print a single "best price". Its bank offers are only
 * ceilings ("Upto ₹1,250 discount on select Credit Cards") that hang on card,
 * minimum order and tier, and can exceed the price itself, so they are not
 * subtracted. A coupon is open to every buyer, which is why it is the one
 * offer counted here.
 */
export function extractAmazonBestOffer(html: string, listedPrice: number): BestOffer | null {
  const $ = cheerio.load(html);
  $('script, style').remove();

  for (const selector of COUPON_SELECTORS) {
    const text = $(selector).first().text().replace(/\s+/g, ' ');
    const match = COUPON_TEXT.exec(text);
    if (!match) continue;

    const [, , amountText, percentText] = match;
    if (percentText !== undefined) {
      const percent = Number.parseFloat(percentText);
      if (!(percent > 0 && percent < 100)) return null;
      return {
        price: Math.round((listedPrice * (100 - percent)) / 100),
        label: `with ${percentText}% coupon`,
      };
    }

    const amount = parsePriceToMinor(amountText ?? null);
    if (amount === null || amount >= listedPrice) return null;
    return { price: listedPrice - amount, label: `with ${formatMoney(amount)} coupon` };
  }
  return null;
}

/** The variation picker's data: `{"B0HHNTFNGR":["Black"],"B0HHNKNT33":["White"]}`. */
const VARIATION_VALUES = /"dimensionValuesDisplayData"\s*:\s*(\{[^{}]*\})/;

/** Each ASIN in the variation picker with its values, or an empty map. */
function variationValues(html: string): Record<string, unknown> {
  const raw = VARIATION_VALUES.exec(html)?.[1];
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return {};
  }
}

const describeValues = (values: unknown): string =>
  Array.isArray(values)
    ? values.filter((v): v is string => typeof v === 'string' && v.trim() !== '').join(', ')
    : '';

/** The variant this page shows, e.g. "Black, 256 GB", from the variation picker. */
export function describeAmazonVariant(html: string, currentAsin: string): string | undefined {
  const values = variationValues(html);
  const own = Object.entries(values).find(([asin]) => asin.toUpperCase() === currentAsin.toUpperCase());
  // A lone value ("2025") on a product with no other variants says nothing useful.
  if (!own || Object.keys(values).length < 2) return undefined;
  return describeValues(own[1]) || undefined;
}

/**
 * The product's other variants, from the data behind Amazon's variation picker:
 * each ASIN with its values ("Blue", "256 GB"). The page carries no prices for
 * them; those come from each variant's own page.
 */
export function extractAmazonVariants(html: string, currentAsin: string): VariantRef[] {
  const variants: VariantRef[] = [];
  for (const [asin, values] of Object.entries(variationValues(html))) {
    if (variants.length >= MAX_VARIANTS) break;
    if (asin.toUpperCase() === currentAsin.toUpperCase()) continue;

    let identity: ProductIdentity;
    try {
      identity = normalizeAmazonUrl(`https://www.amazon.in/dp/${asin}`);
    } catch {
      continue;
    }
    const label = describeValues(values);
    variants.push({
      externalProductId: identity.externalProductId,
      canonicalUrl: identity.canonicalUrl,
      label: label || identity.externalProductId,
    });
  }
  return variants;
}

export class AmazonPublicPageProvider implements ProductDataProvider {
  readonly name = 'amazon-public-page';
  readonly source = 'public_page' as const;

  private readonly http = new HttpClient({
    marketplace: 'amazon_in',
    enforceRobots: true,
  });

  isConfigured(): boolean {
    return env.AMAZON_DATA_SOURCE === 'public';
  }

  async fetchProduct(identity: ProductIdentity, ctx: FetchContext): Promise<ProductSnapshot> {
    const log = logger.child({ jobId: ctx.jobId, provider: this.name });
    const res = await this.http.get(identity.canonicalUrl, {
      // Only present when the user explicitly connected their own browser
      // session; the backend never obtains this by asking for credentials.
      cookie: ctx.userSession,
      jobId: ctx.jobId,
    });

    const structured = extractStructuredProduct(res.body);
    const meta = extractMetaProduct(res.body);

    const priceText = firstText(res.body, PRICE_SELECTORS);
    const selectorPrice = parsePriceToMinor(priceText ?? null);
    const price = structured?.price ?? meta.price ?? selectorPrice;
    const bestOffer = price === null ? null : extractAmazonBestOffer(res.body, price);

    const productTitle = firstText(res.body, TITLE_SELECTORS);
    const title = productTitle ?? structured?.title ?? meta.title ?? identity.externalProductId;

    log.info(
      {
        finalUrl: res.finalUrl,
        redirects: res.redirects,
        pageTitle: meta.title,
        productTitleFound: productTitle !== undefined,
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
      },
      'parsed product page',
    );

    // An Amazon product page always has `#productTitle`, even when the item is
    // unavailable. Without it, a price or structured data, this is some other
    // page, and the out-of-stock fallback below would misreport it.
    if (!structured && price === null && !productTitle) {
      const landedOn = res.redirects > 0 ? ` after redirecting to ${res.finalUrl}` : '';
      throw new AdapterError(
        'blocked',
        `Amazon returned a page without product details${landedOn} (page title: "${meta.title ?? 'none'}")`,
        { retryable: true, statusCode: res.status },
      );
    }

    const availabilityText = firstText(res.body, AVAILABILITY_SELECTORS);
    let availability = structured?.availability ?? 'unknown';
    if (availability === 'unknown' && availabilityText) {
      availability = /in stock|usually dispatched|only \d+ left/i.test(availabilityText)
        ? 'in_stock'
        : /unavailable|out of stock|currently unavailable/i.test(availabilityText)
          ? 'out_of_stock'
          : 'unknown';
    }
    if (availability === 'unknown' && meta.availability) availability = meta.availability;
    if (availability === 'unknown') availability = price === null ? 'out_of_stock' : 'in_stock';

    if (price === null && availability === 'in_stock') {
      throw new AdapterError(
        'parse_error',
        'The product page did not expose a price in a readable form',
        { retryable: false },
      );
    }

    const imageUrl =
      structured?.imageUrl ??
      meta.imageUrl ??
      firstAttr(res.body, [
        ['#landingImage', 'src'],
        ['#imgBlkFront', 'src'],
        ['#main-image', 'src'],
      ]);

    const mrp = parsePriceToMinor(firstText(res.body, MRP_SELECTORS) ?? null);

    return {
      identity,
      title: title.replace(/\s+/g, ' ').trim().slice(0, 512),
      imageUrl,
      price,
      ...(bestOffer ? { bestOffer } : {}),
      variants: extractAmazonVariants(res.body, identity.externalProductId),
      variantLabel: describeAmazonVariant(res.body, identity.externalProductId),
      currency: structured?.currency ?? meta.currency ?? detectCurrency(priceText ?? '₹'),
      availability,
      source: this.source,
      fetchedAt: new Date(),
      metadata: {
        seller: structured?.seller,
        mrp: mrp ?? undefined,
        rating: structured?.rating,
        discountPercent:
          mrp && price && mrp > price ? Math.round(((mrp - price) / mrp) * 100) : undefined,
        provider: this.name,
      },
    };
  }
}
