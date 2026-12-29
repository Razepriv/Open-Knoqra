import { Button } from '@knoqra/ui';
import { useState } from 'react';
import { CHANNEL_ORDER, type Channel, channelLabel } from '../../lib/contact360';
import { useSetPermission } from '../../lib/contact360-queries';
import { haptic } from '../../lib/haptics';
import { CheckboxField } from '../checkbox-field';
import { DialogCancel, DialogShell } from '../dialog-shell';
import { TextareaField } from '../textarea-field';

export interface RecordConsentDialogProps {
  contactId: string;
  contactName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Channels ticked when the dialog opens (recording, from a live call). */
  initial?: readonly Channel[];
  /** Told what was saved, once the server confirms every channel. */
  onSaved?: (message: string) => void;
}

/**
 * Record consent in one step: a checkbox per channel and one evidence note. Each ticked channel is
 * granted through the same call the channel menu uses, once each. Channels that fail stay ticked,
 * so Try again saves only what is left; the server still decides what each grant means.
 */
export function RecordConsentDialog({
  contactId,
  contactName,
  open,
  onOpenChange,
  initial = [],
  onSaved,
}: RecordConsentDialogProps) {
  return (
    <DialogShell
      open={open}
      onOpenChange={onOpenChange}
      title={`Record consent: ${contactName}`}
      size="sm"
      description="Tick every channel they agreed to. One note covers them all and is recorded in their history."
    >
      {open ? (
        <RecordConsentForm
          contactId={contactId}
          contactName={contactName}
          initial={initial}
          onClose={() => onOpenChange(false)}
          onSaved={onSaved}
        />
      ) : null}
    </DialogShell>
  );
}

function RecordConsentForm({
  contactId,
  contactName,
  initial,
  onClose,
  onSaved,
}: {
  contactId: string;
  contactName: string;
  initial: readonly Channel[];
  onClose: () => void;
  onSaved: ((message: string) => void) | undefined;
}) {
  const set = useSetPermission(contactId);
  const [ticked, setTicked] = useState<ReadonlySet<Channel>>(new Set(initial));
  const [evidence, setEvidence] = useState('');
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<readonly Channel[]>([]);

  async function save() {
    const note = evidence.trim() || undefined;
    const channels = CHANNEL_ORDER.filter((channel) => ticked.has(channel));
    if (channels.length === 0) return;
    setSaving(true);
    setFailed([]);
    const left: Channel[] = [];
    for (const channel of channels) {
      try {
        await set.mutateAsync({
          channel,
          status: 'granted',
          ...(note ? { evidence: note } : {}),
        });
      } catch {
        left.push(channel);
      }
    }
    setSaving(false);
    if (left.length > 0) {
      haptic('error');
      setTicked(new Set(left));
      setFailed(left);
      return;
    }
    haptic('success');
    onSaved?.(`Consent recorded for ${contactName}: ${channels.map(channelLabel).join(', ')}.`);
    onClose();
  }

  return (
    <>
      <fieldset className="m-0 flex min-w-0 flex-col gap-3 border-0 p-0">
        <legend className="mb-3 p-0 font-medium text-[13px]">They agreed to</legend>
        {CHANNEL_ORDER.map((channel) => (
          <CheckboxField
            key={channel}
            id={`record-consent-${channel}`}
            label={channelLabel(channel)}
            checked={ticked.has(channel)}
            disabled={saving}
            onChange={(event) =>
              setTicked((current) => {
                const next = new Set(current);
                if (event.target.checked) next.add(channel);
                else next.delete(channel);
                return next;
              })
            }
          />
        ))}
      </fieldset>
      <div className="mt-4">
        <TextareaField
          id="record-consent-evidence"
          label="Evidence (optional)"
          hint="Where this came from, for your records. Up to 500 characters."
          maxLength={500}
          value={evidence}
          onChange={(event) => setEvidence(event.target.value)}
        />
      </div>
      {failed.length > 0 ? (
        <p role="alert" className="mt-3 text-[13px] text-[color:var(--danger-text)]">
          {`We could not save ${failed.map(channelLabel).join(', ')}. The rest was recorded. Try again.`}
        </p>
      ) : null}
      <div className="mt-5 flex justify-end gap-2">
        <DialogCancel />
        <Button
          variant="primary"
          disabled={saving || ticked.size === 0}
          aria-busy={saving}
          onClick={() => void save()}
        >
          {saving ? 'Saving…' : 'Record consent'}
        </Button>
      </div>
    </>
  );
}
