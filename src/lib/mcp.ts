import type { AgentToolImpls } from './agent/tools';

/** Small stateless MCP surface. JSON-RPC 2.0, no sessions, no new hosting. */

export interface McpToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const MCP_TOOLS: McpToolSpec[] = [
  {
    name: 'search_products',
    description: 'Search the public product catalog by keyword, category or budget. Never returns prices.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        category: { type: 'string' },
        maxBudget: { type: 'number' },
      },
    },
  },
  {
    name: 'get_product_details',
    description: 'Get one public product by id, including its affiliate link.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
  {
    name: 'compare_products',
    description: 'Compare up to four public products by id.',
    inputSchema: { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' } } }, required: ['ids'] },
  },
  {
    name: 'search_guides',
    description: 'Retrieve buying-guide excerpts with source URLs. Price text is scrubbed.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, k: { type: 'number' } }, required: ['query'] },
  },
];

async function callTool(tools: AgentToolImpls, name: string, args: Record<string, any>): Promise<unknown> {
  switch (name) {
    case 'search_products':
      return tools.searchProducts({
        query: args.query ? String(args.query) : undefined,
        category: args.category ? String(args.category) : undefined,
        maxBudget: typeof args.maxBudget === 'number' ? args.maxBudget : undefined,
      });
    case 'get_product_details':
      return tools.getProductDetails(String(args.id || ''));
    case 'compare_products':
      return tools.compareProducts(Array.isArray(args.ids) ? args.ids.map(String) : []);
    case 'search_guides':
      return tools.searchDocuments({ query: String(args.query || ''), k: typeof args.k === 'number' ? args.k : 4 });
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

/** Returns a JSON-RPC response object; the route owns auth and HTTP status. */
export async function handleMcpRequest(
  request: any,
  tools: AgentToolImpls,
): Promise<Record<string, unknown>> {
  const id = request?.id ?? null;
  const method = String(request?.method ?? '');
  const base = { jsonrpc: '2.0', id };
  try {
    if (method === 'initialize') {
      return {
        ...base,
        result: {
          protocolVersion: '2026-07-28',
          capabilities: { tools: {} },
          serverInfo: { name: 'softbuydeals-mcp', version: '1.0.0' },
        },
      };
    }
    if (method === 'tools/list') return { ...base, result: { tools: MCP_TOOLS } };
    if (method === 'tools/call') {
      const name = String(request?.params?.name ?? '');
      const args = (request?.params?.arguments ?? {}) as Record<string, any>;
      const result = await callTool(tools, name, args);
      return {
        ...base,
        result: { content: [{ type: 'text', text: JSON.stringify(result) }] },
      };
    }
    return { ...base, error: { code: -32601, message: 'Method not found' } };
  } catch (error) {
    return {
      ...base,
      result: {
        isError: true,
        content: [{ type: 'text', text: error instanceof Error ? error.message : 'Tool call failed' }],
      },
    };
  }
}
