import { openSidebarSettings } from './utils/sidebar';
import { expect, test, type Page, type TestInfo } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

const fixture = `# Readability heading one

## Readability heading two

### Readability heading three

Body copy with \`inline code\` stays comfortable to read at every preset.

\`\`\`ts
const answer = 42;
\`\`\`
`;

const MORE_TRIGGER = '[data-web-shell-rail-more-trigger]';
const MORE_MENU = '[data-web-shell-sidebar-more]';
const SWITCHER = '[data-web-shell-font-scale-switcher]';
const INCREASE = '[data-web-shell-font-scale-increase]';
const DECREASE = '[data-web-shell-font-scale-decrease]';
const VALUE = '[data-web-shell-font-scale-value]';

async function openMoreMenu(page: Page) {
  const menu = page.locator(MORE_MENU);
  if (!(await menu.isVisible())) {
    await page.locator(MORE_TRIGGER).click();
    await expect(menu).toBeVisible();
  }
  return menu;
}

async function openShell(
  page: Page,
  testInfo: TestInfo,
  options: {
    stored?: string;
    sessionLayout?: 'detailed';
  } = {},
) {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setViewportSize({ width: 1365, height: 1000 });
  if (options.stored ?? options.sessionLayout) {
    await page.addInitScript(
      ([stored, sessionLayout]) => {
        if (stored) {
          window.localStorage.setItem('qwen-code-web-shell-font-scale', stored);
        }
        if (sessionLayout) {
          window.localStorage.setItem(
            'web-shell:session-layout',
            sessionLayout,
          );
        }
      },
      [options.stored ?? '', options.sessionLayout ?? ''] as const,
    );
  }
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Make the conversation easier to read.', { id: 1 }),
      assistantTextEvent(fixture, { id: 2 }),
      turnCompleteEvent('prompt-font-scale', { id: 3 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(
    `/session/${encodeURIComponent(scenario.sessionId)}?theme=light&lang=en`,
  );
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await expect(
    page.getByRole('heading', { name: 'Readability heading one' }),
  ).toBeVisible();
  return { daemon, scenario, errors };
}

/** Computed typography readings straight from the rendered DOM. */
async function readTypography(page: Page) {
  return page.evaluate(() => {
    const px = (el: Element | null) =>
      el ? Number.parseFloat(getComputedStyle(el).fontSize) : null;
    const lh = (el: Element | null) =>
      el ? Number.parseFloat(getComputedStyle(el).lineHeight) : null;
    const heading = (level: number) =>
      document.querySelector(`[data-web-shell-root] h${level}`);
    const body = Array.from(
      document.querySelectorAll('[data-web-shell-root] p'),
    ).find((p) => p.textContent?.includes('Body copy with'));
    const root = document.querySelector('[data-web-shell-root]');
    const portal = document.querySelector('[data-web-shell-portal-root]');
    const title = document.querySelector('[data-web-shell-session-title]');
    const composer = document.querySelector('[data-composer] .cm-content');
    const userRow = document.querySelector('[data-web-shell-user-row]');
    const bubble = userRow
      ? Array.from(userRow.querySelectorAll<HTMLElement>('div'))
          .filter((el) =>
            el.textContent?.includes('Make the conversation easier to read.'),
          )
          .pop()
      : null;
    const newTask = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => /^New (chat|session)$/.test(b.textContent?.trim() ?? ''));
    const clipped = Array.from(
      document.querySelectorAll('[data-web-shell-session-title]'),
    ).filter((el) => {
      if (!el.textContent?.trim()) return false;
      const range = document.createRange();
      range.selectNodeContents(el);
      const rects = Array.from(range.getClientRects());
      if (rects.length === 0) {
        return el.scrollHeight - el.clientHeight > 1;
      }
      const top = Math.min(...rects.map((rect) => rect.top));
      const bottom = Math.max(...rects.map((rect) => rect.bottom));
      const box = el.getBoundingClientRect();
      return top < box.top - 0.5 || bottom > box.bottom + 0.5;
    }).length;
    return {
      htmlFontSize: Number.parseFloat(
        getComputedStyle(document.documentElement).fontSize,
      ),
      rootZoom: root ? getComputedStyle(root).zoom : null,
      rootAttr: root?.getAttribute('data-web-shell-font-scale') ?? null,
      portalAttr: portal?.getAttribute('data-web-shell-font-scale') ?? null,
      rootFontSize: px(root),
      rootBaseVar: root
        ? getComputedStyle(root)
            .getPropertyValue('--web-shell-text-base')
            .trim()
        : null,
      h1: px(heading(1)),
      h2: px(heading(2)),
      h3: px(heading(3)),
      body: px(body ?? null),
      bodyLeading: lh(body ?? null),
      inlineCode: px(body?.querySelector('code') ?? null),
      composer: px(composer),
      sessionTitle: px(title),
      userBubble: px(bubble ?? null),
      userBubbleLeading: lh(bubble ?? null),
      newTaskButton: px(newTask ?? null),
      clippedTitles: clipped,
    };
  });
}

test('standard preset keeps the reading baseline and restores heading hierarchy @smoke', async ({
  page,
}, testInfo) => {
  const { errors } = await openShell(page, testInfo);
  const m = await readTypography(page);

  expect(m.htmlFontSize).toBe(16);
  expect(m.rootZoom).toBe('1');
  expect(m.rootAttr).toBe('standard');
  expect(m.portalAttr).toBe('standard');
  expect(m.body).toBeCloseTo(14, 1);
  expect(m.rootBaseVar).toBe('14px');
  expect(m.rootFontSize).toBeCloseTo(14, 1);
  expect(m.inlineCode).toBeCloseTo(13, 1);
  expect(m.composer).toBeCloseTo(14, 1);
  // Surfaces that used to inherit keep inheriting: pinning them smaller would
  // silently shrink the shell at the default preset.
  expect(m.newTaskButton).toBeCloseTo(14, 1);
  // The user bubble keeps its own 1.5 baseline leading (14 * 1.5 = 21px).
  expect(m.userBubble).toBeCloseTo(14, 1);
  expect(m.userBubbleLeading).toBeCloseTo(21, 1);
  // The hierarchy is the point of the slice: h1 > h2 > h3 > body.
  expect(m.h1!).toBeGreaterThan(m.h2!);
  expect(m.h2!).toBeGreaterThan(m.h3!);
  expect(m.h3!).toBeGreaterThan(m.body!);
  expect(m.clippedTitles).toBe(0);
  // Desktop rail layout keeps the session list footer uncluttered; font-size
  // controls live inside the rail More menu alongside theme switching.
  await expect(page.locator(`aside ${SWITCHER}`)).toHaveCount(0);
  const moreMenu = await openMoreMenu(page);
  await expect(moreMenu.locator(VALUE)).toHaveText('100%');
  await expect(moreMenu.locator(DECREASE)).toBeDisabled();
  const menuGeometry = await moreMenu.evaluate((menu) => {
    const sw = menu.querySelector('[data-web-shell-font-scale-switcher]');
    const mRect = menu.getBoundingClientRect();
    const sRect = sw?.getBoundingClientRect();
    return {
      overflowX: menu.scrollWidth - menu.clientWidth,
      fitsInside:
        sRect !== undefined &&
        sRect.left >= mRect.left - 1 &&
        sRect.right <= mRect.right + 1,
    };
  });
  expect(menuGeometry.overflowX).toBeLessThanOrEqual(0);
  expect(menuGeometry.fitsInside).toBe(true);
  expect(errors).toEqual([]);
});

test('quick switcher scales every core surface without touching the host root @smoke', async ({
  page,
}, testInfo) => {
  const { errors } = await openShell(page, testInfo);
  const base = await readTypography(page);
  const moreMenu = await openMoreMenu(page);

  await moreMenu.locator(INCREASE).click();
  await expect(moreMenu.locator(VALUE)).toHaveText('115%');
  await moreMenu.locator(INCREASE).click();
  await expect(moreMenu.locator(VALUE)).toHaveText('130%');
  const large = await readTypography(page);

  expect(large.rootAttr).toBe('xlarge');
  expect(large.portalAttr).toBe('xlarge');
  expect(large.body).toBeCloseTo(18.2, 1);
  expect(large.composer).toBeCloseTo(18.2, 1);
  expect(large.sessionTitle).toBeCloseTo(17.1, 1);
  expect(large.bodyLeading! / large.body!).toBeGreaterThan(
    base.bodyLeading! / base.body!,
  );

  await moreMenu.locator(INCREASE).click();
  await expect(moreMenu.locator(VALUE)).toHaveText('150%');
  const largest = await readTypography(page);

  expect(largest.rootAttr).toBe('xxlarge');
  expect(largest.body).toBeCloseTo(21, 1);
  expect(largest.rootBaseVar).toBe('21px');
  // The shell root itself must carry the scaled base size so CSS Module text
  // that inherits (e.g. the sidebar New session label) scales too.
  expect(largest.rootFontSize).toBeCloseTo(21, 1);
  expect(largest.newTaskButton).toBeCloseTo(21, 1);
  expect(largest.inlineCode).toBeCloseTo(19.2, 1);
  expect(largest.inlineCode!).toBeGreaterThan(base.inlineCode!);
  expect(largest.h1!).toBeGreaterThan(largest.body!);
  expect(largest.clippedTitles).toBe(0);
  // The bubble's own 1.5 leading relaxes by the shared multiplier instead of
  // being retuned: 21 * 1.5 * (1.78 / 1.6) = 35.04px.
  expect(largest.userBubbleLeading).toBeCloseTo(35.04, 0);
  // Hard constraints: the host document is never resized and zoom is never used.
  expect(largest.htmlFontSize).toBe(16);
  expect(largest.rootZoom).toBe('1');
  await expect(moreMenu.locator(INCREASE)).toBeDisabled();
  const largestMenuOverflow = await moreMenu.evaluate(
    (menu) => menu.scrollWidth - menu.clientWidth,
  );
  expect(largestMenuOverflow).toBeLessThanOrEqual(0);

  await moreMenu.locator(DECREASE).click();
  await expect(moreMenu.locator(VALUE)).toHaveText('130%');
  expect(errors).toEqual([]);
});

test('system preset follows a live browser root font-size change', async ({
  page,
}, testInfo) => {
  const { errors } = await openShell(page, testInfo, { stored: 'system' });
  const moreMenu = await openMoreMenu(page);
  await expect(moreMenu.locator(VALUE)).toHaveText('100%');

  // A browser default-font-size change resizes the hidden 1rem probe; no
  // resize/focus event is involved, so only the observer can catch this.
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '20px';
  });
  await expect(moreMenu.locator(VALUE)).toHaveText('125%');
  const m = await readTypography(page);
  expect(m.rootAttr).toBe('system');
  expect(m.body).toBeCloseTo(17.5, 1);

  // Clamped at the top of the supported range.
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '40px';
  });
  await expect(moreMenu.locator(VALUE)).toHaveText('160%');
  expect(errors).toEqual([]);
});

