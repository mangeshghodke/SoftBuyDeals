import { describe, expect, test } from 'vitest';
import { AIMessage, BaseMessage, HumanMessage } from '@langchain/core/messages';
import { buildAgentGraph } from '../../../src/lib/agent/graph';
import { createStubModels } from '../../../src/lib/agent/stub';
import { createAgentTools, type D1Like } from '../../../src/lib/agent/tools';
import type { Product } from '../../../src/lib/db';

function product(over: Partial<Product> & { id: string; title: string }): Product {
  return {
    price: '₹ 2,499', originalPrice: '', imageUrl: 'https://img/1.jpg', imageUrl2: '', imageUrl3: '',
    amazonUrl: '', affiliateUrl: 'https://a.in/dp/' + over.id, description: '', rating: '4.5 out of 5.0',
    category: 'Electronics', coupon: '', review: '', createdAt: '2026-12-16T00:00:00.000Z', ...over,
  };
}

function fakeDb() {
  const rows = new Map<string, Product>([
    ['h1001', product({ id: 'h1001', title: 'Wireless Headphones Bass' })],
    ['h1002', product({ id: 'h1002', title: 'Studio Headphones Wired' })],
    ['k2001', product({ id: 'k2001', title: 'Air Fryer 5L', category: 'Home & Kitchen' })],
  ]);
  return {
    prepare: (_sql: string) => ({
      bind: (...args: unknown[]) => ({
        first: async () => rows.get(args[0] as string) ?? null,
        all: async () => ({ results: [...rows.values()] }),
        run: async () => ({ success: true }),
      }),
      first: async () => null,
      all: async () => ({ results: [...rows.values()] }),
      run: async () => ({ success: true }),
    }),
  };
}

const tools = createAgentTools(fakeDb() as unknown as D1Like);

async function runGraph(
  script: Parameters<typeof createStubModels>[0],
  message: string,
) {
  const stubs = createStubModels(script);
  const graph = buildAgentGraph(
    { routerModel: stubs.router as any, answerModel: stubs.answer as any },
    tools,
  );
  return { stubs, result: await graph.invoke({ messages: [new HumanMessage(message)] }) };
}

describe('buildAgentGraph routing', () => {
  test('recommend intent calls searchProducts and puts public products in state', async () => {
    const { result } = await runGraph(
      { intent: 'recommend', args: { query: 'headphones' }, answer: 'Check these out!' },
      'I need headphones',
    );
    expect(result.intent).toBe('recommend');
    // the keyword matches are in there, and search fills toward 4 results
    const ids = result.products.map((p: any) => p.id);
    expect(ids).toContain('h1001');
    expect(ids).toContain('h1002');
    expect(ids.length).toBeGreaterThanOrEqual(2);
    expect(result.products.every((p: any) => !('price' in p))).toBe(true);
  });

  test('compare intent fetches details for each requested id in order', async () => {
    const { result } = await runGraph(
      { intent: 'compare', args: { ids: ['h1001', 'h1002'] }, answer: 'Here is the comparison.' },
      'compare the two headphone models',
    );
    expect(result.intent).toBe('compare');
    expect(result.products.map((p: any) => p.id)).toEqual(['h1001', 'h1002']);
  });

  test('product_detail intent fetches a single product', async () => {
    const { result } = await runGraph(
      { intent: 'product_detail', args: { ids: ['k2001'] }, answer: 'The air fryer is great.' },
      'tell me about the air fryer',
    );
    expect(result.intent).toBe('product_detail');
    expect(result.products.map((p: any) => p.id)).toEqual(['k2001']);
  });

  test('smalltalk intent skips tools entirely', async () => {
    const { result } = await runGraph(
      { intent: 'smalltalk', args: {}, answer: 'Hi! Ask me for product ideas.' },
      'hello there',
    );
    expect(result.intent).toBe('smalltalk');
    expect(result.products).toEqual([]);
  });

  test('tool nodes never inject messages into the conversation history', async () => {
    const { result } = await runGraph(
      { intent: 'recommend', args: { query: 'headphones' }, answer: 'Check these out!' },
      'I need headphones',
    );

    // history must contain only the real turns: user in, assistant out
    for (const m of result.messages) {
      expect(String(m.content)).not.toContain('TOOL_RESULT');
    }
    expect(result.messages.filter((m: any) => m.getType?.() === 'human')).toHaveLength(1);
    expect(result.messages.filter((m: any) => m.getType?.() === 'ai')).toHaveLength(1);
  });

  test('compare with no ids resolves products through search', async () => {
    // first turn, visitor names products by words: "compare the two headphone models"
    const { result } = await runGraph(
      { intent: 'compare', args: { query: 'headphones' }, answer: 'Here is the comparison.' },
      'compare the two headphone models',
    );
    expect(result.intent).toBe('compare');
    expect(result.products.length).toBeGreaterThanOrEqual(1);
    expect(result.products.every((p: any) => !('price' in p))).toBe(true);
  });

  test('product_detail with no id resolves the best search match', async () => {
    const { result } = await runGraph(
      { intent: 'product_detail', args: { query: 'air fryer' }, answer: 'The air fryer is great.' },
      'tell me about the air fryer',
    );
    expect(result.products.map((p: any) => p.id)).toEqual(['k2001']);
  });

  test('smalltalk path calls the answer model but never a tool', async () => {
    const { result } = await runGraph(
      { intent: 'smalltalk', args: {}, answer: 'I only recommend products.' },
      'what is the weather?',
    );
    expect(result.products).toEqual([]);
    expect(result.messages.at(-1)?.content).toBe('I only recommend products.');
  });
});

describe('hallucination guard', () => {
  test('structured products come from state even when the answer cites an unknown product', async () => {
    const { stubs, result } = await runGraph(
      {
        intent: 'recommend',
        args: { query: 'headphones' },
        answer: 'I also recommend PRODUCT-XYZ SuperWidget, it is amazing!',
      },
      'recommend headphones',
    );

    // The LLM mentioned a product that was never returned by tools...
    const answerText = String(result.messages.at(-1)?.content);
    expect(answerText).toContain('PRODUCT-XYZ');
    // ...but the structured payload the client renders only contains real ones.
    expect(result.products.map((p: any) => p.id)).toContain('h1001');
    expect(result.products.map((p: any) => p.id)).toContain('h1002');
    expect(result.products.some((p: any) => String(p.title).includes('PRODUCT-XYZ'))).toBe(false);
  });
});