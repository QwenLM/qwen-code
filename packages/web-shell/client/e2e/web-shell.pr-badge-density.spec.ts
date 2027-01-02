/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from './utils/test';
import {
  createDensePrActivity,
  createPrBinding,
  createSessionListDensityScenario,
  getCompactPrRowContentWidth,
  LONG_SESSION_TITLE,
} from './utils/sessionListDensityFixture';
import { isLocatorExposed } from './utils/sidebar';
import {
  gotoSession,
  installScenario,
  resolveBaseURL,
} from './visuals/harness';

const DIRECTIONS = ['ltr', 'rtl'] as const;
const PR_SIGNAL_KINDS = [
  'conflict',
  'ci',
  'unresolved_threads',
  'changes_requested',
  'comment',
] as const;

type DensePrRow = {
  sidebar: Locator;
  row: Locator;
  badge: Locator;
};

async function runDensePrMatrix(
  page: Page,
  testInfo: TestInfo,
  options: {
    background: boolean;
    approval?: boolean;
    childSessions?: readonly { id: string; waiting: boolean }[];
    locale?: 'ru';
    fontScale?: 'xxlarge';
    widths: readonly number[];
    interactiveWidths: readonly number[];
    afterReload?: (row: DensePrRow) => Promise<void>;
    assertRow: (row: DensePrRow) => Promise<void>;
    beforeSignalTrials?: (row: DensePrRow) => Promise<void>;
    afterSignalTrials?: (row: DensePrRow) => Promise<void>;
  },
) {
  const {
    background,
    approval,
    childSessions,
    locale,
    fontScale,
    widths,
    interactiveWidths,
    afterReload,
    assertRow,
    beforeSignalTrials,
    afterSignalTrials,
  } = options;
  const scenario = createSessionListDensityScenario();
  const session = scenario.sessions[0]!;
  if (background) {
    session.hasRunningBackgroundTasks = true;
    session.activeWorkState = 'active';
  }
  if (approval) session.isWaitingForPermission = true;
  const pr = createPrBinding(52484, createDensePrActivity());
  const now = pr.activity.observedAt;
  session.prs = [pr];
  for (const child of childSessions ?? []) {
    scenario.sessions.push({
      sessionId: child.id,
      workspaceCwd: session.workspaceCwd,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      displayName: `Child session ${child.id}`,
      clientCount: 0,
      hasActivePrompt: false,
      isWaitingForPermission: child.waiting,
      parentSessionId: session.sessionId,
    });
  }
  if (locale) {
    await page.addInitScript((value) => {
      window.localStorage.setItem('qwen-code-web-shell-language', value);
    }, locale);
  }
  if (fontScale) {
    await page.addInitScript((value) => {
      window.localStorage.setItem('qwen-code-web-shell-font-scale', value);
    }, fontScale);
  }
  const daemon = await installScenario(
    page,
    scenario,
    resolveBaseURL(testInfo),
  );
  await gotoSession(
    page,
    scenario,
    daemon,
    'dark',
    locale ? { language: locale } : {},
  );
  const sidebar = locale
    ? page.getByRole('complementary').first()
    : page.getByRole('complementary', { name: 'Workspace sidebar' });
  const title = sidebar
    .locator('[data-web-shell-session-title]')
    .filter({ hasText: LONG_SESSION_TITLE });
  const row = title.locator('..');
  const badge = row.locator('[data-web-shell-pr-badge]');
  if (childSessions) {
    await expect(
      row.locator('[data-web-shell-session-tree-count]'),
    ).toBeVisible();
  }
  await expect(badge).toContainText('#52484');
  pr.activity.latestComment = {
    id: 'review-1',
    createdAt: now,
    author: 'octocat',
  };
  await page.reload();
  await expect(badge.locator('[data-pr-signal="comment"]')).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  const context: DensePrRow = { sidebar, row, badge };
  await afterReload?.(context);
  for (const dir of DIRECTIONS) {
    await sidebar.evaluate((el, value) => el.setAttribute('dir', value), dir);
    for (const width of widths) {
      await sidebar.evaluate((el, px) => {
        el.style.setProperty('--web-shell-sidebar-width', `${px}px`);
      }, width);
      await expect(sidebar).toHaveCSS('width', `${width}px`);
      expect((await title.boundingBox())!.width).toBeGreaterThanOrEqual(48);
      await assertRow(context);
      if (interactiveWidths.includes(width)) {
        await title.hover();
        await beforeSignalTrials?.(context);
        for (const kind of PR_SIGNAL_KINDS) {
          await badge
            .locator(`[data-pr-signal="${kind}"]`)
            .click({ trial: true });
        }
        await afterSignalTrials?.(context);
      }
    }
  }
}

