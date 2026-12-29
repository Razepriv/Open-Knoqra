import { classifyUpload, MEDIA_LIMITS } from '@knoqra/core';
import { Button, Reveal } from '@knoqra/ui';
import * as Menu from '@radix-ui/react-dropdown-menu';
import {
  ChevronDown,
  CornerUpLeft,
  FileText,
  Mic,
  Paperclip,
  Send,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { ApiError } from '../../lib/api';
import { clearDraft, patchDraft, readDraft, useDraft } from '../../lib/drafts';
import {
  type Attachment,
  type ConversationDetail,
  type MessageTemplate,
  sendErrorCopy,
  uploadAttachment,
  useSendMessage,
  useTemplates,
} from '../../lib/inbox';
import {
  ATTACHMENT_WORDS,
  CHANNEL_LABEL,
  formatBytes,
  formatDuration,
  isSendableTemplate,
  quoteText,
} from '../../lib/inbox-format';
import { takeRefusedSends, useRefusedSends } from '../../lib/refused-sends';
import { focusRing, iconPill, menuItem, menuSurface, textPill } from '../../lib/ui-classes';
import {
  finishRecording,
  MAX_RECORDING_MS,
  startVoiceRecording,
  type VoiceRecording,
  waveformBars,
} from '../../lib/voice/recorder';
import { useComposerBridge } from './composer-bridge';
import { TemplateRowsSkeleton } from './inbox-skeletons';
import {
  TemplateFieldInputs,
  TemplateFillForm,
  TemplateServerPreview,
  useShownPrice,
  useTemplateValues,
} from './template-fields';
import { TemplatePicker } from './template-picker';

const MAX_BODY = 1600;

/** Server refusals that mean the composer's mode is out of date. */
const STALE_MODE_CODES = new Set([
  'send_blocked',
  'send_paused',
  'template_required',
  'not_textable',
]);

export interface SendFailure {
  message: string;
  /** True when the conversation should be read again, since its mode changed under us. */
  stale: boolean;
}

export function sendFailure(error: unknown): SendFailure {
  const stale = error instanceof ApiError && error.status === 422;
  return {
    message: sendErrorCopy(error),
    stale: stale && STALE_MODE_CODES.has(error.code ?? ''),
  };
}

/** Ctrl+Enter (or ⌘+Enter) submits the form the textarea belongs to. */
export function submitOnModEnter(event: KeyboardEvent<HTMLTextAreaElement>) {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    event.currentTarget.form?.requestSubmit();
  }
}

export interface ReplyProps {
  conversation: ConversationDetail;
  onFailure: (failure: SendFailure | null) => void;
}

function useApproved(channel: ConversationDetail['channel']) {
  const templates = useTemplates(channel);
  const approved: MessageTemplate[] = templates.data?.items.filter(isSendableTemplate) ?? [];
  return { templates, approved };
}

/** What WhatsApp accepts from the file picker. */
const ACCEPT = [
  ...new Set([
    ...MEDIA_LIMITS.image.types,
    ...MEDIA_LIMITS.video.types,
    ...MEDIA_LIMITS.audio.types,
    ...MEDIA_LIMITS.document.types,
  ]),
].join(',');

const UPLOAD_REFUSAL: Record<string, string> = {
  empty: 'That file is empty.',
  unsupported_type: "WhatsApp can't send this type of file.",
  too_large:
    'That file is larger than WhatsApp allows (images 5 MB, audio and video 16 MB, documents 100 MB).',
};

/**
 * Free text inside the window (or any time on SMS), with approved templates one click away. On
 * WhatsApp it also sends files (picker or drop), voice notes and replies. A send shows in the thread
 * at once and the composer clears straight away; delivery is followed in the thread. What is
 * written and not sent is the conversation's draft (lib/drafts.ts), so it is here again after the
 * note tab or another conversation.
 */
