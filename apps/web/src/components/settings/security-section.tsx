import { Button, Reveal } from '@knoqra/ui';
import { useQueryClient } from '@tanstack/react-query';
import { ShieldCheck, ShieldOff } from 'lucide-react';
import { useState } from 'react';
import { ApiError } from '../../lib/api';
import { authClient } from '../../lib/auth';
import {
  type AuthErrorLike,
  copy,
  securityErrorMessage,
  stepUpErrorMessage,
  twoFactorErrorMessage,
} from '../../lib/auth-errors';
import { ReplaceStillRunning, replacingSession } from '../../lib/session-replace';
import { sessionsKey } from '../../lib/sessions';
import {
  STEP_UP_HEADER,
  stepUpTwoFactor,
  TWO_FACTOR_CODE_REQUIRED,
} from '../../lib/two-factor-step-up';
import { Field } from '../field';
import { FormAlert } from '../form-alert';
import { SecurityBodySkeleton } from '../skeletons/settings-skeleton';
import { QueryStatePanel } from '../states/state-panel';
import { useToast } from '../use-toast';
import { BackupCodes } from './backup-codes';
import { SettingsSection } from './section';
import { TotpSetup } from './totp-setup';

/** Where the two-factor flow is. Secrets and codes live in this state only, in memory. */
type Phase =
  | { kind: 'idle' }
  /** `unanswered`: an earlier code of this setup got no answer, so it may have turned two-factor on. */
  | { kind: 'setup'; uri: string; codes: readonly string[]; unanswered?: boolean }
  | { kind: 'codes'; codes: readonly string[] };

type PasswordAction = 'enable' | 'disable' | 'regenerate';

/**
 * What the form sends besides the password: a code from the authenticator app or a backup code,
 * once the server asked for one; or nothing, for New backup codes after signing in with the last
 * backup code ("No backup codes left?").
 */
type SecondFactor = { kind: 'none' } | { kind: 'code'; code: string } | { kind: 'no-codes-left' };

/**
 * A change that replaces the session ran past its limit with no answer (lib/session-replace). Its
 * request runs on, so the change may still go through: the form says it cannot tell yet.
 */
const STILL_RUNNING = 'STILL_RUNNING';

/** The API's answer to a code for a signed-in user whose two-factor is already on. */
const ALREADY_ON = 'TWO_FACTOR_ALREADY_ON';

async function asErrorLike(run: () => Promise<{ error: AuthErrorLike | null }>) {
  try {
    return (await run()).error;
  } catch (error) {
    return error instanceof ReplaceStillRunning
      ? ({ status: 0, code: STILL_RUNNING } satisfies AuthErrorLike)
      : ({ status: 0 } satisfies AuthErrorLike);
  }
}

/** Read out by screen readers when the flow moves on, since focus alone does not say why. */
const PHASE_ANNOUNCEMENT: Record<Phase['kind'], string> = {
  idle: '',
  setup: 'Scan the code with your authenticator app, then enter the code it shows.',
  codes: 'Two-factor is on. Your backup codes are shown below. Save them now.',
};

