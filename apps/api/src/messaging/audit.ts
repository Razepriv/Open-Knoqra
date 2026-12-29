import { type AuditOutcome, auditEvent, type Database, type Tx, withTenant } from '@knoqra/db';
import type { Tenant } from '../lib/context';

export type MessagingAuditAction =
  | 'conversation.create'
  | 'conversation.read'
  | 'conversation.note.create'
  | 'message.send'
  | 'message.read'
  | 'template.create'
  | 'template.archive'
  | 'template.approve'
  | 'template.reset_approval'
  | 'template.sync'
  | 'template.submit'
  | 'template.edit'
  | 'template.delete'
  | 'template.reserve'
  | 'template.release'
  | 'sandbox.update'
  | 'sender.update'
  | 'attachment.upload'
  | 'reaction.send'
  | 'sms_registration.submit'
  | 'sms_registration.otp'
  | 'whatsapp.sync'
  | 'whatsapp.signup';

/** Who an audit row is for: a person, or no one (`userId` null) for KNOQRA's own automatic sends. */
export type AuditActor = Pick<Tenant, 'orgId'> & { userId: string | null };

export interface MessagingAuditInput {
  action: MessagingAuditAction;
  entityType:
    | 'conversation'
    | 'message'
    | 'message_template'
    | 'channel_connection'
    | 'message_attachment'
    | 'sms_registration';
  outcome: AuditOutcome;
  entityId?: string | null;
  /** Never message bodies or phone numbers. */
  metadata?: Record<string, unknown>;
}

export function insertMessagingAudit(tx: Tx, tenant: AuditActor, input: MessagingAuditInput) {
  return tx.insert(auditEvent).values({
    organizationId: tenant.orgId,
    actorUserId: tenant.userId,
    entityType: input.entityType,
    action: input.action,
    outcome: input.outcome,
    entityId: input.entityId ?? null,
    metadata: input.metadata ?? {},
  });
}

/** Audits in its own tenant transaction (for outcomes where no write transaction committed). */
export function auditMessagingAlone(db: Database, tenant: Tenant, input: MessagingAuditInput) {
  return withTenant(db, tenant.orgId, (tx) => insertMessagingAudit(tx, tenant, input));
}
