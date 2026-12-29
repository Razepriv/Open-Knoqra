import type { AgentScope } from '@knoqra/core';
import { z } from 'zod';

/**
 * The tools an AI agent gets over MCP. Each one is a thin wrapper around an existing `/api/v1`
 * route, called with the agent's own token, so every route's validation, scope check, row-level
 * security and guard applies exactly as it does for the Desk. A tool the token has no scope for is
 * not listed. There is deliberately no tool that places a call or sends a message: calling stays
 * with a person, in the Desk (power dialer sessions).
 */

export interface ApiCall {
  method: 'GET' | 'POST' | 'PATCH';
  path: string;
  body?: unknown;
}

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  scope: AgentScope;
  readOnly: boolean;
  /** True when it can overwrite, archive or cancel something already in the workspace. */
  destructive?: boolean;
  input: z.ZodType;
  /** One API call, or `null` for a tool that makes several (see `run`). */
  build?: (args: never) => ApiCall;
  /** For tools that make more than one API call. */
  run?: (args: never, call: (c: ApiCall) => Promise<ApiResult>) => Promise<ApiResult>;
}

export interface ApiResult {
  ok: boolean;
  status: number;
  /** The envelope's `data`, or its error. */
  data: unknown;
  error: { code: string; message: string } | null;
}

const contactId = z.string().describe('A contact id, like ct_0123456789abcdef0123456789abcdef.');
const limit = (max: number, dflt: number) =>
  z.number().int().min(1).max(max).default(dflt).describe(`How many to return (max ${max}).`);

function query(params: Record<string, string | number | boolean | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, String(v));
  const text = q.toString();
  return text ? `?${text}` : '';
}

const ImportRow = z.object({
  displayName: z.string().describe('Full name. Required.'),
  phone: z
    .string()
    .describe('Phone number, any format. International numbers need the + country code. Required.'),
  company: z.string().optional(),
  email: z.string().optional(),
  jobTitle: z.string().optional(),
  timezone: z
    .string()
    .optional()
    .describe('IANA zone such as America/New_York. The call queue uses it for calling hours.'),
  tags: z.array(z.string()).optional(),
});

/** The API takes at most this many rows in one import. */
const IMPORT_BATCH = 500;
/** One tool call imports at most this many rows, so an agent's request stays a sensible size. */
const IMPORT_MAX = 5000;

const importInput = z.object({
  rows: z.array(ImportRow).min(1).max(IMPORT_MAX),
  onDuplicate: z
    .enum(['skip', 'update'])
    .default('skip')
    .describe(
      'What to do when a phone number is already a contact: skip it, or update that contact.',
    ),
  fileName: z.string().default('Imported by an AI agent').describe('A label for this list.'),
});

