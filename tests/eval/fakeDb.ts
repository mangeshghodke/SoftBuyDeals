import type { Product } from '../../src/lib/db';
import type { D1Like } from '../../src/lib/agent/tools';

/** In-memory D1 stand-in with a rag_documents table, used by eval only. */
export function createEvalDb(products: Product[]): { db: D1Like; products: Map<string, Product> } {
  const productRows = new Map(products.map((p) => [p.id, p]));
  let ragRows: any[] = [];

  const stmt = (sql: string, bound: unknown[] = []) => ({
    bind(...args: unknown[]) {
      return stmt(sql, args);
    },
    async first() {
      if (sql.includes('COUNT(*) AS n FROM rag_documents')) return { n: ragRows.length };
      if (sql.includes('FROM products WHERE id = ?')) return productRows.get(bound[0] as string) ?? null;
      if (sql.includes('FROM settings')) return null;
      return null;
    },
    async all() {
      if (sql.includes('FROM rag_documents')) return { results: [...ragRows] };
      if (sql.includes('ORDER BY createdAt DESC')) return { results: [...productRows.values()] };
      return { results: [] };
    },
    async run() {
      if (/INSERT OR REPLACE INTO rag_documents/.test(sql)) {
        const [id, sourceType, sourceId, title, content, url, embeddingJson] = bound;
        const next = {
          id: String(id),
          source_type: String(sourceType),
          source_id: String(sourceId),
          title: String(title),
          content: String(content),
          url: String(url),
          embedding_json: String(embeddingJson),
        };
        ragRows = [...ragRows.filter((row) => row.id !== next.id), next];
      }
      if (/DELETE FROM rag_documents/.test(sql)) {
        ragRows = ragRows.filter((row) => row.id !== `product:${String(bound[0])}`);
      }
      return { success: true };
    },
  });

  return { db: { prepare: (sql: string) => stmt(sql) } as unknown as D1Like, products: productRows };
}
