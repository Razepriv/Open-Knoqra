import { useState } from 'react';
import {
  type CallAttestation,
  type CallPreflight,
  callErrorMessage,
  usePreflight,
} from '../../lib/calls';
import { useVoiceStatus } from '../../lib/voice-connection';
import type { DialCheck } from './dial-state-banner';

/**
 * The pre-call check for one contact or number and the person's answer to it, shared by the dialer
 * and the power dialer. The answer (the "I'm authorized" box, or a call guard's reason) belongs to
 * that contact or number: for any other it has to be given again. The server checks it all again.
 */
export function useDialCheck({
  contactId,
  to,
}: {
  contactId?: string | undefined;
  to?: string | undefined;
}) {
  const checkKey = `${contactId ?? ''}|${to ?? ''}`;
  const [confirmedFor, setConfirmedFor] = useState<string | null>(null);
  const confirmed = confirmedFor === checkKey;
  const [attestationFor, setAttestationFor] = useState<{
    key: string;
    value: CallAttestation;
  } | null>(null);
  const attestation = attestationFor?.key === checkKey ? attestationFor.value : null;

  const preflight = usePreflight(contactId ? { contactId } : to ? { to } : {});
  const hasInput = Boolean(contactId || to);
  const data = preflight.data;
  const matches =
    hasInput &&
    data !== undefined &&
    !preflight.isPlaceholderData &&
    (contactId ? data.contact?.id === contactId : data.to === to);

  const voiceStatus = useVoiceStatus();
  const paused = voiceStatus.data?.paused === true;
  const check = dialCheck({
    paused,
    notSetUp: voiceStatus.data?.provider === 'none',
    statusPending: voiceStatus.isPending,
    hasInput,
    preflight,
    matches,
  });
  const ready: CallPreflight | null = check.kind === 'ready' ? check.preflight : null;
  const decision = ready?.decision ?? null;
  // An API deployed before this Desk sends no `guard`: treat it as none.
  const guard = ready?.guard ?? null;
  // A call guard refuses for now (calling hours, the daily cap) or asks for a reason; a chosen
  // reason is also the "I'm authorized" confirmation.
  const guardAllows =
    guard === null || (guard.code === 'us_call_confirmation_required' && attestation !== null);
  const allowed =
    ready !== null &&
    decision !== null &&
    decision.outcome !== 'blocked' &&
    (decision.outcome !== 'needs_review' || confirmed || attestation !== null) &&
    guardAllows &&
    ready.spend.outcome !== 'stop';

  return {
    paused,
    /** The number the server would call, once it has answered for this contact or number. */
    preflightTo: matches ? data.to : null,
    /** The check allows the call, with the person's answer where it asks for one. */
    allowed,
    /** That answer, as the call request takes it. */
    review: {
      reviewConfirmed: confirmed || attestation !== null,
      ...(attestation === null ? {} : { attestation }),
    },
    /** Forgets the answer. */
    clear: () => {
      setConfirmedFor(null);
      setAttestationFor(null);
    },
    /** For `DialStateBanner`. */
    banner: {
      check,
      confirmed,
      onConfirmedChange: (on: boolean) => setConfirmedFor(on ? checkKey : null),
      attestation,
      onAttestationChange: (value: CallAttestation) => setAttestationFor({ key: checkKey, value }),
    },
  };
}

/**
 * Where the pre-call check stands. Status `none` means no provider can place calls, so the dialer
 * asks to set calling up instead, or, when the status says `paused`, says calling is paused. While
 * the status loads, the check skeleton shows. A status that fails to load does not block: the
 * server refuses the call itself.
 */
function dialCheck({
  paused,
  notSetUp,
  statusPending,
  hasInput,
  preflight,
  matches,
}: {
  paused: boolean;
  notSetUp: boolean;
  statusPending: boolean;
  hasInput: boolean;
  preflight: ReturnType<typeof usePreflight>;
  matches: boolean;
}): DialCheck {
  if (paused) return { kind: 'paused' };
  if (notSetUp) return { kind: 'setup' };
  // Until the status is known, the shaped skeleton holds the place: no hint that then jumps.
  if (statusPending) return { kind: 'checking' };
  if (!hasInput) return { kind: 'empty' };
  if (preflight.isError && !preflight.data) {
    return {
      kind: 'error',
      message: callErrorMessage(preflight.error),
      retry: () => void preflight.refetch(),
    };
  }
  return matches && preflight.data
    ? { kind: 'ready', preflight: preflight.data }
    : { kind: 'checking' };
}
