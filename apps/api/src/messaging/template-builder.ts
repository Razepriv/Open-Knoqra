import { isTemplatePlaceholder } from '@knoqra/core';
import { keepsLink, URL_MAX } from './template-fields';

/**
 * The WhatsApp template builder: a template written in KNOQRA, checked against Meta's rules before
 * it is submitted (each problem with a plain reason, so it is fixed before Meta's day-long review
 * rather than after), then turned into Meta's components.
 *
 * The body holds two kinds of blank:
 * - a contact field (`{{first_name}}`, `{{name}}`, `{{company}}`), filled in from the contact;
 * - a numbered blank (`{{1}}`, `{{2}}`), typed by the person sending.
 * Meta gets positional blanks `{{1}}` to `{{N}}` in order of first appearance. The stored body
 * keeps the contact fields by name and gives each typed blank its Meta number (see
 * mixedBodySlots), so a send fills both. The header may have one typed blank, a link button one
 * at the very end of its link; the footer and button labels have none.
 */

export const BUILDER_CATEGORIES = ['utility', 'marketing'] as const;
export type BuilderCategory = (typeof BUILDER_CATEGORIES)[number];

/** The languages the builder offers, as Meta codes them. */
export const BUILDER_LANGUAGES = [
  'en',
  'en_US',
  'en_GB',
  'es',
  'es_MX',
  'es_ES',
  'pt_BR',
  'pt_PT',
  'fr',
  'de',
  'it',
  'nl',
  'hi',
  'ar',
  'id',
  'tr',
  'fil',
] as const;

export type DraftButton =
  | { type: 'url'; text: string; url: string; example?: string | null | undefined }
  | { type: 'phone'; text: string; phone: string }
  | { type: 'quick_reply'; text: string };

/** A template as written in the builder. */
export interface TemplateDraft {
  /** KNOQRA's name for it; Meta's name is made from it (metaNameOf). */
  name: string;
  category: BuilderCategory;
  language: string;
  header: { text: string; example?: string | null | undefined } | null;
  body: string;
  /** An example for each blank, by its name or number (`first_name`, `1`). */
  examples: Record<string, string>;
  footer: string | null;
  buttons: DraftButton[];
}

/** Where a problem is: `name`, `body`, `header`, `footer`, `buttons`, `button.<i>`, `example.<key>`. */
export interface DraftProblem {
  field: string;
  message: string;
}

export interface DraftCheck {
  /** Each one stops the submission. */
  problems: DraftProblem[];
  /** Worth knowing; the template can still be submitted. */
  warnings: DraftProblem[];
}

export interface BuiltTemplate {
  metaName: string;
  /** The body KNOQRA stores: contact fields by name, typed blanks by their Meta number. */
  storedBody: string;
  components: Record<string, unknown>[];
}

export const BODY_MAX = 1024;
export const HEADER_MAX = 60;
export const FOOTER_MAX = 60;
export const BUTTON_TEXT_MAX = 25;
export const NAME_MAX = 60;
export const META_NAME_MAX = 512;
export const EXAMPLE_MAX = 200;
/** Our own rule, since Meta publishes none: at least this many words for each blank. */
export const WORDS_PER_BLANK = 3;
export const BUTTONS_MAX = 3;
export const LINK_BUTTONS_MAX = 2;

/** Examples for the contact fields, used when the draft gives none. */
const CONTACT_EXAMPLES: Readonly<Record<string, string>> = {
  first_name: 'Sam',
  name: 'Sam Lee',
  company: 'Acme',
};

/** Words in a name that make Meta look twice (Telnyx's and Meta's guides). */
const REVIEWED_WORDS = ['test', 'sample', 'demo', 'billing'];

