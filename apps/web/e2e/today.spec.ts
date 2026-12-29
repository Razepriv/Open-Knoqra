import { expect, type Page, test } from '@playwright/test';
import { addContact, openFromList, timeline } from './contact-helpers';
import { signUp } from './session';

const weekGrid = (page: Page) => page.getByRole('region', { name: "This week's conversations" });
const widget = (page: Page, name: string) => page.getByRole('region', { name, exact: true });
/** The week's label on screen, in any form: "9 – 15 Nov" or "28 December 2026 – 3 January 2027". */
const weekLabel = (page: Page) =>
  weekGrid(page)
    .getByText(/^\d{1,2}( \w+( \d{4})?)? – \d{1,2} \w+( \d{4})?$/)
    .filter({ visible: true });
const goalRing = (page: Page) => widget(page, "Today's focus").getByRole('img', { name: /of/ });

/**
 * The answer to the next save of Today's layout or goal. The screen changes at once and the save
 * follows, so a test that reloads to check a change waits for it first: a reload drops a save
 * still in flight.
 */
const layoutSaved = (page: Page) =>
  page.waitForResponse(
    (response) =>
      response.request().method() === 'PATCH' && response.url().endsWith('/api/v1/me/today-prefs'),
  );

/** The data-widget keys of the widgets on screen, in the order they are shown. */
const widgetOrder = (page: Page) =>
  page
    .locator('[data-widget]')
    .evaluateAll((nodes) => nodes.map((n) => n.getAttribute('data-widget')));

async function addOpenTask(page: Page, title: string): Promise<void> {
  await page.goto('/tasks');
  await page.getByLabel('Title').fill(title);
  await page.getByRole('button', { name: 'Add task' }).click();
  await expect(page.getByLabel('Title')).toHaveValue('');
}

/**
 * Adds a note to the open contact and waits for its entry in the list. The note box is inside the
 * Timeline region too, so looking there for the words alone finds them before the note is saved,
 * and a page change then drops the save.
 */
async function addNote(page: Page, text: string): Promise<void> {
  await page.getByLabel('Add a note').fill(text);
  await page.getByRole('button', { name: 'Add note' }).click();
  await expect(timeline(page).getByRole('listitem').filter({ hasText: text })).toBeVisible();
}

test('a fresh desk shows an empty week, no streak, the goal ring and nothing up next', async ({
  page,
}) => {
  await signUp(page);
  await expect(
    page.getByRole('heading', { level: 1, name: /Good (morning|afternoon|evening), Ana/ }),
  ).toBeVisible();
  await expect(page.getByText(/^Today · \w+day, \d{1,2} \w+$/)).toBeVisible();

  const grid = weekGrid(page);
  await expect(grid.getByRole('heading', { name: "This week's conversations" })).toBeVisible();
  await expect(grid.getByText('EVERY CHANNEL, ONE ROW PER PERSON')).toBeVisible();
  await expect(weekLabel(page)).toBeVisible();
  await expect(grid.getByText('today', { exact: false }).first()).toBeVisible();
  await expect(grid.getByRole('link', { name: 'Add contact' })).toBeVisible();

  const consistency = widget(page, 'Consistency');
  await expect(consistency.getByText('0', { exact: true })).toBeVisible();
  await expect(consistency.getByText('working-day streak')).toBeVisible();
  // A weekend today never counts, so it says so instead (as the heatmap cell below does).
  await expect(
    consistency.getByText(
      /^(Today is open\. One logged outcome keeps it going\.|Weekend\. Your streak picks up on Monday\.)$/,
    ),
  ).toBeVisible();
  await expect(consistency.getByRole('img', { name: /^Today · (pending|weekend)$/ })).toBeVisible();
  await expect(goalRing(page)).toHaveAccessibleName('0 of 6 outcomes today');
  await expect(widget(page, 'Up next').getByText('Nothing up next.')).toBeVisible();
  await expect(widget(page, 'Otto')).toBeVisible();
  // The getting-started ribbon stays.
  await expect(page.getByRole('link', { name: 'Add your first contact' })).toBeVisible();
});

// The browser's date picks the week, so these set it: a phone must fit the label in every week, the
// one that crosses New Year included, and with "This week" beside it in any other week.
for (const week of [
  {
    name: 'an ordinary week',
    now: '2026-11-11T10:00:00',
    label: '9 – 15 November',
    short: '9 – 15 Nov',
    before: '2 – 8 Nov',
  },
  {
    name: 'the week that crosses New Year',
    now: '2026-12-29T10:00:00',
    label: '28 December 2026 – 3 January 2027',
    short: '28 Dec – 3 Jan',
    before: '21 – 27 Dec',
  },
]) {
  test(`${week.name} is named in full on a desktop and fits a phone from 320 px`, async ({
    page,
  }) => {
    await signUp(page);
    await page.clock.setFixedTime(new Date(week.now));
    await page.goto('/');
    await expect(weekLabel(page)).toHaveText(week.label);

    const fits = async (width: number, shown: string) => {
      await page.setViewportSize({ width, height: 700 });
      await expect(weekLabel(page)).toHaveText(shown);
      const scroll = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(scroll, `${shown} at ${width} px: the page scrolls sideways`).toBeLessThanOrEqual(
        width,
      );
    };
    for (const width of [320, 360, 375]) await fits(width, week.short);
    await page.getByRole('button', { name: 'Previous week' }).click();
    await expect(page.getByRole('button', { name: 'This week' })).toBeVisible();
    for (const width of [320, 360, 375]) await fits(width, week.before);
  });
}

