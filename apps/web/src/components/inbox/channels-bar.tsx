import { Skeleton } from '@knoqra/ui';
import { Link } from '@tanstack/react-router';
import { MessageCircle, MessageSquare } from 'lucide-react';
import { Fragment, useState } from 'react';
import { deskSlot } from '../../extensions';
import { useMe } from '../../lib/api';
import { type ChannelStatus, useChannels, useSenders, useTemplates } from '../../lib/inbox';
import { CHANNEL_LABEL } from '../../lib/inbox-format';
import { GET_NUMBER_ANCHOR, type PhoneLine, usePhoneLine } from '../../lib/setup';
import { SMS_RECEIVE_ONLY, smsReceiveOnly } from '../../lib/sms-status';
import { missingStarters, startersHidden } from '../../lib/starters';
import { focusRing } from '../../lib/ui-classes';
import { isOwnerOrAdmin } from '../../lib/wallet-form';
import { SmsEnableDialog } from './sms-enable-dialog';
import { WhatsAppEnableDialog } from './whatsapp-enable-dialog';

const STATE_LABEL: Record<ChannelStatus['state'], string> = {
  not_enabled: 'Not enabled',
  pending: 'Pending',
  live: 'Live',
  rejected: 'Needs attention',
};

/** SMS says one thing: other countries send, and where US registration stands (sms-status.ts). */
const SMS_STATE_LABEL: Record<ChannelStatus['state'], string> = {
  not_enabled: 'Other countries send · US registration not started',
  pending: 'Other countries send · US registration pending',
  live: 'Sending · US registration approved',
  rejected: 'Other countries send · US registration rejected',
};

const STATE_DOT: Record<ChannelStatus['state'], string> = {
  not_enabled: 'var(--dot-none)',
  pending: 'var(--dot-warn)',
  live: 'var(--dot-ok)',
  rejected: 'var(--dot-bad)',
};

/** The button text: Enable while there is something to do, otherwise the status. */
export function channelAction(channel: ChannelStatus): string | null {
  if (!channel.enable.available) return null;
  if (channel.state === 'rejected') return 'Fix';
  if (channel.state === 'pending') return 'Details';
  return 'Enable';
}

/**
 * Whether the channel waits on a number the workspace does not have yet: the edition provides
 * numbers, and an owner or admin cannot enable it for want of a connection. Its next step is then
 * getting a number, never connecting a provider.
 */
export function needsNumber(channel: ChannelStatus, line: PhoneLine): boolean {
  return (
    line === 'get_number' &&
    channel.state === 'not_enabled' &&
    channel.enable.reason === 'no_connection'
  );
}

/**
 * Whether WhatsApp starts without a number here: the edition has a WhatsApp signup of its own
 * (DeskExtension `WhatsAppSignup`), which gives a workspace with no number its connection when it
 * makes the link. An owner or admin then opens the Enable dialog instead of getting a number first.
 * SMS still needs a number.
 */
export function signupWithoutNumber(
  channel: ChannelStatus,
  line: PhoneLine,
  editionSignup: boolean,
): boolean {
  return editionSignup && channel.channel === 'whatsapp' && needsNumber(channel, line);
}

/** What a member sees under a WhatsApp row only an owner or admin can enable. */
export const MEMBER_WHATSAPP_NOTE = 'Ask an owner or admin to enable WhatsApp.';

/** The line under a channel row for someone who cannot enable it, or null. */
export function memberNote(channel: ChannelStatus): string | null {
  return channel.channel === 'whatsapp' &&
    channel.state === 'not_enabled' &&
    channel.enable.reason === 'not_manager'
    ? MEMBER_WHATSAPP_NOTE
    : null;
}

/**
 * SMS and WhatsApp at the top of the Inbox: Not enabled, Pending or Live, with Enable for owners
 * and admins. Each opens its dialog (US texting registration, or connecting a WhatsApp number).
 */
