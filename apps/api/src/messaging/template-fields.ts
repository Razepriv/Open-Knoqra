import { isTemplatePlaceholder } from '@knoqra/core';

/**
 * Meta's numbered blanks in a WhatsApp template (`{{1}}`, `{{2}}`, ...), which the person sending
 * fills in by hand: KNOQRA's own named placeholders (`{{first_name}}`) are filled from the contact
 * instead (renderTemplate). The blanks come from three places:
 * - the stored body (a template read from Meta keeps Meta's body text, numbered blanks and all);
 * - a TEXT header with a blank;
 * - a URL button whose link ends in a blank (Meta allows one, at the end of the link).
 * A quick-reply, phone or plain URL button, a footer and a TEXT header with no blank need nothing.
 * Any other part (a media header, a copy-code or one-time code button, a catalog, a flow, a
 * carousel) needs a value KNOQRA can't fill in yet, often with no `{{` in Meta's JSON at all, so
 * the template stays unsendable on a live sender. A template with no blank to fill in is only
 * refused for a part with braces, as before blanks could be filled, so one that sent still sends.
 */

export type TemplateFieldPart = 'header' | 'body' | 'button';

/** One value the person sending types in. */
export interface TemplateSendField {
  /** `body.<n>` or `header.<n>` for blank `{{n}}`, `button.<i>` for the button at index `i`. */
  key: string;
  part: TemplateFieldPart;
  /** Names the blank by its position, such as "Blank 2 of the message". */
  label: string;
  /** Meta's example value for the blank, when the template has one. */
  example: string | null;
  maxLength: number;
  /** For a URL button: the start of the link, which the value completes. */
  linkPrefix: string | null;
}

export interface TemplateBlanks {
  fields: TemplateSendField[];
  /** False when the template has a blank KNOQRA can't fill in (see the module comment). */
  supported: boolean;
}

/** A body parameter can be 1,024 characters (Meta's limit when other components are present). */
export const BODY_VALUE_MAX = 1024;
/** A header is at most 60 characters, so a header value is too. */
export const HEADER_VALUE_MAX = 60;
/** Meta's limit on a button's whole link. */
export const URL_MAX = 2000;

const BLANK = /\{\{\s*(\d+)\s*\}\}/g;
const ONE_BLANK_AT_END = /^\{\{\s*1\s*\}\}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const upper = (value: unknown) => String(value ?? '').toUpperCase();

const hasBraces = (value: unknown) => JSON.stringify(value ?? null).includes('{{');

/** Buttons that never take a value at send time (a URL button only takes one for its blank). */
const BUTTONS_WITHOUT_VALUES = new Set(['QUICK_REPLY', 'PHONE_NUMBER', 'URL']);
/** The component types KNOQRA reads; any other one may need a value KNOQRA can't fill in. */
const KNOWN_COMPONENTS = new Set(['HEADER', 'BODY', 'FOOTER', 'BUTTONS']);

/** The distinct blank numbers in a text, smallest first. */
function blankNumbers(text: string): number[] {
  const numbers = new Set<number>();
  for (const match of text.matchAll(BLANK)) numbers.add(Number(match[1]));
  return [...numbers].sort((a, b) => a - b);
}

/** True when the text has braces other than numbered blanks (a named field, a broken blank). */
const hasOtherBraces = (text: string) => text.replace(BLANK, '').includes('{{');

/** Whether a body has KNOQRA's contact fields (or other braces) besides Meta's numbered blanks. */
export const hasNamedFields = hasOtherBraces;

/** Any `{{...}}` span: a contact field, a numbered blank or a broken one. */
const ANY_TOKEN = /\{\{([^{}]*)\}\}/g;
const DIGITS = /^\d+$/;

/**
 * Meta's blank number for each field of a stored body that mixes KNOQRA's contact fields
 * (`{{first_name}}`) with numbered blanks typed at send time (`{{2}}`), as the template builder
 * writes it: Meta's text has `{{1}}` to `{{N}}`, each numbered blank keeps its number, and the
 * contact fields take the numbers left, in order of first appearance. Keyed by the field's name or
 * number (`first_name`, `2`). Null for a body Meta could not have approved that way: an unknown
 * name, a broken blank, or a number outside 1 to N.
 */
