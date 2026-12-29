import { Button, Reveal } from '@knoqra/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Fingerprint, KeyRound } from 'lucide-react';
import { useState } from 'react';
import { ApiError } from '../../lib/api';
import { copy, passkeyAddErrorMessage, stepUpErrorMessage } from '../../lib/auth-errors';
import { relativeTime } from '../../lib/format';
import {
  createPasskey,
  listPasskeys,
  type Passkey,
  type PendingPasskey,
  passkeysKey,
  passkeysSupported,
  preparePasskey,
  removePasskey,
} from '../../lib/passkeys';
import { loadFailed } from '../../lib/query-state';
import { stepUpTwoFactor, TWO_FACTOR_CODE_REQUIRED } from '../../lib/two-factor-step-up';
import { Field } from '../field';
import { FormAlert } from '../form-alert';
import { PasskeysBodySkeleton } from '../skeletons/settings-skeleton';
import { QueryStatePanel } from '../states/state-panel';
import { useToast } from '../use-toast';
import { SettingsSection } from './section';

/** Where adding a passkey is. The password lives in the form only, never in this state. */
type Step = { kind: 'idle' } | { kind: 'password' } | { kind: 'device'; pending: PendingPasskey };

/** Passkeys: list, add (password first, then the device), remove. */
export function PasskeysSection() {
  const queryClient = useQueryClient();
  const { show, toast } = useToast();
  const [step, setStep] = useState<Step>({ kind: 'idle' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [passwordError, setPasswordError] = useState<string | undefined>();
  const [codeError, setCodeError] = useState<string | undefined>();
  // Shown once the server asks for a two-factor code to add a passkey (its TWO_FACTOR_STEP_UP
  // switch), never before: with the switch off nothing changes here.
  const [codeAsked, setCodeAsked] = useState(false);
  const supported = passkeysSupported();
  const passkeys = useQuery({ queryKey: passkeysKey, queryFn: listPasskeys, staleTime: 0 });

  const remove = useMutation({
    mutationFn: removePasskey,
    onSuccess: async () => {
      setError(null);
      await queryClient.invalidateQueries({ queryKey: passkeysKey });
      show('Passkey removed');
    },
    onError: () => setError(copy.passkeyRemoveFailed),
  });

  function cancel() {
    setStep({ kind: 'idle' });
    setError(null);
    setPasswordError(undefined);
    setCodeError(undefined);
    setCodeAsked(false);
  }

  /**
   * The step-up token for adding a passkey, once the server asked for a code: the password and the
   * code are checked first (`POST /api/v1/me/two-factor/step-up`). Undefined when no code was
   * asked for; null when the check failed (its message is shown, and `keepPassword` says whether
   * the typed password stays for another try).
   */
  async function stepUpToken(
    password: string,
    code: string | undefined,
  ): Promise<{ token: string | null | undefined; keepPassword: boolean }> {
    if (!codeAsked || !code) return { token: undefined, keepPassword: false };
    try {
      return { token: await stepUpTwoFactor('add-passkey', password, code), keepPassword: false };
    } catch (failure) {
      const where =
        failure instanceof ApiError
          ? stepUpErrorMessage(failure)
          : { field: 'form' as const, message: copy.passkeyAddFailed };
      if (where.field === 'password') setPasswordError(where.message);
      else if (where.field === 'code') setCodeError(where.message);
      else setError(where.message);
      // Only a wrong code leaves the password worth keeping: the next code is all that is left.
      return { token: null, keepPassword: where.field === 'code' };
    }
  }

  /** Resolves true when the form should keep the typed password: only the code needs typing. */
  async function confirm(password: string, code?: string): Promise<boolean> {
    setBusy(true);
    setError(null);
    setPasswordError(undefined);
    setCodeError(undefined);
    const opened = await stepUpToken(password, code);
    if (opened.token === null) {
      setBusy(false);
      return opened.keepPassword;
    }
    const { pending, error: failure } = await preparePasskey(password, opened.token);
    setBusy(false);
    if (pending) {
      setCodeAsked(false);
      setStep({ kind: 'device', pending });
      return false;
    }
    const message = passkeyAddErrorMessage(failure ?? {});
    if (failure?.code === TWO_FACTOR_CODE_REQUIRED) {
      // The server asks for a code typed for this passkey: keep the password, show the code field.
      setCodeAsked(true);
      setCodeError(message);
      return true;
    }
    if (failure?.code === 'INVALID_PASSWORD') setPasswordError(message);
    else setError(message);
    return false;
  }

  async function create(pending: PendingPasskey) {
    setBusy(true);
    setError(null);
    const { error: failure } = await createPasskey(pending);
    setBusy(false);
    // The server used up the typed password whatever happened: a retry starts from the password.
    setStep({ kind: failure ? 'password' : 'idle' });
    if (failure) {
      setError(passkeyAddErrorMessage(failure));
      return;
    }
    await queryClient.invalidateQueries({ queryKey: passkeysKey });
    show('Passkey added');
  }

  const rows = passkeys.data ?? [];

  return (
    <SettingsSection
      id="passkeys"
      title="Passkeys"
      description="Sign in with Face ID, a fingerprint or your device PIN instead of your password. Your face or fingerprint never leaves your device."
    >
      <Reveal loading={passkeys.isPending}>
        {passkeys.isPending ? (
          // Most accounts have none yet: one line, the height of "No passkeys yet."
          <PasskeysBodySkeleton label="Loading your passkeys" />
        ) : loadFailed(passkeys) ? (
          <QueryStatePanel
            error={passkeys.error}
            onRetry={() => void passkeys.refetch()}
            retrying={passkeys.isFetching}
            subject="your passkeys"
            headingLevel={3}
          />
        ) : rows.length === 0 ? (
          <p className="text-[14px] text-[color:var(--muted)]">No passkeys yet.</p>
        ) : (
          <ul aria-label="Your passkeys" className="flex flex-col gap-2">
            {rows.map((row) => (
              <PasskeyItem
                key={row.id}
                row={row}
                busy={remove.isPending}
                onRemove={() => remove.mutate(row.id)}
              />
            ))}
          </ul>
        )}
      </Reveal>
      {step.kind === 'password' ? (
        <PasswordStep
          busy={busy}
          passwordError={passwordError}
          codeAsked={codeAsked}
          codeError={codeError}
          error={error}
          onConfirm={confirm}
          onCancel={cancel}
        />
      ) : step.kind === 'device' ? (
        <div className="flex max-w-[400px] flex-col gap-4">
          <p role="status" className="text-[14px] leading-relaxed">
            Password confirmed. Your browser will now ask for Face ID, a fingerprint or your device
            PIN.
          </p>
          <FormAlert message={error} />
          <div className="flex flex-wrap gap-2">
            <Button
              variant="primary"
              disabled={busy}
              aria-busy={busy}
              onClick={() => void create(step.pending)}
            >
              <Fingerprint size={16} strokeWidth={1.75} aria-hidden="true" />
              Create the passkey
            </Button>
            <Button variant="ghost" disabled={busy} onClick={cancel}>
              {copy.cancel}
            </Button>
          </div>
        </div>
      ) : (
        <>
          <FormAlert message={error} />
          {supported ? (
            <Button
              variant="ghost"
              className="self-start"
              onClick={() => {
                setError(null);
                setStep({ kind: 'password' });
              }}
            >
              <KeyRound size={16} strokeWidth={1.75} aria-hidden="true" />
              Add a passkey
            </Button>
          ) : (
            <p className="text-[13px] text-[color:var(--muted)]">
              This browser can't make passkeys. Open KNOQRA in an up-to-date browser to add one.
            </p>
          )}
        </>
      )}
      {toast}
    </SettingsSection>
  );
}

interface PasswordStepProps {
  busy: boolean;
  passwordError: string | undefined;
  /** The server asked for a two-factor code to add this passkey. */
  codeAsked: boolean;
  codeError: string | undefined;
  error: string | null;
  /** Resolves true when the password should stay typed (only the code needs another try). */
  onConfirm: (password: string, code?: string) => Promise<boolean>;
  onCancel: () => void;
}

/**
 * Adding a passkey asks for the password again, even though the user is signed in, and a
 * two-factor code too once the server asks for one.
 */
function PasswordStep({
  busy,
  passwordError,
  codeAsked,
  codeError,
  error,
  onConfirm,
  onCancel,
}: PasswordStepProps) {
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [localError, setLocalError] = useState<string | undefined>();
  const [localCodeError, setLocalCodeError] = useState<string | undefined>();
  return (
    <form
      className="flex max-w-[400px] flex-col gap-4"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (!password) {
          setLocalError(copy.passwordRequired);
          return;
        }
        setLocalError(undefined);
        if (codeAsked && !code.trim()) {
          setLocalCodeError(copy.twoFactorCodeNeeded);
          return;
        }
        setLocalCodeError(undefined);
        const typed = codeAsked ? code.trim() : undefined;
        setCode(''); // a code works once: the next try needs the next one
        void onConfirm(password, typed).then((keep) => {
          // Never keep the password in state longer than the request needs it, unless the server
          // asked for a code and the person only has that left to type.
          if (!keep) setPassword('');
        });
      }}
    >
      <Field
        id="passkey-password"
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
            id="passkey-code"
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
      <FormAlert message={error} />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="primary" disabled={busy} aria-busy={busy}>
          Continue
        </Button>
        <Button variant="ghost" disabled={busy} onClick={onCancel}>
          {copy.cancel}
        </Button>
      </div>
    </form>
  );
}

