/** Visible keyboard focus, shared by every interactive element. */
export const focusRing =
  'focus-visible:outline-2 focus-visible:outline-[color:var(--line)] focus-visible:outline-offset-2';

/**
 * A small text link or button made finger-sized: at least 44px tall below 640px and on a touch
 * screen, with the page's layout and look unchanged (styles.css, .kq-tap). For the signed-out
 * pages' links, such as "Forgot password?" and the footer's "Create an account".
 */
export const tapTarget = 'kq-tap';

/**
 * As tapTarget, 24px tall: for a link inside a sentence whose lines sit close together (the terms
 * links in sign-up's checkbox label), where a 44px target would cover the lines around it. Below
 * 640px a line with such a link is 24px tall, so links on two lines do not overlap.
 */
export const inlineTapTarget = 'kq-tap kq-tap-24';

/**
 * A text link on the signed-out pages, such as the footer's "Sign in" and "Back to sign in": bold,
 * underlined, and finger-sized on a phone (tapTarget).
 */
export const authLink = `font-medium text-[color:var(--text)] underline underline-offset-4 ${tapTarget}`;

/** The round pill used for icon buttons in the top bar and rail. */
export const iconPill = `flex shrink-0 cursor-pointer items-center justify-center rounded-full border border-[color:var(--pillBorder)] bg-[color:var(--pill)] text-[color:var(--text)] [box-shadow:var(--pillShadow)] ${focusRing}`;

/**
 * A text pill button, as used for secondary actions. As a toggle (`aria-pressed`), the pressed one
 * is outlined and tinted so the choice shows at a glance.
 */
export const textPill = `inline-flex h-[34px] cursor-pointer items-center gap-2 rounded-full border border-[color:var(--pillBorder)] bg-[color:var(--pill)] px-3 font-medium text-[13px] text-[color:var(--text)] leading-none [box-shadow:var(--pillShadow)] aria-pressed:border-[color:var(--line)] aria-pressed:bg-[color-mix(in_srgb,var(--accent)_24%,var(--pill))] aria-pressed:font-semibold disabled:cursor-not-allowed disabled:opacity-50 ${focusRing}`;

/** Floating menu and popover surface. */
export const menuSurface =
  'z-50 min-w-[220px] rounded-[22px] border border-[color:var(--panelBorder)] bg-[color:var(--shell)] p-2 text-[color:var(--text)] [box-shadow:var(--panelShadow)]';

export const menuItem = `flex cursor-pointer items-center gap-2 rounded-[14px] px-3 py-2.5 font-medium text-[14px] outline-none data-[highlighted]:bg-[color:var(--pressed)] data-[disabled]:opacity-50 ${focusRing}`;

/** The dimmed backdrop behind a dialog or drawer. */
export const dialogOverlay = 'fixed inset-0 z-40 bg-[color:var(--page)] opacity-70';
