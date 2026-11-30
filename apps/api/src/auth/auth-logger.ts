import type { BetterAuthOptions } from 'better-auth';
import { type LogFields, logger, redactMessage } from '../lib/logger';

type AuthLogLevel = 'debug' | 'info' | 'warn' | 'error';

/** The `msg` of every line Better Auth writes. */
export const AUTH_LIBRARY_LOG = 'auth.better_auth_log';

/**
 * Writes one of Better Auth's own log lines through lib/logger.ts instead of its console logger.
 *
 * Better Auth passes raw errors to its logger, and a failed query's error carries the bound values
 * (emails, names, session tokens, password hashes) in its message and in its `params` property.
 * So the text goes through redactMessage, the first Error becomes the `error` field (serializeError
 * keeps its name, pg code and redacted message, never `params`), and every other argument is
 * dropped: some hold query values, such as the adapter's `where` clause. Better Auth sometimes
 * logs an Error as the message itself, which is handled the same way.
 */
export function writeAuthLog(level: AuthLogLevel, message: unknown, ...args: unknown[]): void {
  const fields: LogFields = {};
  if (typeof message === 'string') fields.message = redactMessage(message);
  const error = [message, ...args].find((value): value is Error => value instanceof Error);
  if (error) fields.error = error;
  logger[level](AUTH_LIBRARY_LOG, fields);
}

/**
 * Better Auth's `logger` option. The level stays at Better Auth's default, `warn`: its info lines
 * are not published at all, and one of them puts the email of a repeated sign-up in its text.
 */
export const AUTH_LOGGER: NonNullable<BetterAuthOptions['logger']> = { log: writeAuthLog };
