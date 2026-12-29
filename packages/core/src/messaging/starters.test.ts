import { describe, expect, it } from 'vitest';
import {
  STARTERS,
  starterBusinessProblem,
  starterOf,
  starterPreview,
  starterWebsite,
} from './starters';

describe('starter templates', () => {
  it('puts the business name into each text and shows the blanks in words', () => {
    expect(STARTERS.map((s) => s.key)).toEqual([
      'missed_call',
      'follow_up',
      'hello',
      'continue_chat',
    ]);
    const missed = starterOf('missed_call');
    expect(missed && starterPreview(missed, 'Acme Dental')).toBe(
      'Hi, this is Acme Dental. We saw a missed call from you on [when the call came in]. Tell us here what you need, or use the call button to try us again.',
    );
    const hello = starterOf('hello');
    expect(hello?.category).toBe('marketing');
    expect(hello?.reachesUs).toBe(false);
    expect(hello && starterPreview(hello, 'Acme')).toMatch(/^Hi \[first name\], it's Acme\./);
  });

  it('never uses an em dash in the wording', () => {
    for (const starter of STARTERS) {
      expect(starter.body('Acme')).not.toMatch(/—/);
      expect(starter.note).not.toMatch(/—/);
    }
  });

  it('checks the business name with a plain reason', () => {
    expect(starterBusinessProblem('Acme Dental')).toBeNull();
    expect(starterBusinessProblem('  ')).toBe('Add your business name.');
    expect(starterBusinessProblem('Acme {{1}}')).toMatch(/can't have/);
    expect(starterBusinessProblem('Acme\nDental')).toMatch(/one line/);
    expect(starterBusinessProblem('acme.com')).toMatch(/Leave links out/);
    expect(starterBusinessProblem('x'.repeat(61))).toMatch(/60 characters/);
  });

  it('turns a website into its https address', () => {
    expect(starterWebsite('acme.example')).toEqual({ ok: true, origin: 'https://acme.example' });
    expect(starterWebsite('https://Acme.example/about?x=1')).toEqual({
      ok: true,
      origin: 'https://acme.example',
    });
    expect(starterWebsite('http://acme.example')).toMatchObject({ ok: false });
    expect(starterWebsite('')).toMatchObject({ ok: false });
    expect(starterWebsite('not a site')).toMatchObject({ ok: false });
    expect(starterWebsite('ftp://acme.example')).toMatchObject({ ok: false });
  });
});
