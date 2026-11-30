import { describe, expect, it } from 'vitest';
import { summaryText } from './setup-wizard';

describe("the wizard's done screen", () => {
  it('says the provider is connected for a connection of the workspace own', () => {
    expect(summaryText({ credentialSource: 'own' })).toBe(
      'Your phone provider is connected, a number is chosen, your audio works and a test call went through.',
    );
    expect(summaryText({ credentialSource: null })).toContain('Your phone provider is connected');
  });

  it('never says so for a connection the edition manages', () => {
    const text = summaryText({ credentialSource: 'managed' });
    expect(text).toBe('Your number is ready, your audio works and a test call went through.');
    expect(text).not.toMatch(/provider/i);
  });
});
