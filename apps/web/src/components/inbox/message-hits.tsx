import { Button } from '@knoqra/ui';
import type { MessageSearchHit, useMessageSearch } from '../../lib/inbox';
import { CHANNEL_LABEL } from '../../lib/inbox-format';
import { focusRing } from '../../lib/ui-classes';
import { rowTime } from './thread-row';

/** Couldn't search message text (busy, too slow, offline): said once, plainly. */
export const MESSAGE_SEARCH_FAILED = 'We could not search older messages just now.';

/** The snippet split around the match the server marked, when it could mark one. */
export function snippetParts(hit: Pick<MessageSearchHit, 'snippet' | 'match'>): {
  before: string;
  match: string;
  after: string;
} {
  const { snippet, match } = hit;
  if (
    !match ||
    match.start < 0 ||
    match.length <= 0 ||
    match.start + match.length > snippet.length
  ) {
    return { before: snippet, match: '', after: '' };
  }
  return {
    before: snippet.slice(0, match.start),
    match: snippet.slice(match.start, match.start + match.length),
    after: snippet.slice(match.start + match.length),
  };
}

/**
 * Messages whose words match the search, under the conversations it found. Choosing one opens its
 * conversation at that message.
 */
export function MessageHits({
  search,
  now,
  onOpen,
  waiting = false,
}: {
  search: ReturnType<typeof useMessageSearch>;
  now: Date;
  onOpen: (hit: MessageSearchHit) => void;
  /** The words changed and the message search waits for a pause: earlier hits are not shown. */
  waiting?: boolean;
}) {
  if (waiting) {
    return <p className="px-2 py-1 text-[13px] text-[color:var(--muted)]">Searching messages…</p>;
  }
  const hits = search.data?.pages.flatMap((page) => page.items) ?? [];
  if (search.isError && hits.length === 0) {
    return (
      <div role="alert" className="flex flex-col items-start gap-2 px-2 py-1">
        <p className="text-[13px] text-[color:var(--muted)]">{MESSAGE_SEARCH_FAILED}</p>
        <Button
          variant="ghost"
          className="h-8 px-3 text-[12.5px]"
          onClick={() => void search.refetch()}
        >
          Try again
        </Button>
      </div>
    );
  }
  if (search.isFetching && hits.length === 0) {
    return <p className="px-2 py-1 text-[13px] text-[color:var(--muted)]">Searching messages…</p>;
  }
  if (hits.length === 0) return null;
  return (
    <section aria-label="Messages" className="flex flex-col gap-2 p-1">
      <h2 className="px-2 font-[family-name:var(--font-mono)] font-medium text-[11px] text-[color:var(--muted)] uppercase tracking-[.04em]">
        Messages
      </h2>
      <ul className="flex flex-col gap-2">
        {hits.map((hit) => {
          const parts = snippetParts(hit);
          const who = hit.direction === 'outbound' ? 'You' : hit.contact.displayName;
          return (
            <li key={hit.messageId}>
              <button
                type="button"
                onClick={() => onOpen(hit)}
                className={`flex w-full cursor-pointer flex-col gap-[6px] rounded-[20px] border border-[color:var(--pillBorder)] bg-[color:var(--pill)] p-3 text-left [box-shadow:var(--pillShadow)] ${focusRing}`}
              >
                <span className="flex w-full items-center gap-2 text-[13px]">
                  <span className="min-w-0 flex-1 truncate font-medium">
                    {hit.contact.displayName}
                  </span>
                  <span className="shrink-0 text-[12px] text-[color:var(--muted)]">
                    {CHANNEL_LABEL[hit.channel]} · {rowTime(hit.occurredAt, now)}
                  </span>
                </span>
                <span className="line-clamp-3 break-words text-[13.5px] leading-[1.45]">
                  <span className="text-[color:var(--muted)]">{`${who}: `}</span>
                  {parts.before}
                  {parts.match ? (
                    <mark className="rounded-[4px] bg-[color:var(--accent)] px-[2px] text-[color:var(--on-accent)]">
                      {parts.match}
                    </mark>
                  ) : null}
                  {parts.after}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {search.hasNextPage ? (
        <Button
          variant="ghost"
          className="h-8 self-center px-3 text-[12.5px]"
          onClick={search.isFetchingNextPage ? undefined : () => void search.fetchNextPage()}
          aria-busy={search.isFetchingNextPage}
        >
          More messages
        </Button>
      ) : null}
      {search.isFetchNextPageError ? (
        <p role="alert" className="text-center text-[13px] text-[color:var(--danger-text)]">
          We could not load more messages. Try again.
        </p>
      ) : null}
    </section>
  );
}