async function expectLongCountBadge(
  page: Page,
  testInfo: TestInfo,
  options: {
    background: boolean;
    widths: readonly number[];
    interactiveWidths: readonly number[];
  },
) {
  const { background, widths, interactiveWidths } = options;
  await runDensePrMatrix(page, testInfo, {
    background,
    widths,
    interactiveWidths,
    async afterReload({ badge }) {
      await expect(badge).toHaveAccessibleName(
        /#52484.*Checks failing \(1234\).*10000.*Changes requested/,
      );
      await expect(badge.locator('[data-pr-signal="ci"]')).toHaveText('1234');
      await expect(
        badge.locator('[data-pr-signal="unresolved_threads"]'),
      ).toHaveText('10000+');
    },
    async assertRow({ row, badge }) {
      const contentWidth = await getCompactPrRowContentWidth(row);
      await expect(badge.locator(':scope > svg')).toBeVisible({
        visible: contentWidth > 244,
      });
      expect(await row.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(
        0,
      );
    },
    async beforeSignalTrials({ row }) {
      await row
        .getByRole('button', { name: 'More actions' })
        .click({ trial: true });
    },
  });
}

async function expectTreeRow(
  page: Page,
  testInfo: TestInfo,
  options: {
    variant: 'background' | 'approval';
    widths: readonly number[];
    interactiveWidths: readonly number[];
    locale?: 'ru';
    fontScale?: 'xxlarge';
  },
) {
  const { variant, widths, interactiveWidths, locale, fontScale } = options;
  const moreName = locale === 'ru' ? 'Ещё действия' : 'More actions';
  await runDensePrMatrix(page, testInfo, {
    background: variant === 'background',
    approval: variant === 'approval',
    childSessions:
      variant === 'approval'
        ? [
            { id: 'density-child-1', waiting: true },
            { id: 'density-child-2', waiting: true },
            { id: 'density-child-3', waiting: false },
          ]
        : [{ id: 'density-child', waiting: false }],
    locale,
    fontScale,
    widths,
    interactiveWidths,
    async assertRow({ sidebar, row }) {
      const more = row.getByRole('button', { name: moreName });
      const moreBox = await more.boundingBox();
      const sidebarBox = await sidebar.boundingBox();
      const metaBox = await row
        .locator('[class*="sessionMetaSlot"]')
        .boundingBox();
      expect(metaBox!.x).toBeGreaterThanOrEqual(sidebarBox!.x - 0.5);
      expect(metaBox!.x + metaBox!.width).toBeLessThanOrEqual(
        sidebarBox!.x + sidebarBox!.width + 0.5,
      );
      expect(moreBox!.x).toBeGreaterThanOrEqual(sidebarBox!.x);
      expect(moreBox!.x + moreBox!.width).toBeLessThanOrEqual(
        sidebarBox!.x + sidebarBox!.width,
      );
      expect(moreBox!.y).toBeGreaterThanOrEqual(sidebarBox!.y);
      expect(moreBox!.y + moreBox!.height).toBeLessThanOrEqual(
        sidebarBox!.y + sidebarBox!.height,
      );
      expect(
        await row.evaluate((el) => el.scrollWidth - el.clientWidth),
      ).toBeLessThanOrEqual(8);
    },
    async beforeSignalTrials({ row }) {
      const more = row.getByRole('button', { name: moreName });
      expect(await isLocatorExposed(more)).toBe(true);
      await row
        .locator('[data-web-shell-session-tree-count]')
        .click({ trial: true });
      await more.click({ trial: true });
    },
    async afterSignalTrials({ sidebar }) {
      expect(await sidebar.evaluate((el) => el.scrollLeft)).toBe(0);
    },
  });
}

for (const background of [true, false]) {
  test(`compact PR signals stay reachable with long counts (background: ${background})`, async ({
    page,
  }, testInfo) => {
    await expectLongCountBadge(page, testInfo, {
      background,
      widths: [260, 300, 327, 350, 360, 366, 420, 520],
      interactiveWidths: [260, 360, 420],
    });
  });
}

test('compact PR rows keep long-count signals reachable @smoke', async ({
  page,
}, testInfo) => {
  await expectLongCountBadge(page, testInfo, {
    background: true,
    widths: [300, 360, 366, 420],
    interactiveWidths: [360],
  });
});

for (const variant of ['background', 'approval'] as const) {
  test(`compact tree PR rows keep the title beside in-flow controls (${variant})`, async ({
    page,
  }, testInfo) => {
    await expectTreeRow(page, testInfo, {
      variant,
      widths: [260, 300, 327, 350, 360, 366, 420, 520],
      interactiveWidths: [260, 360],
    });
  });
}

test('compact tree PR rows keep the title beside in-flow controls @smoke', async ({
  page,
}, testInfo) => {
  await expectTreeRow(page, testInfo, {
    variant: 'approval',
    widths: [260, 360],
    interactiveWidths: [360],
  });
});

test('wide localized approval pills stay inside narrow compact PR rows', async ({
  page,
}, testInfo) => {
  await expectTreeRow(page, testInfo, {
    variant: 'approval',
    widths: [260, 300],
    interactiveWidths: [260],
    locale: 'ru',
    fontScale: 'xxlarge',
  });
});