export const TOOLS: ToolDef[] = [
  {
    name: 'get_call_queue',
    title: 'Who to call next',
    description:
      "Ranks the workspace's contacts for calling, with a plain reason for each (overdue task, new lead, callback asked, retry after no answer). Leaves out anyone who opted out, wrong numbers, anyone outside calling hours (8am to 9pm in their time zone) and anyone called too recently. A contact with no time zone set counts as inside calling hours.",
    scope: 'queue:read',
    readOnly: true,
    input: z.object({
      limit: limit(200, 25),
      includeClosed: z
        .boolean()
        .default(false)
        .describe('Also list contacts outside calling hours, last.'),
    }),
    build: ((a: { limit: number; includeClosed: boolean }) => ({
      method: 'GET',
      path: `/api/v1/queue${query({ limit: a.limit, includeClosed: a.includeClosed })}`,
    })) as never,
  },
  {
    name: 'import_contacts',
    title: 'Import a list of contacts',
    description:
      'Adds a list of people to KNOQRA, for example the leads an agent just found. Each row is checked on its own: a bad row is reported and the rest still import. Rows with a number that already exists are skipped or update that contact. Imported contacts have no consent recorded, so the person is asked to confirm before a first call. Up to 5000 rows per call.',
    scope: 'contacts:write',
    readOnly: false,
    destructive: true,
    input: importInput,
    run: (async (
      a: z.infer<typeof importInput>,
      call: (c: ApiCall) => Promise<ApiResult>,
    ): Promise<ApiResult> => {
      const totals = { created: 0, updated: 0, skipped: 0, rejected: 0 };
      const problems: { row: number; code: string; message: string }[] = [];
      const created: string[] = [];
      for (let start = 0; start < a.rows.length; start += IMPORT_BATCH) {
        const result = await call({
          method: 'POST',
          path: '/api/v1/contacts/import',
          body: {
            fileName: a.fileName,
            onDuplicate: a.onDuplicate,
            rows: a.rows.slice(start, start + IMPORT_BATCH),
          },
        });
        if (!result.ok) {
          return {
            ...result,
            data: { ...totals, stoppedAtRow: start, problems: problems.slice(0, 25) },
          };
        }
        const { results } = result.data as {
          results: {
            index: number;
            status: keyof typeof totals;
            contactId: string | null;
            error: { code: string; message: string } | null;
          }[];
        };
        for (const r of results) {
          totals[r.status] += 1;
          if (r.status === 'created' && r.contactId && created.length < 200)
            created.push(r.contactId);
          if (r.error && problems.length < 25) {
            problems.push({ row: start + r.index, ...r.error });
          }
        }
      }
      return {
        ok: true,
        status: 200,
        error: null,
        data: { ...totals, total: a.rows.length, firstCreatedContactIds: created, problems },
      };
    }) as never,
  },
  {
    name: 'search_contacts',
    title: 'Search contacts',
    description:
      'Lists contacts, newest first, optionally matching a name, company, email or phone digits.',
    scope: 'contacts:read',
    readOnly: true,
    input: z.object({
      q: z.string().max(100).optional(),
      limit: limit(200, 25),
      cursor: z.string().optional().describe('nextCursor from the previous page.'),
    }),
    build: ((a: { q?: string; limit: number; cursor?: string }) => ({
      method: 'GET',
      path: `/api/v1/contacts${query({ q: a.q, limit: a.limit, cursor: a.cursor })}`,
    })) as never,
  },
  {
    name: 'get_contact',
    title: 'Get a contact',
    description: 'One contact with all its fields.',
    scope: 'contacts:read',
    readOnly: true,
    input: z.object({ contactId }),
    build: ((a: { contactId: string }) => ({
      method: 'GET',
      path: `/api/v1/contacts/${encodeURIComponent(a.contactId)}`,
    })) as never,
  },
  {
    name: 'get_contact_timeline',
    title: "A contact's history",
    description:
      'Calls, messages, notes and consent changes for one contact, newest first. The text of messages is there only when the person also approved reading messages; without it a message shows its time and channel, with no body.',
    scope: 'contacts:read',
    readOnly: true,
    input: z.object({
      contactId,
      kind: z.enum(['all', 'calls', 'messages', 'notes_consent']).default('all'),
      limit: limit(100, 20),
    }),
    build: ((a: { contactId: string; kind: string; limit: number }) => ({
      method: 'GET',
      path: `/api/v1/contacts/${encodeURIComponent(a.contactId)}/timeline${query({ kind: a.kind, limit: a.limit })}`,
    })) as never,
  },
  {
    name: 'create_contact',
    title: 'Add one contact',
    description: 'Adds a single contact. For many, use import_contacts.',
    scope: 'contacts:write',
    readOnly: false,
    input: ImportRow,
    build: ((a: unknown) => ({ method: 'POST', path: '/api/v1/contacts', body: a })) as never,
  },
  {
    name: 'update_contact',
    title: 'Edit a contact',
    description:
      'Changes fields of a contact. Send only what changes; use null to clear company, email or job title. The phone number of a contact with consent or an opt-out recorded can only be changed by a person, in KNOQRA.',
    scope: 'contacts:write',
    readOnly: false,
    destructive: true,
    input: z.object({
      contactId,
      displayName: z.string().optional(),
      phone: z.string().optional(),
      company: z.string().nullable().optional(),
      email: z.string().nullable().optional(),
      jobTitle: z.string().nullable().optional(),
      timezone: z.string().nullable().optional(),
      tags: z.array(z.string()).optional().describe('Replaces all tags.'),
    }),
    build: ((a: { contactId: string } & Record<string, unknown>) => {
      const { contactId: id, ...changes } = a;
      return { method: 'PATCH', path: `/api/v1/contacts/${encodeURIComponent(id)}`, body: changes };
    }) as never,
  },
  {
    name: 'add_contact_note',
    title: 'Add a note to a contact',
    description:
      "Adds a note to a contact's history, for example what an agent learned about them.",
    scope: 'contacts:write',
    readOnly: false,
    input: z.object({ contactId, body: z.string().min(1).max(4000) }),
    build: ((a: { contactId: string; body: string }) => ({
      method: 'POST',
      path: `/api/v1/contacts/${encodeURIComponent(a.contactId)}/notes`,
      body: { body: a.body },
    })) as never,
  },
  {
    name: 'list_tasks',
    title: 'List tasks',
    description: "The person's tasks (open by default), soonest due first.",
    scope: 'tasks:read',
    readOnly: true,
    input: z.object({
      status: z.enum(['open', 'done']).default('open'),
      contactId: contactId.optional(),
      limit: limit(200, 25),
    }),
    build: ((a: { status: string; contactId?: string; limit: number }) => ({
      method: 'GET',
      path: `/api/v1/tasks${query({ status: a.status, contactId: a.contactId, limit: a.limit })}`,
    })) as never,
  },
  {
    name: 'create_task',
    title: 'Create a task',
    description:
      'Creates a to-do, optionally for a contact and with a due time. A due task puts the contact at the top of the call queue.',
    scope: 'tasks:write',
    readOnly: false,
    input: z.object({
      title: z.string().min(1).max(200),
      notes: z.string().max(2000).optional(),
      dueAt: z
        .string()
        .optional()
        .describe('ISO 8601 time with an offset, e.g. 2026-12-23T10:00:00-05:00.'),
      contactId: contactId.optional(),
    }),
    build: ((a: unknown) => ({ method: 'POST', path: '/api/v1/tasks', body: a })) as never,
  },
  {
    name: 'complete_task',
    title: 'Complete a task',
    description: 'Marks a task done.',
    scope: 'tasks:write',
    readOnly: false,
    input: z.object({ taskId: z.string().describe('A task id, like tk_...') }),
    build: ((a: { taskId: string }) => ({
      method: 'PATCH',
      path: `/api/v1/tasks/${encodeURIComponent(a.taskId)}`,
      body: { status: 'done' },
    })) as never,
  },
  {
    name: 'list_calls',
    title: 'Recent calls',
    description: 'Call history with outcomes (connected, voicemail, no answer, ...), newest first.',
    scope: 'calls:read',
    readOnly: true,
    input: z.object({
      direction: z.enum(['all', 'outbound', 'inbound']).default('all'),
      limit: limit(100, 25),
    }),
    build: ((a: { direction: string; limit: number }) => ({
      method: 'GET',
      path: `/api/v1/calls${query({ direction: a.direction, limit: a.limit })}`,
    })) as never,
  },
  {
    name: 'create_dial_session',
    title: 'Prepare a power dialer session',
    description:
      "Prepares a list of contacts for the person to call one after another in KNOQRA's power dialer. Give contactIds in the order to call, or fromQueue to use the ranked call queue. This does not place any call: the person opens the session in KNOQRA and starts it, and each call is theirs to place. Contacts who opted out are left off. contactIds are not checked against calling hours.",
    scope: 'dialer:write',
    readOnly: false,
    input: z.object({
      name: z.string().max(120).optional(),
      contactIds: z.array(contactId).min(1).max(200).optional(),
      fromQueue: z.object({ limit: z.number().int().min(1).max(200) }).optional(),
    }),
    build: ((a: unknown) => ({ method: 'POST', path: '/api/v1/dial-sessions', body: a })) as never,
  },
  {
    name: 'add_to_dial_session',
    title: 'Add contacts to a dial session',
    description: 'Adds contacts to the end of a session that has not finished.',
    scope: 'dialer:write',
    readOnly: false,
    input: z.object({ sessionId: z.string(), contactIds: z.array(contactId).min(1).max(200) }),
    build: ((a: { sessionId: string; contactIds: string[] }) => ({
      method: 'POST',
      path: `/api/v1/dial-sessions/${encodeURIComponent(a.sessionId)}/items`,
      body: { contactIds: a.contactIds },
    })) as never,
  },
  {
    name: 'list_dial_sessions',
    title: 'Power dialer sessions',
    description: "The person's recent power dialer sessions with how far each has got.",
    scope: 'queue:read',
    readOnly: true,
    input: z.object({}),
    build: (() => ({ method: 'GET', path: '/api/v1/dial-sessions' })) as never,
  },
  {
    name: 'get_dial_session',
    title: 'One power dialer session',
    description: 'A session with its contacts, call order and status of each.',
    scope: 'queue:read',
    readOnly: true,
    input: z.object({ sessionId: z.string() }),
    build: ((a: { sessionId: string }) => ({
      method: 'GET',
      path: `/api/v1/dial-sessions/${encodeURIComponent(a.sessionId)}`,
    })) as never,
  },
  {
    name: 'cancel_dial_session',
    title: 'Cancel a dial session',
    description: 'Cancels a session. Contacts not yet called are left out.',
    scope: 'dialer:write',
    readOnly: false,
    destructive: true,
    input: z.object({ sessionId: z.string() }),
    build: ((a: { sessionId: string }) => ({
      method: 'POST',
      path: `/api/v1/dial-sessions/${encodeURIComponent(a.sessionId)}/cancel`,
    })) as never,
  },
];

export const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

/** JSON Schema of a tool's input, as MCP lists it. */
export function inputSchemaOf(tool: ToolDef): Record<string, unknown> {
  const schema = z.toJSONSchema(tool.input, { io: 'input', target: 'draft-7' }) as Record<
    string,
    unknown
  >;
  schema.$schema = undefined;
  return schema;
}
