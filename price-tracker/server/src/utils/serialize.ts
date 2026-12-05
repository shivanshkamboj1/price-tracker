import type { AlertDeliveryStatus, DeliveryChannel } from '../config/constants';
import { alertChannels, type IAlert } from '../models/Alert';
import type { IPriceHistory } from '../models/PriceHistory';
import type { IProduct } from '../models/Product';
import type { PriceStats } from '../services/history.service';
import { failureGuidance } from '../services/priceCheck.service';
import { toMajor } from './money';

/**
 * Prices are stored as integer minor units but the API speaks major units
 * (rupees), because that is what users type and read. The conversion happens
 * here, in one place, so no controller has to remember it.
 */
const money = (minor: number | undefined | null): number | null =>
  minor === undefined || minor === null ? null : toMajor(minor);

export interface VariantDto {
  externalProductId: string;
  /**
   * What the marketplace calls it: its full combination ("White, 44 mm") once
   * its page has been read, until then the swatch name ("White").
   */
  label: string;
  /** Full title, once the variant's own page has been read. */
  title: string | null;
  productUrl: string;
  imageUrl: string | null;
  price: number | null;
  bestOfferPrice: number | null;
  bestOfferLabel: string | null;
  availability: string | null;
  /** pending: not priced yet · priced: price below is from `checkedAt` · failed: see `lookupError`. */
  status: 'pending' | 'priced' | 'failed';
  checkedAt: string | null;
  lookupError: string | null;
  /** The user's own tracker for this variant, when they have one. */
  trackedProductId: string | null;
}

export interface ProductDto {
  id: string;
  marketplace: string;
  productUrl: string;
  externalProductId: string;
  title: string;
  nickname: string | null;
  imageUrl: string | null;
  currentPrice: number | null;
  previousPrice: number | null;
  targetPrice: number;
  lowestPrice: number | null;
  highestPrice: number | null;
  /** Price after the marketplace's best offer at the last check; null when none. */
  bestOfferPrice: number | null;
  /** Completes "₹X …", e.g. "with offers" or "with 3% coupon". */
  bestOfferLabel: string | null;
  currency: string;
  /** currentPrice - targetPrice, negative when the target has been beaten. */
  differenceFromTarget: number | null;
  percentFromTarget: number | null;
  isBelowTarget: boolean;
  availability: string;
  status: string;
  checkInterval: number;
  nextCheckAt: string | null;
  lastCheckedAt: string | null;
  lastPriceChangedAt: string | null;
  /** Per-product channel override; null means the account's channels apply. */
  notificationChannels: string[] | null;
  alertMode: string | null;
  alertArmed: boolean;
  alertCount: number;
  /** Per-product overrides; null means the account default applies. */
  alertRules: {
    dropPercent: number | null;
    allTimeLow: boolean | null;
    backInStock: boolean | null;
  };
  consecutiveFailures: number;
  errorKind: string | null;
  errorMessage: string | null;
  /** Plain-language next step when checks have stopped. */
  guidance: string | null;
  comparisonGroup: string | null;
  /** Other variants of the product, with their last looked-up prices. */
  variants: VariantDto[];
  /** Which variant this product is, e.g. "Dark Gray, 40 mm"; null when the page does not say. */
  variantLabel: string | null;
  createdAt: string;
  updatedAt: string;
}

export function productToDto(
  product: IProduct,
  options: { trackedVariants?: Map<string, string> } = {},
): ProductDto {
  const current = product.currentPrice ?? null;
  const difference = current === null ? null : current - product.targetPrice;

  return {
    id: product._id.toString(),
    marketplace: product.marketplace,
    productUrl: product.productUrl,
    externalProductId: product.externalProductId,
    title: product.title,
    nickname: product.nickname ?? null,
    imageUrl: product.imageUrl ?? null,
    currentPrice: money(current),
    previousPrice: money(product.previousPrice),
    targetPrice: toMajor(product.targetPrice),
    lowestPrice: money(product.lowestPrice),
    highestPrice: money(product.highestPrice),
    bestOfferPrice: money(product.bestOfferPrice),
    bestOfferLabel: product.bestOfferPrice === undefined ? null : (product.bestOfferLabel ?? null),
    currency: product.currency,
    differenceFromTarget: difference === null ? null : toMajor(difference),
    percentFromTarget:
      difference === null || product.targetPrice === 0
        ? null
        : Math.round((difference / product.targetPrice) * 1000) / 10,
    isBelowTarget: current !== null && current <= product.targetPrice,
    availability: product.availability,
    status: product.status,
    checkInterval: product.checkInterval,
    nextCheckAt: product.nextCheckAt?.toISOString() ?? null,
    lastCheckedAt: product.lastCheckedAt?.toISOString() ?? null,
    lastPriceChangedAt: product.lastPriceChangedAt?.toISOString() ?? null,
    notificationChannels: product.notificationChannels ? [...product.notificationChannels] : null,
    alertMode: product.alertMode ?? null,
    alertArmed: product.alertArmed,
    alertCount: product.alertCount,
    alertRules: {
      dropPercent: product.alertRules?.dropPercent ?? null,
      allTimeLow: product.alertRules?.allTimeLow ?? null,
      backInStock: product.alertRules?.backInStock ?? null,
    },
    consecutiveFailures: product.consecutiveFailures,
    errorKind: product.lastErrorKind ?? null,
    errorMessage: product.lastErrorMessage ?? null,
    guidance:
      product.status === 'error' || product.consecutiveFailures > 0
        ? (failureGuidance(product.lastErrorKind) ?? null)
        : null,
    comparisonGroup: product.comparisonGroup ?? null,
    variants: (product.variants ?? []).map((variant) => ({
      externalProductId: variant.externalProductId,
      label: variant.pageLabel ?? variant.label,
      title: variant.title ?? null,
      productUrl: variant.productUrl,
      imageUrl: variant.imageUrl ?? null,
      price: money(variant.price),
      bestOfferPrice: money(variant.bestOfferPrice),
      bestOfferLabel: variant.bestOfferLabel ?? null,
      availability: variant.availability ?? null,
      status: variant.lookupError ? 'failed' : variant.checkedAt ? 'priced' : 'pending',
      checkedAt: variant.checkedAt ? new Date(variant.checkedAt).toISOString() : null,
      lookupError: variant.lookupError ?? null,
      trackedProductId: options.trackedVariants?.get(variant.externalProductId) ?? null,
    })),
    variantLabel: product.variantLabel ?? null,
    createdAt: product.createdAt.toISOString(),
    updatedAt: product.updatedAt.toISOString(),
  };
}

