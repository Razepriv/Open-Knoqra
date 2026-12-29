// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Contact } from '../../lib/contacts';
import type { ProfileHeader as Header } from './profile-header';

/*
 * The Call, WhatsApp and SMS pills. A short code or sender ID only texts in: every pill stays
 * disabled and says why, instead of opening a dialer or a composer that refuses.
 */

vi.mock('@tanstack/react-router', () => {
  const Link = ({ children, className }: { children: ReactNode; className?: string }) => (
    <a href="/inbox" className={className}>
      {children}
    </a>
  );
  return { Link, createLink: () => Link };
});

vi.mock('../../lib/contact360-queries', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/contact360-queries')>()),
  useArchiveContact: () => ({ mutate: vi.fn(), isPending: false }),
  useRestoreContact: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock('./edit-contact-dialog', () => ({ EditContactDialog: () => null }));

let ProfileHeader: typeof Header;

// The first import of the header (Radix, the UI kit) is slow under jsdom: pay it once, up front.
beforeAll(async () => {
  ({ ProfileHeader } = await import('./profile-header'));
}, 60_000);

afterEach(() => cleanup());

function contactWith(phoneE164: string): Contact {
  return {
    id: 'ct_1',
    organizationId: 'org_1',
    displayName: 'Amazon',
    company: null,
    phoneE164,
    timezone: null,
    source: 'inbound',
    sourceDetail: null,
    email: null,
    jobTitle: null,
    tags: [],
    archivedAt: null,
    mergedIntoId: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  } as Contact;
}

describe('ProfileHeader pills', () => {
  it.each(['22395', 'AMAZON'])('disables SMS and WhatsApp for the sender %j', (phone) => {
    render(<ProfileHeader contact={contactWith(phone)} permissions={undefined} />);
    for (const label of ['SMS · Receive only', 'WhatsApp · Receive only']) {
      const pill = screen.getByRole('button', { name: label });
      expect(pill.getAttribute('aria-disabled')).toBe('true');
      expect(pill.getAttribute('title')).toBe(
        "Short codes and sender IDs can't be texted back. Their texts still arrive in the Inbox.",
      );
    }
    expect(screen.getByRole('button', { name: "Can't call" }).getAttribute('aria-disabled')).toBe(
      'true',
    );
    expect(screen.queryByRole('link', { name: 'SMS' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'WhatsApp' })).toBeNull();
  });

  it('keeps SMS and WhatsApp as links for a phone contact', () => {
    render(<ProfileHeader contact={contactWith('+12025550123')} permissions={undefined} />);
    expect(screen.getByRole('link', { name: 'SMS' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'WhatsApp' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Receive only/ })).toBeNull();
  });
});
