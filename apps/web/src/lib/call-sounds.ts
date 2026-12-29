import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

/**
 * The two call sounds, original tones made by `scripts/make-call-tones.mjs` and served from
 * `public/`: the ring of an incoming call, and the ringback a caller hears until the call is
 * answered (440 + 480 Hz, 2 s on and 4 s off). The Telnyx SDK plays them itself.
 */
export const RINGTONE_URL = '/ringtone.wav';
export const RINGBACK_URL = '/ringback.wav';

/**
 * Whether Telnyx also pushes a notification to the user's phone while this Desk is open and
 * connected. Off until the live pilot says otherwise: one constant, passed to the login.
 */
export const PUSH_WHEN_ACTIVE = false;

interface UserActivation {
  hasBeenActive: boolean;
}

/**
 * True while the browser may still refuse to play sound: nobody has clicked or pressed a key on
 * this page yet. Browsers that cannot say (no `userActivation`) report false, so no chip shows.
 */
export function soundsMayBeBlocked(): boolean {
  if (typeof navigator === 'undefined') return false;
  const activation = (navigator as { userActivation?: UserActivation }).userActivation;
  return activation ? !activation.hasBeenActive : false;
}

/** A silent clip (44 bytes of PCM), enough to satisfy a browser's autoplay rule from a click. */
const SILENT_WAV =
  'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAESsAABErAAABAAgAZGF0YQAAAAA=';

/** Plays a silent clip from a user gesture, which lets this page play call sounds later. */
export async function unlockSounds(): Promise<void> {
  if (typeof Audio === 'undefined') return;
  try {
    const clip = new Audio(SILENT_WAV);
    clip.volume = 0;
    await clip.play();
    clip.pause();
  } catch {
    // Still blocked, or no audio output: the next real click tries again.
  }
}

/** Set when a ring was refused by the browser even though the page has had a click. */
let ringBlocked = false;
const ringListeners = new Set<() => void>();

function setRingBlocked(value: boolean): void {
  if (ringBlocked === value) return;
  ringBlocked = value;
  for (const listener of ringListeners) listener();
}

/** A ring was refused by the browser's autoplay rule: the "Turn on call sounds" chip shows. */
export function reportRingBlocked(): void {
  setRingBlocked(true);
}

function subscribeRingBlocked(listener: () => void): () => void {
  ringListeners.add(listener);
  return () => {
    ringListeners.delete(listener);
  };
}

/**
 * The "Turn on call sounds" chip's state: `blocked` until the page has had a click or key, or while
 * a ring was refused. The first click or key press anywhere unlocks sound (a silent clip played
 * from that gesture), so the next ring is heard even if the chip itself was never pressed.
 */
export function useSoundsBlocked(): { blocked: boolean; unlock: () => void } {
  const [mayBlock, setMayBlock] = useState(soundsMayBeBlocked);
  const refused = useSyncExternalStore(
    subscribeRingBlocked,
    () => ringBlocked,
    () => false,
  );
  const blocked = mayBlock || refused;
  useEffect(() => {
    if (!blocked) return;
    // Any click or key press on the page counts as the gesture the browser wants.
    const done = () => {
      setMayBlock(false);
      setRingBlocked(false);
      void unlockSounds();
    };
    const events = ['pointerdown', 'keydown'] as const;
    for (const name of events) window.addEventListener(name, done, { capture: true, once: true });
    return () => {
      for (const name of events) window.removeEventListener(name, done, { capture: true });
    };
  }, [blocked]);
  const unlock = useCallback(() => {
    void unlockSounds().finally(() => {
      setMayBlock(false);
      setRingBlocked(false);
    });
  }, []);
  return { blocked, unlock };
}