test('a note and a completed task fill the ring, the week grid and today in the heatmap', async ({
  page,
}) => {
  await signUp(page);
  await page.goto('/contacts');
  await addContact(page, {
    name: 'Ines Duarte',
    phone: '+1 202 555 0151',
    company: 'Duarte Tiles',
  });
  await openFromList(page, 'Ines Duarte');
  await addNote(page, 'Asked for the tile samples.');

  await addOpenTask(page, 'Send the tile samples');
  await page
    .getByRole('navigation', { name: 'Primary' })
    .getByRole('link', { name: 'Today' })
    .click();

  const upNext = widget(page, 'Up next');
  await expect(upNext.getByText('Send the tile samples')).toBeVisible();
  await upNext.getByRole('button', { name: 'Mark Send the tile samples done' }).click();
  await expect(upNext.getByText('Nothing up next.')).toBeVisible();

  await expect(goalRing(page)).toHaveAccessibleName('2 of 6 outcomes today');
  const row = weekGrid(page).getByRole('listitem').filter({ hasText: 'Ines Duarte' });
  await expect(row.getByRole('link', { name: /Ines Duarte/ })).toHaveAttribute(
    'href',
    /\/contacts\/ct_/,
  );
  await expect(row.getByText('Duarte Tiles')).toBeVisible();
  await expect(row.locator('[data-today="true"]').getByText('Note', { exact: true })).toBeVisible();
  // The chip tells a screen reader which day it is on.
  await expect(row.locator('[data-today="true"]').getByText(/^\w{3} \d{1,2} · Note$/)).toHaveCount(
    1,
  );

  const consistency = widget(page, 'Consistency');
  await expect(
    consistency.getByRole('img', { name: /^Today · (kept · )?2 outcomes$/ }),
  ).toBeVisible();
  await expect(widget(page, "Today's focus").getByText('2 outcomes logged')).toBeVisible();
});

