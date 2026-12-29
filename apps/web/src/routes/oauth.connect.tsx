import { createFileRoute, redirect } from '@tanstack/react-router';
import { useEffect } from 'react';
import { AuthSkeleton } from '../components/skeletons/auth-skeleton';
import { currentSession } from '../lib/auth';
import { authorizeUrl, OAUTH_CONNECT_PATH } from '../lib/oauth-connect';

/**
 * Where the API sends a signed-out person who is connecting an AI agent. It signs them in (the
 * ordinary sign-in page, which brings them back here) and then hands the browser back to the API
 * with the same signed query, so the connection carries on to the approval page.
 */
export const Route = createFileRoute('/oauth/connect')({
  staticData: { title: 'Connect an app' },
  beforeLoad: async ({ location }) => {
    if ((await currentSession()).status === 'authenticated') return;
    throw redirect({
      to: '/sign-in',
      search: { next: `${OAUTH_CONNECT_PATH}${location.searchStr}` },
    });
  },
  pendingComponent: () => <AuthSkeleton route="sign-in" />,
  component: Resume,
});

function Resume() {
  useEffect(() => {
    window.location.replace(authorizeUrl(window.location.search));
  }, []);
  return <AuthSkeleton route="sign-in" />;
}
