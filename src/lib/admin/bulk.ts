import type { Product } from '../db';
import { generateShortId } from '../db';

/** Deterministic preview and apply for admin bulk catalog changes. No writes in preview. */

export type BulkOpKind = 'create' | 'update' | 'delete';

export interface BulkOp {
  op: BulkOpKind;
  id?: string;
  fields: Partial<Product>;
}

export interface BulkDiffItem {
  op: BulkOpKind;
  id: string;
  before?: Partial<Product>;
  after?: Partial<Product>;
  warning?: string;
}

export type BulkResult = { ops: BulkOp[]; errors: string[] };

const EDITABLE = [
  'title', 'price', 'originalPrice', 'imageUrl', 'imageUrl2', 'imageUrl3',
  'amazonUrl', 'affiliateUrl', 'description', 'rating', 'category', 'coupon', 'review',
] as const;

/** Minimal CSV reader that respects quoted commas and escaped double quotes. */
function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (char === '"') {
      if (quoted && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        quoted = !quoted;
      }
    } else if (char === ',' && !quoted) {
      out.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  out.push(current.trim());
  return out;
}

/** CSV header: op,id,title,price,..., with one row per change. */
export function parseBulkCsv(text: string): BulkResult {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 2) return { ops: [], errors: ['CSV needs a header and at least one row'] };
  const header = parseCsvLine(lines[0]).map((value) => value.toLowerCase());
  if (!header.includes('op')) return { ops: [], errors: ['CSV header must include "op"'] };
  const ops: BulkOp[] = [];
  const errors: string[] = [];
  for (let i = 1; i < lines.length; i += 1) {
    const cells = parseCsvLine(lines[i]);
    if (cells.length !== header.length) {
      errors.push(`Row ${i + 1}: expected ${header.length} columns, got ${cells.length}`);
      continue;
    }
    const row: Record<string, string> = {};
    header.forEach((key, index) => { row[key] = cells[index]; });
    const kind = String(row.op || '').toLowerCase() as BulkOpKind;
    if (!['create', 'update', 'delete'].includes(kind)) {
      errors.push(`Row ${i + 1}: unknown op "${row.op}"`);
      continue;
    }
    if (kind !== 'create' && !row.id) {
      errors.push(`Row ${i + 1}: ${kind} requires an id`);
      continue;
    }
    const fields: Partial<Product> = {};
    for (const key of EDITABLE) {
      const value = row[key];
      if (value !== undefined && value !== '') (fields as any)[key] = value;
    }
    if (kind === 'create' && !fields.title) {
      errors.push(`Row ${i + 1}: create requires a title`);
      continue;
    }
    ops.push({ op: kind, id: row.id || generateShortId(), fields });
  }
  return { ops, errors };
}

/** Shows exactly what would change, without touching the database. */
export function buildBulkDiff(products: Product[], ops: BulkOp[]): BulkDiffItem[] {
  const byId = new Map(products.map((product) => [product.id, product]));
  return ops.map((item) => {
    const id = item.id || '';
    const current = byId.get(id);
    if (item.op === 'create') {
      return { op: item.op, id, after: item.fields, warning: current ? 'id already exists, will overwrite' : undefined };
    }
    if (item.op === 'delete') {
      return current
        ? { op: item.op, id, before: current }
        : { op: item.op, id, warning: 'not found, nothing to delete' };
    }
    if (!current) return { op: item.op, id, after: item.fields, warning: 'not found, nothing to update' };
    const before: Partial<Product> = {};
    for (const key of Object.keys(item.fields) as (keyof Product)[]) {
      (before as any)[key] = current[key];
    }
    return { op: item.op, id, before, after: item.fields };
  });
}

/** Applies a previewed diff. Caller owns notifications and CSRF/auth checks. */
export async function applyBulkOps(
  db: any,
  ops: BulkOp[],
  write: {
    create(db: any, product: Product): Promise<void>;
    update(db: any, id: string, fields: Partial<Product>): Promise<void>;
    remove(db: any, id: string): Promise<void>;
    reindex?(db: any, product: Product): Promise<void>;
    unindex?(db: any, id: string): Promise<void>;
  },
  products: Product[],
): Promise<number> {
  const byId = new Map(products.map((product) => [product.id, product]));
  let applied = 0;
  for (const item of ops) {
    if (item.op === 'create') {
      const base = byId.get(item.id || '');
      const next: Product = {
        id: item.id || generateShortId(),
        title: '', price: '', originalPrice: '', imageUrl: '', imageUrl2: '', imageUrl3: '',
        amazonUrl: '', affiliateUrl: '', description: '', rating: '', category: 'Uncategorized',
        coupon: '', review: '', createdAt: new Date().toISOString(),
        ...(base || {}),
        ...item.fields,
      } as Product;
      await write.create(db, next);
      if (write.reindex) await write.reindex(db, next);
      byId.set(next.id, next);
      applied += 1;
    } else if (item.op === 'update') {
      if (!byId.has(item.id || '')) continue;
      await write.update(db, item.id || '', item.fields);
      const updated = { ...byId.get(item.id || '')!, ...item.fields } as Product;
      byId.set(updated.id, updated);
      if (write.reindex) await write.reindex(db, updated);
      applied += 1;
    } else if (item.op === 'delete') {
      if (!byId.has(item.id || '')) continue;
      await write.remove(db, item.id || '');
      if (write.unindex) await write.unindex(db, item.id || '');
      byId.delete(item.id || '');
      applied += 1;
    }
  }
  return applied;
}
