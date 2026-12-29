import {
  type StarterKey,
  type StarterTemplate,
  starterBusinessProblem,
  starterPreview,
  starterWebsite,
} from '@knoqra/core';
import { Button } from '@knoqra/ui';
import { useState } from 'react';
import { ApiError } from '../../lib/api';
import { useAddStarters, type WhatsAppStarterResult } from '../../lib/inbox';
import { Field } from '../field';
import { FormAlert } from '../form-alert';

export interface StarterOfferProps {
  /** The starters the workspace doesn't have yet. */
  starters: readonly StarterTemplate[];
  /** The name to write into the text at first: the WhatsApp display name or the workspace's. */
  business: string;
  /** True when the WhatsApp number is live: Meta reviews them. False in the sandbox. */
  live: boolean;
  onHide: () => void;
}

const OUTCOME: Record<WhatsAppStarterResult['outcome'], string> = {
  added: '',
  skipped: 'Skipped',
  failed: 'Not added',
};

/**
 * The starter templates, offered when WhatsApp is connected and never sent unasked: an owner or
 * admin ticks the ones they want, checks the business name and adds them with one click.
 */
export function StarterOffer({ starters, business: initial, live, onHide }: StarterOfferProps) {
  const [business, setBusiness] = useState(initial);
  const [website, setWebsite] = useState('');
  const [picked, setPicked] = useState<ReadonlySet<StarterKey>>(
    () =>
      new Set(
        starters
          .filter((s) => s.button !== 'link' && (live || s.button !== 'call'))
          .map((s) => s.key),
      ),
  );
  const [results, setResults] = useState<WhatsAppStarterResult[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const add = useAddStarters();

  const businessProblem = business.trim() === '' ? null : starterBusinessProblem(business);
  const wantsSite = picked.has('follow_up');
  const site = wantsSite && website.trim() !== '' ? starterWebsite(website) : null;
  const ready =
    picked.size > 0 &&
    business.trim() !== '' &&
    !businessProblem &&
    (!wantsSite || site?.ok === true);

  function toggle(key: StarterKey, on: boolean) {
    setPicked((current) => {
      const next = new Set(current);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  }

  async function onAdd() {
    if (!ready || add.isPending) return;
    setError(null);
    try {
      const answer = await add.mutateAsync({
        keys: starters.filter((s) => picked.has(s.key)).map((s) => s.key),
        business: business.trim(),
        website: wantsSite ? website.trim() : null,
      });
      setResults(answer.results);
    } catch (caught) {
      setError(
        caught instanceof ApiError ? caught.message : 'We could not add the starters. Try again.',
      );
    }
  }

  if (results) {
    return (
      <section
        aria-label="Starter templates"
        className="flex flex-col gap-3 rounded-[18px] border border-[color:var(--panelBorder)] p-4"
      >
        <h3 className="font-semibold text-[14px]">Starter templates</h3>
        <ul className="flex flex-col gap-1" aria-live="polite">
          {results.map((result) => (
            <li
              key={result.key}
              className={`text-[13px] leading-snug ${
                result.outcome === 'failed' ? 'text-[color:var(--danger-text)]' : ''
              }`}
            >
              {result.outcome === 'added'
                ? live
                  ? `${result.name}: sent to Meta for review.`
                  : `${result.name}: saved.`
                : `${result.name}: ${OUTCOME[result.outcome].toLowerCase()}. ${result.message ?? ''}`}
            </li>
          ))}
        </ul>
        <div className="flex justify-end">
          <Button variant="ghost" onClick={onHide}>
            Done
          </Button>
        </div>
      </section>
    );
  }

  return (
    <section
      aria-label="Starter templates"
      className="flex flex-col gap-4 rounded-[18px] border border-[color:var(--panelBorder)] p-4"
    >
      <div className="flex flex-col gap-1">
        <h3 className="font-semibold text-[14px]">Starter templates</h3>
        <p className="text-[13px] text-[color:var(--muted)] leading-snug">
          {live
            ? "Ready-made templates written to Meta's rules. Tick the ones you want and we'll send them to Meta for review. Nothing is sent to anyone."
            : "Ready-made templates written to Meta's rules. Your WhatsApp is in the sandbox, so they're saved at once."}
        </p>
      </div>
      <FormAlert message={error} />
      <Field
        id="so-business"
        label="Business name in the messages"
        maxLength={60}
        value={business}
        error={businessProblem}
        onChange={(event) => setBusiness(event.target.value)}
      />
      <ul className="flex flex-col gap-3">
        {starters.map((starter) => {
          const needsLive = starter.button === 'call' && !live;
          const id = `so-${starter.key}`;
          return (
            <li key={starter.key} className="flex items-start gap-3">
              <input
                id={id}
                type="checkbox"
                checked={picked.has(starter.key)}
                disabled={needsLive}
                onChange={(event) => toggle(starter.key, event.target.checked)}
                aria-describedby={`${id}-text ${id}-note`}
                className="mt-[3px] size-[16px] accent-[color:var(--accent)]"
              />
              <div className="flex min-w-0 flex-col gap-1">
                <label htmlFor={id} className="cursor-pointer font-medium text-[13.5px]">
                  {starter.name}
                  <span className="font-normal text-[12px] text-[color:var(--muted)]">
                    {starter.category === 'marketing' ? ' · Marketing' : ' · Utility'}
                  </span>
                </label>
                <p
                  id={`${id}-text`}
                  className="whitespace-pre-wrap break-words text-[13px] leading-[1.45]"
                >
                  {starterPreview(starter, business)}
                </p>
                <p id={`${id}-note`} className="text-[12px] text-[color:var(--muted)] leading-snug">
                  {needsLive ? 'Needs a live WhatsApp number for its call button.' : starter.note}
                </p>
              </div>
            </li>
          );
        })}
      </ul>
      {wantsSite ? (
        <Field
          id="so-website"
          label="Your website, for the See details button"
          hint="Like acme.com. You type the rest of the link each time you send."
          spellCheck={false}
          value={website}
          error={site && !site.ok ? site.reason : null}
          onChange={(event) => setWebsite(event.target.value)}
        />
      ) : null}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onHide}>
          Not now
        </Button>
        <Button
          variant="primary"
          disabled={!ready || add.isPending}
          aria-busy={add.isPending}
          onClick={() => void onAdd()}
        >
          {picked.size > 0
            ? `Add ${picked.size === 1 ? 'it' : `these ${picked.size}`}`
            : 'Add these'}
        </Button>
      </div>
    </section>
  );
}
