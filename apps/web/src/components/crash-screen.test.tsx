// @vitest-environment jsdom
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { notePageOpened, setCallInProgress, setCallRinging } from '../lib/call-in-progress';
import { markReloadFor, reloadPage } from '../lib/load-error';
import { reportError } from '../lib/observability/sentry';
import { CRASH_COPY, LOAD_FAILED_COPY, RELOAD_STALL_MS, RouteErrorScreen } from './crash-screen';

vi.mock('../lib/observability/sentry', () => ({ reportError: vi.fn() }));
vi.mock('../lib/load-error', async (importActual) => ({
  ...(await importActual<typeof import('../lib/load-error')>()),
  reloadPage: vi.fn(),
}));

/**
 * Chrome's words when a deploy removed a page's code (the file is named in it). Each failure is
 * reported once per page load, so a test that expects a report names its own file.
 */
const stale = (file = 'contacts.index-AbCd1234.js') =>
  new TypeError(`Failed to fetch dynamically imported module: https://desk.example/assets/${file}`);

beforeEach(() => {
  vi.mocked(reportError).mockClear();
  vi.mocked(reloadPage).mockClear();
  // React logs the error each boundary catches.
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  act(() => setCallInProgress(false));
  setCallRinging(false);
  notePageOpened();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/**
 * A page that throws `error` as it renders, under the Desk's route error screen. `strict` wraps it
 * in StrictMode, as main.tsx does, which runs effects twice in development.
 */
function renderFailingPage(error: Error, { strict = false } = {}): void {
  const root = createRootRoute();
  const page = createRoute({
    getParentRoute: () => root,
    path: '/',
    component: () => {
      throw error;
    },
  });
  const router = createRouter({
    routeTree: root.addChildren([page]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
    defaultErrorComponent: RouteErrorScreen,
  });
  const app = <RouterProvider router={router} />;
  render(strict ? <StrictMode>{app}</StrictMode> : app);
}

describe('RouteErrorScreen for a page whose code could not load', () => {
  it('reloads the page once by itself, and offers Reload if the page is still here after that', async () => {
    // Only timeouts: the outline's reveal animation draws on a canvas, which jsdom lacks.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    renderFailingPage(stale());
    await waitFor(() => expect(reloadPage).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('heading', { name: LOAD_FAILED_COPY.title })).toBeNull();

    // The reload did not happen (here reloadPage does nothing; in a browser, a prompt answered
    // Stay): the page leaves its outline for the Reload button, without reloading again.
    act(() => {
      vi.advanceTimersByTime(RELOAD_STALL_MS);
    });
    expect(await screen.findByRole('heading', { name: LOAD_FAILED_COPY.title })).toBeTruthy();
    expect(screen.getByRole('button', { name: LOAD_FAILED_COPY.reload })).toBeTruthy();
    expect(reloadPage).toHaveBeenCalledTimes(1);
    expect(reportError).not.toHaveBeenCalled();
  });

  it('reloads once when StrictMode runs its effects twice', async () => {
    renderFailingPage(stale('inbox.index-Str1ct00.js'), { strict: true });
    await waitFor(() => expect(reloadPage).toHaveBeenCalled());
    // StrictMode runs the second pass right after the first, in the same commit.
    expect(reloadPage).toHaveBeenCalledTimes(1);
  });

  it('offers Reload instead of reloading by itself while a call rings in', async () => {
    setCallRinging(true);
    renderFailingPage(stale('calls.index-R1ng1ng0.js'));
    expect(await screen.findByRole('heading', { name: LOAD_FAILED_COPY.title })).toBeTruthy();
    expect(screen.getByRole('button', { name: LOAD_FAILED_COPY.reload })).toBeTruthy();
    expect(reloadPage).not.toHaveBeenCalled();
  });

  it('offers Reload instead of reloading by itself while the browser is offline', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    renderFailingPage(stale('calls.index-0ff11ne0.js'));
    expect(await screen.findByRole('heading', { name: LOAD_FAILED_COPY.title })).toBeTruthy();
    expect(screen.getByRole('button', { name: LOAD_FAILED_COPY.reload })).toBeTruthy();
    expect(reloadPage).not.toHaveBeenCalled();
  });

  it('offers Reload instead of reloading by itself when this tab cannot record the reload', async () => {
    // Storage that reads but takes no writes (full, say): each load would reload again.
    const storage = sessionStorage;
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => storage.getItem(key),
      setItem: () => {
        throw new DOMException('full', 'QuotaExceededError');
      },
      removeItem: (key: string) => storage.removeItem(key),
      clear: () => storage.clear(),
    });
    renderFailingPage(stale('calls.index-Fu11St0r.js'));
    expect(await screen.findByRole('heading', { name: LOAD_FAILED_COPY.title })).toBeTruthy();
    expect(screen.getByRole('button', { name: LOAD_FAILED_COPY.reload })).toBeTruthy();
    expect(reloadPage).not.toHaveBeenCalled();
    expect(reportError).toHaveBeenCalledTimes(1);
  });

  it('offers a Reload button when the same file still fails after that reload', async () => {
    markReloadFor(stale());
    renderFailingPage(stale());
    expect(await screen.findByRole('heading', { name: LOAD_FAILED_COPY.title })).toBeTruthy();
    expect(screen.getByText(LOAD_FAILED_COPY.body)).toBeTruthy();
    expect(screen.queryByRole('button', { name: CRASH_COPY.retry })).toBeNull();
    expect(reloadPage).not.toHaveBeenCalled();
    expect(reportError).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: LOAD_FAILED_COPY.reload }));
    expect(reloadPage).toHaveBeenCalledTimes(1);
  });

  it("asks for a reload after this tab's call, and does not reload when the call ends", async () => {
    act(() => setCallInProgress(true));
    renderFailingPage(stale());
    expect(await screen.findByRole('heading', { name: LOAD_FAILED_COPY.title })).toBeTruthy();
    expect(screen.getByText(LOAD_FAILED_COPY.bodyOnCall)).toBeTruthy();
    expect(screen.queryByRole('button', { name: LOAD_FAILED_COPY.reload })).toBeNull();

    // The outcome of the call may still be logged: the button comes back, the page stays.
    act(() => setCallInProgress(false));
    expect(screen.getByText(LOAD_FAILED_COPY.body)).toBeTruthy();
    expect(screen.getByRole('button', { name: LOAD_FAILED_COPY.reload })).toBeTruthy();
    expect(reloadPage).not.toHaveBeenCalled();
  });
});

