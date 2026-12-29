import { Panel, Reveal, Skeleton } from '@knoqra/ui';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { ArrowLeft } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { FormAlert } from '../../components/form-alert';
import { InboxPageSkeleton } from '../../components/inbox/inbox-skeletons';
import { TemplatesDialog } from '../../components/inbox/templates-dialog';
import { ThreadList } from '../../components/inbox/thread-list';
import { ThreadView } from '../../components/inbox/thread-view';
import { type InboxFilter, useOpenConversation } from '../../lib/inbox';
import { focusRing } from '../../lib/ui-classes';
import { RAIL_COLUMN_QUERY, useMediaQuery } from '../../lib/use-media-query';

interface InboxSearch {
  thread?: string;
  filter?: InboxFilter;
  contact?: string;
  channel?: 'sms' | 'whatsapp';
}

const FILTERS: readonly InboxFilter[] = ['all', 'unread', 'sms', 'whatsapp'];

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : undefined;

export function validateInboxSearch(search: Record<string, unknown>): InboxSearch {
  const thread = text(search.thread);
  const contact = text(search.contact);
  const filter = FILTERS.find((value) => value === search.filter);
  const channel =
    search.channel === 'sms' || search.channel === 'whatsapp' ? search.channel : undefined;
  return {
    ...(thread ? { thread } : {}),
    ...(filter && filter !== 'all' ? { filter } : {}),
    ...(contact ? { contact } : {}),
    ...(channel ? { channel } : {}),
  };
}

export const Route = createFileRoute('/_app/inbox')({
  staticData: { title: 'Inbox' },
  validateSearch: validateInboxSearch,
  component: InboxPage,
  pendingComponent: InboxPending,
});

function InboxPending() {
  return <InboxPageSkeleton thread={Route.useSearch().thread !== undefined} />;
}

/**
 * Below 1024px the list and the thread take turns, so the focus moves with them: to the way back
 * when a thread opens, to its row when it closes (the button or the browser's Back). Not on load.
 */
function useNarrowFocus(thread: string | undefined) {
  const list = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const shown = useRef(thread);
  const wide = useMediaQuery(RAIL_COLUMN_QUERY);
  useEffect(() => {
    const before = shown.current;
    shown.current = thread;
    if (wide || before === thread) return;
    if (thread) {
      back.current?.focus();
      return;
    }
    const rows = list.current?.querySelectorAll<HTMLElement>('[data-conversation-id]') ?? [];
    const row = Array.from(rows).find((each) => each.dataset.conversationId === before);
    row?.focus();
    // The router scrolls a new address to the top just after this, so the row is brought back.
    const frame = requestAnimationFrame(() => row?.scrollIntoView?.({ block: 'center' }));
    return () => cancelAnimationFrame(frame);
  }, [thread, wide]);
  return { list, back };
}

/**
 * Opens `?contact=&channel=` once, then swaps the address for `?thread=`. On failure the link
 * params go (the filter stays) and the page says so; returns whether the last attempt failed.
 */
function useOpenFromLink(
  contact: string | undefined,
  channel: 'sms' | 'whatsapp' | undefined,
  thread: string | undefined,
): boolean {
  const navigate = useNavigate({ from: Route.fullPath });
  const open = useOpenConversation();
  const started = useRef<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!contact || !channel) return;
    const key = `${contact}:${channel}`;
    if (started.current === key) return;
    started.current = key;
    setFailed(false);
    open.mutate(
      { contactId: contact, channel },
      {
        onSuccess: (conversation) =>
          void navigate({
            search: (prev) => ({
              ...(prev.filter ? { filter: prev.filter } : {}),
              thread: conversation.id,
            }),
            replace: true,
          }),
        onError: () => {
          setFailed(true);
          void navigate({
            search: (prev) => (prev.filter ? { filter: prev.filter } : {}),
            replace: true,
          });
        },
      },
    );
  }, [contact, channel, open, navigate]);
  // Once another thread is open the failure is old news; going back should not show it again.
  useEffect(() => {
    if (thread) setFailed(false);
  }, [thread]);
  return failed;
}

function InboxPage() {
  const { thread, filter = 'all', contact, channel } = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const openFailed = useOpenFromLink(contact, channel, thread);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const { list, back } = useNarrowFocus(thread);
  const templatesReturn = useRef<() => HTMLElement | null>(() => null);
  const openTemplates = (returnFocus: () => HTMLElement | null) => {
    templatesReturn.current = returnFocus;
    setTemplatesOpen(true);
  };

  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-[330px_minmax(0,1fr)]">
      {/* Kept mounted behind an open thread: its search, pages and scroll are there on the way back. */}
      <div ref={list} className={thread ? 'contents max-lg:hidden' : 'contents'}>
        <ThreadList
          filter={filter}
          selectedId={thread}
          onOpenTemplates={openTemplates}
          onFilterChange={(next) =>
            void navigate({
              search: (prev) => ({
                ...(prev.thread ? { thread: prev.thread } : {}),
                ...(next === 'all' ? {} : { filter: next }),
              }),
              replace: true,
            })
          }
          onSelect={(id) =>
            void navigate({
              search: (prev) => ({ ...(prev.filter ? { filter: prev.filter } : {}), thread: id }),
            })
          }
        />
      </div>
      {thread ? (
        <div className="flex min-w-0 flex-col gap-2 lg:contents">
          <button
            ref={back}
            type="button"
            onClick={() =>
              void navigate({
                search: (prev) => (prev.filter ? { filter: prev.filter } : {}),
              })
            }
            className={`inline-flex min-h-9 cursor-pointer items-center gap-2 self-start rounded-full px-2 py-1 font-medium text-[13px] lg:hidden ${focusRing}`}
          >
            <ArrowLeft size={15} strokeWidth={1.75} aria-hidden="true" />
            All conversations
          </button>
          {/* Keyed so another thread starts with a fresh composer, tab and scroll position. */}
          <ThreadView key={thread} conversationId={thread} onManageTemplates={openTemplates} />
        </div>
      ) : (
        <Panel
          aria-label="Conversation"
          // On a narrow screen this is below the list: what a contact's link is doing goes above it.
          className={`flex min-h-[240px] flex-col items-center justify-center gap-4 p-8 text-[15px] text-[color:var(--muted)] ${
            openFailed || (contact && channel) ? 'max-lg:order-first max-lg:min-h-0' : ''
          }`}
        >
          {openFailed ? (
            <FormAlert message="Could not open this conversation. Try again from the contact." />
          ) : contact && channel ? (
            <Reveal loading>
              <Skeleton lines={2} widths={[50, 35]} label="Opening conversation" />
            </Reveal>
          ) : (
            'Pick a conversation.'
          )}
        </Panel>
      )}
      <TemplatesDialog
        open={templatesOpen}
        onOpenChange={setTemplatesOpen}
        // The opener can be gone by then (a new template replaces the empty state): fall back to main.
        returnFocus={() => templatesReturn.current() ?? document.getElementById('main')}
      />
    </div>
  );
}
