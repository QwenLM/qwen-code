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

function buildScenario(sessionCount = 12) {
  const baseTime = new Date().getTime();
  const sessions = Array.from({ length: sessionCount }, (_, index) => {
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
      ...(index === 3 ? { hasTurnError: true } : {}),
      ...(index === 4
        ? {
            prs: [
              {
                number: 542,
                url: 'https://github.com/example/repo/pull/542',
                state: 'open' as const,
                activity: {
                  observedAt: new Date(baseTime).toISOString(),
                  checks: 'failing' as const,
                  failingChecksTotal: 2,
                  mergeable: 'conflicting' as const,
                },
              },
            ],
          }
        : {}),
      ...(index === 9 ? { parentSessionId: 'mobile-session-9' } : {}),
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

async function openMobileOverview(
  page: Page,
  baseURL: string,
  scenario = buildScenario(),
) {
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

test('applies sorting from the bottom filter sheet and shows the active filter badge', async ({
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

test('opens the row action sheet and details drawer from the compact list', async ({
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

test('keeps background activity visible after a long retry reason at 320px', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 320, height: 844 });
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessions: [
      {
        sessionId: 'retry',
        workspaceCwd,
        hasActivePrompt: true,
        hasRunningBackgroundTasks: true,
        retryStatus: {
          attempt: 1,
          maxRetries: 5,
          delayMs: 60_000,
          retryAt: Date.now() + 60_000,
          errorMessage: 'Connection timed out waiting for response',
        },
      },
    ],
  });
  const panel = await openMobileOverview(
    page,
    String(testInfo.project.use.baseURL),
    scenario,
  );
  await panel.locator('[data-web-shell-overview-row-actions]').tap();
  await page.locator('[data-web-shell-session-details]').tap();
  const status = page.locator('[data-web-shell-session-details-concurrent-bg]');
  await expect(status).toBeVisible();
  await expect(status).toContainText('Retrying (1/5 · Connection timed out');
  await expect(status).toContainText('Background tasks running');
  expect(
    await status.evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1);
});

test('opens overlay from the mobile list, navigates the queue, and restores filters on back', async ({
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
  ).toHaveCount(3);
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
  await expect(counter).toHaveText(/^\d+\/3$/);
  const initialCounter = await counter.textContent();
  await sidePane.locator('[data-web-shell-overview-side-next]').tap();
  await expect(counter).not.toHaveText(initialCounter!);
  await expect(counter).toHaveText(/^\d+\/3$/);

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
  ).toHaveCount(3);
});

test('unifies actionable sessions into a single-row triage strip with reason counts', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const panel = await openMobileOverview(
    page,
    String(testInfo.project.use.baseURL),
  );

  const triage = panel.locator('[data-web-shell-overview-triage]');
  await expect(triage).toBeVisible();
  const allChip = triage.locator(
    '[data-web-shell-overview-triage-filter="all"]',
  );
  await expect(allChip).toContainText('4');
  await expect(allChip).toHaveAttribute('aria-pressed', 'false');
  for (const reason of [
    'question',
    'approval',
    'error',
    'prAttention',
  ] as const) {
    await expect(
      triage.locator(`[data-web-shell-overview-triage-filter="${reason}"]`),
    ).toBeVisible();
  }
  expect(
    await triage.evaluate((element) =>
      Array.from(element.querySelectorAll('button')).every(
        (button) => button.getBoundingClientRect().height >= 44,
      ),
    ),
  ).toBe(true);
  expect(
    await triage.evaluate(
      (element) => element.scrollHeight <= element.clientHeight + 2,
    ),
  ).toBe(true);

  await triage.locator('[data-web-shell-overview-triage-filter="error"]').tap();
  const rows = panel.locator('[data-web-shell-overview-mobile-row]');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Mobile session 4 with');

  await panel.locator('[data-web-shell-overview-filter="running"]').tap();
  await expect(
    triage.locator('[data-web-shell-overview-triage-filter="all"]'),
  ).toHaveAttribute('aria-pressed', 'false');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Mobile session 3 with');

  await allChip.tap();
  await expect(
    panel.locator('[data-web-shell-overview-filter="all"]'),
  ).toHaveAttribute('aria-pressed', 'true');
  await expect(allChip).toHaveAttribute('aria-pressed', 'true');
  await expect(rows).toHaveCount(4);
  await expect(rows.first()).toContainText('Mobile session 2 with');

  await allChip.tap();
  await expect(allChip).toHaveAttribute('aria-pressed', 'false');
  expect(await rows.count()).toBeGreaterThan(4);
});

test('uses explicit selection mode with compact batch bar and collapsed-group warning', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const panel = await openMobileOverview(
    page,
    String(testInfo.project.use.baseURL),
  );

  await expect(panel.locator('[role="checkbox"]')).toHaveCount(0);
  await expect(
    panel.locator('[data-web-shell-overview-row-actions]').first(),
  ).toBeVisible();

  // Enable parent/child grouping first, then enter explicit selection mode.
  await panel.locator('[data-web-shell-overview-mobile-filter-trigger]').tap();
  const filterSheet = page.locator('[data-web-shell-overview-filter-sheet]');
  await filterSheet
    .locator('[data-web-shell-overview-sheet-group="parent"]')
    .tap();
  await filterSheet.locator('[data-web-shell-overview-filter-apply]').tap();
  await expect(filterSheet).toBeHidden();

  const selectToggle = panel.locator(
    '[data-web-shell-overview-mobile-select-toggle]',
  );
  const toggleBox = (await selectToggle.boundingBox())!;
  expect(toggleBox.width).toBeGreaterThanOrEqual(44);
  expect(toggleBox.height).toBeGreaterThanOrEqual(44);
  await selectToggle.tap();

  const selectionBar = panel.locator(
    '[data-web-shell-overview-mobile-selection-bar]',
  );
  await expect(selectionBar).toBeVisible();
  await expect(
    panel.locator('[data-web-shell-overview-mobile-toolbar]'),
  ).toHaveCount(0);
  await expect(panel.locator('[role="checkbox"]').first()).toBeVisible();
  await expect(
    panel.locator('[data-web-shell-overview-row-actions]'),
  ).toHaveCount(0);

  const parentRow = panel
    .locator('[data-web-shell-overview-mobile-row]')
    .filter({ hasText: 'Mobile session 9 with' })
    .first();
  const expand = parentRow.locator('[data-web-shell-overview-group-expand]');
  const expandBox = (await expand.boundingBox())!;
  expect(expandBox.width).toBeGreaterThanOrEqual(44);
  expect(expandBox.height).toBeGreaterThanOrEqual(44);
  await expand.tap();

  const childRow = panel
    .locator('[data-web-shell-overview-mobile-row]')
    .filter({ hasText: 'Mobile session 10 with' })
    .first();
  await expect(childRow).toBeVisible();
  await childRow.locator('[data-web-shell-session-title]').tap();
  await expect(page.locator('[data-web-shell-overview-side-pane]')).toHaveCount(
    0,
  );
  await expect(selectionBar).toContainText('1');

  await expand.tap();
  await expect(childRow).toHaveCount(0);
  const hidden = selectionBar.locator(
    '[data-web-shell-overview-mobile-selection-hidden]',
  );
  await expect(hidden).toBeVisible();
  await expect(hidden).toHaveAttribute(
    'data-web-shell-overview-mobile-selection-hidden-count',
    '1',
  );

  const runningRow = panel
    .locator('[data-web-shell-overview-mobile-row]')
    .filter({ hasText: 'Mobile session 3 with' })
    .first();
  await runningRow.locator('[data-web-shell-session-title]').tap();
  await expect(selectionBar).toContainText('2');

  const batchBar = panel.locator('[data-web-shell-overview-mobile-batch-bar]');
  await expect(batchBar).toBeVisible();
  const stop = batchBar.locator('[data-web-shell-overview-mobile-batch-stop]');
  await expect(stop).toBeEnabled();

  // Leave only archivable idle sessions selected before opening Archive.
  await runningRow.locator('[data-web-shell-session-title]').tap();
  const idleRow = panel
    .locator('[data-web-shell-overview-mobile-row]')
    .filter({ hasText: 'Mobile session 8 with' })
    .first();
  await idleRow.locator('[data-web-shell-session-title]').tap();
  await expect(stop).toBeDisabled();

  await batchBar.locator('[data-web-shell-overview-mobile-batch-more]').tap();
  const batchSheet = page.locator(
    '[data-web-shell-overview-mobile-batch-sheet]',
  );
  await expect(batchSheet).toBeVisible();
  const sheetActionHeights = await batchSheet
    .locator(
      '[data-web-shell-overview-mobile-batch-release], [data-web-shell-overview-mobile-batch-archive], [data-web-shell-overview-mobile-batch-delete], [data-web-shell-overview-mobile-batch-open-tab], [data-web-shell-overview-mobile-batch-open-split]',
    )
    .evaluateAll((buttons) =>
      buttons.map((button) => button.getBoundingClientRect().height),
    );
  expect(sheetActionHeights.length).toBeGreaterThanOrEqual(4);
  for (const height of sheetActionHeights) {
    expect(height).toBeGreaterThanOrEqual(44);
  }

  await batchSheet
    .locator('[data-web-shell-overview-mobile-batch-archive]')
    .tap();
  await expect(batchSheet).toBeHidden();
  const archiveDialog = page.locator('[role="alertdialog"]');
  await expect(archiveDialog).toBeVisible();
  await archiveDialog.getByRole('button', { name: 'Cancel' }).tap();
  await expect(archiveDialog).toHaveCount(0);

  const selectAll = selectionBar.locator(
    '[data-web-shell-overview-mobile-select-all]',
  );
  await selectAll.tap();
  await expect(selectAll).toHaveAttribute('aria-pressed', 'true');
  await selectAll.tap();
  await expect(selectAll).toHaveAttribute('aria-pressed', 'false');

  await selectionBar
    .locator('[data-web-shell-overview-mobile-selection-cancel]')
    .tap();
  await expect(
    panel.locator('[data-web-shell-overview-mobile-toolbar]'),
  ).toBeVisible();
  await expect(panel.locator('[role="checkbox"]')).toHaveCount(0);
});

test('adapts parent/child grouping with 44px disclosure and single-line aggregate signals', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const panel = await openMobileOverview(
    page,
    String(testInfo.project.use.baseURL),
  );

  await panel.locator('[data-web-shell-overview-mobile-filter-trigger]').tap();
  const filterSheet = page.locator('[data-web-shell-overview-filter-sheet]');
  await filterSheet
    .locator('[data-web-shell-overview-sheet-group="parent"]')
    .tap();
  await filterSheet.locator('[data-web-shell-overview-filter-apply]').tap();
  await expect(filterSheet).toBeHidden();

  const parentRow = panel
    .locator('[data-web-shell-overview-mobile-row]')
    .filter({ hasText: 'Mobile session 9 with' })
    .first();
  await expect(parentRow).toBeVisible();
  const expand = parentRow.locator('[data-web-shell-overview-group-expand]');
  const expandBox = (await expand.boundingBox())!;
  expect(expandBox.width).toBeGreaterThanOrEqual(44);
  expect(expandBox.height).toBeGreaterThanOrEqual(44);

  const signals = parentRow.locator('[data-web-shell-overview-mobile-signals]');
  await expect(signals).toBeVisible();
  await expect(
    signals.locator('[data-web-shell-overview-mobile-child-alerts]'),
  ).toBeVisible();
  expect(
    await signals.evaluate((element) => getComputedStyle(element).flexWrap),
  ).toBe('nowrap');
  expect(
    await signals.evaluate((element) => getComputedStyle(element).overflowX),
  ).toBe('auto');
  expect(
    await panel.evaluate(
      (element) => element.scrollWidth - element.clientWidth,
    ),
  ).toBeLessThanOrEqual(1);

  await expand.tap();
  const childRow = panel
    .locator('[data-web-shell-overview-mobile-row]')
    .filter({ hasText: 'Mobile session 10 with' })
    .first();
  await expect(childRow).toBeVisible();
  const expandedOrder = await panel
    .locator(
      '[data-web-shell-overview-mobile-row] [data-web-shell-session-title]',
    )
    .allTextContents();
  const parentOrderIndex = expandedOrder.findIndex((text) =>
    text.includes('Mobile session 9 with'),
  );
  const childOrderIndex = expandedOrder.findIndex((text) =>
    text.includes('Mobile session 10 with'),
  );
  expect(parentOrderIndex).toBeGreaterThanOrEqual(0);
  expect(childOrderIndex).toBe(parentOrderIndex + 1);
  await expect(
    childRow.locator('[data-web-shell-overview-child-row="true"]'),
  ).toBeVisible();

  await parentRow.locator('[data-web-shell-session-title]').tap();
  await expect(
    page.locator('[data-web-shell-overview-side-pane]'),
  ).toBeVisible();
  await page.locator('[data-web-shell-overview-side-back]').tap();
  await expect(childRow).toBeVisible();
});

test('refreshes overview after BFCache restore and throttles duplicate resume events', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let sessionListRequests = 0;
  page.on('request', (request) => {
    const pathname = new URL(request.url()).pathname;
    if (pathname.endsWith('/sessions')) {
      sessionListRequests += 1;
    }
  });
  const panel = await openMobileOverview(
    page,
    String(testInfo.project.use.baseURL),
  );
  await expect(panel).toBeVisible();
  const initialRequests = sessionListRequests;
  expect(initialRequests).toBeGreaterThan(0);

  await page.evaluate(() => {
    window.dispatchEvent(
      new PageTransitionEvent('pageshow', { persisted: true }),
    );
  });
  await expect.poll(() => sessionListRequests).toBeGreaterThan(initialRequests);

  const afterRestore = sessionListRequests;
  await page.evaluate(() => {
    window.dispatchEvent(new Event('online'));
  });
  await page.waitForTimeout(300);
  expect(sessionListRequests).toBe(afterRestore);
});