describe('RouteErrorScreen for a page that could not load after a call', () => {
  it('offers Reload on the page that was on screen during the call, without reloading', async () => {
    // The page failed as the call ended: a reload now would drop the outcome prompt.
    act(() => setCallInProgress(true));
    act(() => setCallInProgress(false));
    renderFailingPage(stale());
    expect(await screen.findByRole('heading', { name: LOAD_FAILED_COPY.title })).toBeTruthy();
    expect(screen.getByRole('button', { name: LOAD_FAILED_COPY.reload })).toBeTruthy();
    expect(reloadPage).not.toHaveBeenCalled();
  });

  it('reloads by itself on a page opened after the call', async () => {
    act(() => setCallInProgress(true));
    act(() => setCallInProgress(false));
    notePageOpened();
    renderFailingPage(stale());
    await waitFor(() => expect(reloadPage).toHaveBeenCalledTimes(1));
  });
});

describe('RouteErrorScreen for any other error', () => {
  it('keeps the crash screen with Try again, and never reloads', async () => {
    renderFailingPage(new Error('A bug in the page'));
    expect(await screen.findByRole('heading', { name: CRASH_COPY.title })).toBeTruthy();
    expect(screen.getByRole('button', { name: CRASH_COPY.retry })).toBeTruthy();
    expect(reloadPage).not.toHaveBeenCalled();
    expect(reportError).toHaveBeenCalledTimes(1);
  });
});
