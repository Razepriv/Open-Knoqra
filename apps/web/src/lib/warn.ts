/**
 * Logs a warning to the browser console for a failure the page shows or handles in its own way
 * (a dead phone line, a notification that could not be shown), so it is never silent when someone
 * looks at the console. Pass only status codes, error codes and names: never a token, a number or
 * a person's details.
 */
export function warn(message: string, details?: Record<string, unknown>): void {
  // biome-ignore lint/suspicious/noConsole: the one place the Desk writes a warning to the console
  console.warn(message, details ?? {});
}
