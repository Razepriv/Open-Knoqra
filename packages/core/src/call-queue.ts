import type { CallOutcome } from './call-state';
import { checkWindow } from './calling-window';
import type { PermissionStatus } from './consent';

/**
 * "Who should I call next?" Ranks a workspace's contacts for a person (or an agent preparing a
 * power dialer session for one). Pure: the API loads the facts (apps/api/src/services/call-queue.ts)
 * and this decides the order, with a reason a person can read next to each name.
 *
 * What it never does: put a contact who said stop, or whose number was wrong, in the queue.
 */

/** Calling hours in the contact's own time zone: 8:00 a.m. to 9:00 p.m. */
export const QUEUE_WINDOW_START_MINUTE = 8 * 60;
export const QUEUE_WINDOW_END_MINUTE = 21 * 60;

/** How long to leave a contact alone after a call that ended this way. */
export const COOLDOWN_MS: Record<'no_answer' | 'voicemail' | 'connected', number> = {
  no_answer: 4 * 60 * 60_000,
  voicemail: 24 * 60 * 60_000,
  connected: 7 * 24 * 60 * 60_000,
};

/** More than this many calls in 30 days without a conversation, and a contact drops down the list. */
export const MANY_ATTEMPTS = 6;

export interface QueueCandidate {
  contactId: string;
  displayName: string;
  company: string | null;
  phoneE164: string;
  /** IANA zone, or null when unknown. */
  timezone: string | null;
  tags: readonly string[];
  createdAt: Date;
  /** Consent on the manual call channel (undefined = nothing recorded). */
  consent: PermissionStatus | undefined;
  /** The earliest open task of this contact, if any. */
  dueTask: { id: string; title: string; dueAt: Date | null } | null;
  /** Outbound calls to this contact in the last 30 days. */
  attempts30d: number;
  /** The most recent finished outbound call, if any. */
  lastCall: { at: Date; outcome: CallOutcome | null } | null;
  /** True when any earlier call to this contact was marked a wrong number. */
  everWrongNumber: boolean;
}

export interface QueueItem {
  contactId: string;
  displayName: string;
  company: string | null;
  phoneE164: string;
  timezone: string | null;
  tags: readonly string[];
  score: number;
  priority: 'now' | 'today' | 'later';
  /** Plain-words reasons, strongest first: "Overdue task: Send the quote". */
  reasons: string[];
  /** Inside the calling hours of the contact's zone (or the zone is unknown). */
  callableNow: boolean;
  /** When the hours open, for a contact who cannot be called right now. */
  opensAt: Date | null;
  /** Consent is not recorded: a call needs the person to confirm first. */
  needsReview: boolean;
  dueTask: { id: string; title: string; dueAt: Date | null } | null;
}

export interface QueueResult {
  items: QueueItem[];
  /** Contacts left out, by why. */
  left: { noConsent: number; wrongNumber: number; coolingDown: number; closedHours: number };
}

export interface RankOptions {
  now?: Date;
  /** Keep contacts outside calling hours in the list (after those who can be called). Default false. */
  includeClosed?: boolean;
  /** Zone to use for a contact with none. Null treats such a contact as callable. */
  fallbackZone?: string | null;
  /** The most items to return. Default 50. */
  limit?: number;
}

const BLOCKED: readonly PermissionStatus[] = ['revoked', 'opted_out', 'do_not_contact'];
const DAY_MS = 24 * 60 * 60_000;

function title(task: { title: string }): string {
  return task.title.length > 60 ? `${task.title.slice(0, 57)}...` : task.title;
}

function cooldownFor(lastCall: QueueCandidate['lastCall'], now: Date): boolean {
  if (!lastCall) return false;
  const outcome = lastCall.outcome;
  const key =
    outcome === 'no_answer' || outcome === 'voicemail' || outcome === 'connected' ? outcome : null;
  return key !== null && now.getTime() - lastCall.at.getTime() < COOLDOWN_MS[key];
}

