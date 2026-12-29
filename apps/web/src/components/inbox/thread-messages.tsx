import { Button, Reveal } from '@knoqra/ui';
import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useFoundMessage } from '../../lib/found-message';
import { type ThreadItem, useThreadItems } from '../../lib/inbox';
import { threadDayGroups } from '../../lib/inbox-format';
import { ThreadMessagesSkeleton } from './inbox-skeletons';
import { ThreadItemView } from './thread-item';

/** How close to the bottom (px) still counts as "reading the latest", so new messages follow. */
const STICK_DISTANCE = 120;

/**
 * How many earlier pages a search hit loads by itself to reach its message (50 messages a page).
 * Further back than that, the reader uses Load earlier.
 */
export const FOUND_AUTO_PAGES = 5;

interface Entry {
  key: string;
  occurredAt: string;
  item: ThreadItem;
}

function toEntry(item: ThreadItem): Entry {
  return item.kind === 'message'
    ? { key: item.message.id, occurredAt: item.message.occurredAt, item }
    : { key: item.note.id, occurredAt: item.note.occurredAt, item };
}

export interface ThreadMessagesProps {
  conversationId: string;
  now: Date;
}

/** The thread, oldest at the top, grouped by day, with older pages loaded on request. */
export function ThreadMessages({ conversationId, now }: ThreadMessagesProps) {
  const query = useThreadItems(conversationId);
  // Pages arrive newest first; the thread reads oldest first.
  const entries = useMemo(
    () => (query.data?.pages.flatMap((page) => page.items) ?? []).map(toEntry).reverse(),
    [query.data],
  );
  const groups = useMemo(() => threadDayGroups(entries, now), [entries, now]);
  const scroller = useStickToLatest(entries);
  // A search of message text opened the thread at a message: ring it and bring it into view once
  // it is loaded (after the newest was scrolled to, so it wins). One older than the loaded pages
  // loads earlier pages by itself (up to FOUND_AUTO_PAGES). The notice that says it is further back
  // comes into view when the thread opens and after each page loaded that way, never otherwise: a
  // newer message (one sent or received) or a page the reader asked for keeps the reader's place.
  const found = useFoundMessage(conversationId);
  const foundId = found?.messageId ?? null;
  const foundNonce = found?.nonce ?? null;
  const foundLoaded = foundId !== null && entries.some((entry) => entry.key === foundId);
  const shownFound = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (!foundLoaded || shownFound.current === foundNonce) return;
    shownFound.current = foundNonce;
    scroller.current?.querySelector('[data-found="true"]')?.scrollIntoView?.({ block: 'center' });
  }, [foundLoaded, foundNonce, scroller]);
  const reaching = found !== null && !foundLoaded && entries.length > 0;
  const oldestKey = entries[0]?.key;
  const latestKey = entries.at(-1)?.key;
  /** An earlier page this view asked for by itself is on its way. */
  const autoInFlight = useRef(false);
  const notice = useRef<{
    nonce: number | null;
    oldest?: string;
    latest?: string;
    /** Still bringing the notice into view: no newer message has arrived since the thread opened. */
    following: boolean;
  }>({ nonce: null, following: false });
  useLayoutEffect(() => {
    if (!reaching) return;
    const seen = notice.current;
    let show = false;
    if (seen.nonce !== foundNonce) {
      notice.current = { nonce: foundNonce, oldest: oldestKey, latest: latestKey, following: true };
      show = true;
    } else {
      if (latestKey !== seen.latest) seen.following = false;
      if (oldestKey !== seen.oldest) {
        show = seen.following && autoInFlight.current;
        autoInFlight.current = false;
      }
      seen.oldest = oldestKey;
      seen.latest = latestKey;
    }
    if (!show) return;
    scroller.current
      ?.querySelector('[data-testid="found-message-further-back"]')
      ?.scrollIntoView?.({ block: 'start' });
  }, [reaching, foundNonce, oldestKey, latestKey, scroller]);
  const autoPages = useRef<{ nonce: number | null; count: number }>({ nonce: null, count: 0 });
  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = query;
  // Again after each page (a fast answer may never show as fetching).
  const pageCount = query.data?.pages.length ?? 0;
  // biome-ignore lint/correctness/useExhaustiveDependencies: pageCount runs it again per page.
  useEffect(() => {
    if (isFetchNextPageError) autoInFlight.current = false;
    if (!reaching || !hasNextPage || isFetchingNextPage || isFetchNextPageError) return;
    if (autoPages.current.nonce !== foundNonce) autoPages.current = { nonce: foundNonce, count: 0 };
    if (autoPages.current.count >= FOUND_AUTO_PAGES) return;
    autoPages.current.count += 1;
    autoInFlight.current = true;
    void fetchNextPage();
  }, [
    reaching,
    foundNonce,
    pageCount,
    hasNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
    fetchNextPage,
  ]);

  return (
    <div
      ref={scroller}
      className="flex min-h-0 flex-1 flex-col gap-[10px] overflow-auto px-[18px] py-4"
    >
      <Reveal loading={query.isPending}>
        {query.isPending ? (
          <ThreadMessagesSkeleton />
        ) : query.isError && entries.length === 0 ? (
          <div role="alert" className="flex flex-col items-start gap-3">
            <p className="font-medium text-[15px]">We could not load the messages.</p>
            <Button variant="primary" onClick={() => void query.refetch()}>
              Try again
            </Button>
          </div>
        ) : entries.length === 0 ? (
          <p className="m-auto text-[14px] text-[color:var(--muted)]">No messages yet.</p>
        ) : (
          <div className="flex flex-col gap-[10px]">
            {query.hasNextPage ? (
              <Button
                variant="ghost"
                className="h-8 self-center px-3 text-[12.5px]"
                onClick={query.isFetchingNextPage ? undefined : () => void query.fetchNextPage()}
                aria-busy={query.isFetchingNextPage}
              >
                Load earlier
              </Button>
            ) : null}
            {query.isFetchNextPageError ? (
              <p role="alert" className="text-center text-[13px] text-[color:var(--danger-text)]">
                We could not load earlier messages. Try again.
              </p>
            ) : null}
            {found && !foundLoaded ? (
              <div
                data-testid="found-message-further-back"
                className="flex flex-col gap-1 self-center rounded-[16px] bg-[color:var(--cell)] px-4 py-3 text-[13px]"
              >
                <p className="font-medium">The message you found is further back.</p>
                <p className="break-words text-[color:var(--muted)]">{found.snippet}</p>
                {query.isFetchingNextPage ? (
                  <p className="text-[color:var(--muted)]">Loading earlier messages…</p>
                ) : query.hasNextPage ? (
                  <p className="text-[color:var(--muted)]">Use Load earlier to reach it.</p>
                ) : null}
              </div>
            ) : null}
            {groups.map((group) => (
              <section
                key={`${group.label}-${group.events[0]?.key}`}
                aria-label={group.label}
                className="flex flex-col gap-[10px]"
              >
                <h3 className="flex h-[26px] items-center self-center rounded-full bg-[color:var(--cell)] px-3 font-[family-name:var(--font-mono)] font-medium text-[11px] text-[color:var(--muted)] leading-none">
                  {group.label}
                </h3>
                <ol className="flex flex-col gap-[10px]">
                  {group.events.map((entry) => (
                    <ThreadItemView
                      key={entry.key}
                      item={entry.item}
                      found={entry.key === foundId}
                    />
                  ))}
                </ol>
              </section>
            ))}
          </div>
        )}
      </Reveal>
    </div>
  );
}

