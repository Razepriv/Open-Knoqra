import type { components } from '@knoqra/api-client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, throwIfFailed } from './api';
import {
  type CredentialSource,
  editionProvidesNumbers,
  GET_NUMBER_ANCHOR,
  GET_NUMBER_LABEL,
  offersOwnProvider,
  type PhoneLine,
  parseSetupStep,
  phoneLine,
  SETUP_STEPS,
  type SetupStep,
  stepOnNumbersPage,
  wizardSteps,
} from './setup-steps';

export {
  type CredentialSource,
  editionProvidesNumbers,
  GET_NUMBER_ANCHOR,
  GET_NUMBER_LABEL,
  offersOwnProvider,
  type PhoneLine,
  parseSetupStep,
  phoneLine,
  SETUP_STEPS,
  type SetupStep,
  stepOnNumbersPage,
  wizardSteps,
};

export type Setup = components['schemas']['Setup'];
export type SetupCheck = components['schemas']['SetupCheck'];
export type UpdateSetup = components['schemas']['UpdateSetup'];

export const SETUP_STEP_LABELS: Record<SetupStep, string> = {
  connect: 'Connect Telnyx',
  number: 'Choose a number',
  audio: 'Test audio',
  test_call: 'Test call',
};

export const setupKey = ['setup'] as const;

/**
 * `/setup`, or `/setup?step=<step>` to open a particular step. When the edition provides numbers,
 * the connect and number steps are the Numbers page's panel instead.
 */
export function setupPath(step?: SetupStep): string {
  if (step && stepOnNumbersPage(step)) return `/numbers#${GET_NUMBER_ANCHOR}`;
  return step ? `/setup?step=${step}` : '/setup';
}

/**
 * Whether the Desk offers actions on the workspace's own phone provider account, such as buying or
 * syncing numbers through it, or its balance. Never for a managed connection (one the edition
 * provisioned with its numbers: its account is not the workspace's). Otherwise always in the
 * open-source build, and where the edition provides numbers, only once the workspace's own
 * credential check passes.
 */
export function ownProviderActions(
  setup: Pick<Setup, 'credentialSource'> & { checks: readonly Pick<SetupCheck, 'id' | 'status'>[] },
): boolean {
  if (setup.credentialSource === 'managed') return false;
  if (!editionProvidesNumbers()) return true;
  return setup.checks.find((check) => check.id === 'credential')?.status === 'pass';
}

/** The first step the wizard shows in this build that is not done yet, or null when all are. */
export function firstStepToDo(setup: Pick<Setup, 'steps'>): SetupStep | null {
  const done = (step: SetupStep) => setup.steps.find((item) => item.id === step)?.done ?? false;
  return wizardSteps().find((step) => !done(step)) ?? null;
}

/**
 * Where the wizard resumes, in the shape `initialStep` reads. When the edition provides numbers,
 * the server's `currentStep` still counts the connect and number steps, which stay undone there:
 * the wizard resumes at its own first step not done instead (its first step once all are done),
 * and a `lastStep` it no longer shows is dropped.
 */
export function resumePoint(
  setup: Pick<Setup, 'currentStep' | 'lastStep' | 'steps'>,
): Pick<Setup, 'currentStep' | 'lastStep'> {
  if (!editionProvidesNumbers()) {
    return { currentStep: setup.currentStep, lastStep: setup.lastStep };
  }
  const steps = wizardSteps();
  return {
    currentStep: firstStepToDo(setup) ?? steps[0] ?? null,
    lastStep: setup.lastStep && steps.includes(setup.lastStep) ? setup.lastStep : null,
  };
}

/** Where the wizard opens: the URL's step, else where the person left off, else the first step not done. */
export function initialStep(
  fromUrl: SetupStep | undefined,
  setup: Pick<Setup, 'currentStep' | 'lastStep'>,
): SetupStep {
  return fromUrl ?? setup.lastStep ?? setup.currentStep ?? 'connect';
}

/**
 * The step to write into a bare `/setup` URL. A visit stays on the step it opened on: saving a step
 * changes the server's `currentStep`, and that must not move the person off the step they are on.
 */
export function stepToPin(
  fromUrl: SetupStep | undefined,
  setup: Pick<Setup, 'currentStep' | 'lastStep'>,
): SetupStep | undefined {
  return fromUrl ? undefined : initialStep(undefined, setup);
}

export function nextStep(step: SetupStep): SetupStep | undefined {
  return SETUP_STEPS[SETUP_STEPS.indexOf(step) + 1];
}

/** The server words its credential check differently for the fake provider; development only. */
export function isFakeProvider(setup: Pick<Setup, 'checks'>): boolean {
  const check = setup.checks.find((item) => item.id === 'credential');
  return check?.detail.includes('fake provider') ?? false;
}

/** The setup progress and checks; `enabled: false` leaves them unfetched until another caller asks. */
export function useSetup({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: setupKey,
    enabled,
    queryFn: async ({ signal }) =>
      throwIfFailed(await api.GET('/api/v1/setup', { signal }), 'Could not load your setup.'),
  });
}

/**
 * The signed-in workspace's `phoneLine`. The open-source build answers at once and fetches nothing;
 * where the edition provides numbers it reads the setup (one query, shared with every other
 * reader), with `pending` true until that arrives so a caller can hold its outline instead of
 * flashing the wrong words.
 */
export function usePhoneLine(): { line: PhoneLine; pending: boolean } {
  const provides = editionProvidesNumbers();
  const setup = useSetup({ enabled: provides });
  if (!provides) return { line: 'own_provider', pending: false };
  return { line: phoneLine(setup.data?.credentialSource), pending: setup.isPending };
}

export function useUpdateSetup() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (update: UpdateSetup): Promise<Setup> =>
      throwIfFailed(
        await api.PATCH('/api/v1/setup', { body: update }),
        'Could not save your setup progress.',
      ),
    onSuccess: (setup) => {
      queryClient.setQueryData(setupKey, setup);
    },
  });
}
