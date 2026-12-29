import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeskExtension } from '../extensions';
import {
  editionProvidesNumbers,
  firstStepToDo,
  GET_NUMBER_LABEL,
  initialStep,
  isFakeProvider,
  nextStep,
  offersOwnProvider,
  ownProviderActions,
  parseSetupStep,
  phoneLine,
  resumePoint,
  SETUP_STEP_LABELS,
  SETUP_STEPS,
  type SetupStep,
  setupPath,
  stepOnNumbersPage,
  stepToPin,
  wizardSteps,
} from './setup';

// The open-source build has no extensions; KNOQRA Cloud's sets `providesNumbers`. Each test picks.
const editions = vi.hoisted(() => ({ list: [] as DeskExtension[] }));
vi.mock('../extensions', () => ({ deskExtensions: () => editions.list }));

const withNumbers = () => {
  editions.list = [{ name: 'test', providesNumbers: true }];
};

afterEach(() => {
  editions.list = [];
});

/** Setup progress with the given steps done. */
const progress = (done: readonly SetupStep[], lastStep: SetupStep | null = null) => ({
  steps: SETUP_STEPS.map((id) => ({ id, done: done.includes(id) })),
  currentStep: SETUP_STEPS.find((id) => !done.includes(id)) ?? null,
  lastStep,
});

describe('setupPath', () => {
  it('returns the bare path without a step', () => {
    expect(setupPath()).toBe('/setup');
  });
  it.each(SETUP_STEPS)('adds the %s step', (step) => {
    expect(setupPath(step)).toBe(`/setup?step=${step}`);
  });
  it('sends the connect and number steps to Numbers when the edition provides numbers', () => {
    withNumbers();
    expect(setupPath('connect')).toBe('/numbers#get-a-number');
    expect(setupPath('number')).toBe('/numbers#get-a-number');
    expect(setupPath('audio')).toBe('/setup?step=audio');
    expect(setupPath('test_call')).toBe('/setup?step=test_call');
    expect(setupPath()).toBe('/setup');
  });
});

describe('the edition flag', () => {
  it('is off without extensions, and off for an extension that does not set it', () => {
    expect(editionProvidesNumbers()).toBe(false);
    editions.list = [{ name: 'other' }];
    expect(editionProvidesNumbers()).toBe(false);
    expect(wizardSteps()).toEqual(SETUP_STEPS);
    expect(SETUP_STEPS.some(stepOnNumbersPage)).toBe(false);
  });

  it('hands the connect and number steps to Numbers and keeps the rest in the wizard', () => {
    withNumbers();
    expect(editionProvidesNumbers()).toBe(true);
    expect(wizardSteps()).toEqual(['audio', 'test_call']);
    expect(SETUP_STEPS.filter(stepOnNumbersPage)).toEqual(['connect', 'number']);
  });
});

describe('firstStepToDo', () => {
  it('is the first of the four steps not done', () => {
    expect(firstStepToDo(progress([]))).toBe('connect');
    expect(firstStepToDo(progress(['connect']))).toBe('number');
    expect(firstStepToDo(progress(SETUP_STEPS))).toBeNull();
  });
  it('skips the connect and number steps when the edition provides numbers', () => {
    withNumbers();
    expect(firstStepToDo(progress([]))).toBe('audio');
    expect(firstStepToDo(progress(['audio']))).toBe('test_call');
    expect(firstStepToDo(progress(['audio', 'test_call']))).toBeNull();
  });
});

describe('resumePoint', () => {
  it("passes the server's progress through in the open-source build", () => {
    expect(resumePoint(progress([], 'number'))).toEqual({
      currentStep: 'connect',
      lastStep: 'number',
    });
    expect(resumePoint(progress(SETUP_STEPS))).toEqual({ currentStep: null, lastStep: null });
  });
  it('resumes in the wizard steps when the edition provides numbers', () => {
    withNumbers();
    // The server still says `connect`: the wizard opens on its own first step instead.
    expect(resumePoint(progress([], 'number'))).toEqual({ currentStep: 'audio', lastStep: null });
    expect(resumePoint(progress(['audio'], 'audio'))).toEqual({
      currentStep: 'test_call',
      lastStep: 'audio',
    });
    expect(resumePoint(progress(['audio', 'test_call']))).toEqual({
      currentStep: 'audio',
      lastStep: null,
    });
    expect(initialStep(undefined, resumePoint(progress([], 'connect')))).toBe('audio');
    expect(stepToPin(undefined, resumePoint(progress([])))).toBe('audio');
  });
});