/** Link shorteners and WhatsApp's own links: WhatsApp refuses them in a template's button. */
const BLOCKED_HOSTS = new Set([
  'bit.ly',
  'tinyurl.com',
  't.co',
  'goo.gl',
  'ow.ly',
  'is.gd',
  'buff.ly',
  'rebrand.ly',
  'cutt.ly',
  'shorturl.at',
  'rb.gy',
  't.ly',
  'tiny.cc',
  'bl.ink',
  's.id',
  'lnkd.in',
  'wa.me',
  'api.whatsapp.com',
  'chat.whatsapp.com',
]);

const TOKEN = /\{\{([^{}]*)\}\}/g;
const DIGITS = /^\d+$/;
const E164 = /^\+[1-9]\d{6,14}$/;
const LINK_IN_TEXT = /\b(?:https?:\/\/|www\.)\S/i;
const BREAK = /[\r\n\u0085\u2028\u2029]/;
const BREAK_OR_TAB = /[\t\r\n\u0085\u2028\u2029]/;
const THREE_BREAKS = /\n[ \t]*\n[ \t]*\n/;
const FIVE_SPACES = / {5,}/;
const WORD = /[\p{L}\p{N}]+/gu;
const EMOJI = /\p{Extended_Pictographic}/u;
const FORMATTING = /[*_~`]/;
const IP_HOST = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:.]+\])$/i;

/** Meta's name for a template: lowercase letters, digits and underscores, from KNOQRA's name. */
export function metaNameOf(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, META_NAME_MAX)
    .replace(/_+$/, '');
}

interface Token {
  key: string;
  start: number;
  end: number;
}

function tokensOf(text: string): Token[] {
  return [...text.matchAll(TOKEN)].map((m) => ({
    key: (m[1] ?? '').trim(),
    start: m.index ?? 0,
    end: (m.index ?? 0) + m[0].length,
  }));
}

/** The blank as people see it in the builder: `{{first_name}}`, `{{2}}`. */
const shown = (key: string) => `{{${key}}}`;

function wordCount(text: string): number {
  return [...text.replace(TOKEN, ' ').matchAll(WORD)].length;
}

/** Problems with one example value. */
function exampleProblem(label: string, value: string | null | undefined): string | null {
  const text = value?.trim() ?? '';
  if (text === '') return `Give an example for ${label}, so Meta can see how it reads.`;
  if (BREAK_OR_TAB.test(text)) return `The example for ${label} can't have line breaks or tabs.`;
  if (FIVE_SPACES.test(text)) return `The example for ${label} can't have 5 spaces in a row.`;
  if (text.includes('{{') || text.includes('}}')) {
    return `The example for ${label} can't have braces.`;
  }
  if (text.length > EXAMPLE_MAX) {
    return `The example for ${label} can be at most ${EXAMPLE_MAX} characters.`;
  }
  return null;
}

/** Whether a link's host is one WhatsApp refuses, or not a name at all. */
function blockedHost(host: string): boolean {
  const bare = host.toLowerCase().replace(/^www\./, '');
  return BLOCKED_HOSTS.has(bare) || IP_HOST.test(host) || !bare.includes('.');
}

