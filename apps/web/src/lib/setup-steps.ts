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
