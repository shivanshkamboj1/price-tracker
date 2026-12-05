import { createTestClient, post, type TestClient } from '../helpers/api';
import { clearDatabase, startTestDatabase, stopTestDatabase } from '../helpers/db';
import { fakeRedis } from '../helpers/fakeRedis';
import { Product, type ProductDocument } from '../../src/models/Product';
import { User } from '../../src/models/User';
import { runPriceCheck } from '../../src/services/priceCheck.service';
import { runVariantLookup } from '../../src/services/variantLookup.service';
import { enqueueVariantLookups } from '../../src/queues';
import { AdapterError } from '../../src/utils/errors';
import * as factory from '../../src/adapters/factory';
import { MAX_VARIANTS } from '../../src/config/constants';
import type { ProductSnapshot, VariantRef } from '../../src/adapters/types';

/** The adapter is stubbed: these tests cover storage, queuing and the API, not page parsing. */
const getProductDetails = jest.fn();

jest.spyOn(factory, 'getAdapter').mockReturnValue({
  marketplace: 'amazon_in',
  label: 'Amazon India',
  dataSource: 'public',
  supports: () => true,
  normalizeProductUrl: () => {
    throw new Error('not used');
  },
  getProductDetails,
  getCurrentPrice: jest.fn(),
  getAvailability: jest.fn(),
});

const variant = (id: string, label: string): VariantRef => ({
  externalProductId: id,
  canonicalUrl: `https://www.amazon.in/dp/${id}`,
  label,
});

function snapshot(overrides: Partial<ProductSnapshot> = {}): ProductSnapshot {
  return {
    identity: {
      marketplace: 'amazon_in',
      externalProductId: 'B0HHNTFNGR',
      canonicalUrl: 'https://www.amazon.in/dp/B0HHNTFNGR',
    },
    title: 'Wireless Earbuds (Black)',
    price: 29_900,
    currency: 'INR',
    availability: 'in_stock',
    source: 'public_page',
    fetchedAt: new Date(),
    variants: [variant('B0HHNKNT33', 'White'), variant('B0HHNPJFN8', 'Orange')],
    ...overrides,
  };
}

async function seed(userId?: string, overrides: Record<string, unknown> = {}): Promise<ProductDocument> {
  const owner =
    userId ??
    (
      await User.create({
        email: `owner${Date.now()}${Math.random()}@example.com`,
        name: 'Owner',
        passwordHash: 'placeholder-hash',
        timezone: 'Asia/Kolkata',
        notificationPrefs: { channels: [] },
      })
    )._id.toString();

  return Product.create({
    userId: owner,
    marketplace: 'amazon_in',
    productUrl: 'https://www.amazon.in/dp/B0HHNTFNGR',
    externalProductId: 'B0HHNTFNGR',
    title: 'B0HHNTFNGR',
    targetPrice: 20_000,
    checkInterval: 360,
    nextCheckAt: new Date(),
    status: 'active',
    ...overrides,
  });
}

const lookup = (product: ProductDocument, variantId: string, finalAttempt = false) =>
  runVariantLookup(product._id.toString(), variantId, { jobId: 'vl-test', finalAttempt });

beforeAll(startTestDatabase);
afterAll(stopTestDatabase);
afterEach(async () => {
  await clearDatabase();
  getProductDetails.mockReset();
  jest.mocked(enqueueVariantLookups).mockClear();
});

