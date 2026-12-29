// @vitest-environment jsdom
import { evaluateSetupChecks, type SetupFacts } from '@knoqra/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import type { ComponentType, ReactNode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DeskExtension } from '../../extensions';
import type { Me } from '../../lib/api';
import type { PhoneNumber } from '../../lib/numbers';
import { SETUP_STEPS, type Setup, type SetupStep } from '../../lib/setup';

/*
 * The Numbers page in the open-source build (no extensions) and in an edition that provides numbers
 * itself (KNOQRA Cloud's `providesNumbers`), with the page's data hooks stubbed.
 */

const editions = vi.hoisted(() => ({ list: [] as DeskExtension[] }));
vi.mock('../../extensions', () => ({
  deskExtensions: () => editions.list,
  deskSlot: (slot: keyof DeskExtension) =>
    editions.list.find((extension) => extension[slot])?.[slot] ?? null,
}));

/** The router's Link as a plain anchor, with the href it would navigate to. */
vi.mock('@tanstack/react-router', async (importActual) => ({
  ...(await importActual<typeof import('@tanstack/react-router')>()),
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

const data = vi.hoisted(() => ({
  setup: null as unknown as Setup,
  numbers: [] as PhoneNumber[],
  role: 'owner',
}));

const loaded = <T,>(value: T) => ({
  data: value,
  isError: false,
  error: null,
  isFetching: false,
  refetch: vi.fn(),
});

vi.mock('../../lib/setup', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/setup')>()),
  useSetup: () => loaded(data.setup),
}));
vi.mock('../../lib/numbers', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/numbers')>()),
  useNumbers: () => loaded(data.numbers),
}));
vi.mock('../../lib/api', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/api')>()),
  useMe: () => loaded({ organization: { role: data.role } } as Me),
}));

/** A workspace that has just signed up: no provider key, no numbers, no steps done. */
const NEW_WORKSPACE: SetupFacts = {
  provider: 'none',
  credentialStored: false,
  credentialPaused: false,
  lastPoll: null,
  numbersSynced: 0,
  assignedForCalls: false,
  webhookKeyConfigured: false,
  lastWebhookAt: null,
  tenDlc: 'none',
  whatsapp: 'none',
};

/** A workspace whose own phone provider key is saved and accepted. */
const OWN_PROVIDER: SetupFacts = {
  ...NEW_WORKSPACE,
  provider: 'telnyx',
  credentialStored: true,
  lastPoll: 'ok',
};

function setupWith(
  done: readonly SetupStep[],
  facts: SetupFacts = NEW_WORKSPACE,
  credentialSource: Setup['credentialSource'] = facts.credentialStored ? 'own' : null,
): Setup {
  return {
    credentialSource,
    steps: SETUP_STEPS.map((id) => ({ id, done: done.includes(id) })),
    // As the API counts it: the connect step stays undone where no provider key is saved.
    currentStep: SETUP_STEPS.find((id) => !done.includes(id)) ?? null,
    lastStep: null,
    dismissedAt: null,
    completedAt: null,
    checks: evaluateSetupChecks(facts) as Setup['checks'],
  };
}

function GetNumberPanel({ canManage }: { canManage: boolean }) {
  return (
    <section aria-label="Get a KNOQRA number">
      {canManage ? 'Search numbers' : 'Ask an owner'}
    </section>
  );
}

const cloud: DeskExtension = { name: 'cloud', NumbersPanel: GetNumberPanel, providesNumbers: true };

let NumbersPage: ComponentType;

// Loading the page's module tree is slow under a full parallel run: not the tests' budget.
beforeAll(async () => {
  const { Route } = await import('../../routes/_app/numbers');
  NumbersPage = Route.options.component as ComponentType;
}, 60_000);

afterEach(() => {
  cleanup();
  editions.list = [];
  data.role = 'owner';
});

