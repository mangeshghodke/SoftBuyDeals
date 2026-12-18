import { getProducts, type Product } from '../db';
import { CATEGORY_GUIDES, GENERAL_BUYING_TIPS, getGuideSlug } from '../categories';
import { scrubPrices } from './sanitize';

/**
 * Small, dependency-free retrieval layer over buying guides and the product
 * catalog. Vectors live in D1 as JSON, which keeps the whole stack inside the
 * existing Cloudflare Worker. A Workers AI binding is used when available;
 * a deterministic hash embedder keeps tests and local runs free and offline.
 */

export type Embedder = (text: string) => Promise<number[]>;
export type RagSourceType = 'guide' | 'product';

export interface RagDocument {
  id: string;
  sourceType: RagSourceType;
  sourceId: string;
  title: string;
  content: string;
  url: string;
  embedding: number[];
}

/** Public projection: never carries prices or raw Amazon URLs. */
export interface PublicDoc {
  id: string;
  sourceType: RagSourceType;
  sourceId: string;
  title: string;
  content: string;
  url: string;
  score: number;
}

const EMBED_DIM = 64;

/** Fallback embedder: token hashing into a fixed vector. Good enough for a small catalog. */
export function hashEmbed(text: string): number[] {
  const vec = new Array<number>(EMBED_DIM).fill(0);
  const tokens = text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  for (const token of tokens) {
    let hash = 2166136261;
    for (let i = 0; i < token.length; i += 1) {
      hash = Math.imul(hash ^ token.charCodeAt(i), 16777619);
    }
    vec[(hash >>> 0) % EMBED_DIM] += 1;
  }
  const norm = Math.sqrt(vec.reduce((sum, value) => sum + value * value, 0));
  return norm === 0 ? vec : vec.map((value) => value / norm);
}

/** Real embeddings from the Cloudflare Workers AI binding already in wrangler.toml. */
export function createWorkersAIEmbedder(
  ai: { run(model: string, input: Record<string, unknown>): Promise<unknown> },
  model = '@cf/baai/bge-base-en-v1.5',
): Embedder {
  return async (text: string) => {
    const result: any = await ai.run(model, { text: [text] });
    const vector = result?.data?.[0] ?? result?.result?.[0] ?? result?.[0];
    if (!Array.isArray(vector) || vector.length === 0) {
      throw new Error('Workers AI returned no embedding');
    }
    return vector.map((value: unknown) => Number(value));
  };
}

/** Fraction of query words found in a document, used to stabilise short queries. */
function lexicalOverlap(query: string, text: string): number {
  const queryWords = [...new Set(query.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean))];
  if (queryWords.length === 0) return 0;
  const textWords = new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  const hits = queryWords.filter((word) => textWords.has(word)).length;
  return hits / queryWords.length;
}

function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

async function ensureRagTable(db: any): Promise<void> {
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS rag_documents (
      id TEXT PRIMARY KEY,
      source_type TEXT NOT NULL,
      source_id TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      url TEXT NOT NULL,
      embedding_json TEXT NOT NULL
    )
  `).run();
}

/** One document per buying guide, plus the generic tips page. */
export function buildGuideDocuments(): RagDocument[] {
  const docs: RagDocument[] = [];
  for (const [category, guide] of Object.entries(CATEGORY_GUIDES)) {
    const slug = getGuideSlug(category);
    const content = [
      guide.description,
      guide.guideIntro,
      ...guide.tips,
      guide.budgetAdvice,
    ].join('\n');
    docs.push({
      id: `guide:${slug}`,
      sourceType: 'guide',
      sourceId: slug,
      title: guide.guideTitle,
      content,
      url: `/guides/${slug}/`,
      embedding: [],
    });
  }
  docs.push({
    id: 'guide:general',
    sourceType: 'guide',
    sourceId: 'general',
    title: 'General Buying Tips',
    content: GENERAL_BUYING_TIPS.join('\n'),
    url: '/guides/',
    embedding: [],
  });
  return docs;
}

export function buildProductDocument(product: Product): RagDocument {
  return {
    id: `product:${product.id}`,
    sourceType: 'product',
    sourceId: product.id,
    title: product.title,
    content: [product.category, product.description, product.review].filter(Boolean).join('\n'),
    url: `/products/${product.id}/`,
    embedding: [],
  };
}

async function upsertDocument(db: any, doc: RagDocument, embed: Embedder): Promise<void> {
  const embedding = doc.embedding.length > 0 ? doc.embedding : await embed(`${doc.title}\n${doc.content}`);
  await db.prepare(`
    INSERT OR REPLACE INTO rag_documents
      (id, source_type, source_id, title, content, url, embedding_json)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).bind(
    doc.id,
    doc.sourceType,
    doc.sourceId,
    doc.title,
    doc.content,
    doc.url,
    JSON.stringify(embedding),
  ).run();
}

/** Seeds guide docs once. Product docs are added on write via upsertProductDocument. */
export async function seedRagDocuments(db: any, embed: Embedder = hashEmbed): Promise<void> {
  await ensureRagTable(db);
  const row = await db.prepare('SELECT COUNT(*) AS n FROM rag_documents').first();
  if (Number((row as any)?.n ?? 0) > 0) return;
  for (const doc of buildGuideDocuments()) await upsertDocument(db, doc, embed);
  for (const product of await getProducts(db)) await upsertDocument(db, buildProductDocument(product), embed);
}

export async function upsertProductDocument(db: any, product: Product, embed: Embedder = hashEmbed): Promise<void> {
  await ensureRagTable(db);
  await upsertDocument(db, buildProductDocument(product), embed);
}

export async function deleteProductDocument(db: any, id: string): Promise<void> {
  await ensureRagTable(db);
  await db.prepare('DELETE FROM rag_documents WHERE id = ?').bind(`product:${id}`).run();
}

/** Top-k semantic matches, with all price text scrubbed before it can reach the UI. */
export async function searchDocuments(
  db: any,
  query: string,
  k = 4,
  embed: Embedder = hashEmbed,
): Promise<PublicDoc[]> {
  await seedRagDocuments(db, embed);
  const queryVector = await embed(query);
  const { results } = await db.prepare(
    'SELECT id, source_type, source_id, title, content, url, embedding_json FROM rag_documents',
  ).all();
  const rows: any[] = results || [];
  const scored = rows
    .map((row) => {
      let vector: number[] = [];
      try {
        vector = JSON.parse(String(row.embedding_json || '[]'));
      } catch {
        vector = [];
      }
      const title = String(row.title);
      const content = scrubPrices(String(row.content || ''));
      return {
        id: String(row.id),
        sourceType: String(row.source_type) as RagSourceType,
        sourceId: String(row.source_id),
        title,
        content,
        url: String(row.url),
        score: cosine(queryVector, vector) + lexicalOverlap(query, `${title} ${content}`),
      };
    })
    .filter((doc) => doc.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, k));
  return scored;
}
