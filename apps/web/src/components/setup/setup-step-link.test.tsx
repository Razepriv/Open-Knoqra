// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeskExtension } from '../../extensions';
import { SETUP_STEPS } from '../../lib/setup-steps';
import { SetupStepLink } from './setup-step-link';

// The open-source build has no extensions; KNOQRA Cloud's sets `providesNumbers`. Each test picks.
const editions = vi.hoisted(() => ({ list: [] as DeskExtension[] }));
vi.mock('../../extensions', () => ({ deskExtensions: () => editions.list }));

/** The router's Link as a plain anchor, with the href it would navigate to. */
vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    search,
    hash,
    className,
    children,
  }: {
    to: string;
    search?: { step?: string };
    hash?: string;
    className?: string;
    children: ReactNode;
  }) => (
    <a
      href={`${to}${search?.step ? `?step=${search.step}` : ''}${hash ? `#${hash}` : ''}`}
      className={className}
    >
      {children}
    </a>
  ),
}));

afterEach(() => {
  cleanup();
  editions.list = [];
});

const link = () => screen.getByRole('link');

describe('SetupStepLink', () => {
  it.each(SETUP_STEPS)('opens the wizard on the %s step in the open-source build', (step) => {
    render(
      <SetupStepLink step={step} className="pill">
        Go to setup
      </SetupStepLink>,
    );
    expect(link().getAttribute('href')).toBe(`/setup?step=${step}`);
    expect(link().textContent).toBe('Go to setup');
    expect(link().className).toBe('pill');
  });

  it.each(['connect', 'number'] as const)(
    'sends the %s step to the Numbers panel when the edition provides numbers',
    (step) => {
      editions.list = [{ name: 'test', providesNumbers: true }];
      render(
        <SetupStepLink step={step} className="pill">
          Go to Connect Telnyx
        </SetupStepLink>,
      );
      expect(link().getAttribute('href')).toBe('/numbers#get-a-number');
      expect(link().textContent).toBe('Get a number');
      expect(link().className).toBe('pill');
    },
  );

  it('keeps its own words for Numbers when given some', () => {
    editions.list = [{ name: 'test', providesNumbers: true }];
    render(
      <SetupStepLink step="number" numbersLabel="Fix">
        Fix
      </SetupStepLink>,
    );
    expect(link().getAttribute('href')).toBe('/numbers#get-a-number');
    expect(link().textContent).toBe('Fix');
  });

  it.each(['audio', 'test_call'] as const)(
    'keeps the %s step in the wizard when the edition provides numbers',
    (step) => {
      editions.list = [{ name: 'test', providesNumbers: true }];
      render(<SetupStepLink step={step}>Continue</SetupStepLink>);
      expect(link().getAttribute('href')).toBe(`/setup?step=${step}`);
      expect(link().textContent).toBe('Continue');
    },
  );

  it('ignores an extension that does not set the flag', () => {
    editions.list = [{ name: 'other' }];
    render(<SetupStepLink step="connect">Set up calling</SetupStepLink>);
    expect(link().getAttribute('href')).toBe('/setup?step=connect');
  });
});
