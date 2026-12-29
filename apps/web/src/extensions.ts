import type { RouteComponent } from '@tanstack/react-router';
import type { ComponentType, ReactNode } from 'react';
import type { Me } from './lib/api';
import type { Call, CallPreflight } from './lib/calls';
import type { TimelineEvent } from './lib/contact360';
import type { NavItem } from './lib/nav-items';
import type { NotificationTarget } from './lib/notification-target';
import type { AppNotification } from './lib/notifications';
import type { UsageSummary } from './lib/usage';

/** A page under the signed-in shell, added as a code-based route (extension-pages.ts). */
export interface DeskPage {
  /** The path under the shell, without a leading slash (`rates` serves `/rates`). */
  path: string;
  /**
   * Shown in the top bar and, as "<title> · KNOQRA", in the browser tab (lib/page-title.ts). A
   * fixed word for the kind of page, never data such as a person's name.
   */
  title: string;
  component: RouteComponent;
  /** The page's own loading outline (the skeleton rule): required, like every route's. */
  pendingComponent: RouteComponent;
}

/**
 * A page outside the signed-in shell, like the sign-in and password reset pages: it opens with or
 * without a session (extension-pages.ts). It must keep the attribution, as `AuthLayout` does.
 */
export interface DeskPublicPage {
  /** The path at the root, without a leading slash (`web-link` serves `/web-link`). */
  path: string;
  /**
   * The browser tab's title, as "<title> · KNOQRA" (lib/page-title.ts). A fixed word for the kind
   * of page, never data from the link it opens (a token, an inviter's name).
   */
  title: string;
  component: RouteComponent;
  /** The page's own loading outline (the skeleton rule): required, like every route's. */
  pendingComponent: RouteComponent;
}

/**
 * What an edition adds to the open-source Desk. Every slot is optional; the core renders its own
 * default where an extension leaves one empty. Core code never imports an extension: the loader
 * below finds it, and finds nothing in the open-source tree. See EDITIONS.md.
 */
