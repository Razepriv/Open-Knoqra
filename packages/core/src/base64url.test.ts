import { describe, expect, it } from 'vitest';
import { base64UrlEncode } from './base64url';

describe('base64UrlEncode', () => {
  it('uses the URL-safe alphabet and drops the padding', () => {
    expect(base64UrlEncode(new Uint8Array([0xfb, 0xff, 0xfe]))).toBe('-__-');
    expect(base64UrlEncode(new Uint8Array([1]))).toBe('AQ');
    expect(base64UrlEncode(new Uint8Array())).toBe('');
  });
});
