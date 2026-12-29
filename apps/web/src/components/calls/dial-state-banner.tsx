import { Button } from '@knoqra/ui';
import { Link } from '@tanstack/react-router';
import {
  Ban,
  CircleGauge,
  Clock,
  PhoneOff,
  Receipt,
  ShieldAlert,
  ShieldCheck,
  Timer,
} from 'lucide-react';
import type { CSSProperties } from 'react';
import { deskSlot } from '../../extensions';
import {
  ATTESTATION_LABELS,
  type CallAttestation,
  type CallGuard,
  type CallPreflight,
  guardCopy,
  spendNoteCopy,
  VOICE_PAUSED_COPY,
} from '../../lib/calls';
import { blockedReasonCopy } from '../../lib/dial';
import { formatMicros } from '../../lib/money';
import { editionProvidesNumbers, GET_NUMBER_ANCHOR } from '../../lib/setup-steps';
import { textPill } from '../../lib/ui-classes';
import { CheckboxField } from '../checkbox-field';
import { DialCheckSkeleton } from './call-skeletons';

/** Where the dialer's pre-call check stands for what is in the number field. */
export type DialCheck =
  | { kind: 'setup' }
  | { kind: 'paused' }
  | { kind: 'empty' }
  | { kind: 'checking' }
  | { kind: 'error'; message: string; retry: () => void }
  | { kind: 'ready'; preflight: CallPreflight };

export interface DialStateBannerProps {
  check: DialCheck;
  confirmed: boolean;
  onConfirmedChange: (confirmed: boolean) => void;
  /** The reason chosen for a US call a call guard asks about, or null. */
  attestation: CallAttestation | null;
  onAttestationChange: (attestation: CallAttestation) => void;
  /** Clears the dialer, for "Choose another number". Without it (a call list) there is no button. */
  onReset?: (() => void) | undefined;
}

const card = 'flex flex-col gap-2 rounded-[20px] px-4 py-[14px]';
const title = 'flex items-center gap-2 font-semibold text-[15px] leading-[1.3]';
const body = 'text-[13px] leading-[1.45]';
const chip =
  'inline-flex h-7 items-center gap-[5px] whitespace-nowrap rounded-[14px] bg-[color:var(--cell)] px-[10px] font-[family-name:var(--font-mono)] font-medium text-[11px] leading-none';

/** The amber stripe of the design's review state, mixed from the warn dot token. */
const reviewStyle: CSSProperties = {
  background:
    'repeating-linear-gradient(135deg, color-mix(in srgb, var(--dot-warn) 16%, transparent) 0 8px, color-mix(in srgb, var(--dot-warn) 7%, transparent) 8px 16px)',
  border: '1px solid color-mix(in srgb, var(--dot-warn) 45%, transparent)',
};

/**
 * When the workspace has no voice provider, a setup prompt that links to Settings › Voice, or to
 * Numbers when the edition provides numbers; when its connection is paused, a plain note with no
 * link (there is nothing to set up).
 * Otherwise, what the server says about calling this number now: plain (allowed, with the hold it takes),
 * blocked (red stripe, Call disabled), or needs review (a required checkbox). Spend warnings sit
 * under it. Nothing here decides anything; the dialer reads the same preflight to enable Call.
 */
