/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Page } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const workspaceCwd = '/tmp/session-overview-mobile-e2e/project';

function buildScenario() {
  const baseTime = new Date().getTime();
  const sessions = Array.from({ length: 12 }, (_, index) => {
    const n = index + 1;
    return {
      sessionId: `mobile-session-${n}`,
      displayName: `Mobile session ${n} with a sufficiently long title to exercise wrapping`,
      workspaceCwd,
      clientCount: 1,
      updatedAt: new Date(baseTime - index * 60_000).toISOString(),
      hasActivePrompt: index < 3,
      ...(index === 0 ? { isWaitingForPermission: true } : {}),
      ...(index === 1 ? { isWaitingForUserQuestion: true } : {}),
      branch: {
        name: `feature/mobile-overview-${n}`,
        baseBranch: 'main',
      },
    };
  });
  return createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: 'mobile-session-1',
    displayName: sessions[0]!.displayName,
    sessions,
    capabilities: {
      features: [
        'session_events',
        'session_source_metadata',
        'workspace_session_live_state',
        'session_archive',
        'workspace_session_metadata',
        'workspace_qualified_rest_core',
      ],
    },
  });
}

async function openMobileOverview(page: Page, baseURL: string) {
  const scenario = buildScenario();
  await installMockDaemon(page, scenario, { baseURL });
  await page.goto('/');
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Toggle menu', exact: true }).tap();
  await page.locator('[data-web-shell-navigation-trigger]').tap();
  await page
    .locator('[data-web-shell-sidebar-more]')
    .getByRole('button', { name: 'Session Overview', exact: true })
    .tap();
  const panel = page.locator('[data-web-shell-session-panel]');
  await expect(
    panel.locator('[data-web-shell-overview-mobile-list]'),
  ).toBeVisible();
  return panel;
}

test('renders dense compact mobile overview at 390px without horizontal overflow @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const panel = await openMobileOverview(
    page,
    String(testInfo.project.use.baseURL),
  );

  await expect(panel.locator('[data-slot="table-container"]')).toHaveCount(0);
  await expect(panel.locator('table')).toHaveCount(0);
  expect(
    await panel.evaluate(
      (element) => element.scrollWidth - element.clientWidth,
    ),
  ).toBeLessThanOrEqual(1);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    ),
  ).toBeLessThanOrEqual(1);

  const toolbar = panel.locator('[data-web-shell-overview-mobile-toolbar]');
  await expect(toolbar).toBeVisible();
  const search = panel.locator('[data-web-shell-overview-mobile-search]');
  const filterTrigger = panel.locator(
    '[data-web-shell-overview-mobile-filter-trigger]',
  );
  const quickFilters = panel.locator(
    '[data-web-shell-overview-mobile-quick-filters]',
  );
  const searchBox = (await search.boundingBox())!;
  const filterBox = (await filterTrigger.boundingBox())!;
  const quickBox = (await quickFilters.boundingBox())!;
  expect(Math.abs(searchBox.y - filterBox.y)).toBeLessThanOrEqual(2);
  expect(quickBox.y).toBeGreaterThanOrEqual(searchBox.y + searchBox.height - 2);
  expect(
    await search.evaluate((element) =>
      parseFloat(getComputedStyle(element).fontSize),
    ),
  ).toBeGreaterThanOrEqual(16);
  expect(filterBox.width).toBeGreaterThanOrEqual(44);
  expect(filterBox.height).toBeGreaterThanOrEqual(44);

  const rows = panel.locator('[data-web-shell-overview-mobile-row]');
  const visibleRowCount = await rows.evaluateAll(
    (elements) =>
      elements.filter((element) => {
        const rect = element.getBoundingClientRect();
        return rect.top >= 0 && rect.bottom <= window.innerHeight;
      }).length,
  );
  expect(visibleRowCount).toBeGreaterThanOrEqual(6);

  const firstRow = rows.first();
  const firstRowBox = (await firstRow.boundingBox())!;
  expect(firstRowBox.height).toBeGreaterThanOrEqual(44);
  const actionButton = firstRow.locator(
    '[data-web-shell-overview-row-actions]',
  );
  const actionBox = (await actionButton.boundingBox())!;
  expect(actionBox.width).toBeGreaterThanOrEqual(44);
  expect(actionBox.height).toBeGreaterThanOrEqual(44);

  const title = firstRow.locator('[data-web-shell-session-title]');
  const titleLines = await title.evaluate((element) => {
    const style = getComputedStyle(element);
    const lineHeight = parseFloat(style.lineHeight);
    return element.getBoundingClientRect().height / lineHeight;
  });
  expect(titleLines).toBeLessThanOrEqual(2.1);

  const idleRow = rows.filter({ hasText: 'Mobile session 8 with' }).first();
  await expect(
    idleRow.locator('[data-web-shell-overview-mobile-signals]'),
  ).toHaveCount(0);
  const attentionRow = rows
    .filter({ hasText: 'Mobile session 2 with' })
    .first();
  await expect(
    attentionRow.locator('[data-web-shell-overview-mobile-signals]'),
  ).toBeVisible();
  const idleBox = (await idleRow.boundingBox())!;
  expect(idleBox.height).toBeLessThan(
    (await attentionRow.boundingBox())!.height,
  );
});

