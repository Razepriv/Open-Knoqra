import { useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { meQueryKey, useMe } from '../lib/api';
import { authClient } from '../lib/auth';
import { type AuthErrorLike, copy } from '../lib/auth-errors';
import { confirmPromptDismissed, dismissConfirmPrompt } from '../lib/confirm-prompt';
import { focusRing, textPill } from '../lib/ui-classes';

type Step = 'ask' | 'sending' | 'sent' | 'limited' | 'failed';

function message(step: Step, email: string): ReactNode {
  if (step === 'sent') {
    // A long address breaks anywhere rather than pushing the notice wider than a phone screen.
    return (
      <>
        We sent a link to <span className="break-all">{email}</span>. Open it to confirm your
        address.
      </>
    );
  }
  if (step === 'limited') return copy.tooManyAttempts;
  if (step === 'failed') return copy.confirmLinkSendFailed;
  return copy.confirmEmailPrompt;
}

/**
 * Asks a signed-in person whose email address is not confirmed to confirm it, with a button that
 * mails a fresh link (the API limits links per address). The API says when to ask
 * (`emailConfirmationNeeded`): never once the address is confirmed, nor where mail does not reach
 * inboxes. Dismissing it hides it for the rest of the browser session (lib/confirm-prompt.ts).
 */
export function ConfirmEmailBanner() {
  const me = useMe();
  const queryClient = useQueryClient();
  const [step, setStep] = useState<Step>('ask');
  const [dismissed, setDismissed] = useState<string | null>(null);
  const messageRef = useRef<HTMLParagraphElement>(null);
  const user = me.data?.user;
  const show =
    user?.emailConfirmationNeeded === true &&
    dismissed !== user.id &&
    !confirmPromptDismissed(user.id);

  // The button that was pressed is gone once the link is sent: focus moves to what it says.
  useEffect(() => {
    if (step === 'sent') messageRef.current?.focus({ preventScroll: true });
  }, [step]);

  async function send(email: string) {
    setStep('sending');
    let error: AuthErrorLike | null;
    try {
      ({ error } = await authClient.sendVerificationEmail({ email }));
    } catch {
      error = { status: 0 };
    }
    if (!error) {
      setStep('sent');
      return;
    }
    if (error.code === 'EMAIL_ALREADY_VERIFIED') {
      // Confirmed meanwhile, in another tab say: reading the account again hides the prompt.
      setStep('ask');
      void queryClient.invalidateQueries({ queryKey: meQueryKey });
      return;
    }
    setStep(error.status === 429 ? 'limited' : 'failed');
  }

  function dismiss(userId: string) {
    dismissConfirmPrompt(userId);
    setDismissed(userId);
    // The notice leaves with the focused button: hand focus to the page (AppShell's main).
    document.getElementById('main')?.focus({ preventScroll: true });
  }

  const sending = step === 'sending';

  return (
    <div role="status" className={show ? undefined : 'sr-only'}>
      {show && user ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[color:var(--panelBorder)] bg-[color:var(--cell)] px-4 py-2 text-[13px] [box-shadow:var(--cellShadow)]">
          <p ref={messageRef} tabIndex={-1} className={`min-w-0 outline-none ${focusRing}`}>
            {message(step, user.email)}
          </p>
          <span className="flex items-center gap-2">
            {step === 'sent' ? null : (
              <button
                type="button"
                className={`${textPill} max-sm:h-11`}
                disabled={sending}
                aria-busy={sending}
                onClick={() => void send(user.email)}
              >
                Send a confirmation email
              </button>
            )}
            <button
              type="button"
              aria-label="Dismiss"
              className={`relative inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full after:absolute after:-inset-2.5 ${focusRing}`}
              onClick={() => dismiss(user.id)}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </span>
        </div>
      ) : null}
    </div>
  );
}
