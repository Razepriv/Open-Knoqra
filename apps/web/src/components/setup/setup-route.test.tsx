// @vitest-environment jsdom
import { isRedirect } from '@tanstack/react-router';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DeskExtension } from '../../extensions';
import { SETUP_STEPS, type SetupStep } from '../../lib/setup-steps';

// The open-source build has no extensions; KNOQRA Cloud's sets `providesNumbers`. Each test picks.
const editions = vi.hoisted(() => ({ list: [] as DeskExtension[] }));
vi.mock('../../extensions', () => ({
  deskExtensions: () => editions.list,
  deskSlot: () => null,
}));

type BeforeLoad = (context: { search: { step?: SetupStep } }) => unknown;
let beforeLoad: BeforeLoad;

// Loading the route's module tree is slow under a full parallel run: not the tests' budget.
beforeAll(async () => {
  const { Route } = await import('../../routes/_app/setup');
  beforeLoad = Route.options.beforeLoad as unknown as BeforeLoad;
}, 60_000);

afterEach(() => {
  editions.list = [];
});

/** What the route's `beforeLoad` throws for `/setup?step=<step>`, or undefined when it lets it load. */
function visit(step?: SetupStep): unknown {
  try {
    beforeLoad({ search: step ? { step } : {} });
    return undefined;
  } catch (thrown) {
    return thrown;
  }
}

describe('/setup', () => {
  it.each([undefined, ...SETUP_STEPS])('opens every step in the open-source build (%s)', (step) => {
    expect(visit(step)).toBeUndefined();
  });

  it.each(['connect', 'number'] as const)(
    'redirects the %s step to Numbers when the edition provides numbers',
    (step) => {
      editions.list = [{ name: 'cloud', providesNumbers: true }];
      const thrown = visit(step);
      expect(isRedirect(thrown)).toBe(true);
      expect((thrown as { options: { to: string; hash: string } }).options).toMatchObject({
        to: '/numbers',
        hash: 'get-a-number',
      });
    },
  );

  it.each([undefined, 'audio', 'test_call'] as const)(
    'still opens %s in the wizard when the edition provides numbers',
    (step) => {
      editions.list = [{ name: 'cloud', providesNumbers: true }];
      expect(visit(step)).toBeUndefined();
    },
  );
});