test('system preset reacts to a real browser default-font-size change', async ({
  page,
  browserName,
}, testInfo) => {
  test.skip(browserName !== 'chromium', 'CDP font sizing is Chromium-only.');
  const { errors } = await openShell(page, testInfo, { stored: 'system' });
  const moreMenu = await openMoreMenu(page);
  await expect(moreMenu.locator(VALUE)).toHaveText('100%');

  // The real stimulus: change the browser's own default font size, which fires
  // neither `resize` nor `focus` and never touches the page's inline styles.
  const client = await page.context().newCDPSession(page);
  await client.send('Page.setFontSizes', {
    fontSizes: { standard: 20, fixed: 16 },
  });
  await expect(moreMenu.locator(VALUE)).toHaveText('125%');
  const m = await readTypography(page);
  expect(m.htmlFontSize).toBeCloseTo(20, 1);
  expect(m.rootAttr).toBe('system');
  expect(m.body).toBeCloseTo(17.5, 1);
  await client.detach();
  expect(errors).toEqual([]);
});

test('the chosen preset survives a reload and reaches other tabs', async ({
  page,
  context,
}, testInfo) => {
  const { errors, scenario } = await openShell(page, testInfo);
  let moreMenu = await openMoreMenu(page);
  await moreMenu.locator(INCREASE).click();
  await moreMenu.locator(INCREASE).click();
  await expect(moreMenu.locator(VALUE)).toHaveText('130%');

  await page.reload();
  await expect(
    page.getByRole('heading', { name: 'Readability heading one' }),
  ).toBeVisible();
  moreMenu = await openMoreMenu(page);
  await expect(moreMenu.locator(VALUE)).toHaveText('130%');

  // A second tab on the same origin picks the preference up on load, then
  // follows a change made in the first tab through the storage event.
  const other = await context.newPage();
  const otherDaemon = await installMockDaemon(other, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await other.goto(
    `/session/${encodeURIComponent(scenario.sessionId)}?theme=light&lang=en`,
  );
  const otherConnection = await otherDaemon.sse.waitForConnection(
    scenario.sessionId,
  );
  await otherDaemon.sendEvent(
    replayCompleteEvent({
      sessionId: otherConnection.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  const otherMoreMenu = await openMoreMenu(other);
  await expect(otherMoreMenu.locator(VALUE)).toHaveText('130%');
  await moreMenu.locator(INCREASE).click();
  await expect(moreMenu.locator(VALUE)).toHaveText('150%');
  await expect(otherMoreMenu.locator(VALUE)).toHaveText('150%');
  await other.close();
  expect(errors).toEqual([]);
});

test('settings row previews the preset live and stays in sync with the sidebar', async ({
  page,
}, testInfo) => {
  const { errors } = await openShell(page, testInfo);
  await openSidebarSettings(page);
  const search = page.getByRole('searchbox').first();
  await search.fill('font size');
  const preview = page.locator('[data-web-shell-font-scale-preview]');
  await expect(preview).toBeVisible();
  await expect(
    page.locator('[data-web-shell-font-scale-preview-percent]'),
  ).toHaveText('100%');

  await page.locator('[data-web-shell-font-scale-option="xxlarge"]').click();
  await expect(
    page.locator('[data-web-shell-font-scale-preview-percent]'),
  ).toHaveText('150%');

  const previewBody = page.locator('[data-web-shell-font-scale-preview-body]');
  await expect
    .poll(async () =>
      previewBody.evaluate((el) =>
        Number.parseFloat(getComputedStyle(el).fontSize),
      ),
    )
    .toBeCloseTo(21, 1);

  // Settings replaces the session sidebar with the rail, so leave the panel
  // before checking that the rail More menu switcher picked up the same preference.
  await page.getByRole('button', { name: 'back', exact: true }).click();
  const moreMenu = await openMoreMenu(page);
  await expect(moreMenu.locator(VALUE)).toHaveText('150%');
  const m = await readTypography(page);
  expect(m.rootAttr).toBe('xxlarge');
  expect(m.body).toBeCloseTo(21, 1);
  expect(errors).toEqual([]);
});

test('detailed session rows keep their standard-preset height', async ({
  page,
}, testInfo) => {
  const { errors } = await openShell(page, testInfo, {
    sessionLayout: 'detailed',
  });
  const row = page
    .locator('[data-web-shell-session-title]')
    .locator('xpath=ancestor::*[contains(@class,"_detailedRow_")][1]')
    .first();
  await expect(row).toBeVisible();
  const geometry = await row.evaluate((el) => {
    const slot = el.querySelector<HTMLElement>('[class*="_sessionMetaSlot_"]');
    return {
      row: Math.round(el.getBoundingClientRect().height),
      slot: slot ? Math.round(slot.getBoundingClientRect().height) : null,
    };
  });
  // The meta slot keeps its 26px touch target, but must not stretch the
  // 18px title track: the row stays 48px (6 + 18 + 20 + 4) at the default preset.
  expect(geometry).toEqual({ row: 48, slot: 26 });
  expect(errors).toEqual([]);
});

test.describe('action-sheet detailed rows', () => {
  test.use({ hasTouch: true });

  test('keeps action-sheet detailed-row titles inside their line box at xxlarge', async ({
    page,
  }, testInfo) => {
    const { errors } = await openShell(page, testInfo, {
      sessionLayout: 'detailed',
    });
    const sidebar = page.locator('aside[data-action-sheet]');
    await expect(sidebar).toBeVisible();
    const base = await readTypography(page);
    expect(base.clippedTitles).toBe(0);

    const moreMenu = await openMoreMenu(page);
    for (let step = 0; step < 3; step += 1) {
      await moreMenu.locator(INCREASE).click();
    }
    await expect(moreMenu.locator(VALUE)).toHaveText('150%');
    const largest = await readTypography(page);
    expect(largest.rootAttr).toBe('xxlarge');
    expect(largest.clippedTitles).toBe(0);

    const geometry = await sidebar
      .locator('[data-web-shell-session-title]')
      .first()
      .evaluate((el) => ({
        fontSize: Number.parseFloat(getComputedStyle(el).fontSize),
        lineHeight: Number.parseFloat(getComputedStyle(el).lineHeight),
      }));
    expect(geometry.fontSize).toBeCloseTo(19.8, 1);
    expect(geometry.lineHeight).toBeGreaterThan(geometry.fontSize);
    expect(errors).toEqual([]);
  });
});
