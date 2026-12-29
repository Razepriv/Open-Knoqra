import { Button } from '@knoqra/ui';
import { Plus, Trash2 } from 'lucide-react';
import { type FormEvent, useRef, useState } from 'react';
import { ApiError } from '../../lib/api';
import {
  type MessageTemplate,
  useEditTemplate,
  useSubmitTemplate,
  useTemplateCheck,
  type WhatsAppTemplateCheck,
  type WhatsAppTemplateDraft,
} from '../../lib/inbox';
import { textPill } from '../../lib/ui-classes';
import { Field } from '../field';
import { FormAlert } from '../form-alert';
import { SelectField } from '../select-field';
import { TextareaField } from '../textarea-field';

type DraftButton = WhatsAppTemplateDraft['buttons'][number];

/** The languages the builder offers (the API's list), with their names. */
export const TEMPLATE_LANGUAGES: readonly { code: string; label: string }[] = [
  { code: 'en', label: 'English' },
  { code: 'en_US', label: 'English (US)' },
  { code: 'en_GB', label: 'English (UK)' },
  { code: 'es', label: 'Spanish' },
  { code: 'es_MX', label: 'Spanish (Mexico)' },
  { code: 'es_ES', label: 'Spanish (Spain)' },
  { code: 'pt_BR', label: 'Portuguese (Brazil)' },
  { code: 'pt_PT', label: 'Portuguese (Portugal)' },
  { code: 'fr', label: 'French' },
  { code: 'de', label: 'German' },
  { code: 'it', label: 'Italian' },
  { code: 'nl', label: 'Dutch' },
  { code: 'hi', label: 'Hindi' },
  { code: 'ar', label: 'Arabic' },
  { code: 'id', label: 'Indonesian' },
  { code: 'tr', label: 'Turkish' },
  { code: 'fil', label: 'Filipino' },
];

const CATEGORIES = [
  {
    value: 'utility',
    label: 'Utility',
    hint: 'About something the person did or asked for: a booking, an order, a missed call, a follow-up they expect.',
  },
  {
    value: 'marketing',
    label: 'Marketing',
    hint: "Offers, news and anything else. WhatsApp doesn't deliver these to US numbers.",
  },
] as const;

/** Contact fields the body can hold; the server fills them in from the contact. */
const CONTACT_CHIPS = [
  { key: 'first_name', label: 'First name' },
  { key: 'name', label: 'Full name' },
  { key: 'company', label: 'Company' },
] as const;

const TOKEN = /\{\{([^{}]*)\}\}/g;
const BUTTONS_MAX = 3;

export const EMPTY_DRAFT: WhatsAppTemplateDraft = {
  name: '',
  category: 'utility',
  language: 'en',
  header: null,
  body: '',
  examples: {},
  footer: null,
  buttons: [],
};

/** The numbered blanks in the body, in order: each needs an example. */
export function typedBlanks(body: string): string[] {
  const seen: string[] = [];
  for (const match of body.matchAll(TOKEN)) {
    const key = (match[1] ?? '').trim();
    if (/^\d+$/.test(key) && !seen.includes(key)) seen.push(key);
  }
  return seen;
}

/** The next free blank number for the body. */
export function nextBlank(body: string): number {
  const used = typedBlanks(body).map(Number);
  let n = 1;
  while (used.includes(n)) n += 1;
  return n;
}

/** The examples the body still uses, so a removed blank's example isn't sent. */
function usedExamples(draft: WhatsAppTemplateDraft): Record<string, string> {
  const keys = new Set([...draft.body.matchAll(TOKEN)].map((m) => (m[1] ?? '').trim()));
  return Object.fromEntries(Object.entries(draft.examples ?? {}).filter(([key]) => keys.has(key)));
}

export interface TemplateBuilderProps {
  /** The template being changed, or null for a new one. */
  template: MessageTemplate | null;
  /** True when the workspace's WhatsApp number is live: Meta reviews the template. */
  live: boolean;
  onDone: (message: string) => void;
  onCancel: () => void;
}

/**
 * Writes a WhatsApp template: the server checks it against Meta's rules as it is typed and shows
 * the message with examples in its blanks; it goes to Meta for review (or is saved at once in the
 * sandbox) only once nothing stops it.
 */
