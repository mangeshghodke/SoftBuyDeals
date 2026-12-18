import { describe, expect, test } from 'vitest';
import { HumanMessage } from '@langchain/core/messages';
import type { Product } from '../../../src/lib/db';
import { createStubModels } from '../../../src/lib/agent/stub';
import { createAgentTools, type D1Like } from '../../../src/lib/agent/tools';
import { buildSupervisorGraph } from '../../../src/lib/agent/supervisor';

function product(id: string, title: string): Product {
  return {
    id, title, price: '₹ 1,999', originalPrice: '', imageUrl: '', imageUrl2: '', imageUrl3: '',
    amazonUrl: '', affiliateUrl: `https://a.in/dp/${id}`, description: 'Good headphones',
    rating: '4.5', category: 'Headphones', coupon: '', review: '',
    createdAt: '2026-12-16T00:00:00.000Z',
  };
}

const catalog = [product('h1001', 'Wireless Headphones'), product('h1002', 'Studio Headphones')];
let ragRows: any[] = [];
const db = {
  prepare: (sql: string) => ({
    bind: (...args: unknown[]) => ({
      first: async () => (sql.includes('COUNT(*) AS n') ? { n: ragRows.length } : null),
      all: async () => ({ results: sql.includes('rag_documents') ? ragRows : [...catalog] }),
      run: async () => {
        if (/INSERT OR REPLACE INTO rag_documents/.test(sql)) {
          ragRows = [...ragRows.filter((row) => row.id !== args[0]), {
            id: String(args[0]), source_type: String(args[1]), source_id: String(args[2]),
            title: String(args[3]), content: String(args[4]), url: String(args[5]),
            embedding_json: String(args[6]),
          }];
        }
        return { success: true };
      },
    }),
    first: async () => (sql.includes('COUNT(*) AS n') ? { n: ragRows.length } : null),
    all: async () => ({ results: sql.includes('rag_documents') ? ragRows : [...catalog] }),
    run: async () => ({ success: true }),
  }),
} as unknown as D1Like;

async function run(intent: string, args: Record<string, unknown>, message: string) {
  ragRows = [];
  const tools = createAgentTools(db, { enableSemantic: true });
  const stubs = createStubModels({ intent, args, answer: 'Here you go.' });
  const graph = buildSupervisorGraph(
    { routerModel: stubs.router as any, answerModel: stubs.answer as any },
    tools,
  );
  return graph.invoke({ messages: [new HumanMessage(message)] });
}

describe('supervisor graph', () => {
  test('delegates product questions to the product agent', async () => {
    const result = await run('recommend', { query: 'headphones' }, 'show me headphones');
    expect(result.intent).toBe('recommend');
    expect(result.products.map((p: any) => p.id)).toContain('h1001');
  });

  test('delegates buying advice to the guide agent', async () => {
    const result = await run('guide', { query: 'headphones' }, 'how do I choose headphones');
    expect(result.intent).toBe('guide');
    expect(result.docs.map((d: any) => d.sourceId)).toContain('headphones');
  });

  test('smalltalk skips all tools', async () => {
    const result = await run('smalltalk', {}, 'hello');
    expect(result.products).toEqual([]);
    expect(result.docs).toEqual([]);
  });
});
