import type { Env } from '../env';
import type { RingLeg } from '../extensions';

/**
 * The first edition's reading of a stored Telnyx event as a leg it placed to ring a login for an
 * inbound call (ApiExtension.ringLeg), or null. The core places no such legs.
 */
export function ringLegOf(
  env: Pick<Env, 'EXTENSIONS'>,
  provider: string,
  body: unknown,
  opts: { fetch?: typeof fetch } = {},
): RingLeg | null {
  if (provider !== 'telnyx') return null;
  for (const extension of env.EXTENSIONS ?? []) {
    const leg = extension.ringLeg?.(env as Env, body, opts);
    if (leg) return leg;
  }
  return null;
}

/** Whether an edition drives the leg a stored event is about itself (ApiExtension.drivenLeg). */
export function isDrivenLeg(
  env: Pick<Env, 'EXTENSIONS'>,
  provider: string,
  body: unknown,
): boolean {
  if (provider !== 'telnyx') return false;
  return (env.EXTENSIONS ?? []).some(
    (extension) => extension.drivenLeg?.(env as Env, body) === true,
  );
}
