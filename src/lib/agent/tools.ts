import { getProductById, getProducts } from '../db';
import { getPublicProduct, type PublicProduct } from './public';
import { hashEmbed, searchDocuments as ragSearch, type Embedder, type PublicDoc } from './rag';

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

export type AgentToolsOptions = {
  /** Vector embedder. Defaults to the offline hash embedder for tests. */
  embed?: Embedder;
  /** When true, hybrid search also considers semantically retrieved product docs. */
  enableSemantic?: boolean;
};

export type AgentToolImpls = {
  searchProducts(args: { query?: string; category?: string; maxBudget?: number; originalMessage?: string }): Promise<PublicProduct[]>;
  searchDocuments(args: { query?: string; k?: number }): Promise<PublicDoc[]>;
  hybridSearch(args: { query?: string; category?: string; maxBudget?: number; originalMessage?: string; k?: number }): Promise<PublicProduct[]>;
  getProductDetails(id: string): Promise<PublicProduct | null>;
  compareProducts(ids: string[]): Promise<PublicProduct[]>;
};

const MAX_SEARCH_RESULTS = 6;
/** Shoppers expect at least this many picks when the catalog has them. */
const MIN_RESULTS = 4;
const MAX_COMPARE_RESULTS = 4;

/** Parses a price string like '₹ 29,990' into a number; 0 when unparseable. */
function parsePrice(s: string): number {
  return parseFloat(s.replace(/[₹,\s]/g, '')) || 0;
}

