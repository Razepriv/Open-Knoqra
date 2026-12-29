import type { Database } from '@knoqra/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanAttribution,
  recordSignUpAttribution,
  type SignUpAttribution,
  signUpAttribution,
} from '../src/auth/sign-up-attribution';
import type { ApiExtension } from '../src/extensions';
import { logger } from '../src/lib/logger';

const empty: SignUpAttribution = {
  utmSource: null,
  utmMedium: null,
  utmCampaign: null,
  landingPage: null,
  referrer: null,
};

describe('sign-up attribution', () => {
  afterEach(() => vi.restoreAllMocks());

  it('keeps the UTMs as one clean line each, clipped to 100 characters', () => {
    expect(
      cleanAttribution({
        utmSource: '  LinkedIn ',
        utmMedium: 'social\u0000​ post',
        utmCampaign: 'c'.repeat(150),
      }),
    ).toEqual({
      ...empty,
      utmSource: 'LinkedIn',
      utmMedium: 'social post',
      utmCampaign: 'c'.repeat(100),
    });
  });

  it('keeps the landing page as host and path, never its query or fragment', () => {
    expect(
      cleanAttribution({ landingPage: 'https://knoqra.app/pricing/?utm_source=x&token=1#plans' })
        ?.landingPage,
    ).toBe('knoqra.app/pricing/');
    expect(cleanAttribution({ landingPage: 'knoqra.app/blog/post/' })?.landingPage).toBe(
      'knoqra.app/blog/post/',
    );
    expect(cleanAttribution({ landingPage: '?only=query' })).toBeNull();
  });

  it('keeps the referrer as a host only', () => {
    expect(cleanAttribution({ referrer: 'https://www.Google.com/search?q=knoqra' })?.referrer).toBe(
      'www.google.com',
    );
    expect(cleanAttribution({ referrer: 'news.ycombinator.com' })?.referrer).toBe(
      'news.ycombinator.com',
    );
    expect(cleanAttribution({ referrer: 'not a host <script>' })).toBeNull();
  });

  it('reads nothing from a body that is not an object, or holds no usable value', () => {
    for (const value of [undefined, null, 'utm', 42, ['a'], {}, { utmSource: '   ' }]) {
      expect(cleanAttribution(value)).toBeNull();
    }
    expect(cleanAttribution({ utmSource: 7, landingPage: { a: 1 } })).toBeNull();
  });

  it('reads the attribution of an email sign-up only', () => {
    const body = { attribution: { utmSource: 'x' } };
    expect(signUpAttribution({ path: '/sign-up/email', body })?.utmSource).toBe('x');
    expect(signUpAttribution({ path: '/sign-in/email', body })).toBeNull();
    expect(signUpAttribution(null)).toBeNull();
  });

  it('hands it to each extension that keeps it, and never throws', async () => {
    const seen: string[] = [];
    const failing: ApiExtension = {
      name: 'failing',
      recordSignUpAttribution: async () => {
        throw new Error('database down');
      },
    };
    const keeping: ApiExtension = {
      name: 'keeping',
      recordSignUpAttribution: async (_db, signUp) => {
        seen.push(`${signUp.userId}:${signUp.attribution.utmSource}`);
      },
    };
    const error = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const attribution = { ...empty, utmSource: 'google' };
    await recordSignUpAttribution(
      { EXTENSIONS: [failing, keeping] },
      {} as Database,
      'usr_1',
      attribution,
    );
    expect(seen).toEqual(['usr_1:google']);
    expect(error).toHaveBeenCalledWith(
      'auth.attribution_record_failed',
      expect.objectContaining({ userId: 'usr_1', extension: 'failing' }),
    );
    await recordSignUpAttribution({ EXTENSIONS: [keeping] }, {} as Database, 'usr_2', null);
    expect(seen).toEqual(['usr_1:google']);
  });
});
