import type { Availability, Marketplace, PriceSource } from '../config/constants';

/** Stable identity of a product on one marketplace. */
export interface ProductIdentity {
  marketplace: Marketplace;
  /** ASIN for Amazon, PID for Flipkart. */
  externalProductId: string;
  /** Canonical URL with tracking parameters removed. */
  canonicalUrl: string;
}

/**
 * The lowest price the marketplace says the product can be bought at once its
 * offers (bank, payment, coupon) are applied. Only set when it beats `price`.
 */
export interface BestOffer {
  /** Integer minor units (paise). */
  price: number;
  /** Short phrase completing "₹X …", e.g. "with offers" or "with 3% coupon". */
  label: string;
}

/** Another variant of the product (colour, size, storage…), as listed on its page. */
export interface VariantRef {
  /** ASIN for Amazon, PID for Flipkart. */
  externalProductId: string;
  canonicalUrl: string;
  /** What the marketplace calls the variant, e.g. "Black" or "Blue, 256 GB". */
  label: string;
}

export interface ProductSnapshot {
  identity: ProductIdentity;
  title: string;
  imageUrl?: string;
  /** Integer minor units (paise). `null` when the marketplace shows no price. */
  price: number | null;
  /** Price after the marketplace's best offer; absent when there is none. */
  bestOffer?: BestOffer;
  /**
   * The product's other variants, without prices: a page only prices the
   * variant it shows. Absent when the source does not list variants at all.
   */
  variants?: VariantRef[];
  /** The variant this page shows, e.g. "Dark Gray, 40 mm", when the page names it. */
  variantLabel?: string;
  /**
   * The marketplace's id for the exact variant on the page, when it can differ
   * from `identity` (a Flipkart link without a pid is identified by its itm id).
   */
  pageProductId?: string;
  currency: string;
  availability: Availability;
  source: PriceSource;
  fetchedAt: Date;
  metadata?: {
    seller?: string;
    mrp?: number;
    discountPercent?: number;
    rating?: number;
    [key: string]: unknown;
  };
}

export interface PriceQuote {
  price: number | null;
  currency: string;
  availability: Availability;
  source: PriceSource;
  fetchedAt: Date;
}

export type DataSourceMode = 'official' | 'provider' | 'public' | 'disabled';

/** Context passed down to providers so they can honour per-request settings. */
export interface FetchContext {
  /** Skip the cache — used by the user-triggered "Check now" action. */
  bypassCache?: boolean;
  /** Correlates provider logs with the job that caused them. */
  jobId?: string;
  /**
   * Opaque, decrypted session artefact supplied by the user's own browser
   * session, when they explicitly connected one. Never a password.
   */
  userSession?: string;
}

/**
 * The only surface the worker is allowed to know about.
 *
 * Adding Croma / Myntra / Tata Cliq later means writing one more implementation
 * and registering it in the factory — nothing else in the system changes.
 */
export interface MarketplaceAdapter {
  readonly marketplace: Marketplace;
  /** Human-readable label used in logs and the health page. */
  readonly label: string;
  /** Where this adapter currently gets its data from. */
  readonly dataSource: DataSourceMode;

  /** True when the adapter recognises the host of `url`. */
  supports(url: URL): boolean;

  /**
   * Validates and canonicalises a user-supplied URL.
   * Throws `AdapterError('unsupported' | 'not_found')` when the URL is unusable.
   */
  normalizeProductUrl(rawUrl: string): ProductIdentity;

  getProductDetails(identity: ProductIdentity, ctx?: FetchContext): Promise<ProductSnapshot>;
  getCurrentPrice(identity: ProductIdentity, ctx?: FetchContext): Promise<PriceQuote>;
  getAvailability(identity: ProductIdentity, ctx?: FetchContext): Promise<Availability>;
}

/**
 * A concrete way of obtaining product data for one marketplace: an official API,
 * an authorized data provider, or the public product page. Adapters hold an
 * ordered list of these and use the first configured one.
 */
export interface ProductDataProvider {
  readonly name: string;
  readonly source: PriceSource;
  /** False when required credentials or endpoints are missing. */
  isConfigured(): boolean;
  fetchProduct(identity: ProductIdentity, ctx: FetchContext): Promise<ProductSnapshot>;
}
