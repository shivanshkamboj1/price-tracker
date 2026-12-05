import { extractAmazonVariants } from '../../src/adapters/amazon/PublicPageProvider';
import { extractFlipkartVariants } from '../../src/adapters/flipkart/PublicPageProvider';
import { MAX_VARIANTS } from '../../src/config/constants';
import { mergeVariants, pendingVariantIds } from '../../src/services/variantLookup.service';

/**
 * Trimmed from real product pages (December 2026): only the parts the parsers
 * read are kept, in the shape the marketplaces serve them.
 */
const amazonPage = (map: string) => `
<html><body><script>
  P.register('twister-js-init-dpx-data', function() { return {
    "currentAsin" : "B0HHNTFNGR", "parentAsin" : "B0HHNNV6Y8",
    "dimensionToAsinMap" : {"0":"B0HHNTFNGR","1":"B0HHNPJFN8","2":"B0HHNKNT33"},
    "dimensionValuesDisplayData" : ${map}, "pwASINs" : []
  }; });
</script></body></html>`;

const flipkartSwatch = (pid: string, title: string, slug: string, itm: string, selected = false) =>
  `{"value":{"trackerData_0":{"tracking":{"moduleId":"ATLAS_SWATCH_IMAGE","contentType":"InStock:Variant","productId":"${pid}","otracker":"pp_atlas_swatch_image_0","contentTitle":"${title}","widgetType":"atlas_swatch_image"}},` +
  `"box_0":{"action":{"screenType":"productPage","type":"CHANGE_URI","url":"\\u002f${slug}\\u002fp\\u002f${itm}?pid=${pid}\\u0026marketplace=FLIPKART\\u0026lid=LST${pid}X","params":{"pageLoadState":"5","isClickDisabled":${selected},"isSwatch":true,"marketplace":"FLIPKART"}}}}}`;

const flipkartPage = (swatches: string[]) => `
<html><body><script>window.__INITIAL_STATE__ = {"psi":{"fsn":"MOBHQV9YZGYG64U7"},
  "widget":{"viewType":"variant-selector-image-view-wrapper","data":{"items":[${swatches.join(',')}]}}};</script></body></html>`;

describe('Amazon variants', () => {
  it('lists the other ASINs from the variation picker with their values', () => {
    const html = amazonPage('{"B0HHNTFNGR":["Black"],"B0HHNKNT33":["White"],"B0HHNPJFN8":["Orange"]}');
    expect(extractAmazonVariants(html, 'B0HHNTFNGR')).toEqual([
      { externalProductId: 'B0HHNKNT33', canonicalUrl: 'https://www.amazon.in/dp/B0HHNKNT33', label: 'White' },
      { externalProductId: 'B0HHNPJFN8', canonicalUrl: 'https://www.amazon.in/dp/B0HHNPJFN8', label: 'Orange' },
    ]);
  });

  it('joins several dimensions into one label', () => {
    const html = amazonPage('{"B0CHX1W1XY":["Black","128 GB"],"B0CHX2WQLX":["Black","256 GB"]}');
    expect(extractAmazonVariants(html, 'B0CHX1W1XY')).toEqual([
      expect.objectContaining({ externalProductId: 'B0CHX2WQLX', label: 'Black, 256 GB' }),
    ]);
  });

  it('returns nothing for a product without variants', () => {
    expect(extractAmazonVariants(amazonPage('{"B0FN7QTRPY":["2025"]}'), 'B0FN7QTRPY')).toEqual([]);
    expect(extractAmazonVariants('<html></html>', 'B0FN7QTRPY')).toEqual([]);
  });

  it(`keeps at most ${MAX_VARIANTS} variants`, () => {
    const entries = Array.from({ length: 30 }, (_, i) => `"B0SIZE${String(i).padStart(4, '0')}":["Size ${i}"]`);
    expect(extractAmazonVariants(amazonPage(`{${entries.join(',')}}`), 'B0CURRENT1')).toHaveLength(MAX_VARIANTS);
  });
});

