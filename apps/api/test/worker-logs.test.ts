import { describe, it } from 'vitest';
import webWranglerText from '../../web/wrangler.jsonc?raw';
import apiWranglerText from '../wrangler.jsonc?raw';
import { expectNoUrlCredentialLogs, parseWranglerConfig } from './wrangler-config';

/*
 * `pnpm knoqra deploy` builds a self-hosted deployment's config from these files' top level, so
 * a self-hosted Worker gets the same log settings.
 */
describe('Workers Logs settings', () => {
  it('the API Worker keeps no per-request URL record', () => {
    expectNoUrlCredentialLogs(parseWranglerConfig(apiWranglerText));
  });

  it('the Desk Worker keeps no per-request URL record', () => {
    expectNoUrlCredentialLogs(parseWranglerConfig(webWranglerText));
  });
});