export interface DeskExtension {
  name: string;
  pages?: readonly DeskPage[];
  /** Extra links in the rail, after the core's. Each needs its own page in `pages`. */
  navItems?: readonly NavItem[];
  /**
   * In the account menu, under the name and email: lists the user's workspaces and switches
   * between them. Renders nothing when the user has one.
   */
  WorkspaceSwitcher?: ComponentType;
  /** Pages outside the signed-in shell, next to the sign-in page. */
  publicPages?: readonly DeskPublicPage[];
  /** Extra sections at the end of Settings' right-hand column. */
  SettingsSections?: ComponentType<{ me: Me }>;
  /**
   * The wallet panel's funding buttons for owners and admins. `addCredit` is the core's own
   * button (hand-recorded credit), to render as is when the extension has nothing to add.
   */
  WalletFunding?: ComponentType<{ addCredit: ReactNode; onAddCredit: () => void }>;
  /** A line about the destination's price in the dial check, when the preflight carries one. */
  DialRateNote?: ComponentType<{ rate: NonNullable<CallPreflight['rate']> }>;
  /** Extra lines under the Spend chart's legend on the Usage page. */
  SpendNotes?: ComponentType<{ summary: UsageSummary }>;
  /**
   * A panel on the Numbers page: at the end, under the number list, or first, right under the
   * header, when the edition sets `providesNumbers`.
   */
  NumbersPanel?: ComponentType<{ canManage: boolean }>;
  /**
   * The outline of `NumbersPanel` while it loads, drawn first in the Numbers page's loading outline
   * when the edition sets `providesNumbers`, so the page does not shift as it arrives. A leaf like
   * every skeleton: it loads no data.
   */
  NumbersPanelSkeleton?: ComponentType;
  /**
   * The edition provides phone numbers itself (through `NumbersPanel`), so a workspace does not
   * connect its own phone provider to get one. The Desk then hands the setup wizard's connect and
   * number steps to the Numbers page: the panel comes first there, the credential check is left
   * out, and every link to those two steps, and `/setup` opened on either, goes to Numbers instead.
   * The audio and test call steps stay in the wizard. A workspace whose connection is not its own
   * (`credentialSource` other than 'own') is never asked to connect a phone provider anywhere in the
   * Desk: it is pointed to getting a number instead (`phoneLine`). Read through
   * `editionProvidesNumbers()` (lib/setup-steps.ts).
   */
  providesNumbers?: boolean;
  /** The page a notification of the edition's own kinds opens; null when it opens none. */
  notificationTarget?: (
    item: Pick<AppNotification, 'refType' | 'refId'>,
  ) => NotificationTarget | null;
  /** A notice under the top bar on every signed-in page; renders nothing when there is none. */
  ShellBanner?: ComponentType;
  /**
   * WhatsApp enabling through the edition's own platform (for example a hosted signup). It renders
   * in the WhatsApp Enable dialog; `fallback` is the core's bring-your-own steps, to show when the
   * platform path is not available (null for a workspace with no provider account of its own,
   * which has no number to bring), and `onCheck` looks for the new number now.
   */
  WhatsAppSignup?: ComponentType<{ fallback: ReactNode; onCheck: () => void; checking: boolean }>;
  /**
   * Inside the live call panel, under the timer, while the call is live here (`useCallSession`
   * gives its audio streams). Renders nothing when there is nothing to show.
   */
  LiveCallAudio?: ComponentType<{ call: Call }>;
  /**
   * Extra round buttons in the live call panel's controls, between Keypad and Hang up, while the
   * call is live here. Renders nothing when there is nothing to add.
   */
  LiveCallControls?: ComponentType<{ call: Call }>;
  /** Under the live call panel on the Calls page, for the call in progress or just ended. */
  CallScreenPanel?: ComponentType<{ call: Call }>;
  /**
   * The Transcripts tab of the Calls panel: every call transcript and voicemail transcript in one
   * list. The tab shows only when an edition fills this slot.
   */
  CallTranscriptsPanel?: ComponentType;
  /** Extra buttons on a call in Recents, before Call back. */
  CallRowActions?: ComponentType<{ call: Call }>;
  /** Extra lines at the end of a contact timeline entry (an action on the record it refers to). */
  TimelineEntryExtra?: ComponentType<{ event: TimelineEvent }>;
  /**
   * A panel in the Contact 360 side ribbon, under consent (for example the contact's company and
   * open deals). `readOnly` is true for an archived or merged contact. Renders nothing when empty.
   */
  ContactPanel?: ComponentType<{ contactId: string; readOnly: boolean }>;
}

/**
 * KNOQRA Cloud keeps its Desk code in `apps/web/pro`, which the open-source tree does not have. An
 * eager glob that matches nothing is an empty object, so the public build has no extensions and no
 * reference to the folder survives in its bundle.
 */
const found = import.meta.glob<{ deskExtension: DeskExtension }>('../pro/index.tsx', {
  eager: true,
});

/** The extensions this build carries, in a stable order. Read at render time, never at import. */
export function deskExtensions(): readonly DeskExtension[] {
  return Object.keys(found)
    .sort()
    .map((key) => found[key]?.deskExtension)
    .filter((extension): extension is DeskExtension => extension !== undefined);
}

/** The first extension component filling `slot`, or null for the core's default. */
export function deskSlot<K extends keyof DeskExtension>(
  slot: K,
): NonNullable<DeskExtension[K]> | null {
  for (const extension of deskExtensions()) {
    const value = extension[slot];
    if (value) return value as NonNullable<DeskExtension[K]>;
  }
  return null;
}

/** Every extension's rail links, in a stable order. Read at render time, never at import. */
export function extensionNavItems(): readonly NavItem[] {
  return deskExtensions().flatMap((extension) => extension.navItems ?? []);
}
