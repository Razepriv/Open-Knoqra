/**
 * The one message the Desk gives about texting, wherever it shows it. Texts to Canada and other
 * countries send now; texts to US phones need US carrier registration, whose status follows.
 */
export type UsRegistration = 'not_started' | 'pending' | 'approved' | 'rejected';

const US_STATUS_WORD: Record<UsRegistration, string> = {
  not_started: 'not started',
  pending: 'pending',
  approved: 'approved',
  rejected: 'rejected',
};

/** The status on its own: "US registration pending". */
export function usRegistrationLabel(status: UsRegistration): string {
  return `US registration ${US_STATUS_WORD[status]}`;
}

/**
 * The server's answer in the senders list (`holdsEverySend`): every SMS sender holds back every
 * text, so SMS only receives (texts on KNOQRA numbers before US registration, for example). Not
 * loaded yet, no SMS sender, or an older server that leaves the field out: false, so nothing
 * changes from before.
 */
export function smsReceiveOnly(
  senders: readonly { channel: string; holdsEverySend?: boolean }[] | undefined,
): boolean {
  const sms = (senders ?? []).filter((sender) => sender.channel === 'sms');
  return sms.length > 0 && sms.every((sender) => sender.holdsEverySend === true);
}

/** What the Desk says wherever SMS only receives. Inbound texts are never hidden. */
export const SMS_RECEIVE_ONLY = {
  label: "Receive only · texts can't be sent yet",
  title: "Texts can't be sent from this number yet",
  body: 'Texts people send you still arrive and are kept here. You can call them instead.',
  line: "Texts people send you arrive here. Sending texts isn't available yet.",
} as const;

/**
 * The whole message for a number that can text: other countries, then US phones. A workspace whose
 * every text is held (`smsReceiveOnly`) is told that instead.
 */
export function smsSendingCopy(status: UsRegistration, receiveOnly = false): string {
  if (receiveOnly) return SMS_RECEIVE_ONLY.line;
  if (status === 'approved') return 'Texts to Canada, the US and other countries send.';
  return `Texts to Canada and other countries send. Texts to US phones need US registration: ${US_STATUS_WORD[status]}.`;
}

/** The US registration state from a setup check's status (the server's own word for it). */
export function usRegistrationFromCheck(status: string | undefined): UsRegistration {
  if (status === 'pass') return 'approved';
  if (status === 'pending') return 'pending';
  return 'not_started';
}

/** The US registration state from a number's registration record. */
export function usRegistrationFromNumber(
  status: 'registered' | 'pending' | 'none' | 'failed' | 'not_required',
): UsRegistration {
  if (status === 'registered' || status === 'not_required') return 'approved';
  if (status === 'pending') return 'pending';
  if (status === 'failed') return 'rejected';
  return 'not_started';
}