export function FreeReply({ conversation, onFailure }: ReplyProps) {
  const send = useSendMessage(conversation.id, conversation.channel);
  const { approved } = useApproved(conversation.channel);
  const bridge = useComposerBridge();
  const { body, attachment: ready } = useDraft(conversation.id, 'reply');
  /** The name of the file being uploaded, if one is. */
  const [uploading, setUploading] = useState<string | null>(null);
  const [recording, setRecording] = useState<VoiceRecording | null>(null);
  /** The recording that holds the microphone, for a composer that goes away meanwhile. */
  const micHeld = useRef<VoiceRecording | null>(null);
  const micAsked = useRef(false);
  const gone = useRef(false);
  /** A picked template with blanks, waiting for its values. */
  const [filling, setFilling] = useState<MessageTemplate | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const channel = CHANNEL_LABEL[conversation.channel];
  const whatsapp = conversation.channel === 'whatsapp';
  const empty = body.trim() === '' && !ready;

  // Leaving the thread (or opening the note tab) throws the recording away: the microphone must
  // never stay on with nothing on screen to say so.
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      micHeld.current?.cancel();
      micHeld.current = null;
    };
  }, []);

  function deliver(
    input: {
      body?: string;
      templateId?: string;
      templateFields?: Record<string, string>;
      expectedPriceMicros?: number;
      attachment?: Attachment;
    },
    { onSent, keepText = false }: { onSent?: () => void; keepText?: boolean } = {},
  ) {
    onFailure(null);
    const replyTo = input.templateId ? undefined : (bridge.replyTo ?? undefined);
    send.mutate(
      { clientMessageId: crypto.randomUUID(), ...input, ...(replyTo ? { replyTo } : {}) },
      {
        onError: (error) => onFailure(sendFailure(error)),
        ...(onSent ? { onSuccess: onSent } : {}),
      },
    );
    if (!input.templateId) {
      bridge.setReplyTo(null);
      if (!keepText) clearDraft(conversation.id, 'reply');
    }
  }

  // A message that was not sent comes back here, before anything typed meanwhile, with its file and
  // the message it answered unless new ones were picked.
  const refused = useRefusedSends(conversation.id);
  // biome-ignore lint/correctness/useExhaustiveDependencies: run once per refusal; it reads the composer as it is then.
  useEffect(() => {
    const back = takeRefusedSends(conversation.id);
    if (back.length === 0) return;
    const texts = back.flatMap(({ input }) => (input.body ? [input.body] : []));
    const now = readDraft(conversation.id, 'reply');
    patchDraft(conversation.id, 'reply', {
      body: [...texts, ...(now.body.trim() ? [now.body] : [])].join('\n'),
      attachment: now.attachment ?? back.find(({ input }) => input.attachment)?.input.attachment,
    });
    const replyTo = back.find(({ input }) => input.replyTo)?.input.replyTo;
    if (replyTo && !bridge.replyTo) bridge.setReplyTo(replyTo);
    onFailure(sendFailure(back[back.length - 1]?.error));
  }, [refused]);

  async function attach(file: File) {
    onFailure(null);
    const kind = classifyUpload(file.type, file.size);
    if (!kind.ok) {
      onFailure({
        message: UPLOAD_REFUSAL[kind.error] ?? "WhatsApp can't send this type of file.",
        stale: false,
      });
      return;
    }
    setUploading(file.name);
    patchDraft(conversation.id, 'reply', { attachment: undefined });
    try {
      const attachment = await uploadAttachment(conversation.id, { file, name: file.name });
      patchDraft(conversation.id, 'reply', { attachment });
    } catch (error) {
      onFailure({
        message: error instanceof ApiError ? error.message : 'Could not upload this file.',
        stale: false,
      });
    } finally {
      setUploading(null);
    }
  }

  // A file dropped anywhere on the thread lands here.
  const { dropped, setDropped } = bridge;
  // biome-ignore lint/correctness/useExhaustiveDependencies: attach is stable enough per render; run once per drop.
  useEffect(() => {
    if (!dropped) return;
    setDropped(null);
    if (whatsapp) void attach(dropped);
    else onFailure({ message: 'Files can be sent on WhatsApp only.', stale: false });
  }, [dropped]);

  async function record() {
    if (micAsked.current || micHeld.current) return;
    micAsked.current = true;
    onFailure(null);
    try {
      const started = await startVoiceRecording();
      // The browser may ask first: the person can be gone by the time it says yes.
      if (gone.current) {
        started.cancel();
        return;
      }
      micHeld.current = started;
      setRecording(started);
    } catch (error) {
      onFailure({
        message:
          error instanceof DOMException && error.name === 'NotAllowedError'
            ? 'Allow the microphone to record a voice message.'
            : error instanceof Error
              ? error.message
              : 'Could not start recording.',
        stale: false,
      });
    } finally {
      micAsked.current = false;
    }
  }

  async function finishVoice(keep: boolean) {
    const current = micHeld.current;
    if (!current) return;
    // From here the recording ends by itself: leaving the thread no longer throws it away.
    micHeld.current = null;
    if (!keep) {
      current.cancel();
      setRecording(null);
      return;
    }
    const levels = current.levels();
    const durationMs = current.elapsedMs();
    const blob = await current.stop();
    setRecording(null);
    setUploading('Voice message');
    try {
      const file = await finishRecording(blob, current.format);
      const attachment = await uploadAttachment(conversation.id, {
        file: file.file,
        name: file.name,
        voice: file.voice,
        durationMs,
        waveform: waveformBars(levels),
      });
      // A voice note goes as soon as it is recorded, as in WhatsApp, beside anything typed since.
      deliver({ attachment }, { keepText: true });
    } catch (error) {
      onFailure({
        message: error instanceof Error ? error.message : 'Could not send the voice message.',
        stale: false,
      });
    } finally {
      setUploading(null);
    }
  }

  function pickTemplate(templateId: string) {
    const template = approved.find((t) => t.id === templateId);
    if (template && template.sendFields.length > 0) {
      onFailure(null);
      setFilling(template);
    } else {
      deliver({ templateId });
    }
  }

  if (filling) {
    return (
      <TemplateFillForm
        key={filling.id}
        template={filling}
        conversationId={conversation.id}
        contact={conversation.contact}
        pending={send.isPending}
        onCancel={() => setFilling(null)}
        onSend={(templateFields, expectedPriceMicros) =>
          deliver(
            {
              templateId: filling.id,
              templateFields,
              ...(expectedPriceMicros !== undefined ? { expectedPriceMicros } : {}),
            },
            { onSent: () => setFilling(null) },
          )
        }
      />
    );
  }

  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (empty || uploading !== null) return;
        deliver({ ...(body.trim() ? { body } : {}), ...(ready ? { attachment: ready } : {}) });
      }}
      className="flex flex-col gap-2 rounded-[22px] border border-[color:var(--pillBorder)] bg-[color:var(--pill)] py-[10px] pr-3 pl-[14px] [box-shadow:var(--pillShadow)] focus-within:outline-2 focus-within:outline-[color:var(--line)] focus-within:outline-offset-2"
    >
      {bridge.replyTo ? (
        <div className="flex items-start gap-2 rounded-[14px] border-[color:var(--line)] border-l-[3px] bg-[color:var(--cell)] px-3 py-2">
          <CornerUpLeft
            size={14}
            strokeWidth={1.75}
            aria-hidden="true"
            className="mt-[2px] shrink-0"
          />
          <p className="min-w-0 flex-1 truncate text-[12.5px]">
            <span className="font-semibold">Replying to </span>
            {quoteText({
              body: bridge.replyTo.body,
              attachmentKind: bridge.replyTo.attachments[0]?.kind ?? null,
            })}
          </p>
          <button
            type="button"
            onClick={() => bridge.setReplyTo(null)}
            aria-label="Cancel reply"
            className={`${iconPill} size-6`}
          >
            <X size={12} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
      ) : null}
      {uploading !== null || ready ? (
        <div className="flex items-center gap-2 rounded-[14px] bg-[color:var(--cell)] px-3 py-2 text-[12.5px]">
          <FileText size={14} strokeWidth={1.75} aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">
            {uploading !== null || !ready
              ? `Uploading ${uploading}…`
              : `${ATTACHMENT_WORDS[ready.kind] ?? 'File'}: ${ready.fileName ?? ''}${
                  ready.sizeBytes ? ` · ${formatBytes(ready.sizeBytes)}` : ''
                }`}
          </span>
          {uploading === null ? (
            <button
              type="button"
              onClick={() => patchDraft(conversation.id, 'reply', { attachment: undefined })}
              aria-label="Remove file"
              className={`${iconPill} size-6`}
            >
              <X size={12} strokeWidth={2} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      ) : null}
      {recording ? (
        <RecordingBar
          recording={recording}
          onStop={() => void finishVoice(true)}
          onCancel={() => void finishVoice(false)}
        />
      ) : (
        <textarea
          aria-label="Message"
          rows={2}
          maxLength={MAX_BODY}
          placeholder={ready ? 'Add a caption' : `Reply on ${channel}`}
          value={body}
          onChange={(event) => patchDraft(conversation.id, 'reply', { body: event.target.value })}
          onKeyDown={submitOnModEnter}
          onPaste={(event) => {
            const file = event.clipboardData.files[0];
            if (file && whatsapp) {
              event.preventDefault();
              void attach(file);
            }
          }}
          className="min-h-[52px] resize-none bg-transparent text-[14px] text-[color:var(--text)] leading-[1.5] outline-none placeholder:text-[color:var(--muted)]"
        />
      )}
      <div className="flex flex-wrap items-center gap-2">
        {whatsapp && !recording ? (
          <>
            <input
              ref={picker}
              type="file"
              accept={ACCEPT}
              className="hidden"
              tabIndex={-1}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file) void attach(file);
              }}
            />
            <button
              type="button"
              onClick={() => picker.current?.click()}
              disabled={uploading !== null || ready !== undefined}
              aria-label="Attach a file"
              className={`${iconPill} size-9 disabled:opacity-50`}
            >
              <Paperclip size={15} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </>
        ) : null}
        {conversation.channel === 'sms' ? (
          <span className="font-[family-name:var(--font-mono)] font-medium text-[11px] text-[color:var(--muted)]">
            {`${body.length}/${MAX_BODY}`}
          </span>
        ) : null}
        <span className="hidden font-[family-name:var(--font-mono)] text-[11px] text-[color:var(--muted)] sm:inline">
          CTRL + ENTER TO SEND
        </span>
        <span className="flex-1" />
        {approved.length > 0 && !recording ? (
          <TemplateMenu templates={approved} disabled={false} onPick={pickTemplate} />
        ) : null}
        {whatsapp && empty && uploading === null && !recording ? (
          <Button
            type="button"
            variant="primary"
            className="h-9 px-4"
            onClick={() => void record()}
            aria-label="Record a voice message"
          >
            <Mic size={14} strokeWidth={2} aria-hidden="true" />
            Record
          </Button>
        ) : recording ? null : (
          <Button
            type="submit"
            variant="primary"
            className="h-9 px-4"
            disabled={empty || uploading !== null}
          >
            <Send size={14} strokeWidth={2} aria-hidden="true" />
            Send
          </Button>
        )}
      </div>
    </form>
  );
}