export function ChannelsBar() {
  const channels = useChannels();
  const senders = useSenders();
  const { line } = usePhoneLine();
  const [open, setOpen] = useState<'sms' | 'whatsapp' | null>(null);
  const editionSignup = deskSlot('WhatsAppSignup') !== null;
  if (channels.isPending) return <Skeleton width="100%" height={36} label="Loading channels" />;
  if (!channels.data) return null;
  const { sms, whatsapp } = channels.data;
  // Every text is held whoever it is to: the bar says so, not "other countries send".
  const receiveOnly = smsReceiveOnly(senders.data?.items);
  return (
    <section aria-label="Channels" className="flex flex-col gap-1.5 px-2">
      {[sms, whatsapp].map((channel) => {
        const Icon = channel.channel === 'whatsapp' ? MessageCircle : MessageSquare;
        const signupFirst = signupWithoutNumber(channel, line, editionSignup);
        const getNumber = !signupFirst && needsNumber(channel, line);
        const action = getNumber ? 'Get a number' : signupFirst ? 'Enable' : channelAction(channel);
        const note = memberNote(channel);
        const clickable =
          action !== null || channel.state === 'pending' || channel.state === 'rejected';
        const body = (
          <>
            <Icon size={14} strokeWidth={1.75} aria-hidden="true" />
            <span className="font-medium">{CHANNEL_LABEL[channel.channel]}</span>
            <span
              aria-hidden="true"
              className="size-[7px] rounded-full"
              style={{ background: STATE_DOT[channel.state] }}
            />
            <span className="text-[color:var(--muted)]">
              {channel.channel === 'sms' && !getNumber
                ? receiveOnly
                  ? SMS_RECEIVE_ONLY.label
                  : SMS_STATE_LABEL[channel.state]
                : STATE_LABEL[channel.state]}
              {channel.state === 'live' && channel.displayName ? ` · ${channel.displayName}` : ''}
              {channel.sandbox ? ' · sandbox' : ''}
            </span>
            <span className="flex-1" />
            {action ? (
              <span className="font-medium underline-offset-2 group-hover:underline">{action}</span>
            ) : null}
          </>
        );
        const rowClass = `group flex h-8 cursor-pointer items-center gap-2 rounded-[12px] px-2 text-left text-[12.5px] hover:bg-[color:var(--cell)] ${focusRing}`;
        if (getNumber) {
          return (
            <Link
              key={channel.channel}
              to="/numbers"
              hash={GET_NUMBER_ANCHOR}
              aria-label={`${CHANNEL_LABEL[channel.channel]}: not enabled. Get a KNOQRA number first`}
              className={rowClass}
            >
              {body}
            </Link>
          );
        }
        return clickable ? (
          <button
            key={channel.channel}
            type="button"
            title={channel.detail}
            onClick={() => setOpen(channel.channel)}
            className={rowClass}
          >
            {body}
          </button>
        ) : (
          <Fragment key={channel.channel}>
            <div title={channel.detail} className="flex h-8 items-center gap-2 px-2 text-[12.5px]">
              {body}
            </div>
            {note ? (
              <p className="-mt-1 px-2 text-[12px] text-[color:var(--muted)] leading-snug">
                {note}
              </p>
            ) : null}
          </Fragment>
        );
      })}
      <StartersNudge whatsapp={whatsapp} />
      {open === 'sms' ? (
        <SmsEnableDialog open onOpenChange={(next) => setOpen(next ? 'sms' : null)} channel={sms} />
      ) : null}
      {open === 'whatsapp' ? (
        <WhatsAppEnableDialog
          open
          onOpenChange={(next) => setOpen(next ? 'whatsapp' : null)}
          channel={whatsapp}
        />
      ) : null}
    </section>
  );
}

/**
 * Once WhatsApp is connected, owners and admins are pointed to the starter templates in Settings
 * until the workspace has them all or they said "Not now" there.
 */
function StartersNudge({ whatsapp }: { whatsapp: ChannelStatus }) {
  const me = useMe();
  const manager = isOwnerOrAdmin(me.data?.organization.role);
  const connected = whatsapp.address !== null;
  const templates = useTemplates('whatsapp', { enabled: manager && connected });
  const orgId = me.data?.organization.id;
  if (!manager || !connected || !templates.data || !orgId || startersHidden(orgId)) return null;
  if (missingStarters(templates.data.items).length === 0) return null;
  return (
    <Link
      to="/settings"
      hash="whatsapp-templates"
      className={`flex h-8 items-center rounded-[12px] px-2 text-[12.5px] underline-offset-2 hover:underline ${focusRing}`}
    >
      Add starter WhatsApp templates
    </Link>
  );
}