function checkBody(draft: TemplateDraft, problems: DraftProblem[]) {
  const body = draft.body;
  const trimmed = body.trim();
  if (trimmed === '') {
    problems.push({ field: 'body', message: 'Write the message.' });
    return;
  }
  const tokens = tokensOf(body);
  const seen = new Set<string>();
  for (const token of tokens) {
    if (!DIGITS.test(token.key) && !isTemplatePlaceholder(token.key)) {
      problems.push({
        field: 'body',
        message: `${shown(token.key)} isn't a blank KNOQRA knows. Use {{first_name}}, {{name}}, {{company}} or a numbered blank like {{1}}.`,
      });
      return;
    }
    if (DIGITS.test(token.key) && Number(token.key) < 1) {
      problems.push({ field: 'body', message: 'Number blanks from {{1}}.' });
      return;
    }
    if (seen.has(token.key)) {
      problems.push({
        field: 'body',
        message: `${shown(token.key)} is in the message twice. Use each blank once.`,
      });
      return;
    }
    seen.add(token.key);
  }
  if (body.replace(TOKEN, '').includes('{{') || body.replace(TOKEN, '').includes('}}')) {
    problems.push({ field: 'body', message: 'A blank in the message is missing a brace.' });
    return;
  }
  const metaLength = body.replace(TOKEN, (_m, _i, offset: number) => {
    const n = tokens.findIndex((t) => t.start === offset) + 1;
    return `{{${n}}}`;
  }).length;
  if (metaLength > BODY_MAX) {
    problems.push({
      field: 'body',
      message: `The message can be at most ${BODY_MAX.toLocaleString('en-US')} characters.`,
    });
  }
  if (LINK_IN_TEXT.test(body.replace(TOKEN, ' '))) {
    problems.push({
      field: 'body',
      message:
        'Put links in a link button, not in the message. WhatsApp refuses templates with links in the text.',
    });
  }
  if (THREE_BREAKS.test(body.replace(/\r\n?/g, '\n'))) {
    problems.push({ field: 'body', message: 'Leave at most one empty line between paragraphs.' });
  }
  if (tokens.length === 0) return;
  if (trimmed.startsWith('{{')) {
    problems.push({
      field: 'body',
      message: "The message can't start with a blank. Put a word before it, like Hi.",
    });
  }
  if (trimmed.endsWith('}}')) {
    problems.push({
      field: 'body',
      message: "The message can't end with a blank. Put a word or a full stop after it.",
    });
  }
  for (let i = 1; i < tokens.length; i += 1) {
    const before = tokens[i - 1] as Token;
    const after = tokens[i] as Token;
    if (body.slice(before.end, after.start).trim() === '') {
      problems.push({
        field: 'body',
        message: `${shown(before.key)} and ${shown(after.key)} are side by side. Put some words between them.`,
      });
      break;
    }
  }
  if (wordCount(body) < tokens.length * WORDS_PER_BLANK) {
    problems.push({
      field: 'body',
      message:
        'This message has too many blanks for its length, which Meta refuses. Add more words or use fewer blanks.',
    });
  }
  for (const token of tokens) {
    const example = draft.examples[token.key] ?? CONTACT_EXAMPLES[token.key];
    const problem = exampleProblem(shown(token.key), example);
    if (problem) problems.push({ field: `example.${token.key}`, message: problem });
  }
}

function checkHeader(draft: TemplateDraft, problems: DraftProblem[]) {
  const header = draft.header;
  if (header === null) return;
  const text = header.text.trim();
  if (text === '') {
    problems.push({ field: 'header', message: 'Write the header, or remove it.' });
    return;
  }
  if (text.length > HEADER_MAX) {
    problems.push({
      field: 'header',
      message: `The header can be at most ${HEADER_MAX} characters.`,
    });
  }
  if (BREAK.test(text)) {
    problems.push({ field: 'header', message: "The header can't have line breaks." });
  }
  if (EMOJI.test(text) || FORMATTING.test(text.replace(TOKEN, ''))) {
    problems.push({
      field: 'header',
      message: "The header can't have emoji or formatting (*, _, ~ or `).",
    });
  }
  const tokens = tokensOf(text);
  if (tokens.length === 0) {
    if (text.includes('{{') || text.includes('}}')) {
      problems.push({ field: 'header', message: 'A blank in the header is missing a brace.' });
    }
    return;
  }
  if (tokens.length > 1 || tokens[0]?.key !== '1') {
    problems.push({
      field: 'header',
      message:
        'The header can have one blank, {{1}}, typed when you send. Contact fields go in the message.',
    });
    return;
  }
  if (text.startsWith('{{') || text.endsWith('}}')) {
    problems.push({
      field: 'header',
      message: "The header's blank can't be at its start or end. Put words around it.",
    });
  }
  const problem = exampleProblem('the header blank', header.example);
  if (problem) problems.push({ field: 'example.header', message: problem });
}