/** While recording: a live level meter, the time, Cancel and Send. */
function RecordingBar({
  recording,
  onStop,
  onCancel,
}: {
  recording: VoiceRecording;
  onStop: () => void;
  onCancel: () => void;
}) {
  const [, tick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => {
      tick((n) => n + 1);
      if (recording.elapsedMs() >= MAX_RECORDING_MS) onStop();
    }, 200);
    return () => clearInterval(id);
  }, [recording, onStop]);
  const bars = waveformBars(recording.levels().slice(-48), 48);
  return (
    <div
      role="status"
      className="flex min-h-[52px] items-center gap-3"
      aria-label="Recording a voice message"
    >
      <span
        aria-hidden="true"
        className="size-[9px] shrink-0 animate-pulse rounded-full"
        style={{ background: 'var(--dot-bad)' }}
      />
      <span className="font-[family-name:var(--font-mono)] text-[12px] tabular-nums">
        {formatDuration(recording.elapsedMs() / 1000)}
      </span>
      <span className="flex h-7 flex-1 items-center gap-[2px]" aria-hidden="true">
        {bars.map((bar, i) => (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: a fixed run of bars.
            key={i}
            className="w-[3px] flex-1 rounded-full bg-[color:var(--muted)]"
            style={{ height: `${Math.max(10, bar)}%` }}
          />
        ))}
      </span>
      <button
        type="button"
        onClick={onCancel}
        aria-label="Discard recording"
        className={`${iconPill} size-9 ${focusRing}`}
      >
        <Trash2 size={15} strokeWidth={1.75} aria-hidden="true" />
      </button>
      <Button
        type="button"
        variant="primary"
        className="h-9 px-4"
        onClick={onStop}
        aria-label="Send voice message"
      >
        <Square size={12} strokeWidth={2.5} aria-hidden="true" />
        Send
      </Button>
    </div>
  );
}

