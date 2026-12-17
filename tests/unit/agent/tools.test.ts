import { describe, expect, test } from 'vitest';
import type { Product } from '../../../src/lib/db';
import { createAgentTools } from '../../../src/lib/agent/tools';

function product(over: Partial<Product> & { id: string; title: string }): Product {
  return {
    price: '', originalPrice: '', imageUrl: '', amazonUrl: '', affiliateUrl: '',
    description: '', rating: '', category: 'Electronics', coupon: '', review: '',
    createdAt: '2026-12-16T00:00:00.000Z', imageUrl2: '', imageUrl3: '',
    ...over,
  };
}

/**
 * Fake D1 implementing just what createAgentTools + db.ts ensureTable use.
 * prepare() returns real-D1-shaped statement (bind/first/all/run); list and
 * by-id queries are handled, anything else throws so a stray SQL fails loudly.
 */
function fakeDb(products: Product[]) {
  const rows = new Map(products.map((p) => [p.id, p]));
  const isList = (sql: string) => sql.includes('ORDER BY createdAt DESC');
  const isById = (sql: string) => sql.includes('WHERE id = ?');
  const stmt = (sql: string, bound: unknown[] = []) => ({
    bind(...args: unknown[]) { return stmt(sql, args); },
    async first() {
      if (isById(sql)) return rows.get(bound[0] as string) ?? null;
      throw new Error(`unexpected first(): ${sql}`);
    },
    async all() {
      if (isList(sql)) return { results: [...rows.values()] };
      throw new Error(`unexpected all(): ${sql}`);
    },
    async run() {
      if (/CREATE TABLE|ALTER TABLE/.test(sql)) return { success: true };
      throw new Error(`unexpected run(): ${sql}`);
    },
  });
  return { prepare: (sql: string) => stmt(sql) };
}

const catalog: Product[] = [
  product({ id: 'h1001', title: 'Wireless Over-Ear Headphones Bass', price: '₹ 2,499', rating: '4.5 out of 5.0', category: 'Electronics', affiliateUrl: 'https://a.in/dp/H1?tag=sbd' }),
  product({ id: 'h1002', title: 'Studio Monitor Headphones Wired', price: '₹ 1,499', rating: '4.7 out of 5.0', category: 'Electronics', affiliateUrl: 'https://a.in/dp/H2?tag=sbd' }),
  product({ id: 'h1003', title: 'Noise Cancelling Headphones Premium', price: '₹ 4,499', rating: '4.9 out of 5.0', category: 'Electronics' }),
  product({ id: 'k2001', title: 'Air Fryer 5L Digital', price: '₹ 5,999', rating: '4.3 out of 5.0', category: 'Home & Kitchen' }),
  product({ id: 'k2002', title: 'Electric Kettle 1.5L', price: '₹ 899', rating: '4.1 out of 5.0', category: 'Home & Kitchen ' }),
  product({ id: 'n3001', title: 'Cotton Socks 6 Pairs', price: '₹ 299', rating: '3.8 out of 5.0', category: 'Apparel' }),
  product({ id: 'n3002', title: 'Running Shoes Mesh', price: '₹ 1,299', rating: '4.0 out of 5.0', category: 'Apparel' }),
  product({ id: 'n3003', title: 'Bluetooth Speaker Portable', price: '₹ 1,799', rating: '4.2 out of 5.0', category: 'Speakers' }),
  product({ id: 'w4001', title: 'Wireless Earbuds Bass Buds', price: '₹ 1,999', rating: '4.0 out of 5.0', category: 'Electronics' }),
  product({ id: 'w4002', title: 'Wireless Keyboard and Mouse Combo', price: '₹ 1,499', rating: '4.1 out of 5.0', category: 'Computers & Accessories' }),
  product({ id: 'w4003', title: 'Wireless Charger Pad 15W', price: '₹ 1,299', rating: '4.4 out of 5.0', category: 'Electronics' }),
  product({ id: 'w4004', title: 'Wireless Security Camera HD', price: '₹ 2,999', rating: '4.6 out of 5.0', category: 'Electronics' }),
  product({ id: 'e5001', title: 'USB-C Fast Charger 30W', price: '₹ 799', rating: '4.3 out of 5.0', category: 'Electronics' }),
];