describe('Flipkart variants', () => {
  const current = {
    marketplace: 'flipkart' as const,
    externalProductId: 'MOBHQV9YZGYG64U7',
    canonicalUrl: 'https://www.flipkart.com/apple-iphone-15-blue-128-gb/p/itm387c20f1f5347?pid=MOBHQV9YZGYG64U7',
  };

  it('lists the other swatches with their names and canonical links', () => {
    const html = flipkartPage([
      flipkartSwatch('MOBHQV9YR4CBTD9D', 'Black', 'apple-iphone-15-black-128-gb', 'itm3234701b0863a'),
      flipkartSwatch('MOBHQV9YZGYG64U7', 'Blue', 'apple-iphone-15-blue-128-gb', 'itm387c20f1f5347', true),
    ]);
    expect(extractFlipkartVariants(html, current)).toEqual([
      {
        externalProductId: 'MOBHQV9YR4CBTD9D',
        canonicalUrl:
          'https://www.flipkart.com/apple-iphone-15-black-128-gb/p/itm3234701b0863a?pid=MOBHQV9YR4CBTD9D',
        label: 'Black',
      },
    ]);
  });

  it('recognises the current product by the page itself when it was added by its itm id', () => {
    const html = flipkartPage([
      flipkartSwatch('MOBHQV9YZGYG64U7', 'Blue', 'apple-iphone-15-blue-128-gb', 'itm387c20f1f5347', true),
      flipkartSwatch('MOBHQV9YR4CBTD9D', 'Black', 'apple-iphone-15-black-128-gb', 'itm3234701b0863a'),
    ]);
    const byItm = { ...current, externalProductId: 'ITM387C20F1F5347' };
    expect(extractFlipkartVariants(html, byItm).map((v) => v.externalProductId)).toEqual(['MOBHQV9YR4CBTD9D']);
  });

  it('lists a variant once even when it appears in two swatch rows', () => {
    const black = flipkartSwatch('MOBHQV9YR4CBTD9D', 'Black', 'apple-iphone-15-black-128-gb', 'itm3234701b0863a');
    expect(extractFlipkartVariants(flipkartPage([black, black]), current)).toHaveLength(1);
  });

  it('returns nothing when the page has no swatches', () => {
    expect(extractFlipkartVariants(flipkartPage([]), current)).toEqual([]);
  });
});

describe('merging the variant list', () => {
  const ref = (id: string, label = id) => ({
    externalProductId: id,
    canonicalUrl: `https://www.amazon.in/dp/${id}`,
    label,
  });

  it('keeps prices already looked up, adds new variants and drops ones no longer listed', () => {
    const stored = [
      { externalProductId: 'B0AAAAAAAA', productUrl: 'https://www.amazon.in/dp/B0AAAAAAAA', label: 'Red', price: 99_900, checkedAt: new Date() },
      { externalProductId: 'B0GONEGONE', productUrl: 'https://www.amazon.in/dp/B0GONEGONE', label: 'Old' },
    ];
    const merged = mergeVariants(stored, [ref('B0AAAAAAAA', 'Red'), ref('B0NEWNEWNE', 'Green')]);

    expect(merged).toEqual([
      expect.objectContaining({ externalProductId: 'B0AAAAAAAA', price: 99_900 }),
      { externalProductId: 'B0NEWNEWNE', productUrl: 'https://www.amazon.in/dp/B0NEWNEWNE', label: 'Green' },
    ]);
    expect(pendingVariantIds(merged!)).toEqual(['B0NEWNEWNE']);
  });

  it('reports an unchanged list as null so the caller leaves it alone', () => {
    const stored = [{ externalProductId: 'B0AAAAAAAA', productUrl: 'https://www.amazon.in/dp/B0AAAAAAAA', label: 'Red', price: 1 }];
    expect(mergeVariants(stored, [ref('B0AAAAAAAA', 'Red')])).toBeNull();
    expect(mergeVariants(undefined, [])).toBeNull();
  });

  it('does not look up a variant whose lookup already failed', () => {
    expect(
      pendingVariantIds([
        { externalProductId: 'B0FAILFAIL', productUrl: 'x', label: 'x', lookupError: 'blocked' },
        { externalProductId: 'B0DONEDONE', productUrl: 'x', label: 'x', checkedAt: new Date() },
        { externalProductId: 'B0TODOTODO', productUrl: 'x', label: 'x' },
      ]),
    ).toEqual(['B0TODOTODO']);
  });
});