function checkFooter(draft: TemplateDraft, problems: DraftProblem[]) {
  if (draft.footer === null) return;
  const text = draft.footer.trim();
  if (text === '') {
    problems.push({ field: 'footer', message: 'Write the footer, or remove it.' });
    return;
  }
  if (text.length > FOOTER_MAX) {
    problems.push({
      field: 'footer',
      message: `The footer can be at most ${FOOTER_MAX} characters.`,
    });
  }
  if (BREAK.test(text))
    problems.push({ field: 'footer', message: "The footer can't have line breaks." });
  if (text.includes('{{')) {
    problems.push({ field: 'footer', message: "The footer can't have blanks." });
  }
}

function checkUrlButton(
  button: Extract<DraftButton, { type: 'url' }>,
  field: string,
  problems: DraftProblem[],
) {
  const url = button.url.trim();
  const at = url.indexOf('{{');
  const prefix = at === -1 ? url : url.slice(0, at);
  if (at !== -1 && url.slice(at) !== '{{1}}') {
    problems.push({
      field,
      message: 'A link can have one blank, {{1}}, and only at its very end.',
    });
    return;
  }
  let parsed: URL;
  try {
    parsed = new URL(at === -1 ? url : `${prefix}x`);
  } catch {
    problems.push({ field, message: 'Write the whole link, starting with https://.' });
    return;
  }
  if (parsed.protocol !== 'https:') {
    problems.push({ field, message: 'Links must start with https://.' });
    return;
  }
  if (parsed.username !== '' || parsed.password !== '') {
    problems.push({ field, message: "A link can't have a user name or password in it." });
    return;
  }
  if (blockedHost(parsed.hostname)) {
    problems.push({
      field,
      message:
        "WhatsApp doesn't allow link shorteners, WhatsApp links or bare addresses in a button. Link to your own website.",
    });
    return;
  }
  if (url.length > URL_MAX) {
    problems.push({ field, message: `A link can be at most ${URL_MAX} characters.` });
  }
  if (at === -1) return;
  const example = button.example?.trim() ?? '';
  const problem = exampleProblem("the link's blank", example);
  if (problem) {
    problems.push({ field: `${field}.example`, message: problem });
  } else if (/\s/.test(example) || !keepsLink(prefix, example)) {
    problems.push({
      field: `${field}.example`,
      message: "The link's example must stay on the same website, with no spaces.",
    });
  }
}

function checkButtons(draft: TemplateDraft, problems: DraftProblem[]) {
  const buttons = draft.buttons;
  if (buttons.length > BUTTONS_MAX) {
    problems.push({
      field: 'buttons',
      message: `A template can have at most ${BUTTONS_MAX} buttons.`,
    });
    return;
  }
  const links = buttons.filter((b) => b.type === 'url').length;
  const calls = buttons.filter((b) => b.type === 'phone').length;
  if (links + calls > LINK_BUTTONS_MAX) {
    problems.push({
      field: 'buttons',
      message: `A template can have at most ${LINK_BUTTONS_MAX} link and call buttons together.`,
    });
  }
  if (calls > 1) {
    problems.push({ field: 'buttons', message: 'A template can have one call button.' });
  }
  const replies = buttons.flatMap((b, i) => (b.type === 'quick_reply' ? [i] : []));
  const first = replies[0];
  if (first !== undefined && replies.some((index, k) => index !== first + k)) {
    problems.push({ field: 'buttons', message: 'Keep the reply buttons next to each other.' });
  }
  const labels = new Set<string>();
  buttons.forEach((button, index) => {
    const field = `button.${index}`;
    const text = button.text.trim();
    if (text === '') {
      problems.push({ field, message: 'Give the button a label.' });
    } else if (text.length > BUTTON_TEXT_MAX) {
      problems.push({
        field,
        message: `A button label can be at most ${BUTTON_TEXT_MAX} characters.`,
      });
    } else if (text.includes('{{') || BREAK.test(text)) {
      problems.push({ field, message: "A button label can't have blanks or line breaks." });
    } else if (labels.has(text.toLowerCase())) {
      problems.push({ field, message: 'Two buttons have the same label.' });
    }
    labels.add(text.toLowerCase());
    if (button.type === 'url') checkUrlButton(button, field, problems);
    if (button.type === 'phone' && !E164.test(button.phone.trim())) {
      problems.push({
        field,
        message: 'Write the phone number with its country code, like +12025550100.',
      });
    }
  });
}

