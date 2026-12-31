/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Page } from '@playwright/test';
import { expect, test } from './utils/test';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

test.use({ viewport: { width: 1366, height: 844 } });

const workspaceCwd = '/tmp/qwen-code-worktree';
const observedAt = '2026-12-30T10:00:00Z';
const longTitle =
  'Long approval session title for checking focus traversal and mouse selection';

function pr(number: number) {
  return {
    number,
    url: `https://github.com/qwenlm/qwen-code/pull/${number}`,
    state: 'open' as const,
    activity: {
      observedAt,
      headSha: 'a'.repeat(40),
      checks: 'failing' as const,
      failingChecks: ['Linux build'],
    },
  };
}

async function openQueue(page: Page, baseURL: string) {
  const sessions: DaemonSessionSummary[] = [
    {
      sessionId: 'current-session',
      displayName: 'Current session',
      workspaceCwd,
      clientCount: 1,
      hasActivePrompt: false,
      updatedAt: observedAt,
    },
    {
      sessionId: 'long-title',
      displayName: longTitle,
      workspaceCwd,
      clientCount: 1,
      hasActivePrompt: true,
      isWaitingForPermission: true,
      isWaitingForUserQuestion: true,
      updatedAt: observedAt,
    },
    {
      sessionId: 'fix-tests-a',
      displayName: 'Fix tests',
      workspaceCwd,
      clientCount: 1,
      hasActivePrompt: true,
      updatedAt: observedAt,
      prs: [pr(23236)],
    },
    {
      sessionId: 'fix-tests-b',
      displayName: 'Fix tests',
      workspaceCwd,
      clientCount: 1,
      hasActivePrompt: true,
      updatedAt: observedAt,
      prs: [pr(23237)],
    },
  ];
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: 'current-session',
    displayName: 'Current session',
    sessions,
    capabilities: {
      features: [
        'session_events',
        'session_source_metadata',
        'workspace_session_live_state',
        'workspace_session_metadata',
        'workspace_qualified_rest_core',
      ],
      workspaces: [
        { id: 'worktree', cwd: workspaceCwd, primary: true, trusted: true },
      ],
    },
  });
  await installMockDaemon(page, scenario, { baseURL });
  await page.goto('/?lang=zh-CN');
  await page
    .getByRole('button', { name: /待我处理/ })
    .first()
    .click();
  const longRow = page.locator('li button').filter({ hasText: longTitle });
  const target = page.locator('li button').filter({ hasText: '#23236' });
  await expect(longRow).toHaveCount(1);
  await expect(target).toHaveCount(1);
  return { longRow, target };
}

async function focusByTab(page: Page, row: ReturnType<Page['locator']>) {
  let focused = false;
  for (let i = 0; i < 12 && !focused; i++) {
    await page.keyboard.press('Tab');
    focused = await row.evaluate((el) => el === document.activeElement);
  }
  expect(focused).toBe(true);
}

test('keeps row positions stable when keyboard focus moves into a mouse click @smoke', async ({
  page,
}, testInfo) => {
  const { longRow, target } = await openQueue(
    page,
    String(testInfo.project.use.baseURL),
  );
  const unfocused = await Promise.all([
    longRow.boundingBox(),
    target.boundingBox(),
  ]);
  expect(unfocused[0] && unfocused[1]).toBeTruthy();

  await focusByTab(page, longRow);
  const tooltip = page.locator(
    '[data-slot="tooltip-content"][data-state="instant-open"]',
  );
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText(longTitle);
  await expect(tooltip).toContainText('待批准 · 需输入');
  expect(
    await tooltip.evaluate((el) => getComputedStyle(el).pointerEvents),
  ).toBe('none');
  expect(await longRow.getAttribute('aria-describedby')).toBeNull();

  const focusedBoxes = await Promise.all([
    longRow.boundingBox(),
    target.boundingBox(),
  ]);
  expect(focusedBoxes[0] && focusedBoxes[1]).toBeTruthy();
  expect(
    Math.abs(focusedBoxes[0]!.height - unfocused[0]!.height),
  ).toBeLessThanOrEqual(1);
  expect(Math.abs(focusedBoxes[1]!.y - unfocused[1]!.y)).toBeLessThanOrEqual(1);

  const center = {
    x: focusedBoxes[1]!.x + focusedBoxes[1]!.width / 2,
    y: focusedBoxes[1]!.y + focusedBoxes[1]!.height / 2,
  };
  await page.mouse.move(center.x, center.y);
  await page.mouse.down();
  const pressed = await target.boundingBox();
  expect(pressed).toBeTruthy();
  expect(Math.abs(pressed!.y - focusedBoxes[1]!.y)).toBeLessThanOrEqual(1);
  await page.mouse.up();

  await expect(page).toHaveURL(/\/session\/fix-tests-a(?:\?|$)/);
});

test('shows the full title after Tab scrolls a row into view @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1366, height: 200 });
  const { longRow } = await openQueue(
    page,
    String(testInfo.project.use.baseURL),
  );
  await page.mouse.move(1200, 100);
  await expect(longRow).not.toBeInViewport({ ratio: 1 });
  await focusByTab(page, longRow);
  await expect(longRow).toBeInViewport({ ratio: 1 });
  await expect(longRow).toHaveAttribute('data-state', 'instant-open');
  const tooltip = page.getByRole('tooltip');
  await expect(tooltip).toHaveText(`${longTitle} · 待批准 · 需输入`);
  await page.keyboard.press('Escape');
  await expect(tooltip).toHaveCount(0);
  await expect(longRow).toBeFocused();
});

test('keeps an upper row clickable while a lower row tooltip overlaps it @smoke', async ({
  page,
}, testInfo) => {
  const { longRow, target } = await openQueue(
    page,
    String(testInfo.project.use.baseURL),
  );
  const targetBox = await target.boundingBox();
  expect(targetBox).toBeTruthy();
  const point = {
    x: targetBox!.x + 24,
    y: targetBox!.y - 16,
  };
  await page.mouse.move(point.x, point.y);
  await focusByTab(page, target);
  const tooltip = page.locator(
    '[data-slot="tooltip-content"][data-state="instant-open"]',
  );
  await expect(tooltip).toBeVisible();

  const [upperBox, tooltipBox] = await Promise.all([
    longRow.boundingBox(),
    tooltip.boundingBox(),
  ]);
  expect(upperBox && tooltipBox).toBeTruthy();
  expect(point.x).toBeGreaterThanOrEqual(tooltipBox!.x);
  expect(point.x).toBeLessThanOrEqual(tooltipBox!.x + tooltipBox!.width);
  expect(point.y).toBeGreaterThanOrEqual(tooltipBox!.y);
  expect(point.y).toBeLessThanOrEqual(tooltipBox!.y + tooltipBox!.height);
  expect(point.x).toBeGreaterThanOrEqual(upperBox!.x);
  expect(point.y).toBeGreaterThanOrEqual(upperBox!.y);
  expect(point.y).toBeLessThanOrEqual(upperBox!.y + upperBox!.height);

  await page.mouse.down();
  await page.mouse.up();

  await expect(page).toHaveURL(/\/session\/long-title(?:\?|$)/);
});