describe('SETUP_STEP_LABELS', () => {
  it('names the four steps', () => {
    expect(SETUP_STEP_LABELS).toEqual({
      connect: 'Connect Telnyx',
      number: 'Choose a number',
      audio: 'Test audio',
      test_call: 'Test call',
    });
  });
});

describe('parseSetupStep', () => {
  it('keeps a known step and drops anything else', () => {
    expect(parseSetupStep('audio')).toBe('audio');
    expect(parseSetupStep('nope')).toBeUndefined();
    expect(parseSetupStep(3)).toBeUndefined();
    expect(parseSetupStep(undefined)).toBeUndefined();
  });
});

describe('initialStep', () => {
  it('prefers the URL, then where the person left off, then the first step not done', () => {
    expect(initialStep('audio', { currentStep: 'number', lastStep: 'connect' })).toBe('audio');
    expect(initialStep(undefined, { currentStep: 'connect', lastStep: 'number' })).toBe('number');
    expect(initialStep(undefined, { currentStep: 'number', lastStep: null })).toBe('number');
    expect(initialStep(undefined, { currentStep: null, lastStep: null })).toBe('connect');
  });
});

describe('nextStep', () => {
  it('moves forward and stops at the last step', () => {
    expect(nextStep('connect')).toBe('number');
    expect(nextStep('audio')).toBe('test_call');
    expect(nextStep('test_call')).toBeUndefined();
  });
});

describe('isFakeProvider', () => {
  const check = (detail: string) => ({
    checks: [
      {
        id: 'credential' as const,
        status: 'pass' as const,
        title: 'Telnyx key',
        detail,
        fix: null,
      },
    ],
  });
  it('reads the credential check', () => {
    expect(isFakeProvider(check('Saved. Calls use the fake provider in development.'))).toBe(true);
    expect(isFakeProvider(check('Saved and accepted by Telnyx.'))).toBe(false);
    expect(isFakeProvider({ checks: [] })).toBe(false);
  });
});

describe('stepToPin', () => {
  it('pins the step the visit opened on when the URL names none', () => {
    expect(stepToPin(undefined, { currentStep: 'connect', lastStep: null })).toBe('connect');
    expect(stepToPin(undefined, { currentStep: 'connect', lastStep: 'audio' })).toBe('audio');
  });
  it('leaves a URL step alone', () => {
    expect(stepToPin('number', { currentStep: 'connect', lastStep: null })).toBeUndefined();
  });
});

describe('ownProviderActions', () => {
  const credential = (status: 'pass' | 'fail' | 'pending') => [
    { id: 'credential' as const, status },
  ];

  it('offers them in the open-source build, whatever the credential check says', () => {
    expect(ownProviderActions({ credentialSource: null, checks: credential('fail') })).toBe(true);
    expect(ownProviderActions({ credentialSource: 'own', checks: credential('pass') })).toBe(true);
  });

  it('offers them where the edition provides numbers only for an own credential that passes', () => {
    withNumbers();
    expect(ownProviderActions({ credentialSource: null, checks: credential('fail') })).toBe(false);
    expect(ownProviderActions({ credentialSource: 'own', checks: credential('pending') })).toBe(
      false,
    );
    expect(ownProviderActions({ credentialSource: 'own', checks: credential('pass') })).toBe(true);
  });

  it('never offers them for a connection the edition manages', () => {
    expect(ownProviderActions({ credentialSource: 'managed', checks: credential('pass') })).toBe(
      false,
    );
    withNumbers();
    expect(ownProviderActions({ credentialSource: 'managed', checks: credential('pass') })).toBe(
      false,
    );
  });
});

describe('phoneLine and offersOwnProvider', () => {
  it('asks every workspace to connect its own provider in the open-source build', () => {
    for (const source of [null, 'own', 'managed', undefined] as const) {
      expect(phoneLine(source)).toBe('own_provider');
      expect(offersOwnProvider(source)).toBe(true);
    }
  });

  it('keeps an own connection as it is where the edition provides numbers', () => {
    withNumbers();
    expect(phoneLine('own')).toBe('own_provider');
    expect(offersOwnProvider('own')).toBe(true);
  });

  it('never asks a workspace without its own connection to connect one there', () => {
    withNumbers();
    expect(phoneLine(null)).toBe('get_number');
    // Not known yet (loading, or the setup failed to load) counts as none.
    expect(phoneLine(undefined)).toBe('get_number');
    expect(phoneLine('managed')).toBe('edition_number');
    for (const source of [null, undefined, 'managed'] as const) {
      expect(offersOwnProvider(source)).toBe(false);
    }
  });

  it('names the way to a number after the edition', () => {
    expect(GET_NUMBER_LABEL).toBe('Get a KNOQRA number');
  });
});
