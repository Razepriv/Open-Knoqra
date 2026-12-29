import { Button, StatusDot } from '@knoqra/ui';
import { Plus } from 'lucide-react';
import { useState } from 'react';
import type { Me } from '../../lib/api';
import {
  type MessageTemplate,
  useArchiveTemplate,
  useChannels,
  useDeleteTemplateAtMeta,
  useSyncTemplates,
  useTemplates,
} from '../../lib/inbox';
import { rejectionReasonText, templateStatus } from '../../lib/inbox-format';
import { hideStarters, missingStarters, startersHidden } from '../../lib/starters';
import { textPill } from '../../lib/ui-classes';
import { isOwnerOrAdmin } from '../../lib/wallet-form';
import { DialogShell } from '../dialog-shell';
import { FormAlert } from '../form-alert';
import { SettingsSection } from './section';
import { StarterOffer } from './starter-offer';
import { TemplateBuilder } from './template-builder';

export const WHATSAPP_TEMPLATES_SECTION = {
  id: 'whatsapp-templates',
  title: 'WhatsApp templates',
  description:
    'To message someone first, or after 24 hours of quiet, WhatsApp needs a template Meta approved. Write them here.',
};

/** What the "Check with Meta" button says after a check. */
const SYNC_RESULT: Record<string, string> = {
  synced: 'Checked with Meta just now.',
  recent: 'Checked with Meta less than a minute ago.',
  no_account: 'Connect a live WhatsApp number first.',
  provider_error: "We couldn't reach WhatsApp. Try again in a minute.",
};

const QUALITY: Record<string, string> = {
  YELLOW: 'Meta rates this template medium quality: some people reported or blocked it.',
  RED: 'Meta rates this template low quality and may pause it. Change the wording or send it less.',
};

type Builder = { template: MessageTemplate | null } | null;

/** The workspace's WhatsApp templates, with the builder for owners and admins. */
export function WhatsAppTemplatesSection({ me }: { me: Me }) {
  const manager = isOwnerOrAdmin(me.organization.role);
  const templates = useTemplates('whatsapp');
  const whatsapp = useChannels().data?.whatsapp;
  const connected = whatsapp !== undefined && whatsapp.address !== null;
  const live = connected && !whatsapp.sandbox;
  const [builder, setBuilder] = useState<Builder>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const items = templates.data?.items ?? [];
  const orgId = me.organization.id;
  const [starterHidden, setStarterHidden] = useState(() => startersHidden(orgId));
  const starters = templates.data ? missingStarters(items) : [];
  const offerStarters = manager && connected && !starterHidden && starters.length > 0;

  return (
    <SettingsSection {...WHATSAPP_TEMPLATES_SECTION}>
      <FormAlert message={notice} tone="notice" />
      {!connected ? (
        <p className="text-[14px] text-[color:var(--muted)]">
          Connect a WhatsApp number first. Templates belong to its WhatsApp account.
        </p>
      ) : null}
      {manager && connected ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="primary"
            onClick={() => {
              setNotice(null);
              setBuilder({ template: null });
            }}
          >
            <Plus size={14} strokeWidth={2} aria-hidden="true" />
            New template
          </Button>
          {live ? <CheckWithMeta /> : null}
        </div>
      ) : null}
      {offerStarters ? (
        <StarterOffer
          starters={starters}
          business={whatsapp?.displayName ?? me.organization.name}
          live={live}
          onHide={() => {
            hideStarters(orgId);
            setStarterHidden(true);
          }}
        />
      ) : null}
      {templates.isError && items.length === 0 ? (
        <div role="alert" className="flex flex-wrap items-center gap-3">
          <p className="text-[14px] text-[color:var(--danger-text)]">
            We could not load templates.
          </p>
          <button type="button" className={textPill} onClick={() => void templates.refetch()}>
            Try again
          </button>
        </div>
      ) : templates.isPending ? (
        <p className="text-[13px] text-[color:var(--muted)]">Loading templates…</p>
      ) : items.length === 0 ? (
        <p className="text-[13px] text-[color:var(--muted)]">No WhatsApp templates yet.</p>
      ) : (
        <ul className="flex flex-col gap-2" aria-label="WhatsApp templates">
          {items.map((template) => (
            <TemplateItem
              key={template.id}
              template={template}
              manager={manager}
              onEdit={() => {
                setNotice(null);
                setBuilder({ template });
              }}
            />
          ))}
        </ul>
      )}
      <DialogShell
        open={builder !== null}
        onOpenChange={(open) => {
          if (!open) setBuilder(null);
        }}
        title={builder?.template ? `Change ${builder.template.name}` : 'New WhatsApp template'}
        description={
          live
            ? "Write it, check the preview, then send it to Meta. We check Meta's rules as you type."
            : 'Your WhatsApp is in the sandbox: templates are saved at once, without Meta.'
        }
        initialFocusId="tb-name"
      >
        {builder ? (
          <TemplateBuilder
            template={builder.template}
            live={live}
            onCancel={() => setBuilder(null)}
            onDone={(message) => {
              setBuilder(null);
              setNotice(message);
            }}
          />
        ) : null}
      </DialogShell>
    </SettingsSection>
  );
}

