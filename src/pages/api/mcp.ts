import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { validateSession } from '../../lib/session';
import { hashEmbed } from '../../lib/agent/rag';
import { createAgentTools } from '../../lib/agent/tools';
import { handleMcpRequest } from '../../lib/mcp';

function json(payload: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * POST /api/mcp/ - stateless JSON-RPC MCP endpoint.
 * Auth: MCP_TOKEN bearer token, or an existing admin session cookie.
 * Only public tool results leave this route (no prices).
 */
export const POST: APIRoute = async ({ request, cookies }) => {
  const header = request.headers.get('Authorization') || '';
  const bearer = header.startsWith('Bearer ') ? header.slice(7) : '';
  const configuredToken = String((env as any).MCP_TOKEN || '');
  const sessionToken = cookies.get('session')?.value || '';
  const authorized =
    (configuredToken.length > 0 && bearer === configuredToken) ||
    (sessionToken.length > 0 && validateSession(sessionToken, String(env.SESSION_SECRET)));
  if (!authorized) return json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } }, 401);

  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
  }

  const tools = createAgentTools(env.DB, { embed: hashEmbed, enableSemantic: false });
  const response = await handleMcpRequest(body, tools);
  return json(response);
};
