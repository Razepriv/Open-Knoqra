/**
 * The Desk's prompt to confirm the email address can be dismissed for the rest of the browser
 * session. sessionStorage holds the id of the user who dismissed it; storage that is blocked (a
 * private window, say) just means the prompt comes back on the next page load.
 */
const DISMISSED_KEY = 'knoqra.confirm-email-dismissed';

export function confirmPromptDismissed(userId: string): boolean {
  try {
    return window.sessionStorage.getItem(DISMISSED_KEY) === userId;
  } catch {
    return false;
  }
}

export function dismissConfirmPrompt(userId: string): void {
  try {
    window.sessionStorage.setItem(DISMISSED_KEY, userId);
  } catch {
    // Storage blocked: the prompt stays away until the page is loaded again.
  }
}

/**
 * Brings the prompt back in this tab: an expired confirmation link sends the person to it for a
 * new one.
 */
export function showConfirmPromptAgain(): void {
  try {
    window.sessionStorage.removeItem(DISMISSED_KEY);
  } catch {
    // Storage blocked: nothing was remembered.
  }
}
