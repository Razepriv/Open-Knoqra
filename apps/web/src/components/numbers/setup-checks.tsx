import { Panel } from '@knoqra/ui';
import { Link } from '@tanstack/react-router';
import { ExternalLink } from 'lucide-react';
import { useSenders } from '../../lib/inbox';
import { type MicState, useMicPermission } from '../../lib/mic-permission';
import type { CheckStatus } from '../../lib/numbers';
import {
  editionProvidesNumbers,
  type PhoneLine,
  phoneLine,
  type Setup,
  type SetupCheck,
} from '../../lib/setup';
import { smsReceiveOnly, smsSendingCopy, usRegistrationFromCheck } from '../../lib/sms-status';
import { focusRing } from '../../lib/ui-classes';
import { useMediaQuery } from '../../lib/use-media-query';
import { SetupStepLink } from '../setup/setup-step-link';
import { sectionHeading } from '../usage/usage-layout';
import { CHECK_ROW_HEIGHT as ROW_HEIGHT } from './numbers-skeletons';
import { StatusBadge } from './status-icon';

const actionClass = `inline-flex h-[34px] shrink-0 items-center gap-2 rounded-full border border-[color:var(--pillBorder)] bg-[color:var(--pill)] px-3 font-medium text-[13px] text-[color:var(--text)] leading-none [box-shadow:var(--pillShadow)] ${focusRing}`;

/** Shared by real and placeholder rows so the page does not shift when checks arrive. */

export interface CheckRow {
  id: string;
  status: CheckStatus;
  title: string;
  detail: string;
  fix: SetupCheck['fix'] | 'mic';
}

/** The browser's own microphone check, shown beside the server's. */
export function micCheck(state: MicState): CheckRow {
  const base = { id: 'mic', title: 'Microphone', fix: null } as const;
  if (state === 'granted') {
    return { ...base, status: 'pass', detail: 'This browser can use your microphone.' };
  }
  if (state === 'denied') {
    return {
      ...base,
      status: 'fail',
      detail: 'Microphone access is blocked for KNOQRA.',
      fix: 'mic',
    };
  }
  if (state === 'checking') {
    // No action yet: a "Continue" that vanishes once the browser answers "granted" is a link the
    // reader can reach for and miss.
    return { ...base, status: 'pending', detail: 'Checking microphone access.' };
  }
  if (state === 'unsupported') {
    return {
      ...base,
      status: 'pending',
      detail: "This browser can't report microphone access.",
    };
  }
  return {
    ...base,
    status: 'pending',
    detail: 'KNOQRA has not asked for your microphone yet.',
    fix: { kind: 'wizard', step: 'audio' },
  };
}

function CheckAction({ row }: { row: CheckRow }) {
  const { fix, status } = row;
  if (!fix || status === 'pass') return null;
  if (fix === 'mic') {
    return (
      <Link to="/setup" search={{ step: 'audio' }} className={actionClass}>
        How to allow
      </Link>
    );
  }
  if (fix.kind === 'external') {
    return (
      <a href={fix.href} target="_blank" rel="noopener noreferrer" className={actionClass}>
        {fix.label}
        <ExternalLink size={14} strokeWidth={1.75} aria-hidden="true" />
      </a>
    );
  }
  const label = status === 'fail' ? 'Fix' : 'Continue';
  return (
    <SetupStepLink step={fix.step} numbersLabel={label} className={actionClass}>
      {label}
    </SetupStepLink>
  );
}

/**
 * The server's checks this build shows. When the edition provides numbers, the workspace has no
 * phone provider key of its own to save, so the credential check is left out.
 */
function shownChecks(checks: readonly SetupCheck[]): SetupCheck[] {
  return editionProvidesNumbers()
    ? checks.filter((check) => check.id !== 'credential')
    : [...checks];
}

/**
 * A check in the words of the workspace's `PhoneLine`. The server writes them for a workspace with
 * a provider account of its own; one on the edition's numbers is never sent to a provider account,
 * or to Meta's developer pages to bring its own WhatsApp number: the Inbox enables WhatsApp there.
 */
export function checkForLine(
  check: SetupCheck,
  line: PhoneLine,
  /** `smsReceiveOnly` of the senders list: every text is held, whoever it is to. */
  receiveOnly = false,
): SetupCheck {
  // One message about texting, whoever the line belongs to, and no link: US registration is
  // started from the Inbox's channels, which the message does not need to send people to.
  if (check.id === 'ten_dlc') {
    const status = usRegistrationFromCheck(check.status);
    return {
      ...check,
      title: 'US texting registration',
      detail: smsSendingCopy(status, receiveOnly),
      fix: null,
    };
  }
  if (line === 'own_provider') return check;
  if (check.id === 'whatsapp' && check.fix?.kind === 'external') {
    return {
      ...check,
      fix: { kind: 'external', href: '/inbox', label: 'Enable WhatsApp in the Inbox' },
    };
  }
  return check;
}

function CheckList({ rows }: { rows: readonly CheckRow[] }) {
  return (
    <ul className="flex flex-col gap-3">
      {rows.map((row) => (
        <li
          key={row.id}
          className={`${ROW_HEIGHT} flex flex-wrap items-center gap-x-4 gap-y-2 rounded-[20px] bg-[color:var(--cell)] p-4`}
        >
          <div className="w-[92px]">
            <StatusBadge status={row.status} />
          </div>
          <div className="min-w-[200px] flex-1">
            <p className="font-medium text-[15px]">{row.title}</p>
            <p className="text-[13px] text-[color:var(--muted)] leading-snug">{row.detail}</p>
          </div>
          <CheckAction row={row} />
        </li>
      ))}
    </ul>
  );
}

/** Below Tailwind's sm breakpoint. */
const PHONE_QUERY = '(max-width: 639px)';

export function SetupChecks({ setup }: { setup: Setup }) {
  const mic = useMicPermission();
  const line = phoneLine(setup.credentialSource);
  const senders = useSenders();
  const receiveOnly = smsReceiveOnly(senders.data?.items);
  const rows: CheckRow[] = [
    ...shownChecks(setup.checks).map((check) => checkForLine(check, line, receiveOnly)),
    micCheck(mic.state),
  ];
  const passing = rows.filter((row) => row.status === 'pass').length;
  // Only on a phone: there the computer-only checks sit behind a fold. A computer shows them all.
  const phone = useMediaQuery(PHONE_QUERY);
  return (
    <section aria-labelledby="setup-checks-heading">
      <Panel className="flex flex-col gap-4 p-5 sm:p-6">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 id="setup-checks-heading" className={sectionHeading}>
            Setup checks
          </h2>
          <p
            aria-live="polite"
            className="font-[family-name:var(--font-mono)] text-[12px] text-[color:var(--muted)]"
          >
            {`${passing} of ${rows.length} checks pass`}
          </p>
        </div>
        {line === 'get_number' && phone ? (
          <>
            {/* Someone getting a number on a phone does not need the computer-only checks yet. The
                count above still covers every check. */}
            <CheckList rows={rows.filter((row) => row.id === 'number')} />
            <details className="group">
              <summary className="cursor-pointer font-medium text-[13px] text-[color:var(--muted)] underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-[color:var(--line)] focus-visible:outline-offset-2 max-sm:flex max-sm:min-h-11 max-sm:items-center">
                Checks for calling from a computer
              </summary>
              <div className="mt-3">
                <CheckList rows={rows.filter((row) => row.id !== 'number')} />
              </div>
            </details>
          </>
        ) : (
          <CheckList rows={rows} />
        )}
      </Panel>
    </section>
  );
}
