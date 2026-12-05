import { extractAmazonBestOffer } from '../../src/adapters/amazon/PublicPageProvider';
import { extractFlipkartBestOffer } from '../../src/adapters/flipkart/PublicPageProvider';

/**
 * Trimmed from real product pages (December 2026): only the parts the parsers
 * read are kept, in the shape the marketplaces serve them.
 */
const flipkartPage = ({ banner = true, nepPrice = 64599 } = {}) => `
<html><body>
  <div class="v1zwn21p">₹67,999</div>
  ${banner ? '<div class="v1zwn21p v1zwn26">Buy at ₹64,599</div><div>Apply offers for maximum savings</div>' : ''}
  <div>Buy nowat ₹01234567890123456789</div>
  <div>Apple iPhone 15 (Black, 128 GB) ₹67,999 ₹62,000 with Bank offer</div>
  <script>window.__INITIAL_STATE__ = {"psi":{"fsn":"MOBHQV9YZGYG64U7",
    "ppd":{"fsp":67999,"finalPrice":67999,"mrp":74900,"nepPrice":${nepPrice},"xtraSaverPrice":0}},
    "nep":{"collapseTitle":"${banner ? 'Buy at ₹64,599' : ''}"}};</script>
</body></html>`;

const amazonPage = (coupon: string | null) => `
<html><body>
  <div id="corePriceDisplay_desktop_feature_div"><span class="a-price"><span class="a-offscreen">₹299.00</span></span></div>
  <div id="promoPriceBlockMessage_feature_div"><div>
    ${
      coupon
        ? `<i class="a-icon newCouponBadge">Coupon:</i>
           <style>.newCouponBadge { color: black; }</style>
           <script>/* Apply 90% coupon */</script>
           <span class="aok-hidden">${coupon} off coupon applied Terms</span>
           <span class="couponLabelText">Apply ${coupon} coupon Terms | Shop items</span>`
        : ''
    }
  </div></div>
  <div id="vsxoffers_feature_div">Bank Offer Upto ₹1,250.00 discount on select Credit Cards</div>
</body></html>`;

describe('Flipkart best offer price', () => {
  it('reads the "Buy at" price Flipkart shows under the listed price', () => {
    expect(extractFlipkartBestOffer(flipkartPage(), 6_799_900)).toEqual({
      price: 6_459_900,
      label: 'with offers',
    });
  });

  it('uses the shown "Buy at" price even when the page state carries a lower net price', () => {
    // A laptop page showed "Buy at ₹1,59,990" with nepPrice 1,45,990: the
    // No Cost EMI figure, which Flipkart does not present as the offer price.
    expect(extractFlipkartBestOffer(flipkartPage({ nepPrice: 60000 }), 6_799_900)?.price).toBe(6_459_900);
  });

  it('does not fall back to the page state\'s net price, nor to similar products\' offers', () => {
    expect(extractFlipkartBestOffer(flipkartPage({ banner: false }), 6_799_900)).toBeNull();
  });

  it('returns nothing when the offer price does not beat the listed price', () => {
    expect(extractFlipkartBestOffer(flipkartPage(), 6_459_900)).toBeNull();
  });
});

describe('Amazon best offer price', () => {
  it('applies a percentage coupon to the listed price', () => {
    // Amazon itself shows "You pay ₹290.03 with coupon" for this one.
    expect(extractAmazonBestOffer(amazonPage('3%'), 29_900)).toEqual({
      price: 29_003,
      label: 'with 3% coupon',
    });
  });

  it('applies a fixed coupon to the listed price', () => {
    expect(extractAmazonBestOffer(amazonPage('₹100'), 1_199_900)).toEqual({
      price: 1_189_900,
      label: 'with ₹100 coupon',
    });
  });

  it('does not subtract "up to" bank offers', () => {
    expect(extractAmazonBestOffer(amazonPage(null), 29_900)).toBeNull();
  });

  it('ignores a coupon worth the whole price', () => {
    expect(extractAmazonBestOffer(amazonPage('₹299'), 29_900)).toBeNull();
  });
});
