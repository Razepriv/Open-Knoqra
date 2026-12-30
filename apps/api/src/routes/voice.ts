import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import { normalizePhone } from '@knoqra/core';
import { type ProviderCredentialRow, type Tx, withTenant } from '@knoqra/db';
import { CONNECTION_REFUSALS, checkConnectionOwnership } from '../connectors/ownership';
import { TelnyxConnectBody } from '../connectors/registry';
import {
  ConnectorConflictError,
  deleteConnection,
  NumberConflictError,
  saveConnection,
} from '../connectors/store';
import type { AppEnv, Tenant } from '../lib/context';
import { isManagedConnection } from '../lib/credential-source';
import { errorResponse, fail, ok, okEnvelope } from '../lib/envelope';
import { logger } from '../lib/logger';
import { canManage } from '../lib/roles';
import { isValidMasterKey, SecretEnvelopeError } from '../lib/secret-envelope';
import { auditVoiceAlone, insertVoiceAudit } from '../lib/voice-audit';
import {
  connectionRefused,
  issueFakeToken,
  issueVoiceToken,
  loadConnection,
  loadVoiceChoice,
  ringPhonesBesideDesk,
  selectVoiceProvider,
  VoiceUpstreamError,
} from '../lib/voice-provider';

const PROVIDER = 'telnyx';
/** Generic on purpose: it must not reveal that another customer holds the number. */
const NUMBER_CONFLICT = "This number can't be connected to this workspace.";

const ConnectionSchema = z
  .object({
    provider: z.literal('telnyx'),
    apiKeyLast4: z.string().nullable().openapi({
      description: "Null for a connection the edition manages (its key is not the workspace's).",
    }),
    connectionId: z.string().nullable(),
    callerIdE164: z.string().nullable(),
    updatedAt: z.iso.datetime(),
  })
  .openapi('VoiceConnection');
type ConnectionJson = z.infer<typeof ConnectionSchema>;

const ConnectBody = TelnyxConnectBody.omit({ webhookPublicKey: true }).openapi(
  'PutVoiceConnection',
);

const VoiceTokenSchema = z
  .object({
    provider: z.enum(['fake', 'telnyx', 'plivo']),
    token: z.string(),
    expiresAt: z.iso.datetime(),
    ringPhones: z.boolean().optional().openapi({
      description:
        "Whether a browser or an open app signing in with this token should ask the provider to ring the workspace's phones too. Missing means no.",
    }),
  })
  .openapi('VoiceToken');

const VoiceStatusSchema = z
  .object({
    provider: z.enum(['fake', 'telnyx', 'plivo', 'none']),
    connected: z.boolean(),
    last4: z.string().nullable(),
    paused: z.boolean().openapi({
      description:
        'The stored connection may not be used right now (provider is then none): calls are paused and there is nothing to set up.',
    }),
  })
  .openapi('VoiceStatus');

const security = [{ session: [] }];
const json = <T extends z.ZodType>(schema: T) => ({ 'application/json': { schema } });

const statusRoute = createRoute({
  method: 'get',
  path: '/api/v1/voice/status',
  tags: ['voice'],
  summary: 'Whether this workspace can place calls, and through which provider',
  description:
    '`provider` is the voice provider calls would use now (`none` when calling is not set up). ' +
    '`connected` says whether a connection (any provider) is stored, and `last4` holds the last ' +
    'four characters of its secret (null for a connection the edition manages). `paused` is true when a stored connection may not be used ' +
    'right now (`provider` is then `none`): calling is paused and nothing needs setting up. ' +
    'Never cached.',
  security,
  responses: {
    200: { description: 'Voice status', content: json(okEnvelope(VoiceStatusSchema)) },
    401: errorResponse('No valid session'),
    409: errorResponse('No active organization'),
  },
});

const getRoute = createRoute({
  method: 'get',
  path: '/api/v1/voice/connection',
  tags: ['voice'],
  summary:
    "The workspace's Telnyx connection, without its key (null when it uses another provider; a connection the edition manages shows neither its key's last four nor its connection id)",
  security,
  responses: {
    200: {
      description: 'The connection, or null when none is set up',
      content: json(okEnvelope(ConnectionSchema.nullable())),
    },
    401: errorResponse('No valid session'),
    409: errorResponse('No active organization'),
  },
});

