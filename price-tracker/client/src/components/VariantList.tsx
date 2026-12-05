import { Link } from 'react-router-dom';
import type { Product, ProductVariant } from '../types';
import { formatBestOffer, formatMoney, relativeTime } from '../utils/format';
import { variantNames } from '../utils/variants';
import { AvailabilityBadge } from './Badge';
import { Button, Spinner } from './Button';

interface VariantListProps {
  product: Product;
  onRefresh: () => void;
  refreshing?: boolean;
}

/** How a variant's price compares with the tracked product's. */
function PriceDifference({ variant, product }: { variant: ProductVariant; product: Product }) {
  if (variant.price === null || product.currentPrice === null) return null;
  const difference = variant.price - product.currentPrice;
  if (Math.abs(difference) < 0.01) {
    return <span className="block text-2xs text-muted">same price</span>;
  }
  return difference < 0 ? (
    <span className="block text-2xs font-medium text-good">
      <span aria-hidden="true">▼</span> {formatMoney(-difference, product.currency)} less
    </span>
  ) : (
    <span className="block text-2xs text-muted">
      <span aria-hidden="true">▲</span> {formatMoney(difference, product.currency)} more
    </span>
  );
}

function VariantPrice({ variant, product }: { variant: ProductVariant; product: Product }) {
  if (variant.status === 'pending' && variant.price === null) {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs text-muted">
        <Spinner className="h-3 w-3" /> Fetching…
      </span>
    );
  }
  if (variant.price === null) {
    return (
      <span className="text-xs text-muted" title={variant.lookupError ?? undefined}>
        {variant.status === 'failed' ? 'Could not fetch' : 'No price shown'}
      </span>
    );
  }

  const offer = formatBestOffer({ ...variant, currency: product.currency });
  return (
    <>
      <span className="font-semibold text-ink">{formatMoney(variant.price, product.currency)}</span>
      {offer && <span className="block text-2xs font-medium text-good">{offer}</span>}
      <PriceDifference variant={variant} product={product} />
    </>
  );
}

/**
 * The tracked product's other variants (colours, sizes, storage…) with their
 * prices. Each price comes from that variant's own page, fetched in the
 * background, so the list fills in over a few minutes after a product is added.
 */
export function VariantList({ product, onRefresh, refreshing }: VariantListProps) {
  const { variants } = product;
  if (variants.length === 0) return null;

  const names = variantNames(product);
  const pending = variants.filter((v) => v.status === 'pending').length;
  const checked = variants.reduce<string | null>(
    (latest, v) => (v.checkedAt && (!latest || v.checkedAt > latest) ? v.checkedAt : latest),
    null,
  );

  return (
    <section className="card p-6" aria-labelledby="variants-heading">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="variants-heading" className="text-sm font-semibold text-ink">
            Other variants <span className="font-normal text-muted">({variants.length})</span>
          </h2>
          <p className="mt-1 text-xs text-muted">
            {product.variantLabel && (
              <>
                You&apos;re tracking <span className="font-medium text-ink">{product.variantLabel}</span>.{' '}
              </>
            )}
            {pending > 0
              ? `Fetching prices for ${pending} variant${pending === 1 ? '' : 's'}. They load one at a time, so this can take a few minutes.`
              : `Prices from each variant's own page${checked ? `, last fetched ${relativeTime(checked)}` : ''}.`}
          </p>
        </div>
        <Button size="sm" variant="secondary" onClick={onRefresh} loading={refreshing}>
          Refresh prices
        </Button>
      </div>

      <div className="mt-4 overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-2xs uppercase tracking-wider text-muted">
              <th scope="col" className="pb-2 pr-4 font-medium">Variant</th>
              <th scope="col" className="pb-2 pr-4 text-right font-medium">Price</th>
              <th scope="col" className="pb-2 pr-4 font-medium">Availability</th>
              <th scope="col" className="pb-2 font-medium">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {variants.map((variant) => (
              <tr key={variant.externalProductId} className="border-t border-line align-top">
                <td className="max-w-xs py-3 pr-4">
                  <span className="block font-medium text-ink">
                    {names.get(variant.externalProductId) ?? variant.label}
                  </span>
                  {variant.title && (
                    <span className="block truncate text-xs text-muted" title={variant.title}>
                      {variant.title}
                    </span>
                  )}
                </td>
                <td className="tnum whitespace-nowrap py-3 pr-4 text-right">
                  <VariantPrice variant={variant} product={product} />
                </td>
                <td className="py-3 pr-4">
                  {variant.availability && <AvailabilityBadge availability={variant.availability} />}
                </td>
                <td className="whitespace-nowrap py-3 text-right">
                  <div className="flex justify-end gap-1.5">
                    {variant.trackedProductId ? (
                      <Link to={`/products/${variant.trackedProductId}`}>
                        <Button size="sm" variant="ghost">
                          Tracking
                        </Button>
                      </Link>
                    ) : (
                      <Link
                        to={`/products/add?url=${encodeURIComponent(variant.productUrl)}`}
                        aria-label={`Track ${names.get(variant.externalProductId) ?? variant.label}`}
                      >
                        <Button size="sm" variant="secondary">
                          Track
                        </Button>
                      </Link>
                    )}
                    <a
                      href={variant.productUrl}
                      target="_blank"
                      rel="noreferrer noopener"
                      aria-label={`Open ${names.get(variant.externalProductId) ?? variant.label} on ${product.marketplace === 'amazon_in' ? 'Amazon' : 'Flipkart'}`}
                      className="inline-flex h-8 items-center rounded-lg px-2 text-xs font-medium text-brand hover:underline"
                    >
                      View ↗
                    </a>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