test('uses progressive load-more with filter-sheet page size and keeps loaded range after overlay return', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const panel = await openMobileOverview(
    page,
    String(testInfo.project.use.baseURL),
    buildScenario(25),
  );

  await expect(panel.locator('[data-web-shell-session-footer]')).toHaveCount(0);

  await panel.locator('[data-web-shell-overview-mobile-filter-trigger]').tap();
  const sheet = page.locator('[data-web-shell-overview-filter-sheet]');
  const pageSizeSection = sheet.locator(
    '[data-web-shell-overview-sheet-section="pageSize"]',
  );
  await expect(pageSizeSection).toBeVisible();
  await pageSizeSection
    .locator('[data-web-shell-overview-sheet-page-size="10"]')
    .tap();
  await sheet.locator('[data-web-shell-overview-filter-apply]').tap();
  await expect(sheet).toBeHidden();

  await expect(
    panel.locator('[data-web-shell-overview-mobile-filter-count]'),
  ).toHaveCount(0);

  const rows = panel.locator('[data-web-shell-overview-mobile-row]');
  await expect(rows).toHaveCount(10);
  await expect(panel.locator('[data-web-shell-session-footer]')).toHaveCount(0);

  const loadMore = panel.locator(
    '[data-web-shell-overview-mobile-load-more-button]',
  );
  await expect(loadMore).toBeVisible();
  await expect(loadMore).toContainText('15 remaining');
  const loadMoreBox = (await loadMore.boundingBox())!;
  expect(loadMoreBox.height).toBeGreaterThanOrEqual(44);
  expect(
    await panel.evaluate(
      (element) => element.scrollWidth - element.clientWidth,
    ),
  ).toBeLessThanOrEqual(1);

  await loadMore.tap();
  await expect(rows).toHaveCount(20);
  await expect(loadMore).toContainText('5 remaining');

  const fifteenthRow = rows
    .filter({ hasText: 'Mobile session 15 with' })
    .first();
  await fifteenthRow.scrollIntoViewIfNeeded();
  await fifteenthRow.locator('[data-web-shell-session-title]').tap();
  const sidePane = page.locator('[data-web-shell-overview-side-pane]');
  await expect(sidePane).toBeVisible();
  await sidePane.locator('[data-web-shell-overview-side-back]').tap();
  await expect(sidePane).toHaveCount(0);

  await expect(rows).toHaveCount(20);
  await expect(fifteenthRow).toBeVisible();

  await loadMore.scrollIntoViewIfNeeded();
  await loadMore.tap();
  await expect(rows).toHaveCount(25);
  await expect(loadMore).toHaveCount(0);
  await expect(panel.locator('[data-web-shell-session-footer]')).toHaveCount(0);
});
