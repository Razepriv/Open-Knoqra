// Voice signals other modules listen to. Kept import-free so a light module (membership, realtime)
// can use them without loading the connection, setup and extension code.

type DisconnectListener = () => void;
const disconnectListeners = new Set<DisconnectListener>();

/**
 * Runs `listener` each time this tab disconnects Telnyx (the call session drops its voice client).
 * Returns the unsubscribe function.
 */
export function onVoiceDisconnected(listener: DisconnectListener): () => void {
  disconnectListeners.add(listener);
  return () => {
    disconnectListeners.delete(listener);
  };
}

const lineHolds = new Set<symbol>();
const lineHoldListeners = new Set<() => void>();
const tellLineHolds = () => {
  for (const listener of [...lineHoldListeners]) listener();
};

/**
 * Keeps this tab's phone line down while an edition knows the API would refuse it and says so
 * itself (a paused workspace): the line disconnects, does not come back up, and shows no notice of
 * its own. Returns the function that lifts the hold; the line then comes up again by itself.
 */
export function holdVoiceLine(): () => void {
  const hold = Symbol('voice line hold');
  lineHolds.add(hold);
  notifyVoiceDisconnected();
  tellLineHolds();
  return () => {
    if (lineHolds.delete(hold)) tellLineHolds();
  };
}

/** Whether something holds the phone line down. */
export const isVoiceLineHeld = (): boolean => lineHolds.size > 0;

/** Runs `listener` each time a hold is taken or lifted. Returns the unsubscribe function. */
export function onVoiceLineHold(listener: () => void): () => void {
  lineHoldListeners.add(listener);
  return () => {
    lineHoldListeners.delete(listener);
  };
}

/** Tells every `onVoiceDisconnected` subscriber that this tab disconnected the provider. */
export function notifyVoiceDisconnected(): void {
  for (const listener of [...disconnectListeners]) listener();
}
