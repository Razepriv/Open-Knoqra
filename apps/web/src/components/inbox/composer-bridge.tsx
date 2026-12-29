import { createContext, type ReactNode, useContext, useMemo, useState } from 'react';
import { patchDraft, useDraft } from '../../lib/drafts';
import type { Message } from '../../lib/inbox';

/** What the thread hands the composer: the message being replied to, and files dropped on it. */
interface Bridge {
  replyTo: Message | null;
  setReplyTo: (message: Message | null) => void;
  dropped: File | null;
  setDropped: (file: File | null) => void;
}

const BridgeContext = createContext<Bridge | null>(null);

export function ComposerBridge({
  conversationId,
  children,
}: {
  conversationId: string;
  children: ReactNode;
}) {
  // The quoted message is part of the reply's draft, so it is still quoted when the thread is
  // opened again.
  const replyTo = useDraft(conversationId, 'reply').replyTo ?? null;
  const [dropped, setDropped] = useState<File | null>(null);
  const value = useMemo(
    () => ({
      replyTo,
      setReplyTo: (message: Message | null) =>
        patchDraft(conversationId, 'reply', { replyTo: message ?? undefined }),
      dropped,
      setDropped,
    }),
    [conversationId, replyTo, dropped],
  );
  return <BridgeContext.Provider value={value}>{children}</BridgeContext.Provider>;
}

const NONE: Bridge = {
  replyTo: null,
  setReplyTo: () => undefined,
  dropped: null,
  setDropped: () => undefined,
};

/** The bridge, or a no-op one outside a thread (a composer rendered alone in a test). */
export function useComposerBridge(): Bridge {
  return useContext(BridgeContext) ?? NONE;
}
