import { Reveal, StatusDot } from '@knoqra/ui';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useMe } from '../../lib/api';
import {
  type MessageTemplate,
  useApproveTemplate,
  useArchiveTemplate,
  useChannels,
  useSyncTemplates,
  useTemplates,
} from '../../lib/inbox';
import {
  CHANNEL_LABEL,
  canMarkApproved,
  type InboxChannel,
  rejectionReasonText,
  templateStatus,
} from '../../lib/inbox-format';
import { textPill } from '../../lib/ui-classes';
import { isOwnerOrAdmin } from '../../lib/wallet-form';
import { DialogShell } from '../dialog-shell';
import { TemplateRowsSkeleton } from './inbox-skeletons';
import { TemplateForm } from './template-form';

export interface TemplatesDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  returnFocus?: () => HTMLElement | null | undefined;
}

const CHANNELS: readonly InboxChannel[] = ['sms', 'whatsapp'];

/** What the "Check with Meta" button says after a check. */
const SYNC_RESULT: Record<string, string> = {
  synced: 'Checked with Meta just now.',
  recent: 'Checked with Meta less than a minute ago.',
  no_account: 'Connect a live WhatsApp number first.',
  provider_error: "We couldn't reach WhatsApp. Try again in a minute.",
};

/** Every template by channel, with its approval state; create new ones and archive old ones. */
export function TemplatesDialog({ open, onOpenChange, returnFocus }: TemplatesDialogProps) {
  return (
    <DialogShell
      open={open}
      onOpenChange={onOpenChange}
      title="Templates"
      description="Saved messages for SMS and WhatsApp. WhatsApp only allows approved templates outside the 24 hour window."
      {...(returnFocus ? { returnFocus } : {})}
    >
      {open ? <TemplatesBody /> : null}
    </DialogShell>
  );
}

function TemplatesBody() {
  const templates = useTemplates();
  const manager = isOwnerOrAdmin(useMe().data?.organization.role);
  const whatsapp = useChannels().data?.whatsapp;
  const liveWhatsApp = whatsapp !== undefined && !whatsapp.sandbox && whatsapp.address !== null;
  const items = templates.data?.items ?? [];
  return (
    <div className="flex flex-col gap-6">
      <Reveal loading={templates.isPending}>
        {templates.isPending ? (
          <TemplateRowsSkeleton />
        ) : templates.isError && items.length === 0 ? (
          <div role="alert" className="flex flex-wrap items-center gap-3">
            <p className="text-[14px] text-[color:var(--danger-text)]">
              We could not load templates.
            </p>
            <button type="button" className={textPill} onClick={() => void templates.refetch()}>
              Try again
            </button>
          </div>
        ) : (
          <div className="flex flex-col gap-5">
            {CHANNELS.map((channel) => (
              <ChannelTemplates
                key={channel}
                channel={channel}
                templates={items.filter((template) => template.channel === channel)}
                manager={manager}
                liveWhatsApp={liveWhatsApp}
              />
            ))}
          </div>
        )}
      </Reveal>
      {manager ? (
        <p className="text-[13px] text-[color:var(--muted)]">
          Write new WhatsApp templates and send them to Meta in{' '}
          <Link
            to="/settings"
            hash="whatsapp-templates"
            className="underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-[color:var(--line)] focus-visible:outline-offset-2"
          >
            Settings, WhatsApp templates
          </Link>
          .
        </p>
      ) : null}
      <TemplateForm />
    </div>
  );
}