/** Every problem with a draft, and what is worth knowing before it goes to Meta. */
export function checkDraft(draft: TemplateDraft): DraftCheck {
  const problems: DraftProblem[] = [];
  const warnings: DraftProblem[] = [];
  const name = draft.name.trim();
  const metaName = metaNameOf(name);
  if (name === '') problems.push({ field: 'name', message: 'Give the template a name.' });
  else if (name.length > NAME_MAX) {
    problems.push({ field: 'name', message: `The name can be at most ${NAME_MAX} characters.` });
  } else if (metaName === '') {
    problems.push({ field: 'name', message: 'Use some letters or numbers in the name.' });
  }
  const reviewed = REVIEWED_WORDS.find((word) => metaName.split('_').includes(word));
  if (reviewed) {
    warnings.push({
      field: 'name',
      message: `Names with "${reviewed}" in them get a closer look from Meta, which can slow the review.`,
    });
  }
  if (!(BUILDER_LANGUAGES as readonly string[]).includes(draft.language)) {
    problems.push({ field: 'language', message: 'Pick a language from the list.' });
  }
  if (!(BUILDER_CATEGORIES as readonly string[]).includes(draft.category)) {
    problems.push({ field: 'category', message: 'Pick utility or marketing.' });
  }
  if (draft.category === 'marketing') {
    warnings.push({
      field: 'category',
      message: "WhatsApp doesn't deliver marketing templates to US phone numbers.",
    });
  }
  checkHeader(draft, problems);
  checkBody(draft, problems);
  checkFooter(draft, problems);
  checkButtons(draft, problems);
  return { problems, warnings };
}

