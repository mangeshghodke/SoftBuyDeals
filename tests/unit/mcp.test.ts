import { describe, expect, test } from 'vitest';
import type { Product } from '../../src/lib/db';
import { createAgentTools } from '../../src/lib/agent/tools';
import { handleMcpRequest, MCP_TOOLS } from '../../src/lib/mcp';

function product(id: string): Product {
  return {
    id, title: `Wireless Headphones ${id}`, price: '₹ 1,999', originalPrice: '',
    imageUrl: '', imageUrl2: '', imageUrl3: '', amazonUrl: '',
    affiliateUrl: `https://a.in/dp/${id}`, description: 'Good everyday headphones',
    rating: '4.5', category: 'Headphones', coupon: '', review: '',
    createdAt: '2026-12-16T00:00:00.000Z',
  };
}

const rows = new Map([product('h1001'), product('h1002')].map((p) => [p.id, p]));
const db = {
  prepare: (_sql: string) => ({
    bind: () => ({
      first: async () => null,
      all: async () => ({ results: [] }),
      run: async () => ({ success: true }),
    }),
    first: async () => null,
    all: async () => ({ results: [...rows.values()] }),
    run: async () => ({ success: true }),
  }),
};
const tools = createAgentTools(db as any, { enableSemantic: false });

describe('MCP handler', () => {
  test('initialize reports current protocol and tool capability', async () => {
    const response: any = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' }, tools);
    expect(response.result.protocolVersion).toBe('2026-07-28');
    expect(response.result.capabilities.tools).toEqual({});
  });

  test('tools/list exposes only public tool names', async () => {
    const response: any = await handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, tools);
    expect(response.result.tools.map((t: any) => t.name)).toEqual(MCP_TOOLS.map((t) => t.name));
  });

  test('tools/call returns public products without prices', async () => {
    const response: any = await handleMcpRequest({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'search_products', arguments: { query: 'headphones' } },
    }, tools);
    const payload = JSON.parse(response.result.content[0].text);
    expect(payload.length).toBe(2);
    expect(payload.every((p: any) => !('price' in p))).toBe(true);
  });

  test('unknown method and tool fail clearly', async () => {
    const method: any = await handleMcpRequest({ id: 4, method: 'nope' }, tools);
    expect(method.error.code).toBe(-32601);
    const tool: any = await handleMcpRequest({
      id: 5, method: 'tools/call', params: { name: 'nope', arguments: {} },
    }, tools);
    expect(tool.result.isError).toBe(true);
  });
});
