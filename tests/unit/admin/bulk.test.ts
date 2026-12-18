import { describe, expect, test } from 'vitest';
import type { Product } from '../../../src/lib/db';
import { parseBulkCsv, buildBulkDiff, applyBulkOps, type BulkOp } from '../../../src/lib/admin/bulk';

function product(id: string, over: Partial<Product> = {}): Product {
  return {
    id, title: `Product ${id}`, price: '₹ 1,000', originalPrice: '', imageUrl: '',
    imageUrl2: '', imageUrl3: '', amazonUrl: '', affiliateUrl: '', description: '',
    rating: '4.0', category: 'Electronics', coupon: '', review: '',
    createdAt: '2026-12-01T00:00:00.000Z', ...over,
  };
}

const csv = [
  'op,id,title,price,category',
  'update,h1001,Updated Headphones,"₹ 1,299",Headphones',
  'create,h1002,New Earbuds,₹ 899,Headphones',
  'delete,h1003,,,',
].join('\n');

describe('admin bulk actions', () => {
  test('parses CSV into typed operations', () => {
    const { ops, errors } = parseBulkCsv(csv);
    expect(errors).toEqual([]);
    expect(ops.map((op) => op.op)).toEqual(['update', 'create', 'delete']);
    expect(ops[0].fields.title).toBe('Updated Headphones');
    expect(ops[1].id).toBe('h1002');
  });

  test('reports malformed rows instead of guessing', () => {
    const { ops, errors } = parseBulkCsv('op,id\nbogus,x1\nupdate,\n');
    expect(ops).toEqual([]);
    expect(errors.length).toBe(2);
  });

  test('preview shows before and after without writing', () => {
    const { ops } = parseBulkCsv(csv);
    const diff = buildBulkDiff([product('h1001'), product('h1003')], ops);
    expect(diff[0].before?.title).toBe('Product h1001');
    expect(diff[0].after?.title).toBe('Updated Headphones');
    expect(diff[1].warning).toBeUndefined();
    expect(diff[2].before?.id).toBe('h1003');
  });

  test('apply creates, updates and deletes exactly once', async () => {
    const { ops } = parseBulkCsv(csv) as { ops: BulkOp[] };
    const stores = new Map<string, Product>([
      ['h1001', product('h1001')],
      ['h1003', product('h1003')],
    ]);
    const calls: string[] = [];
    const applied = await applyBulkOps({}, ops, {
      create: async (_db, p) => { calls.push(`create:${p.id}`); stores.set(p.id, p); },
      update: async (_db, id, fields) => { calls.push(`update:${id}`); stores.set(id, { ...stores.get(id)!, ...fields }); },
      remove: async (_db, id) => { calls.push(`delete:${id}`); stores.delete(id); },
    }, [...stores.values()]);
    expect(applied).toBe(3);
    expect(calls).toEqual(['update:h1001', 'create:h1002', 'delete:h1003']);
    expect(stores.get('h1001')?.title).toBe('Updated Headphones');
    expect(stores.has('h1003')).toBe(false);
  });
});