describe('createAgentTools', () => {
  test('searchProducts matches title keywords and caps at 6', async () => {
    const tools = createAgentTools(fakeDb(catalog) as any);
    const results = await tools.searchProducts({ query: 'headphones' });

    expect(results.length).toBe(3);
    expect(results.every((p) => p.title.toLowerCase().includes('headphones'))).toBe(true);
    expect(results.length).toBeLessThanOrEqual(6);
  });

  test('searchProducts filters by category (case/space-insensitive) and budget', async () => {
    const tools = createAgentTools(fakeDb(catalog) as any);

    const byCategory = await tools.searchProducts({ category: 'electronics' });
    // 7 electronics exist; the search caps at 6, dropping the lowest rated
    expect(byCategory.map((p) => p.id).sort()).toEqual(['e5001', 'h1001', 'h1002', 'h1003', 'w4003', 'w4004']);

    // the budget is a hard filter: only in-budget items come back
    const byBudget = await tools.searchProducts({ category: 'electronics', maxBudget: 2500 });
    expect(byBudget.map((p) => p.id).sort()).toEqual(['e5001', 'h1001', 'h1002', 'w4001', 'w4003']);
  });

  test('searchProducts ranks by rating within results', async () => {
    const tools = createAgentTools(fakeDb(catalog) as any);
    const results = await tools.searchProducts({ query: 'headphones' });
    expect(results.map((p) => p.rating)).toEqual(['4.9 out of 5.0', '4.7 out of 5.0', '4.5 out of 5.0']);
  });

  test('searchProducts falls back to query-only when the given category matches nothing', async () => {
    const tools = createAgentTools(fakeDb(catalog) as any);
    // A router that invents a category ("headphones" is a keyword, not a
    // category) must not wipe out otherwise-matching products.
    const results = await tools.searchProducts({ query: 'headphones', category: 'headphones' });
    expect(results.length).toBe(3);
  });

  test('searchProducts returns empty array when nothing matches', async () => {
    const tools = createAgentTools(fakeDb(catalog) as any);
    expect(await tools.searchProducts({ query: 'zzzznomatch' })).toEqual([]);
  });

  test('singular and plural query words match the same products', async () => {
    const tools = createAgentTools(fakeDb(catalog) as any);
    const plural = await tools.searchProducts({ query: 'headphones' });
    const singular = await tools.searchProducts({ query: 'headphone' });
    expect(plural.map((p) => p.id)).toEqual(singular.map((p) => p.id));
    expect(plural.length).toBeGreaterThan(0);
  });

  test('a budget that matches nothing relaxes the price filter instead of returning empty', async () => {
    const tools = createAgentTools(fakeDb(catalog) as any);
    // every headphones product costs more than 2000, but the visitor asked for
    // 4 results if any exist, the price cap relaxes before giving up
    const results = await tools.searchProducts({ query: 'headphones', maxBudget: 100 });
    expect(results.length).toBeGreaterThanOrEqual(3);
    expect(results.every((p) => p.title.toLowerCase().includes('headphone'))).toBe(true);
  });

  test('a stated budget is respected when any in-budget match exists', async () => {
    const tools = createAgentTools(fakeDb(catalog) as any);
    // 3 in-budget keyword matches and no category to fill from: the honest
    // answer is those 3, never an over-budget pad
    const results = await tools.searchProducts({ query: 'wireless', maxBudget: 2000 });
    expect(results.map((p) => p.id).sort()).toEqual(['w4001', 'w4002', 'w4003']);
  });

  test('budget stated in the query ("under 2000") is respected even without maxBudget arg', async () => {
    const tools = createAgentTools(fakeDb(catalog) as any);
    // headphones under 2000: only h1002 (₹1,499) is in-budget; h1001 is ₹2,499
    const results = await tools.searchProducts({ query: 'headphones under 2000' });
    expect(results.map((p) => p.id)).toEqual(['h1002']);
  });

  test('budget stated as "under 1500" is parsed and applied', async () => {
    const tools = createAgentTools(fakeDb(catalog) as any);
    // charger under 1500: w4003 (₹1,299) and e5001 (₹799) are under; both are chargers
    const results = await tools.searchProducts({ query: 'charger under 1500' });
    expect(results.map((p) => p.id).sort()).toEqual(['e5001', 'w4003']);
  });

  test('no budget stated returns all keyword matches unfiltered by price', async () => {
    const tools = createAgentTools(fakeDb(catalog) as any);
    const results = await tools.searchProducts({ query: 'headphones' });
    expect(results.length).toBe(3);
  });

  test('thin keyword results fill toward 4 from the same category within budget', async () => {
    const tools = createAgentTools(fakeDb(catalog) as any);
    // only 1 in-budget 'headphones' match; the rest come from in-budget
    // Electronics, still nothing over the stated budget
    const results = await tools.searchProducts({ query: 'headphones', category: 'electronics', maxBudget: 2000 });
    expect(results.length).toBe(4);
    expect(results.map((p) => p.id)).toContain('h1002');
    expect(results.every((p) => p.category === 'Electronics')).toBe(true);
  });

  test('getProductDetails returns public shape for an existing id', async () => {
    const tools = createAgentTools(fakeDb(catalog) as any);
    const p = await tools.getProductDetails('h1001');
    expect(p?.id).toBe('h1001');
    expect(p?.affiliateUrl).toBe('https://a.in/dp/H1?tag=sbd');
  });

  test('getProductDetails resolves null for a missing id', async () => {
    const tools = createAgentTools(fakeDb(catalog) as any);
    expect(await tools.getProductDetails('does-not-exist')).toBeNull();
  });

  test('compareProducts returns public products in requested order, deduped', async () => {
    const tools = createAgentTools(fakeDb(catalog) as any);
    const results = await tools.compareProducts(['h1003', 'h1002', 'h1003', 'missing']);

    expect(results.map((p) => p.id)).toEqual(['h1003', 'h1002']);
    expect(results.every((p) => !('price' in p))).toBe(true);
  });

  test('no tool output ever contains prices', async () => {
    const tools = createAgentTools(fakeDb(catalog) as any);
    const search = await tools.searchProducts({ query: 'headphones' });
    const detail = await tools.getProductDetails('h1001');
    const compare = await tools.compareProducts(['h1001', 'h1002']);
    for (const p of [...search, detail ?? [], ...compare]) {
      expect(p).not.toHaveProperty('price');
      expect(p).not.toHaveProperty('originalPrice');
    }
  });
});