export interface HistoryPointDto {
  price: number;
  currency: string;
  availability: string;
  checkedAt: string;
  source: string;
}

export function historyToDto(point: IPriceHistory): HistoryPointDto {
  return {
    price: toMajor(point.price),
    currency: point.currency,
    availability: point.availability,
    checkedAt: new Date(point.checkedAt).toISOString(),
    source: point.source,
  };
}

export function statsToDto(stats: PriceStats) {
  return {
    points: stats.points,
    lowest: money(stats.lowest),
    highest: money(stats.highest),
    average: money(stats.average),
    first: money(stats.first),
    last: money(stats.last),
    firstAt: stats.firstAt ? new Date(stats.firstAt).toISOString() : null,
    lastAt: stats.lastAt ? new Date(stats.lastAt).toISOString() : null,
  };
}

type PopulatedProduct = Pick<IProduct, 'title' | 'imageUrl' | 'marketplace' | 'productUrl'> & {
  _id: unknown;
};

/**
 * One line per channel: `sent` when anyone on it got the alert, `failed` when
 * an attempt failed and nobody got it, `skipped` when nobody could be reached.
 */
function channelOutcomes(
  alert: IAlert,
): Array<{ channel: DeliveryChannel; status: AlertDeliveryStatus }> {
  const deliveries = alert.deliveries ?? [];
  const channels = alertChannels(alert);
  return channels.map((channel) => {
    // Older alerts' deliveries have no channel: they belonged to the only one.
    const mine = deliveries.filter((d) => (d.channel ?? channels[0]) === channel);
    if (mine.some((d) => d.status === 'sent')) return { channel, status: 'sent' as const };
    if (mine.some((d) => d.status === 'failed')) return { channel, status: 'failed' as const };
    if (mine.length > 0 || alert.status !== 'pending') {
      // No per-destination record (older alerts): the alert's own status is the channel's.
      const status = mine.length === 0 && channels.length === 1 ? alert.status : 'skipped';
      return { channel, status };
    }
    return { channel, status: 'pending' as const };
  });
}

export function alertToDto(alert: IAlert & { productId: unknown }) {
  const populated =
    alert.productId && typeof alert.productId === 'object' && 'title' in alert.productId
      ? (alert.productId as unknown as PopulatedProduct)
      : null;

  return {
    id: alert._id.toString(),
    productId: populated ? String(populated._id) : String(alert.productId),
    product: populated
      ? {
          title: populated.title,
          imageUrl: populated.imageUrl ?? null,
          marketplace: populated.marketplace,
          productUrl: populated.productUrl,
        }
      : null,
    type: alert.type,
    // Alerts raised before smart alerts existed have only `type`.
    reasons: alert.reasons?.length ? alert.reasons : [alert.type],
    price: toMajor(alert.price),
    targetPrice: toMajor(alert.targetPrice),
    dropFromPrice: money(alert.dropFromPrice),
    previousLowestPrice: money(alert.previousLowestPrice),
    currency: alert.currency,
    channels: alertChannels(alert),
    channelOutcomes: channelOutcomes(alert),
    status: alert.status,
    state: alert.state,
    message: alert.message,
    failureReason: alert.failureReason ?? null,
    sentAt: alert.sentAt?.toISOString() ?? null,
    readAt: alert.readAt?.toISOString() ?? null,
    createdAt: alert.createdAt.toISOString(),
  };
}

export function dashboardMoney(value: number | null | undefined): number | null {
  return money(value);
}
