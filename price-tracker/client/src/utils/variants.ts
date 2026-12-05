import type { Product } from '../types';

const wordsOf = (text: string) => text.split(/[\s,()[\]/|+]+/).filter(Boolean);
const squash = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/**
 * What to call each variant, by id. A marketplace's selector does not always
 * cover every way its variants differ: Flipkart lists a watch's LTE and
 * Bluetooth models under the same "Dark Gray, 40 mm". When two names clash
 * (with each other or with the tracked product's), the selector is missing a
 * dimension, so every variant gets the words of its title that the tracked
 * product's title lacks, e.g. "Dark Gray, 40 mm · Bluetooth".
 */
export function variantNames(
  product: Pick<Product, 'title' | 'variantLabel' | 'variants'>,
): Map<string, string> {
  const uses = new Map<string, number>();
  for (const label of [product.variantLabel, ...product.variants.map((v) => v.label)]) {
    if (label) uses.set(squash(label), (uses.get(squash(label)) ?? 0) + 1);
  }
  const clash = [...uses.values()].some((count) => count > 1);

  const ownWords = new Set(wordsOf(product.title).map(squash));
  const names = new Map<string, string>();
  for (const variant of product.variants) {
    let name = variant.label;
    const label = squash(variant.label);
    if (clash && variant.title) {
      const extra = new Map<string, string>();
      for (const word of wordsOf(variant.title)) {
        const key = squash(word);
        if (key && !ownWords.has(key) && !label.includes(key) && !extra.has(key)) extra.set(key, word);
      }
      if (extra.size > 0) name = `${variant.label} · ${[...extra.values()].join(' ')}`;
    }
    names.set(variant.externalProductId, name);
  }
  return names;
}