function CheckWithMeta() {
  const check = useSyncTemplates();
  const said = check.isError
    ? "We couldn't check with Meta. Try again in a minute."
    : check.data
      ? SYNC_RESULT[check.data.result]
      : null;
  return (
    <>
      <button
        type="button"
        disabled={check.isPending}
        aria-busy={check.isPending}
        onClick={() => check.mutate()}
        className={textPill}
      >
        Check with Meta
      </button>
      {said ? (
        <span role="status" className="text-[12.5px] text-[color:var(--muted)]">
          {said}
        </span>
      ) : null}
    </>
  );
}

function TemplateItem({
  template,
  manager,
  onEdit,
}: {
  template: MessageTemplate;
  manager: boolean;
  onEdit: () => void;
}) {
  const archive = useArchiveTemplate();
  const remove = useDeleteTemplateAtMeta();
  const [confirming, setConfirming] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const status = templateStatus(template);
  const reason =
    template.approvalStatus === 'rejected'
      ? rejectionReasonText(template.whatsappRejectionReason)
      : null;
  const quality = template.whatsappQuality ? QUALITY[template.whatsappQuality] : undefined;
  const category = template.whatsappCategory;
  return (
    <li className="flex flex-col gap-1 rounded-[16px] bg-[color:var(--cell)] px-3 py-[10px]">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-semibold text-[13.5px]">{template.name}</span>
        <StatusDot status={status.tone} label={status.label} className="text-[12px]" />
      </div>
      <p className="whitespace-pre-wrap break-words text-[12.5px] text-[color:var(--muted)] leading-[1.4]">
        {template.body}
      </p>
      {category ? (
        <p className="text-[12px] text-[color:var(--muted)]">
          {category === 'marketing'
            ? "Marketing. WhatsApp doesn't deliver marketing templates to US numbers."
            : `${category.charAt(0).toUpperCase()}${category.slice(1)}`}
        </p>
      ) : null}
      {reason ? (
        <p className="text-[12px] text-[color:var(--danger-text)]">{`Meta's reason: ${reason}`}</p>
      ) : null}
      {quality ? <p className="text-[12px] text-[color:var(--danger-text)]">{quality}</p> : null}
      {manager ? (
        <div className="mt-1 flex flex-wrap items-center gap-2">
          {template.canEdit ? (
            <button
              type="button"
              aria-label={`Change ${template.name}`}
              className={`${textPill} h-[30px] text-[12px]`}
              onClick={onEdit}
            >
              Change
            </button>
          ) : null}
          {template.onWhatsApp ? (
            <button
              type="button"
              aria-label={`Delete ${template.name} from WhatsApp`}
              className={`${textPill} h-[30px] text-[12px]`}
              onClick={() => setConfirming(true)}
            >
              Delete from WhatsApp
            </button>
          ) : (
            <button
              type="button"
              aria-label={`Archive ${template.name}`}
              disabled={archive.isPending}
              aria-busy={archive.isPending}
              className={`${textPill} h-[30px] text-[12px]`}
              onClick={() => {
                setFailed(null);
                archive.mutate(template.id, {
                  onError: () => setFailed('We could not archive this template. Try again.'),
                });
              }}
            >
              Archive
            </button>
          )}
        </div>
      ) : null}
      {confirming ? (
        <fieldset
          aria-label={`Delete ${template.name} from WhatsApp`}
          className="m-0 mt-1 flex flex-col gap-2 rounded-[14px] border border-[color:var(--panelBorder)] p-3"
        >
          <p className="text-[13px] leading-snug">
            {`This deletes ${template.name} from your WhatsApp account. Meta keeps its name for 30 days, so a new template can't use it until then.`}
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setConfirming(false)}>
              Keep it
            </Button>
            <Button
              variant="primary"
              disabled={remove.isPending}
              aria-busy={remove.isPending}
              onClick={() => {
                setFailed(null);
                remove.mutate(template.id, {
                  onSuccess: () => setConfirming(false),
                  onError: (error) => setFailed(error.message),
                });
              }}
            >
              Delete it
            </Button>
          </div>
        </fieldset>
      ) : null}
      {failed ? (
        <p role="alert" className="text-[12.5px] text-[color:var(--danger-text)]">
          {failed}
        </p>
      ) : null}
    </li>
  );
}