export function mixedBodySlots(body: string): Map<string, number> | null {
  const numbers = new Set<number>();
  const names: string[] = [];
  for (const match of body.matchAll(ANY_TOKEN)) {
    const inner = (match[1] ?? '').trim();
    if (DIGITS.test(inner)) numbers.add(Number(inner));
    else if (isTemplatePlaceholder(inner)) {
      if (!names.includes(inner)) names.push(inner);
    } else return null;
  }
  // A stray `{{` that is not a whole field.
  if (body.replace(ANY_TOKEN, '').includes('{{')) return null;
  const total = numbers.size + names.length;
  const slots = new Map<string, number>();
  for (const n of numbers) {
    if (n < 1 || n > total) return null;
    slots.set(String(n), n);
  }
  let next = 1;
  for (const name of names) {
    while (numbers.has(next)) next += 1;
    slots.set(name, next);
    next += 1;
  }
  return slots;
}

/** Whether Meta's body text has exactly the blanks `{{1}}` to `{{total}}`. */
function metaBlanksAre(text: string, total: number): boolean {
  const numbers = blankNumbers(text);
  return numbers.length === total && numbers.every((n, i) => n === i + 1);
}

/**
 * A mixed body (see mixedBodySlots) with its numbered blanks and its contact fields filled in, in
 * one pass so neither kind of value is read as a field, and Meta's body parameters in order. The
 * contact fields the contact has no value for are `missing`.
 */
export function renderMixedBody(
  body: string,
  typed: ReadonlyMap<number, string>,
  values: Readonly<Record<string, string>>,
): { ok: true; body: string; parameters: string[] } | { ok: false; missing: string[] } {
  const slots = mixedBodySlots(body);
  if (slots === null) return { ok: false, missing: [] };
  const missing = [...slots.keys()].filter((key) => !DIGITS.test(key) && !values[key]);
  if (missing.length > 0) return { ok: false, missing };
  const valueFor = (key: string) =>
    DIGITS.test(key) ? (typed.get(Number(key)) ?? '') : (values[key] ?? '');
  const parameters: string[] = [];
  for (const [key, n] of slots) parameters[n - 1] = valueFor(key);
  return {
    ok: true,
    body: body.replace(ANY_TOKEN, (_m, inner: string) => valueFor(inner.trim())),
    parameters,
  };
}

const stringAt = (list: unknown, index: number): string | null => {
  const value = Array.isArray(list) ? list[index] : undefined;
  return typeof value === 'string' && value.trim() !== '' ? value : null;
};

/** Whether a link start parses as an http(s) link with a host. */
function isLinkPrefix(prefix: string): boolean {
  try {
    const url = new URL(prefix);
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.hostname !== '';
  } catch {
    return false;
  }
}

