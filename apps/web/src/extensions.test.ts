import type { ComponentType } from 'react';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  type DeskExtension,
  type DeskPublicPage,
  deskExtensions,
  extensionNavItems,
} from './extensions';
import type { NavItem } from './lib/nav-items';

describe('Desk extension slots', () => {
  it('declares the team slots', () => {
    expectTypeOf<DeskExtension['navItems']>().toEqualTypeOf<readonly NavItem[] | undefined>();
    expectTypeOf<DeskExtension['WorkspaceSwitcher']>().toEqualTypeOf<ComponentType | undefined>();
    expectTypeOf<DeskExtension['publicPages']>().toEqualTypeOf<
      readonly DeskPublicPage[] | undefined
    >();
    expectTypeOf<DeskExtension['ContactPanel']>().toEqualTypeOf<
      ComponentType<{ contactId: string; readOnly: boolean }> | undefined
    >();
  });

  it('lists the nav items this build carries', () => {
    expect(extensionNavItems()).toEqual(deskExtensions().flatMap((e) => e.navItems ?? []));
  });
});