function renderPage(
  done: readonly SetupStep[] = [],
  facts: SetupFacts = NEW_WORKSPACE,
  credentialSource?: Setup['credentialSource'],
) {
  data.setup = setupWith(done, facts, credentialSource);
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <NumbersPage />
    </QueryClientProvider>,
  );
}

const hrefs = () => screen.getAllByRole('link').map((link) => link.getAttribute('href') ?? '');
const checkRow = (title: string) =>
  Array.from(screen.getByRole('region', { name: 'Setup checks' }).querySelectorAll('li')).find(
    (row) => row.textContent?.includes(title),
  );
const follows = (first: Element, second: Element) =>
  Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);

describe('Numbers in the open-source build', () => {
  it('sends a new workspace to the wizard to connect its provider', () => {
    renderPage();
    expect(screen.getByRole('link', { name: 'Continue setup' }).getAttribute('href')).toBe(
      '/setup?step=connect',
    );
    const credential = checkRow('Phone provider credential');
    expect(credential).toBeDefined();
    expect(
      within(credential as HTMLElement)
        .getByRole('link', { name: 'Fix' })
        .getAttribute('href'),
    ).toBe('/setup?step=connect');
    expect(screen.getByText(/of 6 checks pass/)).toBeTruthy();
    expect(
      screen.getByRole('link', { name: 'Connect your phone provider' }).getAttribute('href'),
    ).toBe('/setup?step=connect');
    expect(screen.queryByRole('region', { name: 'Get a KNOQRA number' })).toBeNull();
  });

  it('offers to buy and sync through the provider, with or without a key saved', () => {
    renderPage();
    expect(screen.getByRole('button', { name: 'Buy a number' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sync numbers' })).toBeTruthy();
    cleanup();
    data.role = 'admin';
    renderPage();
    expect(screen.getByText('Only the workspace owner can buy numbers.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sync numbers' })).toBeTruthy();
  });

  it('keeps an extension panel at the end when the edition does not provide numbers', () => {
    editions.list = [{ name: 'other', NumbersPanel: GetNumberPanel }];
    renderPage();
    const panel = screen.getByRole('region', { name: 'Get a KNOQRA number' });
    expect(follows(screen.getByRole('heading', { name: 'Numbers', level: 2 }), panel)).toBe(true);
    expect(checkRow('Phone provider credential')).toBeDefined();
    expect(hrefs()).toContain('/setup?step=connect');
  });
});

describe('Numbers when the edition provides numbers', () => {
  it('puts the panel first, right under the header', () => {
    editions.list = [cloud];
    renderPage();
    const panel = screen.getByRole('region', { name: 'Get a KNOQRA number' });
    expect(panel.parentElement?.id).toBe('get-a-number');
    expect(follows(screen.getByRole('heading', { name: 'Numbers', level: 1 }), panel)).toBe(true);
    for (const later of ['Setup checks', 'Capabilities']) {
      expect(follows(panel, screen.getByRole('heading', { name: later }))).toBe(true);
    }
    expect(follows(panel, screen.getByRole('heading', { name: 'Numbers', level: 2 }))).toBe(true);
    expect(screen.getAllByRole('region', { name: 'Get a KNOQRA number' })).toHaveLength(1);
  });

  it('has no link into the connect or number steps, and no credential check', () => {
    editions.list = [cloud];
    renderPage();
    expect(hrefs().filter((href) => /step=(connect|number)/.test(href))).toEqual([]);
    expect(screen.queryByRole('link', { name: 'Continue setup' })).toBeNull();
    expect(checkRow('Phone provider credential')).toBeUndefined();
    expect(screen.getByText(/of 5 checks pass/)).toBeTruthy();
  });

  it('points the number check and the empty list at the panel', () => {
    editions.list = [cloud];
    renderPage();
    const number = checkRow('Number assigned') as HTMLElement;
    expect(within(number).getByRole('link', { name: 'Fix' }).getAttribute('href')).toBe(
      '/numbers#get-a-number',
    );
    expect(screen.getByText('No numbers yet.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Get a number' }).getAttribute('href')).toBe(
      '/numbers#get-a-number',
    );
  });

  it('links the header to the wizard steps left, and to nothing once they are done', () => {
    editions.list = [cloud];
    renderPage();
    expect(screen.getByRole('link', { name: 'Test audio' }).getAttribute('href')).toBe(
      '/setup?step=audio',
    );
    cleanup();
    renderPage(['audio']);
    expect(screen.getByRole('link', { name: 'Test call' }).getAttribute('href')).toBe(
      '/setup?step=test_call',
    );
    cleanup();
    renderPage(['audio', 'test_call']);
    const header = screen.getByRole('heading', { name: 'Numbers', level: 1 }).parentElement;
    expect(within(header as HTMLElement).queryByRole('link')).toBeNull();
  });

  it('hides buying and syncing through a provider the workspace does not have', () => {
    editions.list = [cloud];
    renderPage();
    expect(screen.queryByRole('button', { name: 'Buy a number' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Sync numbers' })).toBeNull();
    expect(screen.queryByText('Only the workspace owner can buy numbers.')).toBeNull();
    cleanup();
    data.role = 'member';
    renderPage();
    expect(screen.getByText('Ask an owner or admin to assign numbers.')).toBeTruthy();
  });

  it('keeps buying and syncing for a workspace with its own provider key', () => {
    editions.list = [cloud];
    renderPage(['connect'], OWN_PROVIDER);
    expect(screen.getByRole('button', { name: 'Buy a number' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sync numbers' })).toBeTruthy();
    // Still no credential row and no way into the connect step.
    expect(checkRow('Phone provider credential')).toBeUndefined();
    expect(hrefs().filter((href) => /step=(connect|number)/.test(href))).toEqual([]);
  });

  it('hides buying and syncing for a connection the edition manages, though its check passes', () => {
    editions.list = [cloud];
    renderPage(['connect'], OWN_PROVIDER, 'managed');
    expect(screen.queryByRole('button', { name: 'Buy a number' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Sync numbers' })).toBeNull();
    expect(screen.getByRole('region', { name: 'Get a KNOQRA number' })).toBeTruthy();
  });

  it('words the checks without a provider account for a workspace without its own', () => {
    editions.list = [cloud];
    renderPage();
    const tenDlc = checkRow('US texting registration') as HTMLElement;
    expect(tenDlc.textContent).toContain('Texts to Canada and other countries send.');
    expect(tenDlc.textContent).not.toMatch(/provider/i);
    // No link to Enable SMS in the Inbox: that link led nowhere useful.
    expect(within(tenDlc).queryByRole('link')).toBeNull();
    const whatsapp = checkRow('WhatsApp approval') as HTMLElement;
    expect(
      within(whatsapp)
        .getByRole('link', { name: 'Enable WhatsApp in the Inbox' })
        .getAttribute('href'),
    ).toBe('/inbox');
    expect(hrefs().filter((href) => href.includes('facebook.com'))).toEqual([]);
    expect(document.body.textContent).not.toMatch(/connect (a|your)( phone)? provider/i);
    cleanup();
    // A workspace with its own provider account keeps the server's words and links.
    renderPage(['connect'], OWN_PROVIDER);
    expect(checkRow('US texting registration')?.textContent).toContain(
      'Texts to US phones need US registration',
    );
    expect(hrefs().some((href) => href.includes('facebook.com'))).toBe(true);
  });

  it('shows a member the panel too, without the empty list link', () => {
    editions.list = [cloud];
    data.role = 'member';
    renderPage();
    expect(screen.getByRole('region', { name: 'Get a KNOQRA number' }).textContent).toBe(
      'Ask an owner',
    );
    expect(screen.queryByRole('link', { name: 'Get a number' })).toBeNull();
  });
});