export function TemplateBuilder({ template, live, onDone, onCancel }: TemplateBuilderProps) {
  const [draft, setDraft] = useState<WhatsAppTemplateDraft>(template?.draft ?? EMPTY_DRAFT);
  const [error, setError] = useState<string | null>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const editing = template !== null;
  const sent: WhatsAppTemplateDraft = { ...draft, examples: usedExamples(draft) };
  const check = useTemplateCheck(sent, template?.id ?? null, draft.body.trim() !== '');
  const submit = useSubmitTemplate();
  const edit = useEditTemplate();
  const pending = submit.isPending || edit.isPending;
  const result = check.data;
  const blocked = !result || check.isFetching || result.problems.length > 0;

  const set = (patch: Partial<WhatsAppTemplateDraft>) => setDraft((d) => ({ ...d, ...patch }));
  const setButton = (index: number, button: DraftButton) =>
    set({ buttons: draft.buttons.map((b, i) => (i === index ? button : b)) });

  function insert(token: string) {
    const area = bodyRef.current;
    const at = area?.selectionStart ?? draft.body.length;
    const end = area?.selectionEnd ?? at;
    const body = `${draft.body.slice(0, at)}${token}${draft.body.slice(end)}`;
    set({ body });
    requestAnimationFrame(() => {
      area?.focus();
      area?.setSelectionRange(at + token.length, at + token.length);
    });
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || blocked) return;
    setError(null);
    try {
      const saved = template
        ? await edit.mutateAsync({ id: template.id, draft: sent })
        : await submit.mutateAsync(sent);
      onDone(
        !live
          ? `Saved ${saved.name}.`
          : editing
            ? `Sent your change to ${saved.name} to Meta. It can't be sent until Meta approves it again.`
            : `Sent ${saved.name} to Meta. Review usually takes a few minutes, at most a day.`,
      );
    } catch (caught) {
      setError(
        caught instanceof ApiError && caught.status < 500
          ? caught.message
          : caught instanceof ApiError
            ? caught.message
            : 'We could not send this template. Try again.',
      );
    }
  }

  const blanks = typedBlanks(draft.body);
  const headerBlank = draft.header?.text.includes('{{1}}') ?? false;
  const links = draft.buttons.filter((b) => b.type !== 'quick_reply').length;
  const full = draft.buttons.length >= BUTTONS_MAX;

  return (
    <form noValidate onSubmit={onSubmit} className="flex flex-col gap-4" aria-label="Template">
      <FormAlert message={error} />
      <Field
        id="tb-name"
        label="Name"
        required
        maxLength={60}
        value={draft.name}
        hint={result?.metaName ? `WhatsApp knows it as ${result.metaName}` : undefined}
        disabled={editing && live}
        onChange={(event) => set({ name: event.target.value })}
      />
      <fieldset className="flex flex-col gap-2" disabled={editing}>
        <legend className="mb-2 font-medium text-[13px]">Category</legend>
        {CATEGORIES.map((category) => (
          <label key={category.value} className="flex cursor-pointer items-start gap-3">
            <input
              type="radio"
              name="tb-category"
              value={category.value}
              checked={draft.category === category.value}
              onChange={() => set({ category: category.value })}
              className="mt-[3px] size-[16px] accent-[color:var(--accent)]"
            />
            <span className="flex flex-col gap-[2px]">
              <span className="font-medium text-[14px]">{category.label}</span>
              <span className="text-[12.5px] text-[color:var(--muted)] leading-snug">
                {category.hint}
              </span>
            </span>
          </label>
        ))}
      </fieldset>
      <SelectField
        id="tb-language"
        label="Language"
        value={draft.language}
        disabled={editing}
        onChange={(event) => set({ language: event.target.value })}
      >
        {TEMPLATE_LANGUAGES.map((language) => (
          <option key={language.code} value={language.code}>
            {language.label}
          </option>
        ))}
      </SelectField>

      <OptionalText
        id="tb-header"
        label="Header"
        hint="Bold line at the top, up to 60 characters. It can have one blank, {{1}}."
        value={draft.header?.text ?? null}
        onChange={(text) =>
          set({ header: text === null ? null : { text, example: draft.header?.example ?? null } })
        }
      />
      {headerBlank ? (
        <Field
          id="tb-header-example"
          label="Example for the header's {{1}}"
          value={draft.header?.example ?? ''}
          onChange={(event) =>
            set({ header: { text: draft.header?.text ?? '', example: event.target.value } })
          }
        />
      ) : null}

      <div className="flex flex-col gap-2">
        <TextareaField
          id="tb-body"
          label="Message"
          required
          ref={bodyRef}
          maxLength={1024}
          counter={`${draft.body.length} / 1024`}
          value={draft.body}
          onChange={(event) => set({ body: event.target.value })}
        />
        <fieldset
          className="m-0 flex flex-wrap items-center gap-2 border-0 p-0"
          aria-label="Add a blank"
        >
          {CONTACT_CHIPS.map((chip) => (
            <button
              key={chip.key}
              type="button"
              className={`${textPill} h-[30px] text-[12px]`}
              onClick={() => insert(`{{${chip.key}}}`)}
            >
              <Plus size={12} strokeWidth={2} aria-hidden="true" />
              {chip.label}
            </button>
          ))}
          <button
            type="button"
            className={`${textPill} h-[30px] text-[12px]`}
            onClick={() => insert(`{{${nextBlank(draft.body)}}}`)}
          >
            <Plus size={12} strokeWidth={2} aria-hidden="true" />
            Blank you type when sending
          </button>
        </fieldset>
        <p className="text-[12.5px] text-[color:var(--muted)] leading-snug">
          Contact fields fill in from the contact. Numbered blanks are typed each time you send.
        </p>
      </div>
      {blanks.map((key) => (
        <Field
          key={key}
          id={`tb-example-${key}`}
          label={`Example for {{${key}}}`}
          hint="Meta reads it to see how the message reads."
          value={draft.examples?.[key] ?? ''}
          onChange={(event) =>
            set({ examples: { ...(draft.examples ?? {}), [key]: event.target.value } })
          }
        />
      ))}

      <OptionalText
        id="tb-footer"
        label="Footer"
        hint="Small grey line at the bottom, up to 60 characters, no blanks."
        value={draft.footer}
        onChange={(footer) => set({ footer })}
      />

      <fieldset className="flex flex-col gap-3">
        <legend className="mb-2 font-medium text-[13px]">Buttons</legend>
        {draft.buttons.map((button, index) => (
          <ButtonRow
            // biome-ignore lint/suspicious/noArrayIndexKey: rows are edited in place, never reordered
            key={index}
            index={index}
            button={button}
            onChange={(next) => setButton(index, next)}
            onRemove={() => set({ buttons: draft.buttons.filter((_, i) => i !== index) })}
          />
        ))}
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={full || links >= 2}
            className={`${textPill} h-[30px] text-[12px]`}
            onClick={() =>
              set({ buttons: [...draft.buttons, { type: 'url', text: '', url: 'https://' }] })
            }
          >
            Add a link
          </button>
          <button
            type="button"
            disabled={full || links >= 2 || draft.buttons.some((b) => b.type === 'phone')}
            className={`${textPill} h-[30px] text-[12px]`}
            onClick={() =>
              set({ buttons: [...draft.buttons, { type: 'phone', text: '', phone: '' }] })
            }
          >
            Add a call button
          </button>
          <button
            type="button"
            disabled={full}
            className={`${textPill} h-[30px] text-[12px]`}
            onClick={() => set({ buttons: [...draft.buttons, { type: 'quick_reply', text: '' }] })}
          >
            Add a reply button
          </button>
        </div>
      </fieldset>

      <CheckPanel result={result} checking={check.isFetching} failed={check.isError} />

      {live ? (
        <p className="text-[12.5px] text-[color:var(--muted)] leading-snug">
          {editing
            ? `Meta reviews the change, and the template can't be sent until it's approved again.${
                result?.editsLeft != null
                  ? ` Changes Meta still allows now: ${result.editsLeft}.`
                  : ''
              }`
            : 'Meta reviews every template before it can be sent. It usually takes minutes, at most a day.'}
        </p>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" disabled={pending || blocked} aria-busy={pending}>
          {!live
            ? 'Save template'
            : editing
              ? 'Send the change to Meta'
              : 'Send to Meta for review'}
        </Button>
      </div>
    </form>
  );
}

/** A part that may be left out: a checkbox, then its text. */
function OptionalText({
  id,
  label,
  hint,
  value,
  onChange,
}: {
  id: string;
  label: string;
  hint: string;
  value: string | null;
  onChange: (value: string | null) => void;
}) {
  return (
    <div className="flex flex-col gap-2">
      <label className="flex cursor-pointer items-center gap-3 font-medium text-[13px]">
        <input
          type="checkbox"
          checked={value !== null}
          onChange={(event) => onChange(event.target.checked ? '' : null)}
          className="size-[16px] accent-[color:var(--accent)]"
        />
        {`Add a ${label.toLowerCase()}`}
      </label>
      {value !== null ? (
        <Field
          id={id}
          label={label}
          hint={hint}
          maxLength={60}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      ) : null}
    </div>
  );
}

function ButtonRow({
  index,
  button,
  onChange,
  onRemove,
}: {
  index: number;
  button: DraftButton;
  onChange: (button: DraftButton) => void;
  onRemove: () => void;
}) {
  const kind =
    button.type === 'url'
      ? 'Link button'
      : button.type === 'phone'
        ? 'Call button'
        : 'Reply button';
  const id = `tb-button-${index}`;
  return (
    <div className="flex flex-col gap-2 rounded-[18px] bg-[color:var(--cell)] p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-[12.5px]">{kind}</span>
        <button
          type="button"
          aria-label={`Remove ${kind.toLowerCase()} ${index + 1}`}
          className={`${textPill} h-[28px] text-[12px]`}
          onClick={onRemove}
        >
          <Trash2 size={12} strokeWidth={2} aria-hidden="true" />
          Remove
        </button>
      </div>
      <Field
        id={`${id}-text`}
        label="Label"
        maxLength={25}
        value={button.text}
        onChange={(event) => onChange({ ...button, text: event.target.value })}
      />
      {button.type === 'url' ? (
        <>
          <Field
            id={`${id}-url`}
            label="Link"
            hint="Your own website. End it with {{1}} to type the rest when sending."
            value={button.url}
            spellCheck={false}
            onChange={(event) => onChange({ ...button, url: event.target.value })}
          />
          {button.url.includes('{{') ? (
            <Field
              id={`${id}-example`}
              label="Example for the end of the link"
              value={button.example ?? ''}
              spellCheck={false}
              onChange={(event) => onChange({ ...button, example: event.target.value })}
            />
          ) : null}
        </>
      ) : null}
      {button.type === 'phone' ? (
        <Field
          id={`${id}-phone`}
          label="Phone number"
          hint="With its country code, like +12025550100"
          type="tel"
          value={button.phone}
          onChange={(event) => onChange({ ...button, phone: event.target.value })}
        />
      ) : null}
    </div>
  );
}

/** The preview with the examples in its blanks, and what stops or is worth knowing. */
function CheckPanel({
  result,
  checking,
  failed,
}: {
  result: WhatsAppTemplateCheck | undefined;
  checking: boolean;
  failed: boolean;
}) {
  if (failed && !result) {
    return (
      <p role="alert" className="text-[13px] text-[color:var(--danger-text)]">
        We couldn't check this template. Keep typing, or try again in a moment.
      </p>
    );
  }
  if (!result) {
    return (
      <p className="text-[13px] text-[color:var(--muted)]">
        Write the message to see how it looks on WhatsApp.
      </p>
    );
  }
  const header = result.parts?.header;
  return (
    <div className="flex flex-col gap-3" aria-busy={checking}>
      <div
        role="img"
        aria-label="How the message looks on WhatsApp, with the examples in its blanks"
        className="flex max-w-[360px] flex-col gap-1 self-start rounded-[18px] rounded-tl-[6px] bg-[color:var(--cell)] px-3 py-2 [box-shadow:var(--cellShadow)]"
      >
        {header?.kind === 'text' ? (
          <p className="font-semibold text-[13.5px]">{header.text}</p>
        ) : null}
        <p className="whitespace-pre-wrap break-words text-[13.5px] leading-[1.45]">
          {result.body}
        </p>
        {result.parts?.footer ? (
          <p className="text-[12px] text-[color:var(--muted)]">{result.parts.footer}</p>
        ) : null}
        {result.parts && result.parts.buttons.length > 0 ? (
          <ul className="mt-1 flex flex-col gap-1 border-[color:var(--panelBorder)] border-t pt-1">
            {result.parts.buttons.map((button) => (
              <li
                key={`${button.type}:${button.text}`}
                className="text-center font-medium text-[13px] text-[color:var(--accent-text,var(--text))]"
              >
                {button.text}
                {button.type === 'url' ? (
                  <span className="block font-normal text-[11.5px] text-[color:var(--muted)]">
                    {button.url}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      <div aria-live="polite" className="flex flex-col gap-1">
        {result.problems.length > 0 ? (
          <ul aria-label="To fix before sending" className="flex flex-col gap-1">
            {result.problems.map((problem) => (
              <li
                key={`${problem.field}:${problem.message}`}
                className="text-[13px] text-[color:var(--danger-text)]"
              >
                {problem.message}
              </li>
            ))}
          </ul>
        ) : null}
        {result.warnings.map((warning) => (
          <p
            key={`${warning.field}:${warning.message}`}
            className="text-[13px] text-[color:var(--muted)]"
          >
            {warning.message}
          </p>
        ))}
        {result.writesLeft === 0 ? (
          <p className="text-[13px] text-[color:var(--danger-text)]">
            You've sent 20 templates or changes today. Try again tomorrow.
          </p>
        ) : null}
      </div>
    </div>
  );
}
