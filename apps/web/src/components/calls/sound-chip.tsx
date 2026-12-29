import { Volume2 } from 'lucide-react';
import { useSoundsBlocked } from '../../lib/call-sounds';
import { focusRing } from '../../lib/ui-classes';
import { useVoiceStatus } from '../../lib/voice-connection';

/**
 * A small chip, shown only while the browser may still be blocking sound (nobody has clicked or
 * pressed a key on this page yet): one click lets the incoming ring and the ringback play. Any
 * click or key press anywhere on the page also clears it. Only shown on a real phone line.
 */
export function SoundChip() {
  const provider = useVoiceStatus().data?.provider;
  const { blocked, unlock } = useSoundsBlocked();
  if (!blocked || (provider !== 'telnyx' && provider !== 'plivo')) return null;
  return (
    <button
      type="button"
      onClick={unlock}
      className={`fixed bottom-24 left-1/2 z-30 inline-flex h-9 -translate-x-1/2 cursor-pointer items-center gap-2 rounded-full border border-[color:var(--pillBorder)] bg-[color:var(--pill)] px-4 font-medium text-[13px] text-[color:var(--text)] leading-none [box-shadow:var(--pillShadow)] lg:bottom-6 ${focusRing}`}
    >
      <Volume2 size={15} strokeWidth={1.75} aria-hidden="true" />
      Turn on call sounds
    </button>
  );
}
