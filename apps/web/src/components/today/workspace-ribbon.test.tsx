// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceRibbon } from './workspace-ribbon';

/** The router's Link as a plain anchor, so the test reads where each step goes. */
vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, className, children }: { to: string; className?: string; children: ReactNode }) => (
    <a href={to} className={className}>
      {children}
    </a>
  ),
}));

afterEach(cleanup);

describe('WorkspaceRibbon', () => {
  it('links Get a number to the Numbers page, like the other steps', () => {
    render(<WorkspaceRibbon />);
    const getNumber = screen.getByRole('link', { name: 'Get a number' });
    expect(getNumber.getAttribute('href')).toBe('/numbers');
    // Styled as a step, with its phone icon, not as the old greyed-out placeholder.
    const contact = screen.getByRole('link', { name: 'Add your first contact' });
    expect(getNumber.className).toBe(contact.className);
    expect(getNumber.querySelector('svg')).not.toBeNull();
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
  });

  it('no longer shows the unlinked placeholder', () => {
    render(<WorkspaceRibbon />);
    expect(screen.queryByText('Connect a number')).toBeNull();
    expect(screen.queryByText(/Coming in/)).toBeNull();
  });
});