/** Two-factor sign-in: set up with a password check, verify, backup codes, and turn off. */
export function SecuritySection() {
  const session = authClient.useSession();
  const queryClient = useQueryClient();
  const { show, toast } = useToast();
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const [busy, setBusy] = useState(false);
  const [passwordError, setPasswordError] = useState<string | undefined>();
  const [codeError, setCodeError] = useState<string | undefined>();
  // Shown once the server asks for a code to turn two-factor off or make new backup codes (its
  // TWO_FACTOR_STEP_UP switch), never before: with the switch off nothing changes here.
  const [codeAsked, setCodeAsked] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const enabled = session.data?.user.twoFactorEnabled === true;
  const announcement = PHASE_ANNOUNCEMENT[phase.kind];

  /**
   * The header that opens one two-factor change, after the password and the code are checked:
   * `{}` when the server has not asked for a code, or null when the check failed (its message is
   * shown, and the password kept when only the code needs another try).
   */
  async function stepUpHeaders(
    action: 'disable' | 'regenerate',
    password: string,
    second: SecondFactor,
  ): Promise<{ headers: Record<string, string> | null; keepPassword: boolean }> {
    if (second.kind === 'none') return { headers: {}, keepPassword: false };
    try {
      const token = await stepUpTwoFactor(
        action === 'disable' ? 'disable' : 'generate-backup-codes',
        password,
        second.kind === 'code' ? second.code : undefined,
      );
      return { headers: { [STEP_UP_HEADER]: token }, keepPassword: false };
    } catch (error) {
      const failure =
        error instanceof ApiError
          ? stepUpErrorMessage(error)
          : { field: 'form' as const, message: copy.securityFailed };
      if (failure.field === 'password') setPasswordError(failure.message);
      else if (failure.field === 'code') {
        setCodeError(second.kind === 'no-codes-left' ? copy.twoFactorNoCodesLeft : failure.message);
      } else setFormError(failure.message);
      return { headers: null, keepPassword: failure.field !== 'password' };
    }
  }

  /**
   * Runs a change confirmed with the password. Resolves true when the form should keep the typed
   * password: the server asked for a code, or only the code needs another try.
   */
  async function run(
    action: PasswordAction,
    password: string,
    second: SecondFactor = { kind: 'none' },
  ): Promise<boolean> {
    setBusy(true);
    setFormError(null);
    setPasswordError(undefined);
    setCodeError(undefined);
    let headers: Record<string, string> = {};
    if (action !== 'enable') {
      const opened = await stepUpHeaders(action, password, second);
      if (!opened.headers) {
        setBusy(false);
        return opened.keepPassword;
      }
      headers = opened.headers;
    }
    // Only with a step-up token: otherwise the request is exactly as before.
    const options = Object.keys(headers).length > 0 ? { fetchOptions: { headers } } : {};
    let error: AuthErrorLike | null = null;
    if (action === 'enable') {
      error = await asErrorLike(async () => {
        const { data, error: failure } = await authClient.twoFactor.enable({ password });
        if (data && 'totpURI' in data)
          setPhase({ kind: 'setup', uri: data.totpURI, codes: data.backupCodes });
        return { error: failure };
      });
    } else if (action === 'regenerate') {
      error = await asErrorLike(async () => {
        const { data, error: failure } = await authClient.twoFactor.generateBackupCodes({
          password,
          ...options,
        });
        if (data) setPhase({ kind: 'codes', codes: data.backupCodes });
        return { error: failure };
      });
    } else {
      error = await asErrorLike(async () => {
        const result = await replacingSession(() =>
          authClient.twoFactor.disable({ password, ...options }),
        );
        if (!result.error) {
          setCodeAsked(false);
          show('Two-factor turned off');
          // Better Auth rotates the session when two-factor is turned off.
          void queryClient.invalidateQueries({ queryKey: sessionsKey });
        }
        return { error: result.error };
      });
    }
    if (error?.code === 'EMAIL_NOT_VERIFIED') {
      // Two-factor waits for a confirmed address: mail a fresh link to the account's own address.
      const address = session.data?.user.email;
      const failed = address
        ? await asErrorLike(() => authClient.sendVerificationEmail({ email: address }))
        : { status: 0 };
      setBusy(false);
      setFormError(failed ? copy.confirmEmailFirst : copy.confirmEmailSent);
      return false;
    }
    setBusy(false);
    if (!error) return false;
    if (error.code === STILL_RUNNING) {
      setFormError(copy.twoFactorOffUnconfirmed);
      return false;
    }
    const message = securityErrorMessage(error);
    if (error.code === TWO_FACTOR_CODE_REQUIRED) {
      // The server asks for a code typed for this change: keep the password, show the code field.
      setCodeAsked(true);
      setCodeError(message);
      return true;
    }
    if (error.code === 'INVALID_PASSWORD') setPasswordError(message);
    else setFormError(message);
    return false;
  }

  async function verify(code: string) {
    if (phase.kind !== 'setup') return;
    setBusy(true);
    setFormError(null);
    const error = await asErrorLike(() =>
      replacingSession(() => authClient.twoFactor.verifyTotp({ code })),
    );
    setBusy(false);
    if (error?.code === ALREADY_ON) {
      // Two-factor is on, but nothing here says this setup's backup codes are the live ones: another
      // tab or device may have set it up again or made new codes. They are never shown. After an
      // earlier code of this setup got no answer, that code likely turned it on: point to New
      // backup codes for a set that surely works.
      setFormError(phase.unanswered ? copy.twoFactorOnSaveNewCodes : copy.twoFactorOnElsewhere);
      return;
    }
    if (error) {
      if (error.code === STILL_RUNNING || !error.status) setPhase({ ...phase, unanswered: true });
      setFormError(
        error.code === STILL_RUNNING ? copy.twoFactorOnUnconfirmed : twoFactorErrorMessage(error),
      );
      return;
    }
    // Verifying the first code rotates the session, so the device list needs a refetch.
    void queryClient.invalidateQueries({ queryKey: sessionsKey });
    setPhase({ kind: 'codes', codes: phase.codes });
  }

  return (
    <SettingsSection
      id="security"
      title="Security"
      description="Add a code from your phone to your password, so a stolen password alone cannot sign in."
    >
      {/* Always mounted: a live region only announces changes made after it exists. */}
      <p role="status" className="sr-only">
        {announcement}
      </p>
      <Reveal loading={session.isPending}>
        {session.isPending ? (
          <SecurityBodySkeleton label="Loading security settings" />
        ) : session.error && !session.data ? (
          <QueryStatePanel
            error={session.error}
            onRetry={() => void session.refetch()}
            retrying={session.isRefetching}
            subject="your security settings"
            headingLevel={3}
          />
        ) : phase.kind === 'setup' ? (
          <TotpSetup
            uri={phase.uri}
            pending={busy}
            error={formError}
            onVerify={verify}
            onCancel={() => {
              setPhase({ kind: 'idle' });
              setFormError(null);
            }}
          />
        ) : phase.kind === 'codes' ? (
          <BackupCodes
            codes={phase.codes}
            onNotice={show}
            onDone={() => {
              setPhase({ kind: 'idle' });
              void session.refetch();
            }}
          />
        ) : (
          <PasswordGate
            enabled={enabled}
            busy={busy}
            passwordError={passwordError}
            codeAsked={codeAsked && enabled}
            codeError={codeError}
            formError={formError}
            onRun={run}
          />
        )}
      </Reveal>
      {toast}
    </SettingsSection>
  );
}

