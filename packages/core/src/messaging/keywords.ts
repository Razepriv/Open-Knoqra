const STOP = new Set([
  'STOP',
  'STOPALL',
  'UNSUBSCRIBE',
  'CANCEL',
  'END',
  'QUIT',
  'OPTOUT',
  'REVOKE',
]);
const START = new Set(['START', 'UNSTOP']);
/** The help keywords US carriers expect an answer to (10DLC). */
const HELP = new Set(['HELP', 'INFO']);

/** Classifies an inbound body as a single-token opt-out, opt-in or help keyword. */
export function classifyKeyword(body: string): 'stop' | 'start' | 'help' | null {
  const token = body
    .trim()
    .replace(/^[\s.,!?;:]+|[\s.,!?;:]+$/g, '')
    .toUpperCase();
  if (STOP.has(token)) return 'stop';
  if (START.has(token)) return 'start';
  if (HELP.has(token)) return 'help';
  return null;
}
