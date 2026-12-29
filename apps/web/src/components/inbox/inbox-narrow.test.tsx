// @vitest-environment jsdom
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./thread-list', () => ({
  ThreadList: ({ onSelect }: { onSelect: (id: string) => void }) => (
    <section aria-label="Threads">
      {['cv_1', 'cv_2'].map((id) => (
        <button key={id} type="button" data-conversation-id={id} onClick={() => onSelect(id)}>
          Open {id}
        </button>
      ))}
    </section>
  ),
}));
vi.mock('./thread-view', () => ({
  ThreadView: ({ conversationId }: { conversationId: string }) => <p>Thread {conversationId}</p>,
}));
vi.mock('./templates-dialog', () => ({ TemplatesDialog: () => null }));
vi.mock('../../lib/inbox', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/inbox')>()),
  useOpenConversation: () => ({ mutate: () => undefined }),
}));

let wide = false;
let makeRouter: (path: string) => ReturnType<typeof createRouter>;

// Loading the route's module tree is slow under a full parallel run: not the tests' budget.
beforeAll(async () => {
  const { Route } = await import('../../routes/_app/inbox');
  const root = createRootRoute();
  const app = createRoute({ getParentRoute: () => root, id: '_app' });
  const inbox = Route.update({ id: '/inbox', path: '/inbox', getParentRoute: () => app } as never);
  const routeTree = root.addChildren([app.addChildren([inbox as never])]);
  makeRouter = (path) =>
    createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: [path] }),
    }) as unknown as ReturnType<typeof createRouter>;
}, 60_000);

beforeEach(() => {
  wide = false;
  vi.stubGlobal('matchMedia', () => ({
    matches: wide,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  vi.stubGlobal('scrollTo', () => undefined);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function open(path: string) {
  const router = makeRouter(path);
  render(<RouterProvider router={router as never} />);
  await screen.findByRole('region', { name: 'Threads' });
  return router;
}
const listBox = () => screen.getByRole('region', { name: 'Threads' }).parentElement;

describe('the inbox on a narrow screen', () => {
  it('shows an opened thread in place of the list, with a way back to the same row', async () => {
    const router = await open('/inbox?filter=sms');
    expect(listBox()?.className).not.toContain('max-lg:hidden');
    expect(screen.queryByRole('button', { name: 'All conversations' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Open cv_2' }));
    await screen.findByText('Thread cv_2');
    expect(listBox()?.className).toContain('max-lg:hidden');
    const back = screen.getByRole('button', { name: 'All conversations' });
    await waitFor(() => expect(document.activeElement).toBe(back));

    fireEvent.click(back);
    await waitFor(() => expect(screen.queryByText('Thread cv_2')).toBeNull());
    expect(listBox()?.className).not.toContain('max-lg:hidden');
    expect(router.state.location.search).toEqual({ filter: 'sms' });
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Open cv_2' })),
    );
  });

  it("comes back to the row with the browser's Back too", async () => {
    const router = await open('/inbox');
    fireEvent.click(screen.getByRole('button', { name: 'Open cv_1' }));
    await screen.findByText('Thread cv_1');
    act(() => router.history.back());
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Open cv_1' })),
    );
  });

  it('takes no focus when the page loads on a thread', async () => {
    await open('/inbox?thread=cv_1');
    await screen.findByText('Thread cv_1');
    expect(document.activeElement).toBe(document.body);
  });

  it('leaves the focus on the row on a wide screen, where both are in view', async () => {
    wide = true;
    await open('/inbox');
    const row = screen.getByRole('button', { name: 'Open cv_1' });
    row.focus();
    fireEvent.click(row);
    await screen.findByText('Thread cv_1');
    expect(document.activeElement).toBe(row);
  });
});