function ChannelTemplates({
  channel,
  templates,
  manager,
  liveWhatsApp,
}: {
  channel: InboxChannel;
  templates: readonly MessageTemplate[];
  manager: boolean;
  liveWhatsApp: boolean;
}) {
  const label = CHANNEL_LABEL[channel];
  return (
    <section aria-label={`${label} templates`} className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <h3 className="flex-1 font-[family-name:var(--font-mono)] font-medium text-[11px] text-[color:var(--muted)] uppercase tracking-[.04em]">
          {`${label} templates`}
        </h3>
        {channel === 'whatsapp' && manager && liveWhatsApp ? <CheckWithMeta /> : null}
      </div>
      {templates.length === 0 ? (
        <p className="text-[13px] text-[color:var(--muted)]">{`No ${label} templates yet.`}</p>
      ) : (
        <ul className="flex flex-col gap-[6px]">
          {templates.map((template) => (
            <TemplateRow
              key={template.id}
              template={template}
              manager={manager}
              liveWhatsApp={liveWhatsApp}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

/** Reads Meta's statuses now, and says how that went. */
function CheckWithMeta() {
  const check = useSyncTemplates();
  const said = check.isError
    ? "We couldn't check with Meta. Try again in a minute."
    : check.data
      ? SYNC_RESULT[check.data.result]
      : null;
  return (
    <div className="flex items-center gap-2">
      {said ? (
        <span role="status" className="text-[12px] text-[color:var(--muted)]">
          {said}
        </span>
      ) : null}
      <button
        type="button"
        disabled={check.isPending}
        aria-busy={check.isPending}
        onClick={() => check.mutate()}
        className={`${textPill} h-[30px] text-[12px]`}
      >
        Check with Meta
      </button>
    </div>
  );
}

function TemplateRow({
  template,
  manager,
  liveWhatsApp,
}: {
  template: MessageTemplate;
  manager: boolean;
  liveWhatsApp: boolean;
}) {
  const archive = useArchiveTemplate();
  const approve = useApproveTemplate();
  const [failed, setFailed] = useState<'archive' | 'approve' | null>(null);
  const approval = templateStatus(template);
  const reason =
    template.approvalStatus === 'rejected'
      ? rejectionReasonText(template.whatsappRejectionReason)
      : null;
  return (
    <li className="flex flex-col gap-1 rounded-[14px] bg-[color:var(--cell)] px-3 py-[10px]">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-semibold text-[13px]">{template.name}</span>
        <StatusDot status={approval.tone} label={approval.label} className="text-[12px]" />
        {manager && canMarkApproved(template, liveWhatsApp) ? (
          <button
            type="button"
            aria-label={`Mark ${template.name} approved in Meta`}
            disabled={approve.isPending}
            aria-busy={approve.isPending}
            onClick={() => {
              setFailed(null);
              approve.mutate(template.id, { onError: () => setFailed('approve') });
            }}
            className={`${textPill} h-[30px] text-[12px]`}
          >
            Mark approved in Meta
          </button>
        ) : null}
        <button
          type="button"
          aria-label={`Archive ${template.name}`}
          disabled={archive.isPending}
          aria-busy={archive.isPending}
          onClick={() => {
            setFailed(null);
            archive.mutate(template.id, { onError: () => setFailed('archive') });
          }}
          className={`${textPill} h-[30px] text-[12px]`}
        >
          Archive
        </button>
      </div>
      <p className="whitespace-pre-wrap break-words text-[12.5px] text-[color:var(--muted)] leading-[1.4]">
        {template.body}
      </p>
      {template.whatsappCategory ? (
        <p className="text-[12px] text-[color:var(--muted)]">
          {template.whatsappCategory === 'marketing'
            ? "Marketing. WhatsApp doesn't deliver marketing templates to US numbers."
            : `${template.whatsappCategory.charAt(0).toUpperCase()}${template.whatsappCategory.slice(1)}`}
        </p>
      ) : null}
      {reason ? (
        <p className="text-[12px] text-[color:var(--danger-text)]">{`Meta's reason: ${reason}`}</p>
      ) : null}
      {template.unsupportedFields ? (
        <p className="text-[12px] text-[color:var(--muted)]">
          This template has blanks KNOQRA can't fill in yet, so it can't be sent from here for now.
        </p>
      ) : template.sendFields.length > 0 ? (
        <p className="text-[12px] text-[color:var(--muted)]">
          This template has blanks. You fill them in when you send it.
        </p>
      ) : null}
      {failed ? (
        <p role="alert" className="text-[12.5px] text-[color:var(--danger-text)]">
          {failed === 'archive'
            ? 'We could not archive this template. Try again.'
            : 'We could not mark this template approved. Try again.'}
        </p>
      ) : null}
    </li>
  );
}