describe('variants found by a price check', () => {
  it('stores the variant list and queues a price lookup for each new one', async () => {
    const product = await seed();
    getProductDetails.mockResolvedValue(snapshot());

    await runPriceCheck(product._id.toString(), { jobId: 'a', trigger: 'scheduled' });

    const updated = await Product.findById(product._id).lean();
    expect(updated!.variants).toEqual([
      { externalProductId: 'B0HHNKNT33', productUrl: 'https://www.amazon.in/dp/B0HHNKNT33', label: 'White' },
      { externalProductId: 'B0HHNPJFN8', productUrl: 'https://www.amazon.in/dp/B0HHNPJFN8', label: 'Orange' },
    ]);
    expect(enqueueVariantLookups).toHaveBeenCalledWith(
      expect.objectContaining({ productId: product._id.toString(), marketplace: 'amazon_in' }),
      ['B0HHNKNT33', 'B0HHNPJFN8'],
    );
  });

  it('keeps looked-up prices across checks and only queues variants not priced yet', async () => {
    const product = await seed();
    getProductDetails.mockResolvedValue(snapshot());
    await runPriceCheck(product._id.toString(), { jobId: 'a', trigger: 'scheduled' });

    getProductDetails.mockResolvedValueOnce(snapshot({ title: 'Wireless Earbuds (White)', price: 27_900 }));
    await lookup(product, 'B0HHNKNT33');

    jest.mocked(enqueueVariantLookups).mockClear();
    getProductDetails.mockResolvedValue(snapshot());
    await runPriceCheck(product._id.toString(), { jobId: 'b', trigger: 'scheduled' });

    const updated = await Product.findById(product._id).lean();
    expect(updated!.variants![0]).toMatchObject({ externalProductId: 'B0HHNKNT33', price: 27_900 });
    expect(enqueueVariantLookups).toHaveBeenCalledWith(expect.anything(), ['B0HHNPJFN8']);
  });

  it('records which variant the product is, and its page id when that differs', async () => {
    const product = await seed();
    getProductDetails.mockResolvedValue(snapshot({ variantLabel: 'Black', pageProductId: 'B0PAGEPAGE' }));
    await runPriceCheck(product._id.toString(), { jobId: 'a', trigger: 'scheduled' });

    let updated = await Product.findById(product._id).lean();
    expect(updated).toMatchObject({ variantLabel: 'Black', pageProductId: 'B0PAGEPAGE' });

    getProductDetails.mockResolvedValue(snapshot({ variantLabel: 'Black', pageProductId: 'B0HHNTFNGR' }));
    await runPriceCheck(product._id.toString(), { jobId: 'b', trigger: 'scheduled' });

    updated = await Product.findById(product._id).lean();
    expect(updated!.variantLabel).toBe('Black');
    expect(updated!.pageProductId).toBeUndefined();
  });

  it("keeps variants found through another variant's page", async () => {
    const product = await seed(undefined, {
      variants: [
        { externalProductId: 'B0HHNKNT33', productUrl: 'https://www.amazon.in/dp/B0HHNKNT33', label: 'White' },
        { externalProductId: 'B0LINKED44', productUrl: 'https://www.amazon.in/dp/B0LINKED44', label: '44 mm', discovered: true },
      ],
    });
    getProductDetails.mockResolvedValue(snapshot());

    await runPriceCheck(product._id.toString(), { jobId: 'a', trigger: 'scheduled' });

    const ids = (await Product.findById(product._id).lean())!.variants!.map((v) => v.externalProductId);
    expect(ids).toEqual(['B0HHNKNT33', 'B0HHNPJFN8', 'B0LINKED44']);
  });
});