const putRoute = createRoute({
  method: 'put',
  path: '/api/v1/voice/connection',
  tags: ['voice'],
  summary: "Save the workspace's Telnyx API key, connection id and caller id",
  security,
  request: { body: { required: true, content: json(ConnectBody) } },
  responses: {
    200: { description: 'Saved connection', content: json(okEnvelope(ConnectionSchema)) },
    400: errorResponse('Invalid body'),
    401: errorResponse('No valid session'),
    403: errorResponse('Only owners and admins can change the connection'),
    409: errorResponse(
      "The number can't be connected to this workspace, another provider is connected, or no active organization",
    ),
    422: errorResponse(
      'The connection is not on the API key’s own Telnyx account, or Telnyx refused the key',
    ),
    429: errorResponse('Too many requests'),
    502: errorResponse('Telnyx could not be reached to check the connection'),
    503: errorResponse('The server has no credentials master key'),
  },
});

const deleteRoute = createRoute({
  method: 'delete',
  path: '/api/v1/voice/connection',
  tags: ['voice'],
  summary: "Disconnect Telnyx: remove the workspace's stored connection",
  security,
  responses: {
    204: { description: 'Removed (also when nothing was set up)' },
    401: errorResponse('No valid session'),
    403: errorResponse('Only owners and admins can change the connection'),
    409: errorResponse('No active organization'),
  },
});

const tokenRoute = createRoute({
  method: 'post',
  path: '/api/v1/voice/token',
  tags: ['voice'],
  summary: 'A short-lived token for the browser or app voice client',
  security,
  responses: {
    200: { description: 'Voice token', content: json(okEnvelope(VoiceTokenSchema)) },
    401: errorResponse('No valid session'),
    409: errorResponse('No voice provider is set up, or no active organization'),
    429: errorResponse('Too many requests'),
    500: errorResponse('The stored credentials could not be opened'),
    502: errorResponse('The voice provider refused the request'),
    503: errorResponse('The server has no credentials master key'),
  },
});