test('customizing hides and reorders widgets, survives a reload, and the tray restores them', async ({
  page,
}) => {
  await signUp(page);
  await expect(widget(page, 'Up next')).toBeVisible();
  expect(await widgetOrder(page)).toEqual(['streak', 'next', 'focus', 'otto']);

  await page.getByRole('button', { name: 'Customize' }).click();
  await expect(page.getByRole('button', { name: 'Done', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  const hidden = layoutSaved(page);
  await page.getByRole('button', { name: 'Hide Up next' }).click();
  await expect(widget(page, 'Up next')).toHaveCount(0);
  await hidden;
  const moved = layoutSaved(page);
  await page.getByRole('button', { name: 'Move Otto earlier' }).click();
  await expect.poll(() => widgetOrder(page)).toEqual(['streak', 'otto', 'focus']);
  await moved;
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Move Otto earlier' })).toHaveCount(0);

  await page.reload();
  await expect(widget(page, 'Otto')).toBeVisible();
  await expect.poll(() => widgetOrder(page)).toEqual(['streak', 'otto', 'focus']);
  await expect(widget(page, 'Up next')).toHaveCount(0);

  const tray = page.getByRole('region', { name: 'Hidden widgets' });
  const shown = layoutSaved(page);
  await tray.getByRole('button', { name: 'Show Up next' }).click();
  await expect(widget(page, 'Up next')).toBeVisible();
  await expect(tray).toHaveCount(0);
  await shown;
  await page.reload();
  await expect.poll(() => widgetOrder(page)).toEqual(['streak', 'otto', 'focus', 'next']);
});

test('in Customize mode dragging one widget onto another swaps them', async ({ page }) => {
  await signUp(page);
  await expect(widget(page, 'Up next')).toBeVisible();
  await page.getByRole('button', { name: 'Customize' }).click();
  // The drag events themselves, so the swap does not depend on where the pointer path crosses.
  const transfer = await page.evaluateHandle(() => new DataTransfer());
  const source = page.locator('[data-widget="streak"]');
  const target = page.locator('[data-widget="focus"]');
  // A widget takes drags once Customize has rendered (it is draggable then): an event dispatched
  // before that render has no handler and is lost.
  await expect(source).toHaveAttribute('draggable', 'true');
  const swapped = layoutSaved(page);
  await source.dispatchEvent('dragstart', { dataTransfer: transfer });
  await target.dispatchEvent('dragover', { dataTransfer: transfer });
  await target.dispatchEvent('drop', { dataTransfer: transfer });
  await expect.poll(() => widgetOrder(page)).toEqual(['focus', 'next', 'streak', 'otto']);
  await swapped;
  await page.reload();
  await expect.poll(() => widgetOrder(page)).toEqual(['focus', 'next', 'streak', 'otto']);
});

test('keyboard focus stays useful while hiding and moving widgets', async ({ page }) => {
  await signUp(page);
  await expect(widget(page, 'Up next')).toBeVisible();
  await page.getByRole('button', { name: 'Customize' }).click();

  await page.getByRole('button', { name: 'Hide Up next' }).click();
  await expect(page.getByRole('button', { name: "Hide Today's focus" })).toBeFocused();

  // Otto moves to the front: its "earlier" button turns off, so focus goes to "later".
  await page.getByRole('button', { name: 'Move Otto earlier' }).click();
  await expect(page.getByRole('button', { name: 'Move Otto earlier' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => widgetOrder(page)).toEqual(['otto', 'streak', 'focus']);
  await expect(page.getByRole('button', { name: 'Move Otto later' })).toBeFocused();

  for (const label of ['Otto', 'Consistency', "Today's focus"]) {
    await page.getByRole('button', { name: `Hide ${label}` }).click();
  }
  await expect(
    page.getByRole('region', { name: 'Hidden widgets' }).getByRole('button').first(),
  ).toBeFocused();
});

test('the goal stepper changes the daily goal and it is saved', async ({ page }) => {
  await signUp(page);
  await expect(goalRing(page)).toHaveAccessibleName('0 of 6 outcomes today');
  const saved = layoutSaved(page);
  await widget(page, "Today's focus").getByRole('button', { name: 'Raise daily goal' }).click();
  await expect(goalRing(page)).toHaveAccessibleName('0 of 7 outcomes today');
  await expect(widget(page, "Today's focus").getByText('GOAL 7')).toBeVisible();
  await saved;
  await page.reload();
  await expect(goalRing(page)).toHaveAccessibleName('0 of 7 outcomes today');
});

test('a focus block counts down 25 minutes, then says so and resets', async ({ page }) => {
  await page.clock.install();
  await signUp(page);
  const focus = widget(page, "Today's focus");
  const start = focus.getByRole('button', { name: 'Start a 25-minute focus block' });
  await expect(start).toBeVisible();

  // Let the widgets finish loading before time stops (React Query delivers results on a timer).
  await expect(goalRing(page)).toBeVisible();
  await page.clock.pauseAt(Date.now() + 2_000);
  await start.click();
  await expect(focus.getByRole('button', { name: /^Focus block · 25:00 · stop$/ })).toBeVisible();
  // Only start, stop and done are announced, not every tick of the clock.
  await expect(focus.getByRole('button', { name: /^Focus block/ })).not.toHaveAttribute(
    'aria-live',
  );
  await expect(
    focus.getByRole('status').filter({ hasText: 'Focus block started, 25 minutes' }),
  ).toHaveCount(1);
  await page.clock.runFor(1_000);
  await expect(focus.getByRole('button', { name: /^Focus block · 24:59 · stop$/ })).toBeVisible();

  await page.clock.fastForward('25:00');
  await expect(
    page.getByRole('status').filter({ hasText: 'Focus block done. Nice work.' }),
  ).toBeVisible();
  await expect(focus.getByRole('button', { name: 'Start a 25-minute focus block' })).toBeVisible();
});

test('on a phone the week grid shows keyboard focus while more of it is to the right', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signUp(page);
  const grid = page.getByRole('region', { name: 'Week grid' });
  const look = () =>
    grid.evaluate((box) => {
      const style = getComputedStyle(box);
      return {
        mask: style.maskImage,
        outline: style.outlineStyle,
        offset: style.outlineOffset,
      };
    });
  // The grid is wider than a phone, so its right edge fades.
  await expect.poll(async () => (await look()).mask).toContain('linear-gradient');
  await page.getByRole('button', { name: 'Next week' }).focus();
  await page.keyboard.press('Tab');
  await expect(grid).toBeFocused();
  // The ring is drawn inside the box, and the fade lifts so none of it is cut away.
  expect(await look()).toEqual({ mask: 'none', outline: 'solid', offset: '-2px' });
});

test('at 800px the page never scrolls sideways', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 900 });
  await signUp(page);
  await page.goto('/contacts');
  await addContact(page, { name: 'Wide Wanda', phone: '+1 202 555 0177' });
  await openFromList(page, 'Wide Wanda');
  await addNote(page, 'Long week.');
  await page
    .getByRole('navigation', { name: 'Primary' })
    .getByRole('link', { name: 'Today' })
    .click();
  await expect(weekGrid(page).getByText('Wide Wanda')).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
});
