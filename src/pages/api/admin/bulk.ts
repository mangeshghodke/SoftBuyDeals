import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { validateSession, validateCsrfToken } from '../../../lib/session';
import { getProducts, createProduct, updateProduct, deleteProduct } from '../../../lib/data';
import { notifyProduct } from '../../../lib/telegram';
import { postThread } from '../../../lib/threads';
import { hashEmbed, upsertProductDocument, deleteProductDocument } from '../../../lib/agent/rag';
import { parseBulkCsv, buildBulkDiff, applyBulkOps } from '../../../lib/admin/bulk';

function json(payload: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * POST /api/admin/bulk/
 * First call previews (confirm:false), second call applies (confirm:true).
 * Both calls require the admin session and a valid CSRF token.
 */
export const POST: APIRoute = async ({ request, cookies }) => {
  const secret = env.SESSION_SECRET as string;
  const sessionToken = cookies.get('session')?.value;
  if (!sessionToken || !validateSession(sessionToken, secret)) {
    return json({ error: 'Unauthorized' }, 401);
  }

  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid JSON body' }, 400);
  }
  const csrf = String(body?._csrf ?? '');
  if (!csrf || !validateCsrfToken(csrf, sessionToken, secret)) {
    return json({ error: 'Invalid CSRF token' }, 403);
  }

  const csv = String(body?.csv ?? '');
  const { ops, errors } = parseBulkCsv(csv);
  if (errors.length > 0) return json({ errors }, 400);
  if (ops.length === 0) return json({ error: 'No operations found' }, 400);

  const db = env.DB;
  const products = await getProducts(db);
  const preview = buildBulkDiff(products, ops);
  if (body?.confirm !== true) {
    return json({ preview, applied: 0 });
  }

  const created = ops.filter((op) => op.op === 'create').map((op) => op.id || '');
  const applied = await applyBulkOps(db, ops, {
    create: createProduct,
    update: updateProduct,
    remove: deleteProduct,
    reindex: (database, product) => upsertProductDocument(database, product, hashEmbed),
    unindex: (database, id) => deleteProductDocument(database, id),
  }, products);

  for (const id of created) {
    const product = await getProducts(db).then((list) => list.find((item) => item.id === id));
    if (!product) continue;
    try { await notifyProduct(product); } catch (error) { console.error('bulk telegram notify failed', error); }
    try { await postThread(product); } catch (error) { console.error('bulk threads post failed', error); }
  }

  return json({ preview, applied });
};