interface PasskeyItemProps {
  row: Passkey;
  busy: boolean;
  onRemove: () => void;
}

function PasskeyItem({ row, busy, onRemove }: PasskeyItemProps) {
  const name = row.name || 'Passkey';
  return (
    <li className="flex items-center gap-3 rounded-2xl border border-[color:var(--panelBorder)] bg-[color:var(--cell)] px-4 py-3 [box-shadow:var(--cellShadow)]">
      <KeyRound size={20} strokeWidth={1.5} aria-hidden="true" className="shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="flex flex-wrap items-center gap-2 font-medium text-[14px] leading-none">
          {name}
          {row.backedUp ? (
            <span className="rounded-full border border-[color:var(--panelBorder)] px-2 py-[3px] text-[11px] text-[color:var(--muted)] leading-none">
              Synced
            </span>
          ) : null}
        </p>
        {row.createdAt ? (
          <p className="font-[family-name:var(--font-mono)] text-[11px] text-[color:var(--muted)] leading-snug">
            Added {relativeTime(row.createdAt)}
          </p>
        ) : null}
      </div>
      <Button
        variant="ghost"
        className="h-9 shrink-0 px-3"
        disabled={busy}
        aria-label={`Remove passkey ${name}`}
        onClick={onRemove}
      >
        Remove
      </Button>
    </li>
  );
}
