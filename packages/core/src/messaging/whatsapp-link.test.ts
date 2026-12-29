import { describe, expect, it } from 'vitest';
import {
  WHATSAPP_LINK_TEXT_MAX,
  whatsappButtonSnippet,
  whatsappLink,
  whatsappLinkTextProblem,
} from './whatsapp-link';

describe('whatsappLink', () => {
  it('makes a wa.me link from the digits and the encoded text', () => {
    expect(whatsappLink('+12025550100', 'Hi, I have a question & more')).toBe(
      'https://wa.me/12025550100?text=Hi%2C%20I%20have%20a%20question%20%26%20more',
    );
  });

  it('leaves the text off when there is none', () => {
    expect(whatsappLink('+919876543210', '  ')).toBe('https://wa.me/919876543210');
  });

  it('refuses a number that is not a full international number', () => {
    expect(whatsappLink('2025550100', 'Hi')).toBeNull();
    expect(whatsappLink('+0123456789', 'Hi')).toBeNull();
    expect(whatsappLink('', 'Hi')).toBeNull();
  });

  it('refuses text over the limit', () => {
    const long = 'a'.repeat(WHATSAPP_LINK_TEXT_MAX + 1);
    expect(whatsappLinkTextProblem(long)).toMatch(/300/);
    expect(whatsappLink('+12025550100', long)).toBeNull();
    expect(whatsappLinkTextProblem('a'.repeat(WHATSAPP_LINK_TEXT_MAX))).toBeNull();
  });
});

describe('whatsappButtonSnippet', () => {
  it('is a plain link with no script, and escapes what it was given', () => {
    const html = whatsappButtonSnippet(
      'https://wa.me/12025550100?text=a%22b&x=<y>',
      'Say "hi" <now>',
    );
    expect(html.startsWith('<a href="https://wa.me/12025550100')).toBe(true);
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).not.toMatch(/<script|<img|<svg|onclick/i);
    expect(html).toContain('&amp;x=&lt;y&gt;');
    expect(html).toContain('Say &quot;hi&quot; &lt;now&gt;</a>');
    expect(html.match(/</g)?.length).toBe(2);
  });

  it('labels the button "on WhatsApp" and never uses an em dash', () => {
    const html = whatsappButtonSnippet('https://wa.me/12025550100');
    expect(html).toContain('Message us on WhatsApp');
    expect(html).not.toMatch(/—/);
  });
});
