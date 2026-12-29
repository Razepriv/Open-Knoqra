/**
 * The ready-made WhatsApp templates a workspace is offered when WhatsApp connects. They are never
 * submitted unasked: an owner or admin picks them and the server sends them to Meta. The business
 * name is written into the text, contact fields fill in from the contact, and numbered blanks are
 * typed when sending. Each one follows Meta's rules as read today: no blank at the start or end,
 * none side by side, few blanks for the length, and the utility ones tied to something the person
 * did.
 */

export const STARTER_KEYS = ['missed_call', 'follow_up', 'hello', 'continue_chat'] as const;
export type StarterKey = (typeof STARTER_KEYS)[number];

export interface StarterTemplate {
  key: StarterKey;
  /** The template's name in KNOQRA; its WhatsApp name is the key. */
  name: string;
  category: 'utility' | 'marketing';
  /** The message, with the business name in, contact fields by name and typed blanks numbered. */
  body: (business: string) => string;
  /** Meta's example for each typed blank. */
  examples: Readonly<Record<string, string>>;
  /** What each typed blank is, in words, for the preview. */
  blanks: Readonly<Record<string, string>>;
  /** The button: a call to the WhatsApp number, a link to the website, or none. */
  button: 'call' | 'link' | null;
  /** WhatsApp doesn't deliver marketing templates to US numbers. */
  reachesUs: boolean;
  /** When to send it, shown with the offer. */
  note: string;
}

export const STARTERS: readonly StarterTemplate[] = [
  {
    key: 'missed_call',
    name: 'Missed call',
    category: 'utility',
    body: (business) =>
      `Hi, this is ${business}. We saw a missed call from you on {{1}}. Tell us here what you need, or use the call button to try us again.`,
    examples: { '1': 'Monday at 2:15 PM' },
    blanks: { '1': 'when the call came in' },
    button: 'call',
    reachesUs: true,
    note: 'For callers who agreed to hear from you on WhatsApp. The button calls your number.',
  },
  {
    key: 'follow_up',
    name: 'Follow up',
    category: 'utility',
    body: (business) =>
      `Hi {{first_name}}, thanks for talking with ${business} on {{1}}. The details we promised are behind the button below. Any questions, just reply to this message.`,
    examples: { '1': 'March 3' },
    blanks: { '1': 'the date you talked' },
    button: 'link',
    reachesUs: true,
    note: 'After a call or a visit. The button opens a page on your website; you type the rest of its link when sending.',
  },
  {
    key: 'hello',
    name: 'Hello',
    category: 'marketing',
    body: (business) =>
      `Hi {{first_name}}, it's ${business}. Save this number: if you ever need us, send a message here and we'll get back to you.`,
    examples: {},
    blanks: {},
    button: null,
    reachesUs: false,
    note: "A marketing template: WhatsApp doesn't deliver it to US numbers.",
  },
  {
    key: 'continue_chat',
    name: 'Continue chat',
    category: 'utility',
    body: (business) =>
      `Hi {{first_name}}, it's ${business}. On {{1}} you asked to carry on our chat over WhatsApp, and this is our number. Reply whenever it suits you.`,
    examples: { '1': 'March 3' },
    blanks: { '1': 'the date they asked' },
    button: null,
    reachesUs: true,
    note: 'Only for people who asked to carry on over WhatsApp. Sent to anyone else, Meta can count it against your business.',
  },
];

export function starterOf(key: string): StarterTemplate | undefined {
  return STARTERS.find((starter) => starter.key === key);
}

/** The label for a starter's link button and call button. */
export const STARTER_BUTTON_TEXT = { call: 'Call us', link: 'See details' } as const;

export const STARTER_BUSINESS_MAX = 60;

/** Why a business name can't go into the starters' text, or null when it can. */
export function starterBusinessProblem(business: string): string | null {
  const name = business.trim();
  if (name === '') return 'Add your business name.';
  if (name.length > STARTER_BUSINESS_MAX) {
    return `Keep the business name to ${STARTER_BUSINESS_MAX} characters.`;
  }
  if (/[{}]/.test(name)) return "The business name can't have { or }.";
  if (/[\r\n\u2028\u2029]/.test(name)) return 'Keep the business name on one line.';
  if (/\b(?:https?:\/\/|www\.)/i.test(name) || /\.[a-z]{2,}(?:\/|$)/i.test(name)) {
    return "Leave links out of the business name: WhatsApp doesn't allow them in the text.";
  }
  return null;
}

/**
 * The website a follow_up link button opens, as `https://host`, or a reason it can't be used. A
 * bare host gets https; a plain http address is refused (WhatsApp wants https).
 */
export function starterWebsite(
  input: string,
): { ok: true; origin: string } | { ok: false; reason: string } {
  const text = input.trim();
  if (text === '') return { ok: false, reason: 'Add your website for the "See details" button.' };
  if (/^http:\/\//i.test(text)) {
    return { ok: false, reason: 'Use the https address of your website.' };
  }
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return { ok: false, reason: "That doesn't look like a website address." };
  }
  if (url.protocol !== 'https:' || !url.hostname.includes('.') || url.username || url.password) {
    return { ok: false, reason: "That doesn't look like a website address." };
  }
  return { ok: true, origin: `https://${url.host.toLowerCase()}` };
}

/** A starter's text with its blanks in words: "[first name]", "[when the call came in]". */
export function starterPreview(starter: StarterTemplate, business: string): string {
  return starter
    .body(business.trim() || 'your business')
    .replace(/\{\{([^{}]*)\}\}/g, (whole, inner: string) => {
      const key = inner.trim();
      if (key === 'first_name') return '[first name]';
      const words = starter.blanks[key];
      return words ? `[${words}]` : whole;
    });
}

/**
 * A starter's preview split at the business name, for a client that lets the name be edited
 * without the wording: `before + business + after`.
 */
export function starterPreviewParts(starter: StarterTemplate): { before: string; after: string } {
  const marker = '\u0000';
  const text = starterPreview({ ...starter, body: () => starter.body(marker) }, marker);
  const at = text.indexOf(marker);
  return { before: text.slice(0, at), after: text.slice(at + marker.length) };
}