/** Extracts a stated budget (₹) from a free-text query: "under 2000", "below 1500 rupees", "< 3000". Returns null when none is stated. */
function extractBudgetFromQuery(query: string): number | null {
  const q = norm(query);
  const patterns = [
    /(?:under|below|less than|under ₹?|max|maximum|budget|≤|<)\s*₹?\s*([\d,]+)/i,
    /₹?\s*([\d,]+)\s*(?:or less|and below|max|maximum|budget|≤|<)/i,
  ];
  for (const pat of patterns) {
    const m = q.match(pat);
    if (m) {
      const n = parseFloat(m[1].replace(/,/g, ''));
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  return null;
}

function norm(s: string): string {
  return s.trim().toLowerCase();
}

function ratingValue(rating: string): number {
  const m = rating.match(/([\d.]+)/);
  return m ? parseFloat(m[1]) : 0;
}

function keywordScore(title: string, query?: string): number {
  if (!query) return 0;
  const titleWords = new Set(titleTokens(title));
  return norm(query).split(/\s+/).filter(Boolean).map(stem).filter((word) => titleWords.has(word)).length;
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
  return keywordScore(title, query) > 0;
}

/** Deterministic rerank: rating first, then keyword relevance, then stable id. */
function rerankProducts(list: PublicProduct[], query?: string): PublicProduct[] {
  return [...list].sort(
    (a, b) =>
      ratingValue(b.rating) - ratingValue(a.rating) ||
      keywordScore(b.title, query) - keywordScore(a.title, query) ||
      a.id.localeCompare(b.id),
  );
}

/**
 * Tools the agent graph calls. Prices may drive ranking/filtering here but
 * never leave these functions, every result passes through getPublicProduct.
 */
export function createAgentTools(db: D1Like, options: AgentToolsOptions = {}): AgentToolImpls {
  const embed = options.embed ?? hashEmbed;
  const enableSemantic = options.enableSemantic === true;

  async function searchProducts({ query, category, maxBudget, originalMessage }: {
    query?: string; category?: string; maxBudget?: number; originalMessage?: string;
  }): Promise<PublicProduct[]> {
    const all = await getProducts(db);

    // Budget can come from the router (maxBudget arg), be parsed from the
    // keyword query, or - as the last resort - from the original visitor
    // message (the router may strip "under 2000" out of the keywords).
    const budget =
      maxBudget != null
        ? maxBudget
        : extractBudgetFromQuery(query ?? '') ?? extractBudgetFromQuery(originalMessage ?? '');

    // If the router named a category that matches nothing in the catalog
    // (e.g. it mistook a keyword like "headphones" for a category), ignore
    // it rather than filtering out every product. The keyword is never
    // dropped, but a bogus category must not wipe out the results.
    const knownCategory =
      category && all.some((p) => norm(p.category) === norm(category)) ? category : undefined;

    // Ranking: rating first, then cheaper (better deals first when equal).
    const rank = (list: typeof all) =>
      rerankProducts(
        [...list]
          .sort((a, b) => ratingValue(b.rating) - ratingValue(a.rating) || parsePrice(a.price) - parsePrice(b.price))
          .map(getPublicProduct),
        query,
      );

    const matches = (p: any, opts: { withKeyword?: boolean; withBudget?: boolean; withCategory?: boolean }) => {
      if (opts.withKeyword !== false && query && !titleMatches(p.title, query)) return false;
      if (opts.withBudget && budget != null && parsePrice(p.price) > budget) return false;
      if (opts.withCategory && knownCategory && norm(p.category) !== norm(knownCategory)) return false;
      return true;
    };

    // A stated budget is a HARD filter (prices are never shown to visitors,
    // so an over-budget pick would be meaningless). Shoppers still expect a
    // handful of results, so when the keyword+budget bucket is thin we fill
    // the remaining slots from the same category, still within budget.
    const strict = rank(
      all.filter((p) => matches(p, { withKeyword: true, withBudget: true, withCategory: !!knownCategory })),
    );
    if (strict.length >= MIN_RESULTS) return strict.slice(0, MAX_SEARCH_RESULTS);

    // Fill only when a known category exists: without one, "similar items"
    // has no theme and we would pad the page with unrelated products.
    if (knownCategory) {
      const strictIds = new Set(strict.map((p) => p.id));
      const fillers = rank(
        all.filter(
          (p) =>
            !strictIds.has(p.id) &&
            (budget == null || parsePrice(p.price) <= budget) &&
            norm(p.category) === norm(knownCategory),
        ),
      );
      const filled = [...strict, ...fillers].slice(0, MAX_SEARCH_RESULTS);
      if (filled.length >= MIN_RESULTS) return filled;
    }

    // Relaxation only when strict is otherwise EMPTY: drop the budget, then
    // the category. The keyword is never dropped.
    if (strict.length > 0) return strict;
    for (const opts of [
      { withKeyword: true, withBudget: false, withCategory: !!knownCategory },
      { withKeyword: true, withBudget: false, withCategory: false },
    ]) {
      const relaxed = rank(all.filter((p) => matches(p, opts)));
      if (relaxed.length > 0) return relaxed.slice(0, MAX_SEARCH_RESULTS);
    }
    return strict;
  }

  async function searchDocumentsTool({ query, k }: { query?: string; k?: number }): Promise<PublicDoc[]> {
    if (!query) return [];
    return ragSearch(db, query, Math.min(8, Math.max(1, k ?? 4)), embed);
  }

  /**
   * Keyword and semantic retrieval merged under one hard budget gate.
   * Semantic product docs are opt-in so the existing keyword contract stays
   * stable in unit tests; the Worker enables it.
   */
  async function hybridSearch({ query, category, maxBudget, originalMessage, k }: {
    query?: string; category?: string; maxBudget?: number; originalMessage?: string; k?: number;
  }): Promise<PublicProduct[]> {
    const limit = Math.min(MAX_SEARCH_RESULTS, Math.max(1, k ?? MAX_SEARCH_RESULTS));
    const keyword = await searchProducts({ query, category, maxBudget, originalMessage });
    if (!enableSemantic || !query) return rerankProducts(keyword, query).slice(0, limit);

    const budget =
      maxBudget != null
        ? maxBudget
        : extractBudgetFromQuery(query) ?? extractBudgetFromQuery(originalMessage ?? '');
    const docs = await searchDocumentsTool({ query, k: 8 });
    const seen = new Set(keyword.map((p) => p.id));
    const extra: PublicProduct[] = [];
    for (const doc of docs) {
      if (doc.sourceType !== 'product') continue;
      const raw = await getProductById(db, doc.sourceId);
      if (!raw || seen.has(raw.id)) continue;
      if (budget != null && parsePrice(raw.price) > budget) continue;
      if (category && norm(raw.category) !== norm(category)) continue;
      seen.add(raw.id);
      extra.push(getPublicProduct(raw));
    }
    return rerankProducts([...keyword, ...extra], query).slice(0, limit);
  }

  return {
    searchProducts,
    searchDocuments: searchDocumentsTool,
    hybridSearch,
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