export function rankCallCandidates(
  candidates: readonly QueueCandidate[],
  options: RankOptions = {},
): QueueResult {
  const now = options.now ?? new Date();
  const limit = options.limit ?? 50;
  const left = { noConsent: 0, wrongNumber: 0, coolingDown: 0, closedHours: 0 };
  const items: QueueItem[] = [];

  for (const c of candidates) {
    if (c.consent !== undefined && BLOCKED.includes(c.consent)) {
      left.noConsent += 1;
      continue;
    }
    if (c.everWrongNumber || c.lastCall?.outcome === 'wrong_number') {
      left.wrongNumber += 1;
      continue;
    }

    const reasons: { points: number; text: string }[] = [];
    const due = c.dueTask?.dueAt ?? null;
    const dueNow = due !== null && due.getTime() <= now.getTime();
    const dueSoon = due !== null && !dueNow && due.getTime() - now.getTime() <= 12 * 60 * 60_000;

    // A task the person set for this contact outranks a cooldown: they asked to be reminded.
    if (cooldownFor(c.lastCall, now) && !dueNow) {
      left.coolingDown += 1;
      continue;
    }

    if (c.dueTask && dueNow && due) {
      const daysLate = Math.min(14, Math.floor((now.getTime() - due.getTime()) / DAY_MS));
      reasons.push({
        points: 100 + daysLate * 2,
        text: `${daysLate >= 1 ? 'Overdue' : 'Due'} task: ${title(c.dueTask)}`,
      });
    } else if (c.dueTask && dueSoon) {
      reasons.push({ points: 70, text: `Task due today: ${title(c.dueTask)}` });
    }

    const last = c.lastCall?.outcome;
    if (last === 'rescheduled' || last === 'follow_up') {
      reasons.push({
        points: 40,
        text: last === 'rescheduled' ? 'Asked to be called back' : 'Follow-up from the last call',
      });
    } else if (last === 'no_answer') {
      reasons.push({ points: 35, text: 'No answer last time, time to try again' });
    } else if (last === 'voicemail') {
      reasons.push({ points: 30, text: 'Left a voicemail, time to follow up' });
    } else if (last === 'connected') {
      reasons.push({ points: 10, text: 'Spoke last week, check in' });
    } else if (c.lastCall) {
      // Called, but nobody logged how it went (a dropped call, a closed tab).
      reasons.push({ points: 20, text: 'Called before, no outcome logged' });
    } else {
      const fresh = now.getTime() - c.createdAt.getTime() < DAY_MS;
      reasons.push({
        points: fresh ? 60 : 50,
        text: fresh ? 'New lead, not called yet (call fast)' : 'Never called',
      });
    }

    if (reasons.length === 0) continue; // Nothing says to call this contact now.

    const manyTries = c.attempts30d >= MANY_ATTEMPTS && last !== 'connected';
    if (manyTries) {
      reasons.push({
        points: -40,
        text: `${c.attempts30d} calls in 30 days without a conversation`,
      });
    }
    const needsReview = c.consent === undefined;
    if (needsReview)
      reasons.push({ points: -5, text: 'Consent not recorded: confirm before calling' });

    const zone = c.timezone ?? options.fallbackZone ?? null;
    let callableNow = true;
    let opensAt: Date | null = null;
    if (zone) {
      try {
        const window = checkWindow(now, zone, QUEUE_WINDOW_START_MINUTE, QUEUE_WINDOW_END_MINUTE);
        callableNow = window.open;
        opensAt = window.opensAt;
      } catch {
        // An unknown zone name: treat the contact as callable rather than hide them.
      }
    }
    if (!callableNow) {
      left.closedHours += 1;
      if (!options.includeClosed) continue;
    }

    const score = reasons.reduce((sum, r) => sum + r.points, 0) - (callableNow ? 0 : 1000);
    const positive = reasons.filter((r) => r.points > 0).sort((a, b) => b.points - a.points);
    const negative = reasons.filter((r) => r.points <= 0);
    items.push({
      contactId: c.contactId,
      displayName: c.displayName,
      company: c.company,
      phoneE164: c.phoneE164,
      timezone: c.timezone,
      tags: c.tags,
      score,
      priority: score >= 90 ? 'now' : score >= 40 ? 'today' : 'later',
      reasons: [...positive, ...negative].map((r) => r.text),
      callableNow,
      opensAt,
      needsReview,
      dueTask: c.dueTask,
    });
  }

  items.sort(
    (a, b) =>
      b.score - a.score ||
      a.displayName.localeCompare(b.displayName) ||
      a.contactId.localeCompare(b.contactId),
  );
  return { items: items.slice(0, limit), left };
}
