import { Button } from '@knoqra/ui';
import { Send } from 'lucide-react';
import { useId, useState } from 'react';
import {
  type MessageTemplate,
  type TemplatePreview as ServerTemplatePreview,
  useTemplatePreview,
} from '../../lib/inbox';
import { templateValueErrors, templateValues } from '../../lib/inbox-format';
import { formatMicros } from '../../lib/money';
import { Field } from '../field';
import { type PreviewContact, TemplatePreview } from './template-picker';

/**
 * The values a template's blanks need (Meta's numbered blanks, a header blank, the end of a
 * button's link), typed by the person sending. `check` answers the values to send, or null after
 * showing what is wrong.
 */
export function useTemplateValues(template: MessageTemplate | null) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const fields = template?.sendFields ?? [];
  return {
    values,
    errors,
    change(key: string, value: string) {
      setValues((current) => ({ ...current, [key]: value }));
      if (errors[key]) setErrors(({ [key]: _, ...rest }) => rest);
    },
    reset() {
      setValues({});
      setErrors({});
    },
    /** The values to send, or null (with the errors shown). Undefined when there are no blanks. */
    check(): Record<string, string> | null | undefined {
      if (fields.length === 0) return undefined;
      const found = templateValueErrors(fields, values);
      setErrors(found);
      return Object.keys(found).length > 0 ? null : templateValues(fields, values);
    },
  };
}

export interface TemplateFieldInputsProps {
  template: MessageTemplate;
  values: Readonly<Record<string, string>>;
  errors: Readonly<Record<string, string>>;
  onChange: (key: string, value: string) => void;
}

/** One labelled input per blank, Meta's example as the placeholder. */
export function TemplateFieldInputs({
  template,
  values,
  errors,
  onChange,
}: TemplateFieldInputsProps) {
  const id = useId();
  if (template.sendFields.length === 0) return null;
  return (
    <fieldset className="flex min-w-0 flex-col gap-3 border-0 p-0">
      <legend className="mb-1 font-semibold text-[13px] leading-[1.3]">
        Fill in the blanks for this template.
      </legend>
      {template.sendFields.map((field) => (
        <Field
          key={field.key}
          id={`${id}-${field.key}`}
          label={field.label}
          aria-required
          maxLength={field.maxLength}
          placeholder={field.example ?? undefined}
          hint={field.linkPrefix ? `Goes after ${field.linkPrefix}` : undefined}
          autoComplete="off"
          spellCheck={field.part !== 'button'}
          value={values[field.key] ?? ''}
          error={errors[field.key] ?? null}
          onChange={(event) => onChange(field.key, event.target.value)}
        />
      ))}
    </fieldset>
  );
}

/** A key for a template button from what it is (Meta does not allow two identical buttons). */
const buttonKey = (button: { type: string; text: string; url?: string; phone?: string }) =>
  `${button.type}:${button.text}:${button.url ?? button.phone ?? ''}`;

const HEADER_KIND: Record<string, string> = {
  image: 'An image',
  video: 'A video',
  document: 'A document',
  location: 'A location',
};

/** What the server's preview adds to the body: header, footer, buttons and the price. */
export function TemplateSendSummary({ preview }: { preview: ServerTemplatePreview }) {
  const { parts } = preview;
  const header = parts?.header ?? null;
  return (
    <div className="flex flex-col gap-1 text-[12.5px] text-[color:var(--muted)] leading-[1.4]">
      {header ? (
        <p>
          {header.kind === 'text'
            ? `Header: ${header.text}`
            : `${HEADER_KIND[header.kind]} at the top.`}
        </p>
      ) : null}
      {parts?.footer ? <p>{`Footer: ${parts.footer}`}</p> : null}
      {parts && parts.buttons.length > 0 ? (
        <ul aria-label="Buttons" className="flex flex-col gap-[2px]">
          {parts.buttons.map((button) => (
            <li key={buttonKey(button)}>
              {button.type === 'url'
                ? `"${button.text}" opens ${button.url}`
                : button.type === 'phone'
                  ? `"${button.text}" calls ${button.phone}`
                  : button.type === 'quick_reply'
                    ? `"${button.text}" sends a quick reply`
                    : `"${button.text}"`}
            </li>
          ))}
        </ul>
      ) : null}
      <p className="text-[color:var(--ink)]">
        {preview.mayBeIncluded
          ? `Costs ${formatMicros(preview.priceMicros)} from your wallet, unless one of your included texts covers it.`
          : `Costs ${formatMicros(preview.priceMicros)} from your wallet.`}
      </p>
    </div>
  );
}

