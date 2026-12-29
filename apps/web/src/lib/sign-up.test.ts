import { describe, expect, it } from 'vitest';
import { safeNext } from './api';
import { inviteFromSearch, signInSearch, signUpBody } from './sign-up';

const TOKEN = 'fixtureabcdefghijklmnopqrstuvwxyzABCDEFGHIJ';
const fields = {
  name: 'Asha',
  email: 'asha@example.test',
  password: 'x'.repeat(12),
  newsletter: false,
  acceptTerms: true,
};

describe('sign-up with an invite', () => {
  it('keeps a token-shaped invite and drops anything else', () => {
    expect(inviteFromSearch({ invite: TOKEN })).toEqual({ invite: TOKEN });
    expect(inviteFromSearch({ invite: 'has spaces in it and more' })).toEqual({});
    expect(inviteFromSearch({ invite: 42 })).toEqual({});
    expect(inviteFromSearch({})).toEqual({});
  });

  it('sends the token as inviteToken only when there is one', () => {
    expect(signUpBody(fields, TOKEN)).toEqual({ ...fields, inviteToken: TOKEN });
    expect(signUpBody(fields, undefined)).toEqual(fields);
  });
});

describe('sign-up attribution', () => {
  it('sends where the visitor came from as attribution only when there is one', () => {
    const attribution = { utmSource: 'linkedin', landingPage: 'knoqra.app/pricing/' };
    expect(signUpBody(fields, undefined, attribution)).toEqual({ ...fields, attribution });
    expect(signUpBody(fields, TOKEN, attribution)).toEqual({
      ...fields,
      inviteToken: TOKEN,
      attribution,
    });
    expect(signUpBody(fields, undefined, null)).toEqual(fields);
  });
});

describe('the sign-in link on sign-up', () => {
  it('carries the invite page as next, and nothing without an invite', () => {
    expect(signInSearch(TOKEN)).toEqual({ next: `/invite/${TOKEN}` });
    expect(signInSearch(undefined)).toEqual({});
  });

  it('is a path sign-in accepts', () => {
    expect(safeNext(signInSearch(TOKEN).next)).toBe(`/invite/${TOKEN}`);
  });
});