export function DialStateBanner({
  check,
  confirmed,
  onConfirmedChange,
  attestation,
  onAttestationChange,
  onReset,
}: DialStateBannerProps) {
  if (check.kind === 'setup') {
    // An edition that provides numbers sets calling up with the number it sells.
    const getNumber = editionProvidesNumbers();
    return (
      <div className={`${card} bg-[color:var(--cell)]`}>
        <p className={`${body} flex items-start gap-2`}>
          <PhoneOff size={16} strokeWidth={1.75} aria-hidden="true" className="mt-px shrink-0" />
          <span>
            {getNumber
              ? 'Calling is not set up. Get a number to place calls.'
              : 'Calling is not set up. Connect a provider in Settings to place calls.'}
          </span>
        </p>
        {getNumber ? (
          <Link to="/numbers" hash={GET_NUMBER_ANCHOR} className={`${textPill} self-start`}>
            Get a number
          </Link>
        ) : (
          <Link to="/settings" hash="connectors" className={`${textPill} self-start`}>
            Open connectors
          </Link>
        )}
      </div>
    );
  }
  if (check.kind === 'paused') {
    return (
      <div className={`${card} bg-[color:var(--cell)]`}>
        <p className={`${body} flex items-start gap-2`}>
          <PhoneOff size={16} strokeWidth={1.75} aria-hidden="true" className="mt-px shrink-0" />
          <span>{VOICE_PAUSED_COPY}</span>
        </p>
      </div>
    );
  }
  if (check.kind === 'empty') {
    return (
      <p className="text-center text-[13px] text-[color:var(--muted)] leading-snug">
        Type a number or a name, or use the keypad.
      </p>
    );
  }
  if (check.kind === 'checking') {
    return <DialCheckSkeleton />;
  }
  if (check.kind === 'error') {
    return (
      <div role="alert" className={`${card} bg-[color:var(--cell)]`}>
        <span className={body}>{check.message}</span>
        <Button variant="ghost" className="self-start" onClick={check.retry}>
          Try again
        </Button>
      </div>
    );
  }
  const { decision, spend, reserveMicros, includedMinutes, contact, rate } = check.preflight;
  // An edition's call guard: not now (calling hours, the daily cap), or a reason to choose. An API
  // deployed before this Desk sends no `guard`: treat it as none.
  const guard: CallGuard | null = check.preflight.guard ?? null;
  const blocked = decision?.outcome === 'blocked';
  const asks = !blocked && guard?.code === 'us_call_confirmation_required' ? guard : null;
  const refuses =
    !blocked && guard !== null && guard.code !== 'us_call_confirmation_required' ? guard : null;
  // A per-destination price, when the edition prices calls that way (extensions.ts).
  const DialRateNote = deskSlot('DialRateNote');
  return (
    <div className="flex flex-col gap-2">
      {decision?.outcome === 'blocked' ? (
        <div
          role="alert"
          className={`${card} border border-[color:var(--blocked-border)] [background:var(--blocked-stripe)]`}
        >
          <span className={title}>
            <Ban size={17} strokeWidth={1.75} aria-hidden="true" />
            This call is blocked.
          </span>
          <span className={body}>
            {blockedReasonCopy(decision.reason)} Nothing was dialed or charged.
          </span>
          <div className="flex flex-wrap gap-2">
            {contact ? (
              <Link
                to="/contacts/$contactId"
                params={{ contactId: contact.id }}
                className={textPill}
              >
                View permissions
              </Link>
            ) : null}
            {onReset ? (
              <button type="button" onClick={onReset} className={textPill}>
                Choose another number
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
      {refuses ? <GuardRefusal guard={refuses} onReset={onReset} /> : null}
      {asks ? (
        <GuardConfirmation guard={asks} attestation={attestation} onChange={onAttestationChange} />
      ) : null}
      {decision?.outcome === 'needs_review' && guard === null ? (
        <div className={card} style={reviewStyle}>
          <span className={title}>
            <ShieldAlert size={17} strokeWidth={1.75} aria-hidden="true" />
            Confirm you're authorized before calling.
          </span>
          <span className={body}>
            {contact
              ? 'There is no call consent on file for this contact.'
              : "It isn't in your contacts and has no consent history."}{' '}
            Call only numbers you own or are authorized to call.
          </span>
          <CheckboxField
            id="dial-review"
            label="I'm authorized to call this number"
            required
            checked={confirmed}
            onChange={(event) => onConfirmedChange(event.target.checked)}
          />
        </div>
      ) : null}
      {decision?.outcome === 'allowed' && guard === null ? (
        <div className="flex flex-wrap justify-center gap-[6px]">
          <span className={chip}>
            <ShieldCheck size={12} strokeWidth={1.75} aria-hidden="true" />
            Consent on file
          </span>
          {includedMinutes > 0 ? (
            <span className={chip}>
              <Timer size={12} strokeWidth={1.75} aria-hidden="true" />
              Uses included minutes first
            </span>
          ) : null}
          {reserveMicros > 0 ? (
            <span className={chip}>
              <Receipt size={12} strokeWidth={1.75} aria-hidden="true" />
              {`Holds ${formatMicros(reserveMicros)} while the call runs`}
            </span>
          ) : null}
        </div>
      ) : null}
      {rate && DialRateNote && decision?.outcome !== 'blocked' ? (
        <DialRateNote rate={rate} />
      ) : null}
      <SpendNote outcome={spend.outcome} reason={spend.reason} />
    </div>
  );
}

function SpendNote({ outcome, reason }: CallPreflight['spend']) {
  const message = spendNoteCopy(outcome, reason);
  if (message === null) return null;
  const stop = outcome === 'stop';
  return (
    <p
      role={stop ? 'alert' : 'status'}
      className={`flex items-center gap-2 rounded-[16px] px-3 py-2 text-[13px] leading-snug ${
        stop
          ? 'border border-[color:var(--blocked-border)] [background:var(--blocked-stripe)]'
          : 'bg-[color:var(--cell)]'
      }`}
    >
      <CircleGauge size={15} strokeWidth={1.75} aria-hidden="true" />
      {message}
    </p>
  );
}

/** Not now: outside calling hours, or the number's daily limit. Says when, in our own words. */
function GuardRefusal({
  guard,
  onReset,
}: {
  guard: CallGuard;
  onReset?: (() => void) | undefined;
}) {
  const copy = guardCopy(guard);
  return (
    <div
      role="alert"
      className={`${card} border border-[color:var(--blocked-border)] [background:var(--blocked-stripe)]`}
    >
      <span className={title}>
        <Clock size={17} strokeWidth={1.75} aria-hidden="true" />
        {copy.title}
      </span>
      <span className={body}>{copy.body} Nothing was dialed or charged.</span>
      {onReset ? (
        <button type="button" onClick={onReset} className={`${textPill} self-start`}>
          Choose another number
        </button>
      ) : null}
    </div>
  );
}

/** A US call without call consent: the caller picks the reason that is saved with the call. */
function GuardConfirmation({
  guard,
  attestation,
  onChange,
}: {
  guard: CallGuard;
  attestation: CallAttestation | null;
  onChange: (attestation: CallAttestation) => void;
}) {
  const copy = guardCopy(guard);
  return (
    <fieldset className={card} style={reviewStyle}>
      <legend className="sr-only">{copy.title}</legend>
      <span className={title} aria-hidden="true">
        <ShieldAlert size={17} strokeWidth={1.75} aria-hidden="true" />
        {copy.title}
      </span>
      <span className={body}>{copy.body}</span>
      {guard.attestations.map((value) => (
        <label
          key={value}
          className="flex cursor-pointer items-center gap-3 font-medium text-[14px] leading-snug"
        >
          <input
            type="radio"
            name="dial-attestation"
            value={value}
            required
            checked={attestation === value}
            onChange={() => onChange(value)}
            className="size-[18px] shrink-0 cursor-pointer accent-[color:var(--accent)] focus-visible:outline-2 focus-visible:outline-[color:var(--line)] focus-visible:outline-offset-2"
          />
          {ATTESTATION_LABELS[value]}
        </label>
      ))}
    </fieldset>
  );
}
