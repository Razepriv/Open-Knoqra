import { Button } from '@knoqra/ui';
import { useQuery } from '@tanstack/react-query';
import { Check, PlugZap, ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import { useMe } from '../../lib/api';
import {
  type ApprovalRequest,
  approvedScope,
  clientDisplayName,
  scopeLabel,
} from '../../lib/oauth-connect';
import { AuthLayout } from '../auth-layout';
import { FormAlert } from '../form-alert';

async function loadClientName(clientId: string): Promise<string> {
  const response = await fetch(
    `/api/auth/oauth2/public-client?client_id=${encodeURIComponent(clientId)}`,
    { credentials: 'same-origin' },
  );
  if (!response.ok) throw new Error('unknown client');
  const body = (await response.json()) as { client_name?: unknown };
  return clientDisplayName(body.client_name);
}

type Step = 'ask' | 'sending' | 'sent' | 'denied';

/**
 * The page an AI agent's connection ends on: the person says whether this agent may work in their
 * workspace. It lists exactly what it can do (and what it cannot), then sends the answer to the API
 * with the signed query, which sends the browser back to the agent.
 */
export function ConnectApproval({ request, search }: { request: ApprovalRequest; search: string }) {
  const me = useMe();
  const client = useQuery({
    queryKey: ['oauth-client', request.clientId],
    queryFn: () => loadClientName(request.clientId),
    retry: false,
  });
  const [step, setStep] = useState<Step>('ask');
  const [error, setError] = useState<string | null>(null);

  async function decide(accept: boolean) {
    setStep('sending');
    setError(null);
    try {
      const response = await fetch('/api/auth/oauth2/consent', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          accept,
          scope: approvedScope(request),
          oauth_query: search.replace(/^\?/, ''),
        }),
      });
      const body = (await response.json().catch(() => null)) as { url?: string } | null;
      if (!response.ok || !body?.url) throw new Error('failed');
      setStep(accept ? 'sent' : 'denied');
      window.location.assign(body.url);
    } catch {
      setStep('ask');
      setError('That did not go through. Start the connection again from the app.');
    }
  }

  const name = client.data ?? 'An app';
  const workspace = me.data?.organization.name ?? 'your workspace';
  const busy = step === 'sending';

  return (
    <AuthLayout
      headline="You decide what it can do."
      lede="An app wants to work in KNOQRA for you. It only gets what you approve here, and you can take it back."
      eyebrow="Connect an app"
      title={name === 'An app' ? 'Connect an app' : `Connect ${name}`}
      footer={<span>Only approve apps you started the connection from.</span>}
    >
      {client.isError ? (
        <FormAlert message="This connection link is not valid. Start it again from the app." />
      ) : step === 'sent' || step === 'denied' ? (
        <div role="status" className="flex flex-col gap-4">
          <Check size={28} strokeWidth={1.5} aria-hidden="true" />
          <p className="text-[15px] leading-relaxed">
            {step === 'sent' ? `${name} is connected.` : `${name} was not connected.`}
          </p>
          <p className="text-[14px] text-[color:var(--muted)] leading-relaxed">
            You can close this page and go back to the app.
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-5">
          <p className="text-[15px] leading-relaxed">
            <strong>{name}</strong> asks to work in <strong>{workspace}</strong> as you. It will be
            able to:
          </p>
          <ul className="flex flex-col gap-2 text-[15px]">
            {request.scopes.map((scope) => (
              <li key={scope} className="flex items-start gap-2">
                <PlugZap
                  size={18}
                  strokeWidth={1.5}
                  aria-hidden="true"
                  className="mt-0.5 shrink-0"
                />
                <span>{scopeLabel(scope)}</span>
              </li>
            ))}
          </ul>
          <p className="flex items-start gap-2 text-[14px] text-[color:var(--muted)] leading-relaxed">
            <ShieldCheck
              size={18}
              strokeWidth={1.5}
              aria-hidden="true"
              className="mt-0.5 shrink-0"
            />
            <span>
              It cannot place calls, send messages, spend your balance or change your account. Calls
              are always yours to start.
              {request.stayConnected ? ' It stays connected for up to 30 days without use.' : ''}
            </span>
          </p>
          <FormAlert message={error} />
          <div className="flex flex-col gap-3 sm:flex-row">
            <Button
              type="button"
              variant="primary"
              disabled={busy || client.isPending}
              aria-busy={busy}
              onClick={() => void decide(true)}
              className="h-12 w-full text-[15px]"
            >
              Approve
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={busy || client.isPending}
              onClick={() => void decide(false)}
              className="h-12 w-full text-[15px]"
            >
              Cancel
            </Button>
          </div>
        </div>
      )}
    </AuthLayout>
  );
}
