import {
  WHATSAPP_LINK_DEFAULT_TEXT,
  whatsappButtonSnippet,
  whatsappLink,
  whatsappLinkTextProblem,
} from '@knoqra/core';
import { Button, Panel } from '@knoqra/ui';
import { Copy, Download } from 'lucide-react';
import { toDataURL, toString as toSvg } from 'qrcode';
import { useEffect, useId, useState } from 'react';
import { formatPhone } from '../../lib/contacts';
import type { PhoneNumber } from '../../lib/numbers';
import { focusRing } from '../../lib/ui-classes';
import { Field } from '../field';
import { sectionHeading } from '../usage/usage-layout';

/** The WhatsApp numbers a customer can start a chat with. */
export function linkableNumbers(numbers: readonly PhoneNumber[]): PhoneNumber[] {
  return numbers.filter(
    (number) =>
      number.capabilities.whatsapp && number.status !== 'inactive' && whatsappLink(number.e164, ''),
  );
}

// A QR code must stay dark on light to scan, whatever the theme is.
const QR_COLORS = { dark: '#131916', light: '#FFFFFF' };

function download(href: string, filename: string) {
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
}

function useCopy() {
  const [copied, setCopied] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const run = async (what: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(what);
      setFailed(false);
    } catch {
      setCopied(null);
      setFailed(true);
    }
  };
  return { copied, failed, run };
}

/** The words above the cards, on the Numbers page and in Settings alike. */
export const WHATSAPP_LINK_COPY = {
  title: 'Let people message you first',
  description:
    'Put the link, the QR code or the button on your website, receipts or shop window. Anyone who uses it starts a chat with this number, and you can reply for 24 hours without a template.',
};

/** One WhatsApp number's link, QR code and website button (the Numbers page and Settings). */
export function WhatsAppNumberLinkCard({ number }: { number: PhoneNumber }) {
  const id = useId();
  const [text, setText] = useState(WHATSAPP_LINK_DEFAULT_TEXT);
  const [qr, setQr] = useState<string | null>(null);
  const [qrFailed, setQrFailed] = useState(false);
  const copy = useCopy();
  const problem = whatsappLinkTextProblem(text);
  const link = whatsappLink(number.e164, text);

  useEffect(() => {
    if (!link) return;
    let cancelled = false;
    toDataURL(link, { margin: 1, width: 192, color: QR_COLORS }).then(
      (url) => {
        if (!cancelled) {
          setQr(url);
          setQrFailed(false);
        }
      },
      () => {
        if (!cancelled) setQrFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [link]);

  const label = formatPhone(number.e164);
  const snippet = link ? whatsappButtonSnippet(link) : '';
  const filename = `whatsapp-${number.e164.slice(1)}`;

  const downloadSvg = async () => {
    if (!link) return;
    const svg = await toSvg(link, { type: 'svg', margin: 2, color: QR_COLORS });
    const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
    download(url, `${filename}.svg`);
    URL.revokeObjectURL(url);
  };
  const downloadPng = async () => {
    if (!link) return;
    download(
      await toDataURL(link, { margin: 2, width: 1024, color: QR_COLORS }),
      `${filename}.png`,
    );
  };

  return (
    <div
      className="flex flex-col gap-5 rounded-[22px] border border-[color:var(--panelBorder)] p-4"
      data-testid={`whatsapp-link-${number.id}`}
    >
      <h3 className="font-medium text-[15px]">{label}</h3>
      <Field
        id={`${id}-text`}
        label="What the message starts with"
        hint="People can change it before they send."
        value={text}
        error={problem}
        onChange={(event) => setText(event.target.value)}
        autoComplete="off"
      />
      <div className="flex flex-wrap items-start gap-5">
        <div className="flex flex-col gap-3">
          <div
            className="flex size-[192px] items-center justify-center overflow-hidden rounded-2xl bg-white"
            data-testid="whatsapp-qr"
          >
            {qr && link ? (
              <img
                src={qr}
                width={192}
                height={192}
                alt={`QR code that opens a WhatsApp chat with ${label}`}
              />
            ) : (
              <p className="px-4 text-center text-[13px] text-[#131916]">
                {qrFailed ? 'Could not make the code.' : link ? 'Making the code…' : 'No code yet.'}
              </p>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="ghost" onClick={() => void downloadSvg()} disabled={!link}>
              <Download size={15} strokeWidth={1.75} aria-hidden="true" />
              SVG
            </Button>
            <Button variant="ghost" onClick={() => void downloadPng()} disabled={!link}>
              <Download size={15} strokeWidth={1.75} aria-hidden="true" />
              PNG
            </Button>
          </div>
        </div>
        <div className="flex min-w-[260px] flex-1 flex-col gap-4">
          <div className="flex flex-col gap-2">
            <label htmlFor={`${id}-link`} className="font-medium text-[13px]">
              Link
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <input
                id={`${id}-link`}
                readOnly
                value={link ?? ''}
                onFocus={(event) => event.currentTarget.select()}
                className={`h-12 min-w-0 flex-1 rounded-2xl border border-[color:var(--panelBorder)] bg-[color:var(--cell)] px-4 font-[family-name:var(--font-mono)] text-[13px] text-[color:var(--text)] ${focusRing}`}
              />
              <Button
                variant="ghost"
                onClick={() => link && void copy.run('link', link)}
                disabled={!link}
              >
                <Copy size={15} strokeWidth={1.75} aria-hidden="true" />
                {copy.copied === 'link' ? 'Copied' : 'Copy link'}
              </Button>
            </div>
          </div>
          <div className="flex flex-col gap-2">
            <label htmlFor={`${id}-snippet`} className="font-medium text-[13px]">
              Button for your website
            </label>
            <textarea
              id={`${id}-snippet`}
              readOnly
              rows={4}
              value={snippet}
              onFocus={(event) => event.currentTarget.select()}
              className={`w-full resize-none rounded-2xl border border-[color:var(--panelBorder)] bg-[color:var(--cell)] px-4 py-3 font-[family-name:var(--font-mono)] text-[12px] text-[color:var(--text)] leading-snug ${focusRing}`}
            />
            <div>
              <Button
                variant="ghost"
                onClick={() => snippet && void copy.run('snippet', snippet)}
                disabled={!snippet}
              >
                <Copy size={15} strokeWidth={1.75} aria-hidden="true" />
                {copy.copied === 'snippet' ? 'Copied' : 'Copy button'}
              </Button>
            </div>
          </div>
          {copy.failed ? (
            <p role="alert" className="text-[13px] text-[color:var(--danger-text)]">
              Could not copy. Select the text and copy it by hand.
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * A link, a QR code and a button for the website that let a customer message the business first.
 * Anyone who uses one starts a chat on this number, which opens WhatsApp's 24-hour window for
 * replies, so no template is needed.
 */
export function WhatsAppLinkCard({ numbers }: { numbers: readonly PhoneNumber[] }) {
  const list = linkableNumbers(numbers);
  if (list.length === 0) return null;
  return (
    <section aria-labelledby="whatsapp-link-heading">
      <Panel className="flex flex-col gap-4 p-5 sm:p-6">
        <div className="flex flex-col gap-1">
          <h2 id="whatsapp-link-heading" className={sectionHeading}>
            {WHATSAPP_LINK_COPY.title}
          </h2>
          <p className="max-w-[60ch] text-[14px] text-[color:var(--muted)] leading-relaxed">
            {WHATSAPP_LINK_COPY.description}
          </p>
        </div>
        {list.map((number) => (
          <WhatsAppNumberLinkCard key={number.id} number={number} />
        ))}
      </Panel>
    </section>
  );
}
