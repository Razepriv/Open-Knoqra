import { createFileRoute, redirect } from '@tanstack/react-router';
import { FormAlert } from '../components/form-alert';
import { ConnectApproval } from '../components/oauth/connect-approval';
import { AuthSkeleton } from '../components/skeletons/auth-skeleton';
import { currentSession } from '../lib/auth';
import { OAUTH_CONSENT_PATH, parseApprovalRequest } from '../lib/oauth-connect';

/** The page an AI agent's connection ends on: the signed-in person approves or cancels it. */
export const Route = createFileRoute('/oauth/consent')({
  staticData: { title: 'Connect an app' },
  beforeLoad: async ({ location }) => {
    if ((await currentSession()).status === 'authenticated') return;
    throw redirect({
      to: '/sign-in',
      search: { next: `${OAUTH_CONSENT_PATH}${location.searchStr}` },
    });
  },
  pendingComponent: () => <AuthSkeleton route="sign-in" />,
  component: Consent,
});

function Consent() {
  const search = window.location.search;
  const request = parseApprovalRequest(search);
  if (!request)
    return <FormAlert message="This connection link is not valid. Start it again from the app." />;
  return <ConnectApproval request={request} search={search} />;
}
