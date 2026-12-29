import type { AgentScope } from '@knoqra/core';
import { type ApiCall, type ApiResult, inputSchemaOf, TOOL_BY_NAME, TOOLS } from './tools';

/**
 * A small, stateless MCP server (Streamable HTTP, JSON responses): enough of the protocol for
 * clients such as Claude Code, ChatGPT and Codex to list and call tools. It keeps no session, so
 * any Worker instance can answer any request.
 */

export const SERVER_VERSION = '1.0.0';
/** Protocol versions this server speaks. A client asking for another gets the newest of these. */
export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;

const INSTRUCTIONS = [
  'KNOQRA is a calling and messaging workspace. These tools work on the workspace the person approved.',
  'Typical flow for lead generation: import_contacts with the leads you found, add notes or tasks, then create_dial_session (or fromQueue) so the person can work through them in the power dialer.',
  'get_call_queue says who to call next and why.',
  'You cannot place calls or send messages. A person runs each dialer session in KNOQRA and places each call themselves, and KNOQRA checks consent and spending then.',
  'Calling hours are only used to rank get_call_queue, for contacts with a time zone. Do not tell the person that KNOQRA stops calls outside calling hours.',
  'Imported contacts have no recorded consent; do not claim they agreed to be called.',
].join(' ');

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: string | number | null; result: unknown }
  | { jsonrpc: '2.0'; id: string | number | null; error: { code: number; message: string } };

export const RPC = {
  parse: -32700,
  invalid: -32600,
  method: -32601,
  params: -32602,
  internal: -32603,
} as const;

const rpcError = (id: JsonRpcRequest['id'], code: number, message: string): JsonRpcResponse => ({
  jsonrpc: '2.0',
  id: id ?? null,
  error: { code, message },
});

/** The most text one tool result carries: a long list is cut with a note, never silently. */
const MAX_RESULT_CHARS = 60_000;

function textResult(value: unknown, isError: boolean) {
  let text = typeof value === 'string' ? value : JSON.stringify(value, null, 1);
  if (text.length > MAX_RESULT_CHARS) {
    text = `${text.slice(0, MAX_RESULT_CHARS)}\n...(cut: ask for fewer items or use the cursor)`;
  }
  return { content: [{ type: 'text', text }], isError };
}

export interface McpContext {
  scopes: readonly AgentScope[];
  callApi: (call: ApiCall) => Promise<ApiResult>;
}

/** Answers one JSON-RPC message; null for a notification, which gets no answer. */
export async function handleRpc(
  message: JsonRpcRequest,
  ctx: McpContext,
): Promise<JsonRpcResponse | null> {
  const isNotification = message.id === undefined;
  if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return isNotification ? null : rpcError(message.id, RPC.invalid, 'Not a JSON-RPC 2.0 request.');
  }
  if (isNotification) return null;
  const id = message.id ?? null;

  switch (message.method) {
    case 'initialize': {
      const asked = message.params?.protocolVersion;
      const protocolVersion = (PROTOCOL_VERSIONS as readonly unknown[]).includes(asked)
        ? (asked as string)
        : PROTOCOL_VERSIONS[0];
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'knoqra', title: 'KNOQRA', version: SERVER_VERSION },
          instructions: INSTRUCTIONS,
        },
      };
    }
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list':
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: TOOLS.filter((t) => ctx.scopes.includes(t.scope)).map((t) => ({
            name: t.name,
            title: t.title,
            description: t.description,
            inputSchema: inputSchemaOf(t),
            annotations: {
              title: t.title,
              readOnlyHint: t.readOnly,
              destructiveHint: t.destructive === true,
              openWorldHint: false,
            },
          })),
        },
      };
    case 'tools/call': {
      const name = message.params?.name;
      const tool = typeof name === 'string' ? TOOL_BY_NAME.get(name) : undefined;
      if (!tool || !ctx.scopes.includes(tool.scope)) {
        return rpcError(id, RPC.params, `Unknown tool: ${String(name)}`);
      }
      const parsed = tool.input.safeParse(message.params?.arguments ?? {});
      if (!parsed.success) {
        const detail = parsed.error.issues
          .slice(0, 5)
          .map((i) => `${i.path.join('.') || 'input'}: ${i.message}`)
          .join('; ');
        return { jsonrpc: '2.0', id, result: textResult(`Invalid input. ${detail}`, true) };
      }
      try {
        const result = tool.run
          ? await tool.run(parsed.data as never, ctx.callApi)
          : await ctx.callApi((tool.build as (a: unknown) => ApiCall)(parsed.data));
        if (!result.ok) {
          const reason = result.error
            ? `${result.error.message} (${result.error.code})`
            : `Request failed (${result.status}).`;
          return {
            jsonrpc: '2.0',
            id,
            result: textResult(
              result.data && typeof result.data === 'object'
                ? { error: reason, progress: result.data }
                : reason,
              true,
            ),
          };
        }
        return { jsonrpc: '2.0', id, result: textResult(result.data, false) };
      } catch {
        return { jsonrpc: '2.0', id, result: textResult('Something went wrong. Try again.', true) };
      }
    }
    default:
      return rpcError(id, RPC.method, `Method not found: ${message.method}`);
  }
}
