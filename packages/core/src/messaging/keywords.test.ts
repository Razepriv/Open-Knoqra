import { describe, expect, it } from 'vitest';
import { classifyKeyword } from './keywords';

describe('classifyKeyword', () => {
  it.each([
    [' stop. ', 'stop'],
    ['Stop!', 'stop'],
    ['unsubscribe', 'stop'],
    ['STOPALL', 'stop'],
    ['cancel', 'stop'],
    ['end', 'stop'],
    ['quit', 'stop'],
    ['optout', 'stop'],
    ['revoke', 'stop'],
    ['Unstop', 'start'],
    ['START', 'start'],
    ['  ?start;: ', 'start'],
    ['HELP', 'help'],
    ['help', 'help'],
    ['  Help  ', 'help'],
    ['hElP?', 'help'],
    ['info', 'help'],
    [' INFO. ', 'help'],
  ])('%j -> %s', (body, expected) => {
    expect(classifyKeyword(body)).toBe(expected);
  });
  it.each([
    'please stop by later',
    'stopp',
    '',
    '   ',
    '...',
    'STOP STOP',
    'help me',
    'HELP HELP',
    'information',
  ])('%j -> null', (body) => {
    expect(classifyKeyword(body)).toBeNull();
  });
});