/** Meta's components and KNOQRA's stored body for a draft that passed checkDraft. */
export function buildTemplate(draft: TemplateDraft): BuiltTemplate {
  const body = draft.body.trim();
  const tokens = tokensOf(body);
  const numberOf = new Map(tokens.map((t, i) => [t.key, i + 1]));
  const metaText = body.replace(TOKEN, (_m, inner: string) => `{{${numberOf.get(inner.trim())}}}`);
  const storedBody = body.replace(TOKEN, (_m, inner: string) => {
    const key = inner.trim();
    return isTemplatePlaceholder(key) ? `{{${key}}}` : `{{${numberOf.get(key)}}}`;
  });
  const examples = tokens.map((t) =>
    (draft.examples[t.key] ?? CONTACT_EXAMPLES[t.key] ?? '').trim(),
  );

  const components: Record<string, unknown>[] = [];
  if (draft.header) {
    const text = draft.header.text.trim();
    components.push({
      type: 'HEADER',
      format: 'TEXT',
      text,
      ...(text.includes('{{1}}')
        ? { example: { header_text: [draft.header.example?.trim() ?? ''] } }
        : {}),
    });
  }
  components.push({
    type: 'BODY',
    text: metaText,
    ...(examples.length > 0 ? { example: { body_text: [examples] } } : {}),
  });
  if (draft.footer) components.push({ type: 'FOOTER', text: draft.footer.trim() });
  if (draft.buttons.length > 0) {
    components.push({
      type: 'BUTTONS',
      buttons: draft.buttons.map((button) => {
        const text = button.text.trim();
        if (button.type === 'quick_reply') return { type: 'QUICK_REPLY', text };
        if (button.type === 'phone') {
          return { type: 'PHONE_NUMBER', text, phone_number: button.phone.trim() };
        }
        const url = button.url.trim();
        const at = url.indexOf('{{');
        return at === -1
          ? { type: 'URL', text, url }
          : {
              type: 'URL',
              text,
              url,
              example: [url.slice(0, at) + (button.example?.trim() ?? '')],
            };
      }),
    });
  }
  return { metaName: metaNameOf(draft.name.trim()), storedBody, components };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const upper = (value: unknown) => String(value ?? '').toUpperCase();
const str = (value: unknown) => (typeof value === 'string' ? value : '');

/**
 * The draft a template's stored body and Meta components make, for editing it in the builder, or
 * null when it has a part the builder doesn't make (a media header, a copy-code button, a body
 * that isn't Meta's text with KNOQRA's fields).
 */
export function draftOf(row: {
  name: string;
  body: string;
  whatsappCategory: string | null;
  whatsappLanguage: string | null;
  whatsappComponents: unknown;
}): TemplateDraft | null {
  const category = row.whatsappCategory;
  if (category !== 'utility' && category !== 'marketing') return null;
  if (!row.whatsappLanguage) return null;
  const list = Array.isArray(row.whatsappComponents) ? row.whatsappComponents : [];
  let header: TemplateDraft['header'] = null;
  let footer: string | null = null;
  let metaBody: Record<string, unknown> | null = null;
  const buttons: DraftButton[] = [];
  for (const component of list) {
    if (!isRecord(component)) return null;
    const type = upper(component.type);
    if (type === 'HEADER') {
      if (upper(component.format ?? 'TEXT') !== 'TEXT') return null;
      const example = isRecord(component.example) ? component.example.header_text : undefined;
      header = {
        text: str(component.text),
        example: Array.isArray(example) && typeof example[0] === 'string' ? example[0] : null,
      };
    } else if (type === 'BODY') {
      metaBody = component;
    } else if (type === 'FOOTER') {
      footer = str(component.text);
    } else if (type === 'BUTTONS') {
      const raw = Array.isArray(component.buttons) ? component.buttons : [];
      for (const button of raw) {
        if (!isRecord(button)) return null;
        const kind = upper(button.type);
        const text = str(button.text);
        if (kind === 'QUICK_REPLY') buttons.push({ type: 'quick_reply', text });
        else if (kind === 'PHONE_NUMBER') {
          buttons.push({ type: 'phone', text, phone: str(button.phone_number) });
        } else if (kind === 'URL') {
          const url = str(button.url);
          const at = url.indexOf('{{');
          const example = Array.isArray(button.example) ? str(button.example[0]) : '';
          const prefix = at === -1 ? url : url.slice(0, at);
          buttons.push({
            type: 'url',
            text,
            url,
            example:
              at === -1 ? null : example.startsWith(prefix) ? example.slice(prefix.length) : null,
          });
        } else return null;
      }
    } else return null;
  }
  if (metaBody === null) return null;
  // The stored body must be Meta's text with KNOQRA's fields: the same words, blank for blank.
  const metaText = str(metaBody.text);
  const stored = tokensOf(row.body);
  const meta = tokensOf(metaText);
  if (stored.length !== meta.length) return null;
  if (row.body.replace(TOKEN, '{{}}') !== metaText.replace(TOKEN, '{{}}')) return null;
  const metaExamples = isRecord(metaBody.example) ? metaBody.example.body_text : undefined;
  const exampleRow =
    Array.isArray(metaExamples) && Array.isArray(metaExamples[0]) ? metaExamples[0] : [];
  const examples: Record<string, string> = {};
  for (let i = 0; i < stored.length; i += 1) {
    const key = (stored[i] as Token).key;
    const n = Number((meta[i] as Token).key);
    const value = exampleRow[n - 1];
    if (typeof value === 'string') examples[key] = value;
  }
  return {
    name: row.name,
    category,
    language: row.whatsappLanguage,
    header,
    body: row.body,
    examples,
    footer,
    buttons,
  };
}
