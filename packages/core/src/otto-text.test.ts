import { describe, expect, it } from 'vitest';
import { cleanOttoText } from './otto-text';

const ID = (n: number) => `te_${n.toString(16).padStart(32, '0')}`;

describe('cleanOttoText', () => {
  it('removes a ref with the space before it', () => {
    expect(cleanOttoText(`Geoff called [${ID(1)}].`)).toBe('Geoff called.');
    expect(cleanOttoText(`Geoff called [${ID(1)}]`)).toBe('Geoff called');
  });

  it('removes comma lists and runs of refs', () => {
    expect(cleanOttoText(`Two calls [${ID(1)}, ${ID(2)}] today.`)).toBe('Two calls today.');
    expect(cleanOttoText(`Two calls [${ID(1)}][${ID(2)}] [ct_123] today.`)).toBe(
      'Two calls today.',
    );
  });

  it('removes refs split by commas, semicolons or "and", and brackets that held only refs', () => {
    const refs = Array.from({ length: 13 }, (_, i) => `[${ID(i + 1)}]`).join(', ');
    expect(cleanOttoText(`- 13 missed calls from Asha ${refs}`)).toBe(
      '- 13 missed calls from Asha',
    );
    expect(cleanOttoText(`Asha called twice [${ID(1)}], [${ID(2)}].`)).toBe('Asha called twice.');
    expect(cleanOttoText(`Asha called twice [${ID(1)}]; [${ID(2)}].`)).toBe('Asha called twice.');
    expect(cleanOttoText(`Asha called [${ID(1)}] and [${ID(2)}].`)).toBe('Asha called.');
    expect(cleanOttoText(`Two calls from Asha ([${ID(1)}], [${ID(2)}]).`)).toBe(
      'Two calls from Asha.',
    );
    expect(cleanOttoText(`Geoff called ([${ID(1)}]).`)).toBe('Geoff called.');
    expect(cleanOttoText(`Geoff (called [${ID(1)}]) today`)).toBe('Geoff (called) today');
    expect(cleanOttoText(`Geoff called [${ID(1)}]and left`)).toBe('Geoff called and left');
    expect(cleanOttoText(`Sources: [${ID(1)}], [${ID(2)}]`)).toBe('Sources:');
    expect(cleanOttoText(`Geoff called\n[${ID(2)}] Asha texted`)).toBe('Geoff called\nAsha texted');
    // A comma that belongs to the sentence stays.
    expect(cleanOttoText(`Geoff called [${ID(1)}], then Asha texted.`)).toBe(
      'Geoff called, then Asha texted.',
    );
  });

  it('removes a list with a comma before "and", and keeps a sentence comma before "and"', () => {
    expect(cleanOttoText(`Asha called [${ID(1)}], [${ID(2)}], and [${ID(3)}].`)).toBe(
      'Asha called.',
    );
    expect(cleanOttoText(`Asha called [${ID(1)}], and [${ID(2)}].`)).toBe('Asha called.');
    expect(cleanOttoText(`Asha called three times ([${ID(1)}], [${ID(2)}], and [${ID(3)}]).`)).toBe(
      'Asha called three times.',
    );
    expect(cleanOttoText(`Asha called [${ID(1)}], and Bob texted [${ID(2)}].`)).toBe(
      'Asha called, and Bob texted.',
    );
  });

  it('removes refs in round brackets next to other refs', () => {
    expect(cleanOttoText(`- 2 missed calls from Asha ([${ID(1)}]) [${ID(2)}]`)).toBe(
      '- 2 missed calls from Asha',
    );
    expect(cleanOttoText(`Asha called [${ID(1)}] ([${ID(2)}]) and asked for a quote.`)).toBe(
      'Asha called and asked for a quote.',
    );
    expect(cleanOttoText(`Asha called ([${ID(1)}]) ([${ID(2)}]).`)).toBe('Asha called.');
  });

  it('leaves no space before the danda and other scripts’ sentence marks', () => {
    expect(cleanOttoText(`आशा जी, आपका बिल तैयार है [${ID(1)}]। कृपया आज भुगतान करें [${ID(2)}]।`)).toBe(
      'आशा जी, आपका बिल तैयार है। कृपया आज भुगतान करें।',
    );
    expect(cleanOttoText(`- आशा के 3 मिस्ड कॉल [${ID(1)}], [${ID(2)}]।`)).toBe('- आशा के 3 मिस्ड कॉल।');
    expect(cleanOttoText(`اس نے کال کی [${ID(1)}]۔`)).toBe('اس نے کال کی۔');
  });

  it('drops a line that holds only refs without leaving a blank line', () => {
    expect(
      cleanOttoText(
        `- 13 missed calls from Asha\n  [${ID(1)}], [${ID(2)}]\n- Ravi paid ₹4,500\n  [${ID(3)}]`,
      ),
    ).toBe('- 13 missed calls from Asha\n- Ravi paid ₹4,500');
    expect(cleanOttoText(`Asha called.\n[${ID(1)}]\nRavi texted.`)).toBe(
      'Asha called.\nRavi texted.',
    );
    // A blank line the model wrote stays.
    expect(cleanOttoText(`Asha called.\n\n[${ID(1)}]\n\nRavi texted.`)).toBe(
      'Asha called.\n\nRavi texted.',
    );
  });

  it('removes a ref list shortened with an ellipsis', () => {
    expect(
      cleanOttoText(`- 13 missed calls from Asha [${ID(1)}], [${ID(2)}], …, [${ID(13)}]`),
    ).toBe('- 13 missed calls from Asha');
    expect(cleanOttoText(`- 13 missed calls from Asha [${ID(1)}], [${ID(2)}], ...`)).toBe(
      '- 13 missed calls from Asha',
    );
    expect(cleanOttoText(`- 13 missed calls from Asha [${ID(1)}, ${ID(2)}, ...]`)).toBe(
      '- 13 missed calls from Asha',
    );
    // An ellipsis that belongs to the sentence stays.
    expect(cleanOttoText(`Asha called [${ID(1)}]... then hung up`)).toBe(
      'Asha called... then hung up',
    );
    expect(cleanOttoText(`Asha called ([${ID(1)}], [${ID(2)}], …).`)).toBe('Asha called.');
    expect(cleanOttoText(`Asha called 13 times ([${ID(1)}], …).`)).toBe('Asha called 13 times.');
    expect(cleanOttoText(`- Asha called\n  [${ID(1)}], …\n- Ravi texted`)).toBe(
      '- Asha called\n- Ravi texted',
    );
  });

  it('keeps the ellipsis of a list the model wrote', () => {
    expect(
      cleanOttoText(`Unpaid invoices: #101 [${ID(1)}], #102 [${ID(2)}], …, #113 [${ID(3)}].`),
    ).toBe('Unpaid invoices: #101, #102, …, #113.');
    expect(cleanOttoText(`Callers today: Asha [${ID(1)}], Ravi [${ID(2)}], …`)).toBe(
      'Callers today: Asha, Ravi, …',
    );
    expect(cleanOttoText(`Asha called [${ID(1)}], ... then hung up`)).toBe(
      'Asha called, ... then hung up',
    );
  });

  it('leaves no space inside a closing quote', () => {
    expect(cleanOttoText(`Asha wrote "please call me back [${ID(1)}]".`)).toBe(
      'Asha wrote "please call me back".',
    );
    expect(cleanOttoText(`- Her last text: "Can you resend the invoice? [${ID(1)}]"`)).toBe(
      '- Her last text: "Can you resend the invoice?"',
    );
    expect(cleanOttoText(`Geoff said “I'll pay Friday [${ID(1)}]” and hung up`)).toBe(
      "Geoff said “I'll pay Friday” and hung up",
    );
    expect(cleanOttoText(`She said [${ID(1)}] "hi" twice`)).toBe('She said "hi" twice');
    // Letters in other scripts still keep their space.
    expect(cleanOttoText(`आशा ने फोन किया [${ID(1)}]और लिखा`)).toBe('आशा ने फोन किया और लिखा');
  });

  it('leaves brackets that are not refs', () => {
    expect(cleanOttoText('See [the plan] and [1] for details')).toBe(
      'See [the plan] and [1] for details',
    );
  });

  it('removes bold and heading marks', () => {
    expect(cleanOttoText('**Heads up** and __this__ too')).toBe('Heads up and this too');
    expect(cleanOttoText('## Summary\n### Calls')).toBe('Summary\nCalls');
    expect(cleanOttoText('snake__case__name stays')).toBe('snake__case__name stays');
  });

  it('turns * bullets into - bullets and leaves the others', () => {
    expect(cleanOttoText('* one\n  * two\n- three\n• four')).toBe(
      '- one\n  - two\n- three\n• four',
    );
  });

  it('tidies spaces, empty bullets and blank lines', () => {
    expect(cleanOttoText('Call him back , please  now   \n\n\n\n- \n•\n- real')).toBe(
      'Call him back, please now\n\n- real',
    );
    expect(cleanOttoText(`- [${ID(3)}]\n- Reply to Asha [${ID(4)}]`)).toBe('- Reply to Asha');
  });

  it('cleans the catch-up an owner saw in the app', () => {
    const raw = [
      '**Draft digest — since 2026-12-03T16:38:34.539Z**',
      '',
      'Most important first:',
      `- 1 missed call from Geoff [${ID(10)}]`,
      `- Geoff left a message about the invoice [${ID(11)}]`,
      `* A call transcript entry for Geoff is also listed, with no transcript content shown in the source. [${ID(12)}]`,
    ].join('\n');
    expect(cleanOttoText(raw)).toBe(
      [
        'Draft digest — since 2026-12-03T16:38:34.539Z',
        '',
        'Most important first:',
        '- 1 missed call from Geoff',
        '- Geoff left a message about the invoice',
        '- A call transcript entry for Geoff is also listed, with no transcript content shown in the source.',
      ].join('\n'),
    );
  });

  it('is idempotent', () => {
    const once = cleanOttoText(`**Hi** [${ID(1)}]\n\n\n* a`);
    expect(cleanOttoText(once)).toBe(once);
  });

  describe('partial', () => {
    it('hides a ref that is not finished yet', () => {
      expect(cleanOttoText('Geoff called [te_9f', { partial: true })).toBe('Geoff called');
      expect(cleanOttoText('Geoff called [', { partial: true })).toBe('Geoff called');
      expect(cleanOttoText('Geoff called [te_', { partial: true })).toBe('Geoff called');
      expect(cleanOttoText(`Calls [${ID(1)}, ct_1`, { partial: true })).toBe('Calls');
      expect(cleanOttoText(`Calls [${ID(1)}][te_9`, { partial: true })).toBe('Calls');
      for (const tail of [', .', ', ..', ', ...', ', …', '; …']) {
        expect(cleanOttoText(`Calls [${ID(1)}${tail}`, { partial: true })).toBe('Calls');
      }
    });

    it('keeps a bracket that cannot be a ref, and a finished ref is gone as usual', () => {
      expect(cleanOttoText('Call [Geoff Smith', { partial: true })).toBe('Call [Geoff Smith');
      expect(cleanOttoText(`Called [${ID(1)}] and`, { partial: true })).toBe('Called and');
    });

    it('hides a half-written bold mark', () => {
      expect(cleanOttoText('Hello *', { partial: true })).toBe('Hello');
      expect(cleanOttoText('**Heads', { partial: true })).toBe('Heads');
    });

    it('does not hide anything without the option', () => {
      expect(cleanOttoText('Geoff called [te_9f')).toBe('Geoff called [te_9f');
    });

    it('stays fast on long runs of separators that end in more text', () => {
      const inputs = [
        `Pick one [${' ; '.repeat(40)}] then call`,
        `Asha sent the form [name${', '.repeat(60)}] today.`,
        `x [a${',   '.repeat(40)}] today.`,
        `Asha wrote [${' , '.repeat(40)}!`,
      ];
      for (const input of inputs) {
        const started = performance.now();
        cleanOttoText(input, { partial: true });
        cleanOttoText(input);
        expect(performance.now() - started).toBeLessThan(50);
      }
    });
  });
});