function toConnectionJson(row: ProviderCredentialRow): ConnectionJson {
  return {
    provider: PROVIDER,
    apiKeyLast4: row.apiKeyLast4,
    connectionId: row.connectionId,
    callerIdE164: row.callerIdE164,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** The workspace's Telnyx connection, or undefined (also when it is connected to another provider). */
async function findConnection(tx: Tx): Promise<ProviderCredentialRow | undefined> {
  const row = await loadConnection(tx);
  return row?.provider === PROVIDER ? row : undefined;
}

/** "Disconnect Plivo first": the workspace holds one connector at a time. */
export function connectorConflictMessage(error: ConnectorConflictError): string {
  const label = error.connected === 'plivo' ? 'Plivo' : 'Telnyx';
  return `This workspace is connected to ${label}. Disconnect ${label} first.`;
}

function refuseForbidden(
  c: Parameters<typeof fail>[0],
  db: Parameters<typeof auditVoiceAlone>[0],
  tenant: Tenant,
  action: 'voice.connection.update' | 'voice.connection.delete',
) {
  return auditVoiceAlone(db, tenant, {
    action,
    outcome: 'denied',
    metadata: { reason: 'role' },
  }).then(() => fail(c, 403, 'forbidden', 'Only owners and admins can change the connection.'));
}

export const voice = new OpenAPIHono<AppEnv>()
  .openapi(statusRoute, async (c) => {
    const { db, tenant } = c.var;
    c.header('Cache-Control', 'no-store');
    // Reads only the stored last four: nothing is decrypted here.
    const { row, paused, managed } = await withTenant(db, tenant.orgId, async (tx) => {
      const found = await loadConnection(tx);
      return {
        row: found,
        paused: found !== null && (await connectionRefused(tx, c.env, found)),
        managed: await isManagedConnection(tx, c.env, found),
      };
    });
    const provider = paused ? 'none' : selectVoiceProvider(c.env, row).kind;
    // A managed connection's key is the edition's: its last four are never the workspace's to see.
    const last4 = managed ? null : (row?.apiKeyLast4 ?? null);
    return ok(c, { provider, connected: row !== null, last4, paused }, 200);
  })
  .openapi(getRoute, async (c) => {
    const { db, tenant } = c.var;
    const json = await withTenant(db, tenant.orgId, async (tx) => {
      const row = await findConnection(tx);
      if (!row) return null;
      // A managed connection's key and connection are the edition's: the workspace sees that it is
      // connected (its senders depend on it), never which key or connection.
      if (await isManagedConnection(tx, c.env, row)) {
        return { ...toConnectionJson(row), apiKeyLast4: null, connectionId: null };
      }
      return toConnectionJson(row);
    });
    return ok(c, json, 200);
  })
  .openapi(putRoute, async (c) => {
    const { db, tenant } = c.var;
    if (!canManage(tenant.role)) {
      return refuseForbidden(c, db, tenant, 'voice.connection.update');
    }
    const masterKeyBase64 = c.env.CREDENTIALS_MASTER_KEY;
    if (!isValidMasterKey(masterKeyBase64)) {
      return fail(c, 503, 'not_configured', 'Voice credentials are not configured on this server.');
    }
    const body = c.req.valid('json');
    const phone = normalizePhone(body.callerIdE164);
    if (!phone.ok) {
      return fail(c, 400, 'validation_error', 'callerIdE164: Enter a valid phone number');
    }
    // The key must hold the connection on its own account (connectors/ownership.ts).
    const check = await checkConnectionOwnership(
      c.env,
      { provider: PROVIDER, secret: body.apiKey, connectionId: body.connectionId },
      { orgId: tenant.orgId },
    );
    if (check !== 'owned') {
      const { status, code, reason, message } = CONNECTION_REFUSALS[check];
      await auditVoiceAlone(db, tenant, {
        action: 'voice.connection.update',
        outcome: 'denied',
        metadata: { reason, provider: PROVIDER },
      });
      return fail(c, status, code, message);
    }
    try {
      const row = await withTenant(db, tenant.orgId, async (tx) => {
        const saved = await saveConnection(tx, {
          tenant,
          masterKeyBase64,
          provider: PROVIDER,
          secret: body.apiKey,
          connectionId: body.connectionId,
          accountId: null,
          callerIdE164: phone.value,
        });
        await insertVoiceAudit(tx, tenant, {
          action: 'voice.connection.update',
          outcome: 'allowed',
          metadata: { last4: saved.apiKeyLast4 },
        });
        return saved;
      });
      return ok(c, toConnectionJson(row), 200);
    } catch (error) {
      if (error instanceof NumberConflictError) {
        await auditVoiceAlone(db, tenant, {
          action: 'voice.connection.update',
          outcome: 'denied',
          metadata: { reason: 'number_conflict' },
        });
        return fail(c, 409, 'validation_error', NUMBER_CONFLICT);
      }
      if (error instanceof ConnectorConflictError) {
        await auditVoiceAlone(db, tenant, {
          action: 'voice.connection.update',
          outcome: 'denied',
          metadata: { reason: 'connector_conflict', provider: PROVIDER },
        });
        return fail(c, 409, 'connector_conflict', connectorConflictMessage(error));
      }
      throw error;
    }
  })
  .openapi(deleteRoute, async (c) => {
    const { db, tenant } = c.var;
    if (!canManage(tenant.role)) {
      return refuseForbidden(c, db, tenant, 'voice.connection.delete');
    }
    await withTenant(db, tenant.orgId, async (tx) => {
      const removed = await deleteConnection(tx, tenant.orgId, PROVIDER);
      await insertVoiceAudit(tx, tenant, {
        action: 'voice.connection.delete',
        outcome: removed ? 'allowed' : 'not_found',
        metadata: { provider: PROVIDER },
      });
    });
    return c.body(null, 204);
  })
  .openapi(tokenRoute, async (c) => {
    const { db, tenant } = c.var;
    c.header('Cache-Control', 'no-store');
    // None also when the edition refuses the stored connection (ApiExtension.connectionRefused).
    const choice = await withTenant(db, tenant.orgId, (tx) => loadVoiceChoice(tx, c.env));
    if (choice.kind === 'none') {
      return fail(
        c,
        409,
        'voice_not_configured',
        'Voice calling is not set up for this workspace.',
      );
    }
    try {
      if (choice.kind === 'fake') {
        return ok(c, await issueFakeToken(tenant, c.env.FAKE_WEBHOOK_SECRET ?? ''), 200);
      }
      const masterKeyBase64 = c.env.CREDENTIALS_MASTER_KEY;
      if (!isValidMasterKey(masterKeyBase64)) {
        return fail(
          c,
          503,
          'not_configured',
          'Voice credentials are not configured on this server.',
        );
      }
      const [token, ringPhones] = await Promise.all([
        issueVoiceToken(db, c.env, tenant, choice.connection, masterKeyBase64),
        ringPhonesBesideDesk(db, c.env, tenant.orgId),
      ]);
      await auditVoiceAlone(db, tenant, {
        action: 'voice.token.create',
        outcome: 'allowed',
        metadata: { provider: token.provider },
      });
      return ok(c, { ...token, ringPhones }, 200);
    } catch (error) {
      if (error instanceof VoiceUpstreamError) {
        return fail(c, 502, 'internal_error', 'The voice provider refused the request.');
      }
      if (error instanceof SecretEnvelopeError) {
        // Code only: never anything derived from key material.
        logger.error('voice.token.unseal_failed', { orgId: tenant.orgId, code: error.code });
        return fail(c, 500, 'internal_error', 'Something went wrong.');
      }
      throw error;
    }
  });