/**
 * Keeps the newest message in view: on first load, and when one arrives while the reader is near
 * the bottom. When earlier messages load above, the reader's place is kept instead.
 */
function useStickToLatest(entries: readonly Entry[]) {
  const ref = useRef<HTMLDivElement>(null);
  const latest = entries.at(-1)?.key;
  const oldest = entries[0]?.key;
  const previous = useRef<{ latest?: string; oldest?: string; height: number; top: number }>({
    height: 0,
    top: 0,
  });

  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const before = previous.current;
    const nearBottom = before.height - before.top - node.clientHeight < STICK_DISTANCE;
    if (latest !== before.latest && (before.latest === undefined || nearBottom)) {
      node.scrollTop = node.scrollHeight;
    } else if (oldest !== before.oldest && latest === before.latest) {
      // Earlier messages were added above: keep the same message under the reader's eye.
      node.scrollTop = before.top + (node.scrollHeight - before.height);
    }
    previous.current = { latest, oldest, height: node.scrollHeight, top: node.scrollTop };
  }, [latest, oldest]);

  // Track the reader's position between renders, so the next update knows where they were.
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const onScroll = () => {
      previous.current = { ...previous.current, height: node.scrollHeight, top: node.scrollTop };
    };
    node.addEventListener('scroll', onScroll, { passive: true });
    return () => node.removeEventListener('scroll', onScroll);
  }, []);

  return ref;
}
