import { Button } from '@knoqra/ui';
import { useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { MailCheck } from 'lucide-react';
import { useState } from 'react';
import { meQueryKey } from '../lib/api';
import { authClient } from '../lib/auth';
import { type AuthErrorLike, confirmErrorMessage, copy } from '../lib/auth-errors';
import { showConfirmPromptAgain } from '../lib/confirm-prompt';
import { AuthLayout } from './auth-layout';
import { FormAlert } from './form-alert';

const linkClass = 'font-medium text-[color:var(--text)] underline underline-offset-4';

type Step = 'ready' | 'pending' | 'confirmed' | 'unusable';

interface State {
  step: Step;
  message: string | null;
}

/**
 * The page the link in the confirmation email opens. Opening it changes nothing: mail services
 * that check links fetch every link as the message arrives, and someone else may have signed up
 * with this address. Only the button confirms it (Better Auth's verify-email, with the token from
 * the link), which also sends the welcome email. Then the account is read again, so the Desk's
 * prompt to confirm the address goes away.
 */
export function ConfirmEmail({ token }: { token: string | undefined }) {
  const queryClient = useQueryClient();
  const [state, setState] = useState<State>(
    token
      ? { step: 'ready', message: null }
      : { step: 'unusable', message: copy.confirmLinkIncomplete },
  );

  async function confirm() {
    if (!token) return;
    setState({ step: 'pending', message: null });
    let error: AuthErrorLike | null;
    try {
      ({ error } = await authClient.verifyEmail({ query: { token } }));
    } catch {
      error = { status: 0 };
    }
    if (!error) {
      setState({ step: 'confirmed', message: null });
      void queryClient.invalidateQueries({ queryKey: meQueryKey });
      return;
    }
    const message = confirmErrorMessage(error);
    const unusable = message === copy.confirmLinkInvalid;
    // The message sends the person to the Desk's prompt for a new link: show it again in this tab
    // if it was dismissed.
    if (unusable) showConfirmPromptAgain();
    setState({ step: unusable ? 'unusable' : 'ready', message });
  }

  const pending = state.step === 'pending';

  return (
    <AuthLayout
      headline="One last check."
      lede="Confirm the email address on your KNOQRA account. Nothing changes until you press the button."
      eyebrow="Confirm email"
      title="Confirm your email address"
      footer={
        <Link to="/" className={linkClass}>
          Go to your desk
        </Link>
      }
    >
      {state.step === 'confirmed' ? (
        <div role="status" className="flex flex-col gap-4">
          <MailCheck size={28} strokeWidth={1.5} aria-hidden="true" />
          <p className="text-[15px] leading-relaxed">{copy.emailConfirmed}</p>
          <p className="text-[14px] text-[color:var(--muted)] leading-relaxed">
            You can close this page.
          </p>
        </div>
      ) : state.step === 'unusable' ? (
        <FormAlert message={state.message} />
      ) : (
        <div className="flex flex-col gap-5">
          <p className="text-[15px] leading-relaxed">
            Confirm only if you created this KNOQRA account. If you did not sign up, close this page
            and the address stays unconfirmed.
          </p>
          <FormAlert message={state.message} />
          <Button
            type="button"
            variant="primary"
            disabled={pending}
            aria-busy={pending}
            onClick={() => void confirm()}
            className="h-12 w-full text-[15px]"
          >
            Confirm my email
          </Button>
        </div>
      )}
    </AuthLayout>
  );
}
