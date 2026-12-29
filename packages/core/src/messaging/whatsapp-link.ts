/**
 * The link, QR code and website button that let a customer start a WhatsApp chat with a business
 * first. A `wa.me` link opens a normal 24-hour service window when it is used, so nothing here
 * needs a template. The link holds only the business's own number and the text typed here.
 */

/** The longest prefilled text we offer. WhatsApp takes more; a short opener reads better. */
export const WHATSAPP_LINK_TEXT_MAX = 300;

/** The default opener a customer sends. */
export const WHATSAPP_LINK_DEFAULT_TEXT = 'Hi, I have a question.';

/** The label on the website button. */
export const WHATSAPP_BUTTON_LABEL = 'Message us on WhatsApp';

const E164 = /^\+[1-9]\d{6,14}$/;

/** Why the prefilled text can't be used, or null when it can. */
export function whatsappLinkTextProblem(text: string): string | null {
  if (text.length > WHATSAPP_LINK_TEXT_MAX) {
    return `Keep the text to ${WHATSAPP_LINK_TEXT_MAX} characters.`;
  }
  return null;
}

/**
 * The `wa.me` link for a business number, with the text the customer's message starts with, or null
 * when the number isn't a full international number. An empty text gives a link with no text.
 */
export function whatsappLink(e164: string, text: string): string | null {
  const number = e164.trim();
  if (!E164.test(number)) return null;
  const base = `https://wa.me/${number.slice(1)}`;
  const body = text.trim();
  if (body === '') return base;
  if (whatsappLinkTextProblem(body)) return null;
  return `${base}?text=${encodeURIComponent(body)}`;
}

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/**
 * A snippet for the business's website: a plain link styled as a button. No script, no outside
 * file; it can be pasted into any page. The label says "on WhatsApp" and never uses the name as a
 * verb or the logo, which WhatsApp's brand rules reserve.
 */
export function whatsappButtonSnippet(link: string, label: string = WHATSAPP_BUTTON_LABEL): string {
  const style = [
    'display:inline-block',
    'padding:12px 20px',
    'border-radius:999px',
    'background:#128C7E',
    'color:#ffffff',
    'font:600 16px/1.2 system-ui,sans-serif',
    'text-decoration:none',
  ].join(';');
  return `<a href="${escapeHtml(link)}" target="_blank" rel="noopener noreferrer" style="${style}">${escapeHtml(label)}</a>`;
}
