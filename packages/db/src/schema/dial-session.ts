import { newId } from '@knoqra/core';
import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
} from 'drizzle-orm/pg-core';
import { organization, user } from './auth';
import { createdAt } from './columns';
import { contact } from './contact';

export const DIAL_SESSION_STATUSES = ['ready', 'running', 'done', 'cancelled'] as const;
export type DialSessionStatus = (typeof DIAL_SESSION_STATUSES)[number];

export const DIAL_ITEM_STATUSES = ['pending', 'calling', 'done', 'skipped'] as const;
export type DialItemStatus = (typeof DIAL_ITEM_STATUSES)[number];

/** Who prepared a session: the person in the Desk, or an AI agent they connected. */
export const DIAL_SESSION_SOURCES = ['desk', 'agent'] as const;

/**
 * A power dialer session: an ordered list of contacts one person works through, one call after
 * another. Anyone (or an agent acting for them) may prepare the list; only the owner runs it, from
 * the Desk, where each call is placed by their own browser. Nothing here dials.
 * Tenant-owned: ENABLE + FORCE row-level security (sql/rls.sql).
 */
export const dialSession = pgTable(
  'dial_session',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => newId('ds')),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    ownerUserId: text('owner_user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    status: text('status', { enum: DIAL_SESSION_STATUSES }).notNull().default('ready'),
    source: text('source', { enum: DIAL_SESSION_SOURCES }).notNull().default('desk'),
    /** The agent connection (OAuth client id) that prepared it, for an agent session. */
    agentClientId: text('agent_client_id'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    unique('dial_session_organization_id_id_unique').on(table.organizationId, table.id),
    check(
      'dial_session_status_check',
      sql`${table.status} in ('ready', 'running', 'done', 'cancelled')`,
    ),
    check('dial_session_source_check', sql`${table.source} in ('desk', 'agent')`),
    check('dial_session_organization_id_not_empty', sql`${table.organizationId} <> ''`),
    index('dial_session_owner_recent_idx').on(
      table.organizationId,
      table.ownerUserId,
      table.createdAt,
      table.id,
    ),
  ],
);

/** One contact in a session, in call order. Tenant-owned (row-level security). */
export const dialSessionItem = pgTable(
  'dial_session_item',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => newId('di')),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(),
    contactId: text('contact_id').notNull(),
    position: integer('position').notNull(),
    status: text('status', { enum: DIAL_ITEM_STATUSES }).notNull().default('pending'),
    /** The call placed for this item, once the Desk has dialed it. */
    callId: text('call_id'),
    /** Why the person or the dialer skipped it ("Skipped", "Outside calling hours"). */
    note: text('note'),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    foreignKey({
      name: 'dial_session_item_session_fk',
      columns: [table.organizationId, table.sessionId],
      foreignColumns: [dialSession.organizationId, dialSession.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'dial_session_item_contact_fk',
      columns: [table.organizationId, table.contactId],
      foreignColumns: [contact.organizationId, contact.id],
    }).onDelete('cascade'),
    // A contact appears once per session.
    unique('dial_session_item_session_contact_unique').on(table.sessionId, table.contactId),
    check(
      'dial_session_item_status_check',
      sql`${table.status} in ('pending', 'calling', 'done', 'skipped')`,
    ),
    check('dial_session_item_organization_id_not_empty', sql`${table.organizationId} <> ''`),
    index('dial_session_item_order_idx').on(table.organizationId, table.sessionId, table.position),
  ],
);

export type DialSessionRow = typeof dialSession.$inferSelect;
export type DialSessionItemRow = typeof dialSessionItem.$inferSelect;
