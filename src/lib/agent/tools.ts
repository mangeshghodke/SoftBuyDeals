import { getProductById, getProducts } from '../db';
import { getPublicProduct, type PublicProduct } from './public';

/**
 * Minimal D1 surface createAgentTools actually uses. Real D1 satisfies it;
 * tests pass a small in-memory fake.
 */
export type D1Like = {
  prepare(sql: string): {
    bind(...args: unknown[]): {
      first(): Promise<any>;
      all(): Promise<{ results: any[] }>;
      run(): Promise<any>;
    };
  };
};

export type AgentToolImpls = {
  searchProducts(args: { query?: string; category?: string; maxBudget?: number }): Promise<PublicProduct[]>;
  getProductDetails(id: string): Promise<PublicProduct | null>;
  compareProducts(ids: string[]): Promise<PublicProduct[]>;
};

const MAX_SEARCH_RESULTS = 6;
const MAX_COMPARE_RESULTS = 4;

/** Parses a price string like '₹ 29,990' into a number; 0 when unparseable. */
function parsePrice(s: string): number {
  return parseFloat(s.replace(/[₹,\s]/g, '')) || 0;
}

function norm(s: string): string {
  return s.trim().toLowerCase();
}

function ratingValue(rating: string): number {
  const m = rating.match(/([\d.]+)/);
  return m ? parseFloat(m[1]) : 0;
}

function titleMatches(title: string, query: string): boolean {
  const t = norm(title);
  const tokens = norm(query).split(/\s+/).filter(Boolean);
  return tokens.some((token) => t.includes(token));
}

/**
 * Tools the agent graph calls. Prices may drive ranking/filtering here but
 * never leave these functions — every result passes through getPublicProduct.
 */
export function createAgentTools(db: D1Like): AgentToolImpls {
  return {
    async searchProducts({ query, category, maxBudget }): Promise<PublicProduct[]> {
      const all = await getProducts(db);

      const matches = (opts: { withCategory: boolean }) =>
        all
          .filter((p) => {
            if (query && !titleMatches(p.title, query)) return false;
            if (opts.withCategory && category && norm(p.category) !== norm(category)) return false;
            if (maxBudget != null && parsePrice(p.price) > maxBudget) return false;
            return true;
          })
          .sort((a, b) => ratingValue(b.rating) - ratingValue(a.rating) || parsePrice(a.price) - parsePrice(b.price))
          .slice(0, MAX_SEARCH_RESULTS)
          .map(getPublicProduct);

      // A router may invent a category that doesn't exist (keywords often look
      // like categories). An over-strict filter returning nothing is worse than
      // a slightly broader result set, so retry without the category.
      const strict = matches({ withCategory: true });
      if (strict.length > 0 || !category) return strict;
      return matches({ withCategory: false });
    },

    async getProductDetails(id: string): Promise<PublicProduct | null> {
      const p = await getProductById(db, id);
      return p ? getPublicProduct(p) : null;
    },

    async compareProducts(ids: string[]): Promise<PublicProduct[]> {
      const seen = new Set<string>();
      const out: PublicProduct[] = [];
      for (const id of ids) {
        if (seen.has(id) || out.length >= MAX_COMPARE_RESULTS) continue;
        seen.add(id);
        const p = await getProductById(db, id);
        if (p) out.push(getPublicProduct(p));
      }
      return out;
    },
  };
}