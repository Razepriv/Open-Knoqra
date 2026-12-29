import type { components } from '@knoqra/api-client';
import { deskExtensions } from '../extensions';

/**
 * The setup wizard's steps, the parser for `?step=`, and which steps the wizard shows in this build.
 * Constants and the extension flag only: the setup route's search validation and redirect load with
 * the route tree, so this module must not pull in the API client or queries.
 */

export type SetupStep = NonNullable<components['schemas']['Setup']['currentStep']>;

export const SETUP_STEPS = [
  'connect',
  'number',
  'audio',
  'test_call',
] as const satisfies readonly SetupStep[];

export function parseSetupStep(value: unknown): SetupStep | undefined {
  return SETUP_STEPS.find((step) => step === value);
}

/** The id of the extension's panel on the Numbers page, where getting a number starts. */
export const GET_NUMBER_ANCHOR = 'get-a-number';

/** The steps an edition that provides numbers hands to the Numbers page. */
const NUMBERS_PAGE_STEPS: readonly SetupStep[] = ['connect', 'number'];

/**
 * Whether this build's edition provides phone numbers itself (`DeskExtension.providesNumbers`).
 * False in the open-source build, which has no extensions. Read at render time, never at import.
 */
export function editionProvidesNumbers(): boolean {
  return deskExtensions().some((extension) => extension.providesNumbers === true);
}

/** Whose provider account the workspace's connection is on (`GET /api/v1/setup`), or null for none. */
export type CredentialSource = components['schemas']['Setup']['credentialSource'];

/**
 * How the Desk talks about a workspace's phone line:
 * - `own_provider`: it connects (or has connected) a phone provider account of its own, so the
 *   Desk offers the connector forms and "connect your phone provider" links. Always in the
 *   open-source build, and where the edition provides numbers, for a workspace whose connection is
 *   already its own (it keeps everything as before).
 * - `get_number`: the edition provides numbers and the workspace has none yet: the Desk never asks
 *   it to connect a provider and points to getting a number from the edition instead.
 * - `edition_number`: the edition provides numbers and the workspace runs on one (a managed
 *   connection): nothing to connect, and nothing to get first.
 * A source not known yet (still loading, or failed) counts as having none.
 */
export type PhoneLine = 'own_provider' | 'get_number' | 'edition_number';

export function phoneLine(source: CredentialSource | undefined): PhoneLine {
  if (!editionProvidesNumbers() || source === 'own') return 'own_provider';
  return source === 'managed' ? 'edition_number' : 'get_number';
}

/** Whether the Desk may ask this workspace to connect a phone provider account of its own. */
export function offersOwnProvider(source: CredentialSource | undefined): boolean {
  return phoneLine(source) === 'own_provider';
}

/** The words of every link that takes a workspace without a number to get one from the edition. */
export const GET_NUMBER_LABEL = 'Get a KNOQRA number';

/** Whether `step` is done on the Numbers page in this build, instead of in the wizard. */
export function stepOnNumbersPage(step: SetupStep): boolean {
  return NUMBERS_PAGE_STEPS.includes(step) && editionProvidesNumbers();
}

/** The wizard's steps in this build: all four, or audio and test call when the edition provides numbers. */
export function wizardSteps(): readonly SetupStep[] {
  return editionProvidesNumbers()
    ? SETUP_STEPS.filter((step) => !NUMBERS_PAGE_STEPS.includes(step))
    : SETUP_STEPS;
}