function TemplateMenu(props: {
  templates: readonly MessageTemplate[];
  disabled: boolean;
  onPick: (templateId: string) => void;
}) {
  return (
    <Menu.Root>
      <Menu.Trigger disabled={props.disabled} className={textPill}>
        <FileText size={14} strokeWidth={1.75} aria-hidden="true" />
        Send a template
        <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content align="end" side="top" sideOffset={6} className={menuSurface}>
          {props.templates.map((template) => (
            <Menu.Item
              key={template.id}
              onSelect={() => props.onPick(template.id)}
              className={menuItem}
            >
              {template.name}
            </Menu.Item>
          ))}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}

export interface TemplateReplyProps extends ReplyProps {
  onManageTemplates: (returnFocus: () => HTMLElement | null) => void;
}

/** Outside the WhatsApp window: pick an approved template and send it. */
export function TemplateReply({ conversation, onFailure, onManageTemplates }: TemplateReplyProps) {
  const send = useSendMessage(conversation.id, conversation.channel);
  const { templates, approved } = useApproved(conversation.channel);
  const [picked, setPicked] = useState<string | null>(null);
  const manageButton = useRef<HTMLButtonElement>(null);
  const selectedTemplate = approved.find((template) => template.id === picked) ?? null;
  const selected = selectedTemplate?.id ?? null;
  const fill = useTemplateValues(selectedTemplate);
  const { price: shownPrice, refreshing } = useShownPrice(
    conversation.id,
    selectedTemplate,
    fill.values,
  );
  // continue_chat is only for people who asked to carry on over WhatsApp (Meta's utility rule).
  const needsAsked = selectedTemplate?.whatsappTemplateName === 'continue_chat';
  const [asked, setAsked] = useState(false);

  if (templates.isPending) {
    return (
      <Reveal loading>
        <TemplateRowsSkeleton />
      </Reveal>
    );
  }
  if (templates.isError && approved.length === 0) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-3">
        <p className="text-[13px] text-[color:var(--danger-text)]">We could not load templates.</p>
        <button type="button" className={textPill} onClick={() => void templates.refetch()}>
          Try again
        </button>
      </div>
    );
  }
  if (approved.length === 0) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <p className="flex-1 text-[14px]">
          {`No approved ${CHANNEL_LABEL[conversation.channel]} templates yet.`}
        </p>
        <button
          ref={manageButton}
          type="button"
          className={textPill}
          onClick={() => onManageTemplates(() => manageButton.current)}
        >
          Manage templates
        </button>
      </div>
    );
  }
  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (!selected || send.isPending || refreshing || (needsAsked && !asked)) return;
        const templateFields = fill.check();
        if (templateFields === null) return;
        onFailure(null);
        send.mutate(
          {
            clientMessageId: crypto.randomUUID(),
            templateId: selected,
            ...(templateFields ? { templateFields } : {}),
            ...(shownPrice !== undefined ? { expectedPriceMicros: shownPrice } : {}),
          },
          { onError: (error) => onFailure(sendFailure(error)), onSuccess: () => fill.reset() },
        );
      }}
      className="flex flex-col gap-3"
    >
      <TemplatePicker
        templates={approved}
        contact={conversation.contact}
        value={selected}
        values={fill.values}
        onChange={(id) => {
          if (id !== picked) {
            fill.reset();
            setAsked(false);
          }
          setPicked(id);
        }}
      />
      {selectedTemplate ? (
        <TemplateFieldInputs
          key={selectedTemplate.id}
          template={selectedTemplate}
          values={fill.values}
          errors={fill.errors}
          onChange={fill.change}
        />
      ) : null}
      {selectedTemplate ? (
        <TemplateServerPreview
          key={`preview-${selectedTemplate.id}`}
          conversationId={conversation.id}
          template={selectedTemplate}
          values={fill.values}
        />
      ) : null}
      {needsAsked ? (
        <label className="flex cursor-pointer items-start gap-3 text-[13px] leading-snug">
          <input
            type="checkbox"
            checked={asked}
            onChange={(event) => setAsked(event.target.checked)}
            className="mt-[2px] size-[16px] accent-[color:var(--accent)]"
          />
          This person asked to carry on over WhatsApp. Sent to anyone else, Meta can count it
          against your business.
        </label>
      ) : null}
      <div className="flex justify-end">
        <Button
          type="submit"
          variant="primary"
          disabled={!selected || send.isPending || refreshing || (needsAsked && !asked)}
          aria-busy={send.isPending || refreshing}
        >
          <Send size={14} strokeWidth={2} aria-hidden="true" />
          Send template
        </Button>
      </div>
    </form>
  );
}