/** The blanks of a WhatsApp template: its stored body and Meta's components. */
export function templateBlanks(body: string, components: unknown): TemplateBlanks {
  const fields: TemplateSendField[] = [];
  let supported = true;
  // A part that needs a value KNOQRA can't send, braces or not (see the module comment).
  let unfillable = false;
  const list = Array.isArray(components) ? components.filter(isRecord) : [];

  const bodyNumbers = blankNumbers(body);
  if (bodyNumbers.length > 0) {
    const bodyComponent = list.find((c) => upper(c.type) === 'BODY');
    if (hasOtherBraces(body)) {
      // Numbered blanks with KNOQRA's contact fields: only as the template builder writes them,
      // and only while Meta's text still has one blank for each.
      const slots = mixedBodySlots(body);
      const metaText = typeof bodyComponent?.text === 'string' ? bodyComponent.text : null;
      if (slots === null || (metaText !== null && !metaBlanksAre(metaText, slots.size))) {
        supported = false;
      }
    }
    const example = isRecord(bodyComponent?.example) ? bodyComponent.example : null;
    const examples = Array.isArray(example?.body_text) ? example.body_text[0] : undefined;
    for (const n of bodyNumbers) {
      fields.push({
        key: `body.${n}`,
        part: 'body',
        label: `Blank ${n} of the message`,
        example: stringAt(examples, n - 1),
        maxLength: BODY_VALUE_MAX,
        linkPrefix: null,
      });
    }
  }

  for (const component of list) {
    const type = upper(component.type);
    if (type === 'BODY') continue;
    if (type === 'HEADER') {
      const format = upper(component.format ?? 'TEXT');
      // A media or location header always takes a value at send time.
      if (format !== 'TEXT') unfillable = true;
      if (!hasBraces(component)) continue;
      const text = typeof component.text === 'string' ? component.text : '';
      const numbers = blankNumbers(text);
      if (format !== 'TEXT' || numbers.length === 0 || hasOtherBraces(text)) {
        supported = false;
        continue;
      }
      const example = isRecord(component.example) ? component.example : null;
      for (const n of numbers) {
        fields.push({
          key: `header.${n}`,
          part: 'header',
          label: `Blank ${n} of the header`,
          example: stringAt(example?.header_text, n - 1),
          maxLength: HEADER_VALUE_MAX,
          linkPrefix: null,
        });
      }
      continue;
    }
    if (type === 'BUTTONS') {
      const buttons = Array.isArray(component.buttons) ? component.buttons : [];
      buttons.forEach((button, index) => {
        if (!isRecord(button) || !BUTTONS_WITHOUT_VALUES.has(upper(button.type))) {
          unfillable = true;
        }
        if (!hasBraces(button)) return;
        const url = isRecord(button) && typeof button.url === 'string' ? button.url : null;
        if (!isRecord(button) || upper(button.type) !== 'URL' || url === null) {
          supported = false;
          return;
        }
        const at = url.indexOf('{{');
        const prefix = url.slice(0, at);
        if (!ONE_BLANK_AT_END.test(url.slice(at)) || !isLinkPrefix(prefix)) {
          supported = false;
          return;
        }
        const text = typeof button.text === 'string' ? button.text.trim() : '';
        const example = stringAt(button.example, 0);
        fields.push({
          key: `button.${index}`,
          part: 'button',
          label: text ? `The link of the "${text}" button` : `The link of button ${index + 1}`,
          example: example?.startsWith(prefix) ? example.slice(prefix.length) || null : null,
          maxLength: URL_MAX - prefix.length,
          linkPrefix: prefix,
        });
      });
      continue;
    }
    if (!KNOWN_COMPONENTS.has(type)) unfillable = true;
    // Any other component with a blank is one KNOQRA can't fill in.
    if (hasBraces(component)) supported = false;
  }
  // Blanks to fill next to a part KNOQRA can't fill: Meta would refuse the send for the missing
  // value, after the message was queued. Such a template was refused before blanks could be filled.
  if (unfillable && fields.length > 0) supported = false;
  return { fields, supported };
}

/**
 * Whether a WhatsApp template needs values typed at send time, or has a blank KNOQRA can't fill:
 * numbered blanks in its body, or a header or button blank. KNOQRA's named fields don't count.
 */
export function needsSendFields(body: string, components: unknown): boolean {
  const blanks = templateBlanks(body, components);
  return blanks.fields.length > 0 || !blanks.supported;
}

/** The values, checked, as the provider and the timeline need them. */
export interface FilledBlanks {
  /** The stored body with its numbered blanks filled in. */
  body: string;
  /** Body parameters in blank order (`{{1}}`, `{{2}}`, ...). */
  bodyParameters: string[];
  /** The typed body values by blank number, for a body that also has contact fields. */
  bodyValues: ReadonlyMap<number, string>;
  headerParameters: string[];
  /** URL button parameters, by the button's index in the template. */
  buttons: { index: number; parameters: string[] }[];
}

export type FillProblem = { reason: string; message: string; field?: string };

/** Sent by a client that does not ask for the values (the mobile app, an older Desk). */
export const VALUES_NEEDED =
  'This template has blanks to fill in. Update the KNOQRA app, or send it from KNOQRA on the web.';
export const VALUES_MISMATCH =
  "These values don't match this template's blanks. Pick the template again.";

// NUL and the other C0 controls except tab, line feed and carriage return (checked on their own),
// and DEL.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const BREAK_OR_TAB = /[\t\r\n\u0085\u2028\u2029]/;
const FIVE_SPACES = / {5,}/;
const WHITESPACE = /\s/;

const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

/**
 * Whether the link start plus the value still goes to the same place: the same origin with no
 * user name, and a path that stays under the start's path (exactly the same path when the blank is
 * in the query or the fragment). Checked on the value as typed and percent-decoded once, so an
 * encoded `..%2F` can't climb out either.
 */
