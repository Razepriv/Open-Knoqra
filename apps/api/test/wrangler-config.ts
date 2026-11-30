import { expect } from 'vitest';

/*
 * Reads a wrangler.jsonc as wrangler does for the settings the tests check. The config files use
 * whole-line // comments only.
 */

interface Observability {
  enabled?: boolean;
  redact_query_string?: boolean;
  logs?: { enabled?: boolean; invocation_logs?: boolean };
}

interface WranglerConfig {
  observability?: Observability;
  env?: Record<string, { observability?: Observability }>;
}

export function parseWranglerConfig(text: string): WranglerConfig {
  const json = text
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('//'))
    .join('\n');
  return JSON.parse(json) as WranglerConfig;
}

/**
 * The observability each deployment gets: the top level, and every env block. Wrangler treats the
 * key as inheritable: an env block without it takes the top level's whole object, one with it
 * replaces it (no merge).
 */
export function deployedObservability(
  config: WranglerConfig,
): [string, Observability | undefined][] {
  return [
    ['top level', config.observability],
    ...Object.entries(config.env ?? {}).map(
      ([name, block]): [string, Observability | undefined] => [
        `env.${name}`,
        block.observability ?? config.observability,
      ],
    ),
  ];
}

/**
 * Workers Logs stay on for the app's own log lines, which redact credentials, but the platform's
 * per-request record (invocation logs) is off, and query strings are dropped from request URLs:
 * password reset and signed media links carry live credentials in their URL.
 */
export function expectNoUrlCredentialLogs(config: WranglerConfig): void {
  for (const [where, observability] of deployedObservability(config)) {
    expect(observability?.enabled, where).toBe(true);
    expect(observability?.logs?.enabled, where).toBe(true);
    expect(observability?.logs?.invocation_logs, where).toBe(false);
    expect(observability?.redact_query_string, where).toBe(true);
  }
}
