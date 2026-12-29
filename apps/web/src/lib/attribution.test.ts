import { afterEach, describe, expect, it } from 'vitest';
import {
  attributionOf,
  captureAttribution,
  firstTouchOn,
  resetAttribution,
  signUpAttribution,
} from './attribution';

// Off unless the build sets VITE_FIRST_TOUCH=on: nothing is noted or sent until the privacy
// policy covers it.
describe('the first-touch switch', () => {
  it('is off in a build that does not set it', () => {
    expect(firstTouchOn()).toBe(false);
  });

  it('is on only for `on`', () => {
    expect(firstTouchOn('on')).toBe(true);
    expect(firstTouchOn(' ON ')).toBe(true);
    for (const value of [undefined, '', 'off', 'yes', 'true', '1']) {
      expect(firstTouchOn(value)).toBe(false);
    }
  });
});

/** A sessionStorage stand-in. */
function memoryStorage(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
  };
}

const FROM_SITE =
  'https://app.knoqra.app/sign-up?utm_source=linkedin&utm_medium=social&utm_campaign=dec&landing=knoqra.app%2Fpricing%2F&referrer=www.linkedin.com';

describe('sign-up attribution in the Desk', () => {
  afterEach(() => resetAttribution());

  it("reads the site's parameters from the sign-up link", () => {
    expect(attributionOf(FROM_SITE, 'https://knoqra.app/pricing/')).toEqual({
      utmSource: 'linkedin',
      utmMedium: 'social',
      utmCampaign: 'dec',
      landingPage: 'knoqra.app/pricing/',
      referrer: 'www.linkedin.com',
    });
  });

  it('counts a visit straight to the Desk by its first path segment and the sending site', () => {
    expect(
      attributionOf(
        'https://app.knoqra.app/invite/tokenabcdefghijklmnop?x=1',
        'https://mail.example.com/inbox',
      ),
    ).toEqual({ landingPage: 'app.knoqra.app/invite', referrer: 'mail.example.com' });
    // The KNOQRA site and the Desk itself are never the referrer.
    expect(attributionOf('https://app.knoqra.app/sign-up', 'https://knoqra.app/')).toEqual({
      landingPage: 'app.knoqra.app/sign-up',
    });
    expect(attributionOf('https://app.knoqra.app/', 'https://app.knoqra.app/sign-in')).toEqual({
      landingPage: 'app.knoqra.app/',
    });
  });

  it('keeps each value one clean line, clipped', () => {
    const href = `https://app.knoqra.app/sign-up?utm_source=%20a%0Ab&utm_campaign=${'c'.repeat(150)}`;
    expect(attributionOf(href, '')).toEqual({
      utmSource: 'a b',
      utmCampaign: 'c'.repeat(100),
      landingPage: 'app.knoqra.app/sign-up',
    });
  });

  it('keeps the page and the sending site of a campaign link straight to the Desk', () => {
    expect(
      attributionOf(
        'https://app.knoqra.app/sign-up?utm_source=linkedin&utm_medium=paid',
        'https://www.linkedin.com/',
      ),
    ).toEqual({
      utmSource: 'linkedin',
      utmMedium: 'paid',
      landingPage: 'app.knoqra.app/sign-up',
      referrer: 'www.linkedin.com',
    });
  });

  it("lets the site's touch replace a bare one the Desk noted first, never a campaign", () => {
    const storage = memoryStorage();
    captureAttribution('https://app.knoqra.app/sign-in', 'https://knoqra.app/', storage);
    expect(signUpAttribution()).toEqual({ landingPage: 'app.knoqra.app/sign-in' });
    resetAttribution();
    captureAttribution(FROM_SITE, '', storage);
    expect(signUpAttribution()?.utmSource).toBe('linkedin');
    // Now from the site: a later Desk page or another site link never replaces it.
    resetAttribution();
    captureAttribution(FROM_SITE.replace('linkedin&', 'google&'), '', storage);
    expect(signUpAttribution()?.utmSource).toBe('linkedin');

    const campaign = memoryStorage();
    captureAttribution('https://app.knoqra.app/sign-up?utm_source=ads', '', campaign);
    resetAttribution();
    captureAttribution(FROM_SITE, '', campaign);
    expect(signUpAttribution()?.utmSource).toBe('ads');
  });

  it('keeps the first touch of the tab: a later page never replaces it', () => {
    const storage = memoryStorage();
    captureAttribution(FROM_SITE, '', storage);
    expect(signUpAttribution()?.utmSource).toBe('linkedin');
    resetAttribution();
    captureAttribution('https://app.knoqra.app/sign-up?utm_source=google', '', storage);
    expect(signUpAttribution()?.utmSource).toBe('linkedin');
  });

  it('works without storage, and ignores a stored value that is not one', () => {
    captureAttribution(FROM_SITE, '', null);
    expect(signUpAttribution()?.utmCampaign).toBe('dec');
    resetAttribution();
    captureAttribution(FROM_SITE, '', memoryStorage({ 'kq-first-touch': '[1,2]' }));
    expect(signUpAttribution()?.utmCampaign).toBe('dec');
    const throwing = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
    };
    resetAttribution();
    captureAttribution(FROM_SITE, '', throwing);
    expect(signUpAttribution()?.utmSource).toBe('linkedin');
  });
});
