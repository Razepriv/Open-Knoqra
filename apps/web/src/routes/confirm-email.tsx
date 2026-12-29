import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { ConfirmEmail } from '../components/confirm-email';
import { AuthSkeleton } from '../components/skeletons/auth-skeleton';

/**
 * Where the link in the confirmation email lands (the API's auth/email-confirmed.ts builds it).
 * Signed in or not: the person may open the email on another device.
 */
export const Route = createFileRoute('/confirm-email')({
  staticData: { title: 'Confirm your email' },
  validateSearch: (search: Record<string, unknown>): { token?: string } =>
    typeof search.token === 'string' && search.token ? { token: search.token } : {},
  pendingComponent: () => <AuthSkeleton route="confirm-email" />,
  component: ConfirmEmailPage,
});

function ConfirmEmailPage() {
  const search = Route.useSearch();
  // Keep the token the link carried, then take it out of the address bar and history (below): it
  // should not survive in the URL, a screenshot or a share.
  const [{ token }] = useState(search);
  const navigate = useNavigate();
  useEffect(() => {
    void navigate({ to: '/confirm-email', search: {}, replace: true });
  }, [navigate]);
  return <ConfirmEmail token={token} />;
}
