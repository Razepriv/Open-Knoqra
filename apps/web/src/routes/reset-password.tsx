import { Button } from '@knoqra/ui';
import { createFileRoute, Link, useLocation, useNavigate } from '@tanstack/react-router';
import { type FormEvent, useEffect, useState } from 'react';
import { AuthLayout } from '../components/auth-layout';
import { Field } from '../components/field';
import { FormAlert } from '../components/form-alert';
import { AuthSkeleton } from '../components/skeletons/auth-skeleton';
import { authClient } from '../lib/auth';
import {
  type AuthErrorLike,
  copy,
  type NewPasswordErrors,
  resetErrorMessage,
  validateNewPassword,
} from '../lib/auth-errors';
import { resetLinkFrom } from '../lib/reset-link';
import { authLink } from '../lib/ui-classes';

export const Route = createFileRoute('/reset-password')({
  staticData: { title: 'Choose a new password' },
  // The emailed link carries the token in the fragment (lib/reset-link.ts). Links emailed before
  // went through Better Auth, which redirects here with `token`, or `error` for a bad token.
  validateSearch: (search: Record<string, unknown>): { token?: string; error?: string } => ({
    ...(typeof search.token === 'string' && search.token ? { token: search.token } : {}),
    ...(typeof search.error === 'string' && search.error ? { error: search.error } : {}),
  }),
  pendingComponent: () => <AuthSkeleton route="reset-password" />,
  component: ResetPassword,
});

function ResetPassword() {
  const search = Route.useSearch();
  const hash = useLocation({ select: (location) => location.hash });
  // Keep what the link carried, then take it out of the address bar and history (below): the
  // token is a one-time credential and should not survive in the URL, a screenshot or a share.
  // Navigating without a hash drops the fragment too.
  const [{ token, error: linkError }] = useState(() => resetLinkFrom(search, hash));
  const navigate = useNavigate();
  useEffect(() => {
    void navigate({ to: '/reset-password', search: {}, replace: true });
  }, [navigate]);
  const [fieldErrors, setFieldErrors] = useState<NewPasswordErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token) return;
    const form = new FormData(event.currentTarget);
    const password = String(form.get('password') ?? '');
    const confirm = String(form.get('confirm') ?? '');
    const errors = validateNewPassword(password, confirm);
    setFieldErrors(errors);
    setFormError(null);
    if (errors.password || errors.confirm) return;

    setPending(true);
    let error: AuthErrorLike | null;
    try {
      ({ error } = await authClient.resetPassword({ newPassword: password, token }));
    } catch {
      error = { status: 0 };
    }
    if (error) {
      setPending(false);
      setFormError(resetErrorMessage(error));
      return;
    }
    try {
      await navigate({ to: '/sign-in', search: { reset: true }, replace: true });
    } catch {
      setPending(false);
      setFormError(copy.resetFailed);
    }
  }

  const unusable = linkError ? copy.resetLinkInvalid : token ? null : copy.resetLinkIncomplete;

  return (
    <AuthLayout
      headline="A fresh start."
      lede="Choose a new password. You will sign in with it right after."
      eyebrow="Reset password"
      title="Choose a new password"
      footer={
        <Link to="/sign-in" className={authLink}>
          Back to sign in
        </Link>
      }
    >
      {unusable ? (
        <div className="flex flex-col gap-5">
          <FormAlert message={unusable} />
          <Link to="/forgot-password" className={authLink}>
            Request a new link
          </Link>
        </div>
      ) : (
        <form className="flex flex-col gap-5" onSubmit={onSubmit} noValidate>
          <Field
            id="password"
            name="password"
            type="password"
            label="New password"
            autoComplete="new-password"
            hint={copy.passwordRule}
            error={fieldErrors.password}
          />
          <Field
            id="confirm"
            name="confirm"
            type="password"
            label="Confirm new password"
            autoComplete="new-password"
            error={fieldErrors.confirm}
          />
          <FormAlert message={formError} />
          <Button
            type="submit"
            variant="primary"
            disabled={pending}
            aria-busy={pending}
            className="h-12 w-full text-[15px]"
          >
            Set new password
          </Button>
        </form>
      )}
    </AuthLayout>
  );
}