describe('variant price lookup', () => {
  async function seedWithVariants() {
    return seed(undefined, {
      variants: [
        { externalProductId: 'B0HHNKNT33', productUrl: 'https://www.amazon.in/dp/B0HHNKNT33', label: 'White' },
      ],
    });
  }

  it("records the variant's price, best offer and title from its own page", async () => {
    const product = await seedWithVariants();
    getProductDetails.mockResolvedValue(
      snapshot({
        title: 'Wireless Earbuds (White)',
        price: 27_900,
        bestOffer: { price: 27_063, label: 'with 3% coupon' },
      }),
    );

    expect(await lookup(product, 'B0HHNKNT33')).toEqual({ result: 'success', price: 27_900 });

    expect(getProductDetails).toHaveBeenCalledWith(
      expect.objectContaining({ externalProductId: 'B0HHNKNT33', canonicalUrl: 'https://www.amazon.in/dp/B0HHNKNT33' }),
      expect.anything(),
    );
    const stored = (await Product.findById(product._id).lean())!.variants![0]!;
    expect(stored).toMatchObject({
      label: 'White',
      title: 'Wireless Earbuds (White)',
      price: 27_900,
      bestOfferPrice: 27_063,
      bestOfferLabel: 'with 3% coupon',
      availability: 'in_stock',
    });
    expect(stored.checkedAt).toBeInstanceOf(Date);
  });

  it('waits when price checks have used half the minute’s request budget', async () => {
    const product = await seedWithVariants();
    await fakeRedis.set(`rl:budget:amazon_in:${Math.floor(Date.now() / 60_000)}`, '5');

    await expect(lookup(product, 'B0HHNKNT33')).rejects.toMatchObject({ retryable: true });
    expect(getProductDetails).not.toHaveBeenCalled();
  });

  it('lets the queue retry a temporary failure, and records it on the last attempt', async () => {
    const product = await seedWithVariants();
    getProductDetails.mockRejectedValue(
      new AdapterError('blocked', 'Amazon returned a page without product details', { retryable: true }),
    );

    await expect(lookup(product, 'B0HHNKNT33')).rejects.toBeInstanceOf(AdapterError);
    expect((await Product.findById(product._id).lean())!.variants![0]!.lookupError).toBeUndefined();

    expect(await lookup(product, 'B0HHNKNT33', true)).toMatchObject({ result: 'failed' });
    expect((await Product.findById(product._id).lean())!.variants![0]!.lookupError).toBe(
      'Amazon returned a page without product details',
    );
  });

  it('skips a variant the product no longer lists', async () => {
    const product = await seedWithVariants();
    expect(await lookup(product, 'B0SOMETHIN')).toMatchObject({ result: 'skipped' });
    expect(getProductDetails).not.toHaveBeenCalled();
  });

  it("records the variant's full name from its own page", async () => {
    const product = await seedWithVariants();
    getProductDetails.mockResolvedValue(snapshot({ variantLabel: 'White, 40 mm', variants: [] }));

    await lookup(product, 'B0HHNKNT33');

    expect((await Product.findById(product._id).lean())!.variants![0]).toMatchObject({
      label: 'White',
      pageLabel: 'White, 40 mm',
    });
  });

  /**
   * The product's page links one step away in each row: from Black 40 mm to
   * White 40 mm and Black 44 mm. White 44 mm only appears on those pages.
   */
  it('adds the variants a variant page links to that the product does not have yet', async () => {
    const product = await seed(undefined, {
      pageProductId: 'B0BLACK40M',
      variants: [
        { externalProductId: 'B0WHITE40M', productUrl: 'https://www.amazon.in/dp/B0WHITE40M', label: 'White' },
        { externalProductId: 'B0BLACK44M', productUrl: 'https://www.amazon.in/dp/B0BLACK44M', label: '44 mm' },
      ],
    });
    getProductDetails.mockResolvedValue(
      snapshot({
        variantLabel: 'White, 40 mm',
        variants: [
          variant('B0BLACK40M', 'Black'), // the tracked product itself, by its page id
          variant('B0HHNTFNGR', 'Black'), // the tracked product itself
          variant('B0BLACK44M', '44 mm'), // already listed
          variant('B0WHITE44M', '44 mm'),
        ],
      }),
    );

    await lookup(product, 'B0WHITE40M');

    const stored = (await Product.findById(product._id).lean())!.variants!;
    expect(stored.map((v) => v.externalProductId)).toEqual(['B0WHITE40M', 'B0BLACK44M', 'B0WHITE44M']);
    expect(stored[2]).toEqual({
      externalProductId: 'B0WHITE44M',
      productUrl: 'https://www.amazon.in/dp/B0WHITE44M',
      label: '44 mm',
      discovered: true,
    });
    expect(enqueueVariantLookups).toHaveBeenCalledWith(
      expect.objectContaining({ productId: product._id.toString(), marketplace: 'amazon_in' }),
      ['B0WHITE44M'],
    );

    // A second page linking to the same variant does not add it twice.
    jest.mocked(enqueueVariantLookups).mockClear();
    await lookup(product, 'B0BLACK44M');
    expect((await Product.findById(product._id).lean())!.variants).toHaveLength(3);
    expect(enqueueVariantLookups).not.toHaveBeenCalled();
  });

  it(`stops adding linked variants at ${MAX_VARIANTS}`, async () => {
    const full = Array.from({ length: MAX_VARIANTS }, (_, i) => ({
      externalProductId: `B0FULL${String(i).padStart(4, '0')}`,
      productUrl: `https://www.amazon.in/dp/B0FULL${String(i).padStart(4, '0')}`,
      label: `Size ${i}`,
    }));
    const product = await seed(undefined, { variants: full });
    getProductDetails.mockResolvedValue(snapshot({ variants: [variant('B0ONEMOREX', 'One more')] }));

    expect(await lookup(product, 'B0FULL0000')).toMatchObject({ result: 'success' });

    expect((await Product.findById(product._id).lean())!.variants).toHaveLength(MAX_VARIANTS);
    expect(enqueueVariantLookups).not.toHaveBeenCalled();
  });
});

