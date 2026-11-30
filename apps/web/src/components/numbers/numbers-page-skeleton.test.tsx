// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeskExtension } from '../../extensions';
import { NumbersPageSkeleton } from './numbers-page-skeleton';

// The open-source build has no extensions; KNOQRA Cloud's sets `providesNumbers`. Each test picks.
const editions = vi.hoisted(() => ({ list: [] as DeskExtension[] }));
vi.mock('../../extensions', () => ({
  deskExtensions: () => editions.list,
  deskSlot: (slot: keyof DeskExtension) =>
    editions.list.find((extension) => extension[slot])?.[slot] ?? null,
}));

afterEach(() => {
  cleanup();
  editions.list = [];
});

function PanelOutline() {
  return <div data-testid="panel-outline" />;
}

const checkRows = () => screen.getAllByRole('status', { name: 'Loading check status' });
const follows = (first: Element, second: Element) =>
  Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);

describe('NumbersPageSkeleton', () => {
  it('draws the six checks and no panel in the open-source build', () => {
    render(<NumbersPageSkeleton />);
    expect(checkRows()).toHaveLength(6);
    expect(screen.queryByTestId('panel-outline')).toBeNull();
  });

  it("keeps an extension's panel outline out when the edition does not provide numbers", () => {
    editions.list = [{ name: 'other', NumbersPanelSkeleton: PanelOutline }];
    render(<NumbersPageSkeleton />);
    expect(screen.queryByTestId('panel-outline')).toBeNull();
    expect(checkRows()).toHaveLength(6);
  });

  it('draws the panel outline first, then five checks, when the edition provides numbers', () => {
    editions.list = [{ name: 'cloud', providesNumbers: true, NumbersPanelSkeleton: PanelOutline }];
    render(<NumbersPageSkeleton />);
    const outline = screen.getByTestId('panel-outline');
    const rows = checkRows();
    expect(rows).toHaveLength(5);
    expect(follows(screen.getByRole('status', { name: 'Loading numbers title' }), outline)).toBe(
      true,
    );
    expect(
      follows(outline, screen.getByRole('status', { name: 'Loading setup checks heading' })),
    ).toBe(true);
    expect(follows(outline, rows[0] as Element)).toBe(true);
  });
});