export function keepsLink(prefix: string, value: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return false;
  }
  try {
    const base = new URL(prefix);
    const inPath = !prefix.includes('?') && !prefix.includes('#');
    return [value, decoded].every((v) => {
      const target = new URL(prefix + v);
      if (target.origin !== base.origin || target.username !== '' || target.password !== '') {
        return false;
      }
      return inPath ? target.pathname.startsWith(base.pathname) : target.pathname === base.pathname;
    });
  } catch {
    return false;
  }
}

/** Whether a `%` in the value is not a valid percent code (`50%off`), which decoding refuses. */
function hasBadPercentCode(value: string): boolean {
  try {
    decodeURIComponent(value);
    return false;
  } catch {
    return true;
  }
}

function checkValue(field: TemplateSendField, value: string): string | null {
  const name = field.label;
  if (CONTROL.test(value)) return `${name} has characters that can't be sent.`;
  if (BREAK_OR_TAB.test(value)) return `${name} can't have line breaks or tabs.`;
  if (field.part === 'button') {
    if (WHITESPACE.test(value)) return `${name} can't have spaces.`;
  } else if (FIVE_SPACES.test(value)) {
    return `${name} can't have more than 4 spaces in a row.`;
  }
  if (value.length > field.maxLength) {
    return `${name} can be at most ${field.maxLength} characters.`;
  }
  if (field.linkPrefix !== null && hasBadPercentCode(value)) {
    return `${name} has a % sign that isn't part of a web address code.`;
  }
  if (field.linkPrefix !== null && !keepsLink(field.linkPrefix, value)) {
    return `${name} can't change where the link goes.`;
  }
  return null;
}