test('applies sorting from the bottom filter sheet and shows the active filter badge @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const panel = await openMobileOverview(
    page,
    String(testInfo.project.use.baseURL),
  );

  await panel.locator('[data-web-shell-overview-mobile-filter-trigger]').tap();
  const sheet = page.locator('[data-web-shell-overview-filter-sheet]');
  await expect(sheet).toBeVisible();
  await expect(
    sheet.locator('[data-web-shell-overview-sheet-section="status"]'),
  ).toBeVisible();
  await expect(
    sheet.locator('[data-web-shell-overview-sheet-section="grouping"]'),
  ).toBeVisible();
  await expect(
    sheet.locator('[data-web-shell-overview-sheet-section="sorting"]'),
  ).toBeVisible();
  expect(
    await sheet.evaluate(
      (element) => element.scrollWidth - element.clientWidth,
    ),
  ).toBeLessThanOrEqual(1);

  const sheetSortButtons = await sheet
    .locator('[data-web-shell-overview-sheet-sort]')
    .evaluateAll((buttons) =>
      buttons.map((button) => button.getBoundingClientRect().height),
    );
  for (const height of sheetSortButtons) {
    expect(height).toBeGreaterThanOrEqual(44);
  }

  await sheet.locator('[data-web-shell-overview-sheet-sort="oldest"]').tap();
  await sheet.locator('[data-web-shell-overview-filter-apply]').tap();
  await expect(sheet).toBeHidden();

  const titles = panel.locator('[data-web-shell-session-title]');
  await expect(titles.first()).toContainText('Mobile session 12 with');

  const badge = panel.locator('[data-web-shell-overview-mobile-filter-count]');
  await expect(badge).toBeVisible();
  expect(
    Number(
      await badge.getAttribute('data-web-shell-overview-mobile-filter-count'),
    ),
  ).toBe(1);

  await panel.locator('[data-web-shell-overview-mobile-filter-trigger]').tap();
  await page.locator('[data-web-shell-overview-filter-reset]').tap();
  await page.locator('[data-web-shell-overview-filter-apply]').tap();
  await expect(
    panel.locator('[data-web-shell-overview-mobile-filter-count]'),
  ).toHaveCount(0);
  await expect(titles.first()).toContainText('Mobile session 1 with');
});

test('opens the row action sheet and details drawer from the compact list @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const panel = await openMobileOverview(
    page,
    String(testInfo.project.use.baseURL),
  );

  await panel
    .locator(
      '[data-web-shell-overview-mobile-row] [data-web-shell-overview-row-actions]',
    )
    .first()
    .tap();
  const actionSheet = page.locator(
    '[data-web-shell-overview-mobile-action-sheet]',
  );
  await expect(actionSheet).toBeVisible();
  const actionHeights = await actionSheet
    .locator(
      '[data-web-shell-session-details], [data-web-shell-session-stop], [data-web-shell-session-release]',
    )
    .evaluateAll((buttons) =>
      buttons.map((button) => button.getBoundingClientRect().height),
    );
  for (const height of actionHeights) {
    expect(height).toBeGreaterThanOrEqual(44);
  }

  await actionSheet.locator('[data-web-shell-session-details]').tap();
  const detailsSheet = page.locator(
    '[data-web-shell-overview-mobile-details-sheet]',
  );
  await expect(detailsSheet).toBeVisible();
  await expect(detailsSheet.getByText('Mobile session 1 with')).toBeVisible();
  await expect(detailsSheet.locator('button').first()).toBeVisible();
});

test('opens overlay from the mobile list, navigates the queue, and restores filters on back @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const panel = await openMobileOverview(
    page,
    String(testInfo.project.use.baseURL),
  );

  await panel.locator('[data-web-shell-overview-filter="attention"]').tap();
  await expect(
    panel.locator('[data-web-shell-overview-mobile-row]'),
  ).toHaveCount(2);
  await panel.locator('[data-web-shell-session-title]').first().tap();

  const sidePane = page.locator('[data-web-shell-overview-side-pane]');
  await expect(sidePane).toBeVisible();
  await expect(sidePane).toHaveAttribute(
    'data-web-shell-overview-side-mode',
    'overlay',
  );
  const titleBox = (await sidePane
    .locator('[data-web-shell-overview-side-title]')
    .boundingBox())!;
  expect(titleBox.width).toBeGreaterThanOrEqual(120);

  const navButtons = await sidePane
    .locator(
      '[data-web-shell-overview-side-back], [data-web-shell-overview-side-prev], [data-web-shell-overview-side-next], [data-web-shell-overview-side-more]',
    )
    .evaluateAll((buttons) =>
      buttons.map((button) => {
        const rect = button.getBoundingClientRect();
        return { width: rect.width, height: rect.height };
      }),
    );
  expect(navButtons).toHaveLength(4);
  for (const box of navButtons) {
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
  }

  const counter = sidePane.locator('[data-web-shell-overview-side-counter]');
  await expect(counter).toHaveText(/^\d+\/2$/);
  const initialCounter = await counter.textContent();
  await sidePane.locator('[data-web-shell-overview-side-next]').tap();
  await expect(counter).not.toHaveText(initialCounter!);
  await expect(counter).toHaveText(/^\d+\/2$/);

  await sidePane.locator('[data-web-shell-overview-side-more]').tap();
  await expect(
    page.locator('[data-web-shell-overview-side-open-full]'),
  ).toBeVisible();
  await expect(
    page.locator('[data-web-shell-overview-side-open-tab]'),
  ).toBeVisible();
  await page.keyboard.press('Escape');

  await sidePane.locator('[data-web-shell-overview-side-back]').tap();
  await expect(sidePane).toHaveCount(0);
  await expect(
    panel.locator('[data-web-shell-overview-filter="attention"]'),
  ).toHaveAttribute('aria-pressed', 'true');
  await expect(
    panel.locator('[data-web-shell-overview-mobile-row]'),
  ).toHaveCount(2);
});
