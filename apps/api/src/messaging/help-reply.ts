import { BRAND_NAME, BRAND_URL } from '@knoqra/brand';
import type { Database } from '@knoqra/db';
import type { Env } from '../env';
import { logger } from '../lib/logger';
import { sendKeywordReply } from './send';

/**
 * The answer to HELP or INFO by SMS, which US carriers expect (10DLC): the brand, what the texts
 * are, the rates line, how to opt out and where to get help. One SMS segment: plain GSM
 * characters, at most 160. The campaign's help message must say the same.
 */
export const HELP_REPLY = `${BRAND_NAME}: replies and updates for people who contacted this number. Msg & data rates may apply. Reply STOP to opt out. Help: ${BRAND_URL}/contact/`;

/** At most one HELP reply per conversation in this window, so a repeat or a loop costs one text. */
export const HELP_REPLY_EVERY_MS = 10 * 60_000;

const CLIENT_ID_PREFIX = 'help-reply:';

/** One reply per HELP text: the inbound message's own id, so a replay never sends twice. */
export const helpReplyClientId = (inboundMessageId: string): string =>
  `${CLIENT_ID_PREFIX}${inboundMessageId}`;

/**
 * Whether a HELP text to this business number gets the reply: only KNOQRA's own numbers, listed
 * in SMS_HELP_REPLY_FROM. Every other workspace's number answers nothing, so no customer's
 * contact gets a text in KNOQRA's name or a charge for one. Unset: no number answers.
 */
export function answersHelp(
  env: Pick<Env, 'SMS_HELP_REPLY_FROM'>,
  businessNumber: string,
): boolean {
  const listed = env.SMS_HELP_REPLY_FROM;
  if (!listed) return false;
  return listed
    .split(',')
    .map((n) => n.trim())
    .some((n) => n !== '' && n === businessNumber);
}

/**
 * After the HELP text is committed: answers it on its conversation through the normal send path
 * (`sendKeywordReply`), once per conversation in HELP_REPLY_EVERY_MS (checked under the
 * conversation's lock). A refusal (opted out, Do not contact, US texting not registered, no
 * credit) or a failure is logged with ids only, never thrown: the inbound text is already kept.
 */
export async function sendHelpReply(
  db: Database,
  env: Env,
  orgId: string,
  help: { conversationId: string; inboundMessageId: string },
  fetchImpl?: typeof fetch,
  now: Date = new Date(),
): Promise<void> {
  const { conversationId, inboundMessageId } = help;
  try {
    const result = await sendKeywordReply(
      { db, env, orgId, ...(fetchImpl ? { fetch: fetchImpl } : {}) },
      conversationId,
      { clientMessageId: helpReplyClientId(inboundMessageId), body: HELP_REPLY },
      { clientIdPrefix: CLIENT_ID_PREFIX, withinMs: HELP_REPLY_EVERY_MS, now },
    );
    if (result.kind === 'error') {
      logger.info('messaging.help_reply_not_sent', { orgId, conversationId, code: result.code });
      return;
    }
    if (result.kind === 'replayed') {
      logger.info('messaging.help_reply_skipped', {
        orgId,
        conversationId,
        recent: result.message.id,
      });
      return;
    }
    logger.info('messaging.help_reply', {
      orgId,
      conversationId,
      messageId: result.message.id,
      status: result.message.status,
    });
  } catch (error) {
    logger.warn('messaging.help_reply_failed', { orgId, conversationId, error });
  }
}
