import { contact, conversation, withTenant } from '@knoqra/db';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { ApiExtension, ContactsMergedEvent } from '../src/extensions';
import { ensureConversation } from '../src/messaging/store';
import { mergeInto } from '../src/routes/contact-duplicates';
import { get, signUp, uniqueEmail, withAppDb } from './helpers';

type MeBody = { data: { organization: { id: string }; user: { id: string } } };

async function workspaceWithPair(label: string) {
  const cookie = await signUp(uniqueEmail(label), 'Merge Owner');
  const me = ((await (await get('/api/v1/me', cookie)).json()) as MeBody).data;
  const orgId = me.organization.id;
  const [target, source] = await withAppDb((db) =>
    withTenant(db, orgId, (tx) =>
      tx
        .insert(contact)
        .values([
          { organizationId: orgId, displayName: 'Target', phoneE164: '+12025550161' },
          { organizationId: orgId, displayName: 'Source', phoneE164: '+12025550162' },
        ])
        .returning(),
    ),
  );
  if (!target || !source) throw new Error('contacts not seeded');
  const threads = await withAppDb((db) =>
    withTenant(db, orgId, async (tx) => ({
      targetSms: await ensureConversation(tx, orgId, target.id, 'sms'),
      sourceSms: await ensureConversation(tx, orgId, source.id, 'sms'),
      sourceWhatsapp: await ensureConversation(tx, orgId, source.id, 'whatsapp'),
    })),
  );
  return { orgId, userId: me.user.id, target, source, threads };
}

describe('contactsMerged', () => {
  it('runs once inside the merge, before the folded thread is deleted', async () => {
    const w = await workspaceWithPair('merge-hook');
    const seen: { event: ContactsMergedEvent; foldedStillThere: boolean }[] = [];
    const recorder: ApiExtension = {
      name: 'recorder',
      contactsMerged: async (tx, event) => {
        const folded = event.conversations.folded[0]?.from ?? '';
        const rows = await tx
          .select({ id: conversation.id })
          .from(conversation)
          .where(eq(conversation.id, folded));
        seen.push({ event, foldedStillThere: rows.length === 1 });
      },
    };

    const result = await withAppDb((db) =>
      withTenant(db, w.orgId, (tx) =>
        mergeInto(
          tx,
          { orgId: w.orgId, userId: w.userId, role: 'owner' },
          w.target.id,
          w.source.id,
          [recorder],
        ),
      ),
    );

    expect(result.kind).toBe('merged');
    expect(seen).toEqual([
      {
        event: {
          orgId: w.orgId,
          targetId: w.target.id,
          sourceId: w.source.id,
          conversations: {
            moved: [w.threads.sourceWhatsapp.id],
            folded: [{ from: w.threads.sourceSms.id, into: w.threads.targetSms.id }],
          },
        },
        foldedStillThere: true,
      },
    ]);
    const gone = await withAppDb((db) =>
      withTenant(db, w.orgId, (tx) =>
        tx.select().from(conversation).where(eq(conversation.id, w.threads.sourceSms.id)),
      ),
    );
    expect(gone).toHaveLength(0);
  });

  it('rolls the whole merge back when an extension throws', async () => {
    const w = await workspaceWithPair('merge-hook-throw');
    const failing: ApiExtension = {
      name: 'failing',
      contactsMerged: async () => {
        throw new Error('edition rows could not follow the merge');
      },
    };
    await expect(
      withAppDb((db) =>
        withTenant(db, w.orgId, (tx) =>
          mergeInto(
            tx,
            { orgId: w.orgId, userId: w.userId, role: 'owner' },
            w.target.id,
            w.source.id,
            [failing],
          ),
        ),
      ),
    ).rejects.toThrow('edition rows could not follow the merge');
    const [source] = await withAppDb((db) =>
      withTenant(db, w.orgId, (tx) => tx.select().from(contact).where(eq(contact.id, w.source.id))),
    );
    expect(source?.mergedIntoId).toBeNull();
  });
});