/** A link's scheme and host (`https://knoqra.app`), up to its path, query or fragment. */
const SCHEME_AND_HOST = /^https?:\/\/[^/?#\\]*/i;
const ANY_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const bareHost = (host: string) => host.toLowerCase().replace(/^www\./, '');

/**
 * The part of a URL button value that completes the link: a whole link pasted into the blank keeps
 * only what comes after the link's start. For a start that ends in its path (no `?` or `#`), a
 * whole link written another way (http for https, capitals, with or without `www.`) counts too, as
 * long as it goes to the same host and under the same path. Null for a pasted link that goes
 * anywhere else, or one with no scheme (`knoqra.app/x`), which the start would double.
 */
function linkEnd(prefix: string, typed: string): string | null {
  if (typed.startsWith(prefix)) return typed.slice(prefix.length);
  const prefixHost = SCHEME_AND_HOST.exec(prefix)?.[0];
  if (prefixHost === undefined || prefix.includes('?') || prefix.includes('#')) return typed;
  let host: string;
  try {
    host = bareHost(new URL(prefixHost).host);
  } catch {
    return typed;
  }
  const typedHost = SCHEME_AND_HOST.exec(typed)?.[0];
  if (typedHost !== undefined) {
    let same = false;
    try {
      same = bareHost(new URL(typedHost).host) === host;
    } catch {
      same = false;
    }
    const prefixPath = prefix.slice(prefixHost.length);
    const rest = typed.slice(typedHost.length);
    return same && rest.startsWith(prefixPath) ? rest.slice(prefixPath.length) : null;
  }
  if (ANY_SCHEME.test(typed)) return typed;
  const bare = bareHost(typed);
  const after = bare.charAt(host.length);
  return bare.startsWith(host) && ['', '/', '?', '#', ':'].includes(after) ? null : typed;
}

/**
 * Checks the values against the template's blanks (each required, plain text, within Meta's
 * limits) and fills them in. `values` undefined means the client never asked for them.
 */
export function fillBlanks(
  body: string,
  blanks: TemplateBlanks,
  values: Readonly<Record<string, string>> | undefined,
): { ok: true; value: FilledBlanks } | { ok: false; error: FillProblem } {
  if (values === undefined) {
    return { ok: false, error: { reason: 'template_values_missing', message: VALUES_NEEDED } };
  }
  const keys = new Set(blanks.fields.map((f) => f.key));
  if (Object.keys(values).some((key) => !keys.has(key))) {
    return { ok: false, error: { reason: 'template_values_mismatch', message: VALUES_MISMATCH } };
  }
  const byKey = new Map<string, string>();
  for (const field of blanks.fields) {
    const typed = values[field.key]?.trim() ?? '';
    const value = field.linkPrefix === null ? typed : linkEnd(field.linkPrefix, typed);
    if (value === null) {
      return {
        ok: false,
        error: {
          reason: 'template_value_invalid',
          message: `${field.label}: paste only the part after ${field.linkPrefix}`,
          field: field.key,
        },
      };
    }
    if (value === '') {
      return {
        ok: false,
        error: {
          reason: 'template_value_missing',
          message: `Fill in ${lowerFirst(field.label)}.`,
          field: field.key,
        },
      };
    }
    const problem = checkValue(field, value);
    if (problem !== null) {
      return {
        ok: false,
        error: { reason: 'template_value_invalid', message: problem, field: field.key },
      };
    }
    byKey.set(field.key, value);
  }
  const of = (part: TemplateFieldPart) => blanks.fields.filter((f) => f.part === part);
  return {
    ok: true,
    value: {
      body: body.replace(BLANK, (match, n: string) => byKey.get(`body.${Number(n)}`) ?? match),
      bodyParameters: of('body').map((f) => byKey.get(f.key) as string),
      bodyValues: new Map(
        of('body').map((f) => [Number(f.key.slice('body.'.length)), byKey.get(f.key) as string]),
      ),
      headerParameters: of('header').map((f) => byKey.get(f.key) as string),
      buttons: of('button').map((f) => ({
        index: Number(f.key.slice('button.'.length)),
        parameters: [byKey.get(f.key) as string],
      })),
    },
  };
}

/** A template button as the recipient sees it. */
export type TemplatePartButton =
  | { type: 'url'; text: string; url: string }
  | { type: 'phone'; text: string; phone: string }
  | { type: 'quick_reply'; text: string }
  | { type: 'other'; text: string };

/**
 * The parts of a WhatsApp template around its body, as the recipient gets them: the header (its
 * text with any blank filled in, or the kind of file it carries), the footer, and the buttons,
 * each link button with the link it opens. Null when the template has none of these parts.
 */
export interface TemplateParts {
  header:
    | { kind: 'text'; text: string }
    | { kind: 'image' | 'video' | 'document' | 'location' }
    | null;
  footer: string | null;
  buttons: TemplatePartButton[];
}

const textOf = (value: unknown) => (typeof value === 'string' ? value : '');

/**
 * The header, footer and buttons of `components` with the filled values put in (`filled` null for
 * a template with no blanks there). Anything it cannot read is left out rather than guessed.
 */
export function templateParts(
  components: unknown,
  filled: Pick<FilledBlanks, 'headerParameters' | 'buttons'> | null,
): TemplateParts | null {
  const list = Array.isArray(components) ? components.filter(isRecord) : [];
  let header: TemplateParts['header'] = null;
  let footer: string | null = null;
  const buttons: TemplatePartButton[] = [];
  for (const component of list) {
    const type = upper(component.type);
    if (type === 'HEADER') {
      const format = upper(component.format ?? 'TEXT');
      if (format === 'TEXT') {
        const text = textOf(component.text).replace(
          BLANK,
          (match, n: string) => filled?.headerParameters[Number(n) - 1] ?? match,
        );
        if (text.trim() !== '') header = { kind: 'text', text };
      } else if (format === 'IMAGE' || format === 'VIDEO' || format === 'DOCUMENT') {
        header = { kind: format.toLowerCase() as 'image' | 'video' | 'document' };
      } else if (format === 'LOCATION') {
        header = { kind: 'location' };
      }
    } else if (type === 'FOOTER') {
      const text = textOf(component.text);
      if (text.trim() !== '') footer = text;
    } else if (type === 'BUTTONS') {
      const raw = Array.isArray(component.buttons) ? component.buttons : [];
      raw.forEach((button, index) => {
        if (!isRecord(button)) return;
        const text = textOf(button.text);
        const kind = upper(button.type);
        if (kind === 'URL') {
          const value = filled?.buttons.find((b) => b.index === index)?.parameters[0];
          const url = textOf(button.url).replace(BLANK, (match) => value ?? match);
          buttons.push({ type: 'url', text, url });
        } else if (kind === 'PHONE_NUMBER') {
          buttons.push({ type: 'phone', text, phone: textOf(button.phone_number) });
        } else if (kind === 'QUICK_REPLY') {
          buttons.push({ type: 'quick_reply', text });
        } else {
          buttons.push({ type: 'other', text });
        }
      });
    }
  }
  return header === null && footer === null && buttons.length === 0
    ? null
    : { header, footer, buttons };
}
