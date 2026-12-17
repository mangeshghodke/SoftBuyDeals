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

/** Crude singular form so "headphone" matches "Headphones" and back. */
function stem(word: string): string {
  return word.length > 3 && word.endsWith('s') ? word.slice(0, -1) : word;
}

function titleTokens(title: string): string[] {
  return norm(title)
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map(stem);
}

/** Any query word (stemmed) matching any title word (stemmed). */
function titleMatches(title: string, query: string): boolean {
  const titleWords = new Set(titleTokens(title));
  const queryWords = norm(query).split(/\s+/).filter(Boolean).map(stem);
  return queryWords.some((w) => titleWords.has(w));
}

/**
 * Tools the agent graph calls. Prices may drive ranking/filtering here but
 * never leave these functions, every result passes through getPublicProduct.
 */
export function createAgentTools(db: D1Like): AgentToolImpls {
  return {
    async searchProducts({ query, category, maxBudget }): Promise<PublicProduct[]> {
      const all = await getProducts(db);

      // Ranking: rating first, then cheaper (better deals first when equal).
      const rank = (list: typeof all) =>
        [...list]
          .sort((a, b) => ratingValue(b.rating) - ratingValue(a.rating) || parsePrice(a.price) - parsePrice(b.price))
          .slice(0, MAX_SEARCH_RESULTS)
          .map(getPublicProduct);

      const matches = (p: any, opts: { withBudget?: boolean; withCategory?: boolean }) => {
        if (query && !titleMatches(p.title, query)) return false;
        if (opts.withBudget && maxBudget != null && parsePrice(p.price) > maxBudget) return false;
        if (opts.withCategory && category && norm(p.category) !== norm(category)) return false;
        return true;
      };

      // A stated budget is a HARD filter (we never show over-budget products,
      // and prices are never displayed, so over-budget items would be
      // meaningless to the visitor). Relax only when strict finds nothing:
      // drop the budget, then the category. The keyword is never dropped.
      for (const opts of [
        { withBudget: true, withCategory: true },
        { withBudget: false, withCategory: true },
        { withBudget: false, withCategory: false },
      ]) {
        const results = rank(all.filter((p) => matches(p, opts)));
        if (results.length > 0) return results;
      }
      return [];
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