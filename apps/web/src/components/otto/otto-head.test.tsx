// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OttoMood } from '../../lib/otto';
import { OTTO_LABEL, OttoHead, type OttoHeadProps } from './otto-head';

function stubReducedMotion(reduce: boolean) {
  vi.stubGlobal(
    'matchMedia',
    (media: string) =>
      ({
        matches: reduce && media.includes('reduced-motion'),
        media,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
}

const renderHead = (props: Partial<OttoHeadProps> = {}) =>
  render(createElement(OttoHead, { mood: 'idle', size: 116, ...props }));

/** The named image, and the circle around it that carries the mood. */
function head() {
  const image = screen.getByRole('img', { name: OTTO_LABEL });
  const frame = image.parentElement;
  if (!frame) throw new Error('Otto has no frame');
  return { image, frame };
}

beforeEach(() => stubReducedMotion(false));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('OttoHead', () => {
  it('is the official mascot art in a circle, named for screen readers, at the given size', () => {
    const view = renderHead();
    const { image, frame } = head();
    expect(image.tagName).toBe('IMG');
    expect(image.getAttribute('src')).toMatch(/otto-avatar/);
    expect(image).toHaveProperty('width', 116);
    expect(image).toHaveProperty('height', 116);
    expect(image.className).toMatch(/rounded-full/);
    expect(frame.style.width).toBe('116px');
    expect(frame.style.height).toBe('116px');
    expect(view.container.querySelector('canvas')).toBeNull();
  });

  it('shows each mood on the frame and moves while motion is allowed', () => {
    const view = renderHead();
    expect(head().frame.dataset.motion).toBe('on');
    for (const mood of ['idle', 'listening', 'thinking', 'happy'] satisfies OttoMood[]) {
      view.rerender(createElement(OttoHead, { mood, size: 116 }));
      expect(head().frame.dataset.mood).toBe(mood);
    }
  });

  it('keeps the same box from mood to mood, so nothing shifts', () => {
    const view = renderHead({ mood: 'thinking', size: 80 });
    const before = head().frame.getAttribute('style');
    view.rerender(createElement(OttoHead, { mood: 'happy', size: 80 }));
    expect(head().frame.getAttribute('style')).toBe(before);
  });

  it('is the still image with reduced motion, with the same name', () => {
    stubReducedMotion(true);
    renderHead({ mood: 'thinking' });
    const { image, frame } = head();
    expect(image.tagName).toBe('IMG');
    expect(frame.dataset.motion).toBe('off');
  });

  it('holds still when asked, whatever the motion setting', () => {
    renderHead({ mood: 'happy', still: true });
    expect(head().frame.dataset.motion).toBe('off');
  });
});