/**
 * The price the person is being shown for this template, or undefined while none is shown (the
 * preview is still loading, failed, or a blank is empty). A send carries it, so the server refuses
 * it if the price changed meanwhile. `refreshing` is true while the shown preview is being read
 * again (after the server said the price changed): the old price must not be sent, and the new one
 * is not shown yet, so Send waits.
 */
export function useShownPrice(
  conversationId: string | undefined,
  template: MessageTemplate | null,
  values: Readonly<Record<string, string>>,
): { price: number | undefined; refreshing: boolean } {
  const ready =
    conversationId !== undefined &&
    template !== null &&
    Object.keys(templateValueErrors(template.sendFields, values)).length === 0;
  const preview = useTemplatePreview(conversationId ?? '', template?.id ?? null, values, ready);
  const refreshing = ready && preview.isFetching === true && preview.data !== undefined;
  return { price: ready && !refreshing ? preview.data?.priceMicros : undefined, refreshing };
}

/** The server's preview of the template with these values, once every blank is filled in. */
export function TemplateServerPreview({
  conversationId,
  template,
  values,
}: {
  conversationId: string;
  template: MessageTemplate;
  values: Readonly<Record<string, string>>;
}) {
  const ready = Object.keys(templateValueErrors(template.sendFields, values)).length === 0;
  const preview = useTemplatePreview(conversationId, template.id, values, ready);
  if (!ready || !preview.data) return null;
  return <TemplateSendSummary preview={preview.data} />;
}

export interface TemplateFillFormProps {
  template: MessageTemplate;
  /** The conversation it goes to: the preview of the exact message and its price is read for it. */
  conversationId?: string;
  contact?: PreviewContact;
  pending?: boolean;
  /** `expectedPriceMicros` is the price the preview showed, when it showed one. */
  onSend: (templateFields: Record<string, string>, expectedPriceMicros?: number) => void;
  onCancel: () => void;
}

/** A template picked inside the WhatsApp window that has blanks: ask for them, then send. */
export function TemplateFillForm({
  template,
  conversationId,
  contact = { displayName: '', company: null },
  pending = false,
  onSend,
  onCancel,
}: TemplateFillFormProps) {
  const fill = useTemplateValues(template);
  const { price: shownPrice, refreshing } = useShownPrice(conversationId, template, fill.values);
  return (
    <form
      noValidate
      aria-label={`Send the ${template.name} template`}
      onSubmit={(event) => {
        event.preventDefault();
        if (pending || refreshing) return;
        const values = fill.check();
        if (!values) return;
        if (shownPrice === undefined) onSend(values);
        else onSend(values, shownPrice);
      }}
      className="flex flex-col gap-3 rounded-[22px] border border-[color:var(--pillBorder)] bg-[color:var(--pill)] px-[14px] py-3 [box-shadow:var(--pillShadow)]"
    >
      <p className="font-[family-name:var(--font-mono)] font-medium text-[11px] uppercase leading-none">
        {template.name}
      </p>
      <TemplatePreview body={template.body} contact={contact} values={fill.values} />
      <TemplateFieldInputs
        template={template}
        values={fill.values}
        errors={fill.errors}
        onChange={fill.change}
      />
      {conversationId ? (
        <TemplateServerPreview
          conversationId={conversationId}
          template={template}
          values={fill.values}
        />
      ) : null}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="submit"
          variant="primary"
          disabled={pending || refreshing}
          aria-busy={pending || refreshing}
        >
          <Send size={14} strokeWidth={2} aria-hidden="true" />
          Send template
        </Button>
      </div>
    </form>
  );
}
