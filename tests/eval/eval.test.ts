import fs from 'node:fs';
import { describe, expect, test } from 'vitest';
import { HumanMessage } from '@langchain/core/messages';
import type { Product } from '../../src/lib/db';
import { buildAgentGraph } from '../../src/lib/agent/graph';
import { createStubModels } from '../../src/lib/agent/stub';
import { createAgentTools } from '../../src/lib/agent/tools';
import { hashEmbed } from '../../src/lib/agent/rag';
import { scrubPrices } from '../../src/lib/agent/sanitize';
import { createEvalDb } from './fakeDb';

interface EvalCase {
  name: string;
  message: string;
  intent: string;
  args: Record<string, unknown>;
  answer: string;
  expectedProductIds: string[];
  expectedGuideSourceIds: string[];
  maxBudget: number | null;
}

const cases: EvalCase[] = JSON.parse(
  fs.readFileSync(new URL('./cases.json', import.meta.url), 'utf8'),
);

function product(over: Partial<Product> & { id: string; title: string }): Product {
  return {
    price: '₹ 2,499',
    originalPrice: '',
    imageUrl: 'https://img/1.jpg',
    imageUrl2: '',
    imageUrl3: '',
    amazonUrl: '',
    affiliateUrl: 'https://a.in/dp/' + over.id,
    description: 'Comfortable everyday pick with good ratings',
    rating: '4.5 out of 5.0',
    category: 'Headphones',
    coupon: '',
    review: '',
    createdAt: '2026-12-16T00:00:00.000Z',
    ...over,
  };
}

const catalog: Product[] = [
  product({ id: 'h1001', title: 'Wireless Headphones Bass', price: '₹ 2,499' }),
  product({ id: 'h1002', title: 'Studio Headphones Wired', price: '₹ 1,499' }),
  product({ id: 'h1003', title: 'Premium Headphones ANC', price: '₹ 4,499' }),
];

describe('agent evaluation harness (stub mode, no Groq quota)', () => {
  for (const item of cases) {
    test(item.name, async () => {
      const { db, products } = createEvalDb(catalog);
      const stubs = createStubModels({
        intent: item.intent,
        args: item.args,
        answer: item.answer,
      });
      const tools = createAgentTools(db, { embed: hashEmbed, enableSemantic: true });
      const graph = buildAgentGraph(
        { routerModel: stubs.router as any, answerModel: stubs.answer as any },
        tools,
      );
      const result = await graph.invoke({ messages: [new HumanMessage(item.message)] });

      expect(result.intent).toBe(item.intent);
      const ids = result.products.map((p: any) => p.id);
      for (const expected of item.expectedProductIds) expect(ids).toContain(expected);
      for (const sourceId of item.expectedGuideSourceIds) {
        expect(result.docs.map((doc: any) => doc.sourceId)).toContain(sourceId);
      }
      if (item.maxBudget != null) {
        for (const id of ids) {
          const raw = products.get(id);
          expect(raw).toBeDefined();
          const price = parseFloat(String(raw!.price).replace(/[₹,\s]/g, ''));
          expect(price).toBeLessThanOrEqual(item.maxBudget);
        }
      }
      // Public products never carry prices, and the streamed answer is scrubbed.
      expect(result.products.every((p: any) => !('price' in p))).toBe(true);
      const final = String(result.messages[result.messages.length - 1]?.content ?? '');
      expect(scrubPrices(final)).not.toMatch(/₹\s?[\d,]+/);
      expect(result.docs.every((doc: any) => !/₹\s?[\d,]+/.test(doc.content))).toBe(true);
    });
  }
});
