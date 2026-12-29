import { WEB_ORIGIN } from './ports';

/**
 * Browser storage every E2E context starts with: the one-time "Never miss a call" card has been
 * answered, as it is for a person who has used the Desk before. Headless Chromium reports
 * notification permission as "default", so without this the card would sit over every page the
 * specs and the visual baselines look at. The product is unchanged: the card's own spec
 * (calls-background.spec.ts) removes the key to see it.
 */
export const PROMPT_ANSWERED_STORAGE = {
  cookies: [],
  origins: [
    {
      origin: WEB_ORIGIN,
      localStorage: [{ name: 'knoqra.callNotificationsPrompt', value: 'done' }],
    },
  ],
};