describe('variants in the API', () => {
  let client: TestClient;

  beforeEach(async () => {
    client = await createTestClient();
  });

  it('returns each variant with its status, price and the user’s own tracker for it', async () => {
    const product = await seed(client.userId, {
      variants: [
        {
          externalProductId: 'B0HHNKNT33',
          productUrl: 'https://www.amazon.in/dp/B0HHNKNT33',
          label: 'White',
          price: 27_900,
          bestOfferPrice: 27_063,
          bestOfferLabel: 'with 3% coupon',
          availability: 'in_stock',
          checkedAt: new Date(),
        },
        { externalProductId: 'B0HHNPJFN8', productUrl: 'https://www.amazon.in/dp/B0HHNPJFN8', label: 'Orange' },
      ],
    });
    const white = await seed(client.userId, {
      productUrl: 'https://www.amazon.in/dp/B0HHNKNT33',
      externalProductId: 'B0HHNKNT33',
    });

    const response = await client.agent.get(`/api/products/${product._id}`).expect(200);

    expect(response.body.data.product.variantLabel).toBeNull();
    expect(response.body.data.product.variants).toEqual([
      expect.objectContaining({
        externalProductId: 'B0HHNKNT33',
        label: 'White',
        status: 'priced',
        price: 279,
        bestOfferPrice: 270.63,
        bestOfferLabel: 'with 3% coupon',
        trackedProductId: white._id.toString(),
      }),
      expect.objectContaining({
        externalProductId: 'B0HHNPJFN8',
        status: 'pending',
        price: null,
        trackedProductId: null,
      }),
    ]);
  });

  it("names each variant by its full combination once known, and the product's own", async () => {
    const product = await seed(client.userId, {
      variantLabel: 'Black, 40 mm',
      variants: [
        { externalProductId: 'B0WHITE40M', productUrl: 'https://www.amazon.in/dp/B0WHITE40M', label: 'White', pageLabel: 'White, 40 mm', checkedAt: new Date() },
        { externalProductId: 'B0WHITE44M', productUrl: 'https://www.amazon.in/dp/B0WHITE44M', label: '44 mm', discovered: true },
      ],
    });

    const response = await client.agent.get(`/api/products/${product._id}`).expect(200);

    expect(response.body.data.product.variantLabel).toBe('Black, 40 mm');
    expect(response.body.data.product.variants.map((v: { label: string }) => v.label)).toEqual([
      'White, 40 mm',
      '44 mm',
    ]);
    expect(response.body.data.product.variants[1]).not.toHaveProperty('discovered');
  });

  it('queues a fresh lookup of every variant on refresh and clears past failures', async () => {
    const product = await seed(client.userId, {
      variants: [
        { externalProductId: 'B0HHNKNT33', productUrl: 'https://www.amazon.in/dp/B0HHNKNT33', label: 'White', lookupError: 'blocked' },
        { externalProductId: 'B0HHNPJFN8', productUrl: 'https://www.amazon.in/dp/B0HHNPJFN8', label: 'Orange' },
      ],
    });

    const response = await post(client, `/api/products/${product._id}/variants/refresh`).expect(202);

    expect(response.body.data.queued).toBe(2);
    expect(enqueueVariantLookups).toHaveBeenCalledWith(
      expect.objectContaining({ productId: product._id.toString() }),
      ['B0HHNKNT33', 'B0HHNPJFN8'],
      { refresh: true },
    );
    const stored = await Product.findById(product._id).lean();
    expect(stored!.variants!.every((v) => v.lookupError === undefined)).toBe(true);
  });

  it('queues nothing for a product without variants', async () => {
    const product = await seed(client.userId);
    const response = await post(client, `/api/products/${product._id}/variants/refresh`).expect(202);
    expect(response.body.data.queued).toBe(0);
    expect(enqueueVariantLookups).not.toHaveBeenCalled();
  });
});
