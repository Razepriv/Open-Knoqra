/**
 * True for the error a lazy import throws when its code cannot be fetched: offline, or a deploy
 * replaced the file. Chrome, Firefox and Safari word it differently. A missing file comes back as
 * the Desk's own page (the host's fallback), and Safari, like every browser on iOS, names that
 * case on its own: "'text/html' is not a valid JavaScript MIME type."
 */
export function isLoadError(error: unknown): boolean {
  return /failed to fetch dynamically imported module|error loading dynamically imported module|importing a module script failed|is not a valid javascript mime type/i.test(
    messageOf(error),
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Marks, per build and failure, that this tab already reloaded once for it. */
const RELOADED_FOR = 'knoqra.reloaded-for:';

/**
 * The mark for one failure in the build this page runs. The entry script's address names the
 * build, as in index.html's own guard, and Chrome and Firefox name the failed file in the message.
 * Safari's wordings name no file, so there one mark covers every page of a build. Either way each
 * deploy gets its one automatic reload.
 */
function reloadKey(error: unknown): string {
  const entry =
    typeof document === 'undefined'
      ? null
      : document.querySelector<HTMLScriptElement>('script[type="module"][src]');
  return `${RELOADED_FOR}${entry?.src ?? ''} ${messageOf(error)}`;
}

/**
 * Whether a page whose code failed to load may reload by itself: once per failure in each build.
 * If the same file still fails after that reload, the page offers a Reload button instead of
 * reloading in a loop. Without storage (blocked site data) the answer is no, so nothing can loop.
 */
export function mayReloadFor(error: unknown): boolean {
  try {
    return sessionStorage.getItem(reloadKey(error)) === null;
  } catch {
    return false;
  }
}

/**
 * Records the reload that `mayReloadFor` allowed, just before the page reloads, and says whether
 * the mark is stored. Without it the reload could loop (storage that still reads but takes no
 * more writes, say), so the page then offers the Reload button instead.
 */
export function markReloadFor(error: unknown): boolean {
  const key = reloadKey(error);
  try {
    sessionStorage.setItem(key, '1');
    return sessionStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

/** Reloads the page: a function of its own so tests can stand in for it. */
export function reloadPage(): void {
  window.location.reload();
}
