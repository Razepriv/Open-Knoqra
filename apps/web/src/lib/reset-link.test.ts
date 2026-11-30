import { describe, expect, it } from 'vitest';
import { resetLinkFrom } from './reset-link';

describe('resetLinkFrom', () => {
  it('reads the token from the fragment of the emailed link', () => {
    expect(resetLinkFrom({}, 'token=abc123')).toEqual({ token: 'abc123' });
    expect(resetLinkFrom({}, '#token=abc123')).toEqual({ token: 'abc123' });
  });

  it('still reads the token an older link brought in the query', () => {
    expect(resetLinkFrom({ token: 'old456' }, '')).toEqual({ token: 'old456' });
  });

  it("keeps Better Auth's error from an older link", () => {
    expect(resetLinkFrom({ error: 'INVALID_TOKEN' }, '')).toEqual({ error: 'INVALID_TOKEN' });
  });

  it('prefers the fragment when both carry a token', () => {
    expect(resetLinkFrom({ token: 'old456' }, 'token=abc123')).toEqual({ token: 'abc123' });
  });

  it('finds nothing in an empty or unrelated fragment', () => {
    expect(resetLinkFrom({}, '')).toEqual({});
    expect(resetLinkFrom({}, '#main')).toEqual({});
    expect(resetLinkFrom({}, 'token=')).toEqual({});
  });
});