interface PasswordGateProps {
  enabled: boolean;
  busy: boolean;
  passwordError: string | undefined;
  /** The server asked for a code: show the code field. */
  codeAsked: boolean;
  codeError: string | undefined;
  formError: string | null;
  onRun: (action: PasswordAction, password: string, second?: SecondFactor) => Promise<boolean>;
}

/**
 * Every change to two-factor asks for the password again, even though the user is signed in. Once
 * the server asks for it, turning two-factor off and new backup codes also need a code.
 */
function PasswordGate({
  enabled,
  busy,
  passwordError,
  codeAsked,
  codeError,
  formError,
  onRun,
}: PasswordGateProps) {
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [localError, setLocalError] = useState<string | undefined>();
  const [localCodeError, setLocalCodeError] = useState<string | undefined>();
  const StatusIcon = enabled ? ShieldCheck : ShieldOff;

  async function submit(action: PasswordAction, { noCodesLeft = false } = {}) {
    if (!password) {
      setLocalError(copy.passwordRequired);
      return;
    }
    setLocalError(undefined);
    setLocalCodeError(undefined);
    const typedCode = code.trim();
    let second: SecondFactor = { kind: 'none' };
    if (codeAsked && action !== 'enable') {
      if (noCodesLeft) second = { kind: 'no-codes-left' };
      else if (typedCode) second = { kind: 'code', code: typedCode };
      else {
        setLocalCodeError(copy.twoFactorCodeNeeded);
        return;
      }
    }
    const typed = password;
    // Never keep the password or the code in state longer than the request needs them, except the
    // password when the server asks for a code, or only the code needs another try.
    setPassword('');
    setCode('');
    if (await onRun(action, typed, second)) setPassword(typed);
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex items-center gap-3">
        <StatusIcon size={22} strokeWidth={1.5} aria-hidden="true" />
        <div className="flex flex-col gap-1">
          <p className="font-semibold text-[15px] leading-none">
            {enabled ? 'Two-factor is on' : 'Two-factor is off'}
          </p>
          <p className="text-[13px] text-[color:var(--muted)] leading-snug">
            {enabled
              ? 'Signing in asks for a code from your authenticator app.'
              : 'Signing in needs only your password.'}
          </p>
        </div>
      </div>
      <form
        className="flex max-w-[400px] flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit(enabled ? 'disable' : 'enable');
        }}
        noValidate
      >
        <Field
          id="security-password"
          name="password"
          type="password"
          label="Confirm your password"
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          error={localError ?? passwordError}
        />
        {codeAsked ? (
          <div className="flex flex-col gap-1.5">
            <Field
              id="security-code"
              name="code"
              label="Two-factor code"
              hint={copy.twoFactorCodeHint}
              autoComplete="one-time-code"
              spellCheck={false}
              autoCapitalize="none"
              value={code}
              onChange={(event) => setCode(event.target.value)}
              error={localCodeError ?? codeError}
            />
            <p className="text-[13px] text-[color:var(--muted)] leading-snug">
              {copy.twoFactorLostHelp}
            </p>
          </div>
        ) : null}
        <FormAlert message={formError} />
        <div className="flex flex-wrap gap-2">
          {enabled ? (
            <>
              <Button type="submit" variant="danger" disabled={busy} aria-busy={busy}>
                Turn off two-factor
              </Button>
              <Button variant="ghost" disabled={busy} onClick={() => void submit('regenerate')}>
                New backup codes
              </Button>
              {codeAsked ? (
                <Button
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void submit('regenerate', { noCodesLeft: true })}
                >
                  No backup codes left?
                </Button>
              ) : null}
            </>
          ) : (
            <Button type="submit" variant="primary" disabled={busy} aria-busy={busy}>
              Set up two-factor
            </Button>
          )}
        </div>
      </form>
    </div>
  );
}
