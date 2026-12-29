// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ApprovalRequest, parseApprovalRequest } from '../../lib/oauth-connect';
import type { ConnectApproval as Component } from './connect-approval';

vi.mock('../auth-layout', () => ({
  AuthLayout: ({ title, children }: { title: string; children: ReactNode }) => (
    <main>
      <h1>{title}</h1>
      {children}
    </main>
  ),
}));
vi.mock('../../lib/api', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/api')>()),
  useMe: () => ({ data: { organization: { name: 'Acme' } } }),
}));

const SEARCH = '?client_id=app_1&scope=contacts%3Aread+conversations%3Aread+billing&sig=abc';
const fetchMock = vi.fn();
let ConnectApproval: typeof Component;

beforeAll(async () => {
  ({ ConnectApproval } = await import('./connect-approval'));
}, 60_000);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

/** Answers the client lookup with a name and the consent call with `consent`. */
function answer(consent: () => Response, client = () => json({ client_name: 'Claude Code' })) {
  fetchMock.mockImplementation(async (url: string) =>
    url.includes('public-client') ? client() : consent(),
  );
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function open(search = SEARCH) {
  const request = parseApprovalRequest(search) as ApprovalRequest;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ConnectApproval request={request} search={search} />
    </QueryClientProvider>,
  );
}

/** Once the app's name has loaded. A busy machine can take longer than the default second. */
const named = () => screen.findByText('Connect Claude Code', {}, { timeout: 10_000 });

const consentCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('consent'));

describe('the page that asks to connect an app', () => {
  it('names the app and the workspace, and says all that each permission gives', async () => {
    answer(() => json({}));
    open();
    expect(screen.getByRole('heading').textContent).toBe('Connect an app');
    expect(screen.getByRole('button', { name: 'Approve' }).hasAttribute('disabled')).toBe(true);
    await named();
    expect(screen.getByText('Acme')).toBeTruthy();
    // A contact's history comes with contacts; the text of messages does not.
    expect(screen.getByText(/history: notes, calls.*not what was said/)).toBeTruthy();
    expect(screen.getByText('Read what you and your contacts wrote in messages')).toBeTruthy();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(consentCalls()).toHaveLength(0);
  });

  it.each([
    ['Approve', true],
    ['Cancel', false],
  ])('sends %s once, for only the permissions shown', async (button, accept) => {
    // No address to go to: jsdom cannot navigate, and the page then offers to start again.
    answer(() => json({}, 400));
    open();
    await named();
    fireEvent.click(screen.getByRole('button', { name: button }));
    await screen.findByText(/did not go through/);
    expect(consentCalls()).toHaveLength(1);
    expect(JSON.parse(consentCalls()[0]?.[1].body)).toEqual({
      accept,
      scope: 'contacts:read conversations:read',
      oauth_query: SEARCH.slice(1),
    });
  });

  it('offers nothing to approve for an app it does not know', async () => {
    answer(
      () => json({}),
      () => json({}, 404),
    );
    open();
    await waitFor(() => expect(screen.getByText(/link is not valid/)).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });
});
