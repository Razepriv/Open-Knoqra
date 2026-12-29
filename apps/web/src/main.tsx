import { MutationCache, QueryCache, QueryClientProvider } from '@tanstack/react-query';
import { createRouter, RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { AppErrorBoundary } from './components/app-error-boundary';
import { RouteErrorScreen } from './components/crash-screen';
import { RoutePending } from './components/skeletons/shell-skeleton';
import { withExtensionPages } from './extension-pages';
import { isUnauthorized } from './lib/api';
import { captureAttribution, firstTouchOn } from './lib/attribution';
import { createAppUnauthorizedHandler } from './lib/auth';
import { notePageOpened } from './lib/call-in-progress';
import { DeskQueryClient } from './lib/desk-query-client';
import { preloadFonts } from './lib/fonts';
import { isNoActiveOrg, leaveEndedWorkspace } from './lib/membership';
import { startObservability } from './lib/observability/start';
import { routeTree } from './routeTree.gen';
import './styles.css';

// Fetch every webfont face now, so a face first used by late content cannot reflow the page.
preloadFonts(document.fonts);

// Where this visitor came from (the site's sign-up link carries it), noted before the router can
// redirect and drop the address's query; the sign-up form sends it. Only in builds with
// VITE_FIRST_TOUCH=on.
if (firstTouchOn()) captureAttribution();

// The router needs the query client and the 401 handler needs the router, so bind it afterwards.
let onUnauthorized: (error: unknown) => void = () => {};

/** 401: sign in again. 409 no_active_org: the user left this workspace, so open the next one. */
const onApiError = (error: unknown) => {
  onUnauthorized(error);
  if (isNoActiveOrg(error)) void leaveEndedWorkspace();
};

const queryClient = new DeskQueryClient({
  queryCache: new QueryCache({ onError: onApiError }),
  mutationCache: new MutationCache({ onError: onApiError }),
  defaultOptions: {
    // A 401 will not fix itself on retry; anything else gets one more try. 'always': offline, a
    // query fails (so its panel can say "offline") instead of pausing, and a save fails at once
    // instead of waiting behind a disabled button. One retry each keeps an offline page quiet.
    queries: {
      retry: (count, error) => !isUnauthorized(error) && count < 1,
      staleTime: 30_000,
      networkMode: 'always',
    },
    mutations: { networkMode: 'always' },
  },
});

const router = createRouter({
  // Edition pages (extensions.ts) join the file routes before the router reads the tree.
  routeTree: withExtensionPages(routeTree),
  context: { queryClient },
  defaultPreload: 'intent',
  defaultPendingMs: 300,
  // Every pending route shows its page's outline: the auth or shell frame chosen by the path.
  defaultPendingComponent: RoutePending,
  defaultErrorComponent: RouteErrorScreen,
});

// A 401 signs out only once the server confirms the session ended, and not for a request sent
// while two-factor replaced the session cookie (see createAppUnauthorizedHandler).
onUnauthorized = createAppUnauthorizedHandler(router, queryClient);
startObservability(router);
// A page whose code is gone reloads by itself only if no call ran since it was opened (see
// RouteErrorScreen). A reload of the same page (router.invalidate) is not a new page.
router.subscribe('onBeforeNavigate', ({ hrefChanged }) => {
  if (hrefChanged) notePageOpened();
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}

const rootElement = document.getElementById('root');
if (!rootElement) throw new Error('index.html is missing the #root element');

createRoot(rootElement).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <AppErrorBoundary>
        <RouterProvider router={router} />
      </AppErrorBoundary>
    </QueryClientProvider>
  </StrictMode>,
);
