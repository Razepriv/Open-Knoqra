// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DuplicateSuggestion } from '../../lib/contact360';
import type { DuplicateCards as Cards } from './duplicate-card';

/*
 * The duplicate card's merge direction. A short code or sender ID can't be texted or called back,
 * so it is never the contact kept: viewing one, Merge folds it into the phone contact instead.
 */

const navigate = vi.fn();
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="/contacts/x">{children}</a>,
  useNavigate: () => navigate,
}));

const state = vi.hoisted(() => ({
  items: [] as DuplicateSuggestion[],
  mergeAsync: (() => Promise.resolve({})) as (sourceId: string) => Promise<unknown>,
}));
const mergeCalls = vi.fn();

vi.mock('../../lib/contact360-queries', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/contact360-queries')>()),
  useDuplicates: () => ({ data: { items: state.items } }),
  useDismissDuplicate: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useMergeContact: (id: string) => ({
    mutateAsync: (sourceId: string) => {
      mergeCalls(id, sourceId);
      return state.mergeAsync(sourceId);
    },
    isPending: false,
  }),
}));

let DuplicateCards: typeof Cards;

// The first import of the card (Radix, the UI kit) is slow under jsdom: pay it once, up front.
beforeAll(async () => {
  ({ DuplicateCards } = await import('./duplicate-card'));
}, 60_000);

function suggestion(id: string, displayName: string, phoneE164: string): DuplicateSuggestion {
  return {
    reasons: ['same_name'],
    contact: {
      id,
      organizationId: 'org_1',
      displayName,
      company: null,
      phoneE164,
      timezone: null,
      source: 'manual',
      sourceDetail: null,
      email: null,
      jobTitle: null,
      tags: [],
      archivedAt: null,
      mergedIntoId: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    } as DuplicateSuggestion['contact'],
  };
}

beforeEach(() => {
  navigate.mockReset();
  mergeCalls.mockReset();
  state.mergeAsync = () => Promise.resolve({});
});

afterEach(() => cleanup());

const confirmMerge = () => fireEvent.click(screen.getByRole('button', { name: 'Merge contacts' }));

describe('merging from a sender ID contact', () => {
  it('folds the sender into the phone contact and opens that one', async () => {
    state.items = [suggestion('ct_person', 'Amazon', '+12025550123')];
    render(<DuplicateCards contactId="ct_sender" contactName="Amazon" contactPhone="AMAZON" />);
    fireEvent.click(screen.getByRole('button', { name: 'Merge into Amazon' }));
    expect(screen.getByRole('dialog').textContent).toContain('which has the phone number');
    confirmMerge();
    await waitFor(() => expect(mergeCalls).toHaveBeenCalledWith('ct_person', 'ct_sender'));
    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith({
        to: '/contacts/$contactId',
        params: { contactId: 'ct_person' },
      }),
    );
  });

  it('keeps the viewed sender when the other contact is a sender too', async () => {
    state.items = [suggestion('ct_codes', 'Codes', '22395')];
    render(<DuplicateCards contactId="ct_sender" contactName="Codes" contactPhone="78156" />);
    fireEvent.click(screen.getByRole('button', { name: 'Merge Codes' }));
    confirmMerge();
    await waitFor(() => expect(mergeCalls).toHaveBeenCalledWith('ct_sender', 'ct_codes'));
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe('merging from a phone contact', () => {
  it.each([
    ['a phone contact', '+12025550199'],
    ['a sender ID contact', 'AMAZON'],
  ])('folds %s into the viewed one, as before', async (_label, phone) => {
    state.items = [suggestion('ct_other', 'Amazon', phone)];
    render(
      <DuplicateCards contactId="ct_person" contactName="Amazon" contactPhone="+12025550123" />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Merge Amazon' }));
    expect(screen.getByRole('dialog').textContent).toContain('move to this contact');
    confirmMerge();
    await waitFor(() => expect(mergeCalls).toHaveBeenCalledWith('ct_person', 'ct_other'));
    expect(navigate).not.toHaveBeenCalled();
  });
});
