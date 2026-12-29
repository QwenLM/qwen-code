/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page, type TestInfo } from './utils/test';
import {
  installSubSessionsOverviewDaemon,
  SUBSESSION_EVIDENCE_DIR,
} from './utils/subSessionsOverviewFixture';
import { replayCompleteEvent } from './utils/mockDaemon';

async function openOverviewOnMobile(page: Page, testInfo: TestInfo) {
  const { scenario, daemon } = await installSubSessionsOverviewDaemon(
    page,
    testInfo,
  );
  await page.goto(`/session/${scenario.sessionId}?language=en-US`);
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await page.getByRole('button', { name: 'Toggle menu', exact: true }).tap();
  await page.locator('[data-web-shell-navigation-trigger]').tap();
  const menu = page.locator('[data-web-shell-sidebar-more]');
  await menu
    .getByRole('button', { name: 'Session Overview', exact: true })
    .tap();
  const panel = page.locator('[data-web-shell-session-panel]');
  await expect(panel).toBeVisible();
  return { scenario, daemon, panel };
}

test('sub-sessions overview is touch-usable and opens sessions in the side panel on mobile', async ({
  page,
}, testInfo) => {
  const { panel } = await openOverviewOnMobile(page, testInfo);
  mkdirSync(SUBSESSION_EVIDENCE_DIR, { recursive: true });
  const prefix = testInfo.project.name;
  await page.screenshot({
    path: resolve(SUBSESSION_EVIDENCE_DIR, `${prefix}-before-sessions.png`),
  });

  const subSessionsTab = panel.locator(
    '[data-web-shell-overview-view="subSessions"]',
  );
  const tabBox = await subSessionsTab.boundingBox();
  expect(tabBox).not.toBeNull();
  expect(tabBox!.height).toBeGreaterThanOrEqual(44);
  await subSessionsTab.tap();
  await expect(panel.locator('[data-web-shell-subsessions]')).toBeVisible();
  await expect(panel.locator('[data-web-shell-subsession-row]')).toHaveCount(7);
  await expect(
    panel.locator('[data-web-shell-subsession-workspace]'),
  ).toHaveCount(3);
  await page.screenshot({
    path: resolve(SUBSESSION_EVIDENCE_DIR, `${prefix}-after-subsessions.png`),
  });

  const overflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);

  const rowSelectHit = await panel
    .locator('[data-web-shell-subsession-select="child-alpha-run"]')
    .evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const target = document.elementFromPoint(
        rect.left + rect.width / 2 + 18,
        rect.top + rect.height / 2 + 18,
      );
      return Boolean(
        target?.closest('[data-web-shell-subsession-select="child-alpha-run"]'),
      );
    });
  expect(rowSelectHit).toBe(true);

  const filterWaiting = panel.locator(
    '[data-web-shell-subsession-filter="waiting"]',
  );
  const filterBox = await filterWaiting.boundingBox();
  expect(filterBox).not.toBeNull();
  expect(filterBox!.height).toBeGreaterThanOrEqual(44);
  await filterWaiting.tap();
  await expect(panel.locator('[data-web-shell-subsession-row]')).toHaveCount(1);
  await panel.locator('[data-web-shell-subsession-filter="all"]').tap();
  await expect(panel.locator('[data-web-shell-subsession-row]')).toHaveCount(7);

  const openButton = panel.locator(
    '[data-web-shell-subsession-open-panel="child-alpha-run"]',
  );
  const openBox = await openButton.boundingBox();
  expect(openBox).not.toBeNull();
  expect(openBox!.width).toBeGreaterThanOrEqual(44);
  expect(openBox!.height).toBeGreaterThanOrEqual(44);

  await openButton.tap();
  await expect(
    page.locator('[data-web-shell-overview-side-session-id="child-alpha-run"]'),
  ).toBeVisible();
  await expect(page.locator('[data-web-shell-session-panel]')).toHaveCount(1);
  await page.screenshot({
    path: resolve(SUBSESSION_EVIDENCE_DIR, `${prefix}-after-right-panel.png`),
  });
});

test('stopping queued follow-ups keeps in-flight sends on mobile @smoke', async ({
  page,
}, testInfo) => {
  const { panel } = await openOverviewOnMobile(page, testInfo);
  await panel.locator('[data-web-shell-overview-view="subSessions"]').tap();
  await expect(panel.locator('[data-web-shell-subsession-row]')).toHaveCount(7);
  const sends: string[] = [];
  let failFirstBatch = true;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/session/parent-alpha/sub-sessions', async (route) => {
    const sessionId = route.request().postDataJSON().targetSessionId as string;
    const index = sends.push(sessionId) - 1;
    await held;
    if (failFirstBatch && index === 0) {
      await route.fulfill({
        status: 400,
        json: { code: 'invalid_sub_session_target', error: 'Invalid target' },
      });
      return;
    }
    await route.fulfill({ status: 202, json: { sessionId } });
  });
  await panel.locator('[data-web-shell-subsession-select-all]').tap();
  await panel.locator('[data-web-shell-subsession-batch-follow-up]').tap();
  await page
    .getByRole('textbox', { name: 'Follow-up message' })
    .fill('Check progress');
  await page.getByTestId('subsessions-follow-up-confirm').tap();
  const results = panel.locator(
    '[data-web-shell-subsession-batch-results="followUp"]',
  );
  try {
    await expect.poll(() => sends.length).toBe(4);
    await results.getByRole('button', { name: 'Stop queued sends' }).tap();
    await expect(results.getByText('Not sent').first()).toBeVisible();
    await expect(results.getByText('Sending', { exact: true })).toHaveCount(4);
    expect(
      await results.evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(0);
  } finally {
    release();
  }
  await expect(
    results.locator('[data-web-shell-subsession-batch-result="success"]'),
  ).toHaveCount(3);
  await expect(
    results.locator('[data-web-shell-subsession-batch-result="failure"]'),
  ).toContainText('Invalid target');
  await expect(
    results.locator('[data-web-shell-subsession-batch-result="unsent"]'),
  ).toHaveCount(3);
  const failedId = sends[0]!;
  await expect(
    panel.locator(`[data-web-shell-subsession-select="${failedId}"]`),
  ).toHaveAttribute('data-state', 'checked');
  await expect(
    panel.locator('[data-web-shell-subsession-select][data-state="checked"]'),
  ).toHaveCount(1);
  failFirstBatch = false;
  await panel.locator('[data-web-shell-subsession-batch-follow-up]').tap();
  await page
    .getByRole('textbox', { name: 'Follow-up message' })
    .fill('Retry failed');
  await page.getByTestId('subsessions-follow-up-confirm').tap();
  await expect(results.getByText('1 of 1 succeeded')).toBeVisible();
  expect(sends).toHaveLength(5);
  expect(sends[4]).toBe(failedId);
});

test('mobile batch follow-up and stop report per-item results', async ({
  page,
}, testInfo) => {
  const { panel } = await openOverviewOnMobile(page, testInfo);
  mkdirSync(SUBSESSION_EVIDENCE_DIR, { recursive: true });
  const prefix = testInfo.project.name;

  await panel.locator('[data-web-shell-overview-view="subSessions"]').tap();
  await expect(panel.locator('[data-web-shell-subsession-row]')).toHaveCount(7);

  await page.route(
    (url) => url.pathname === '/session/parent-alpha/sub-sessions',
    async (route) => {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      if (body['targetSessionId'] === 'child-alpha-run') {
        await route.fulfill({
          status: 202,
          json: { sessionId: 'child-alpha-run', taskId: 'task-mobile' },
        });
        return;
      }
      await route.fulfill({
        status: 409,
        json: {
          code: 'sub_session_send_refused',
          error: 'destination session is busy',
        },
      });
    },
  );

  await panel
    .locator('[data-web-shell-subsession-select="child-alpha-run"]')
    .tap();
  await panel
    .locator('[data-web-shell-subsession-select="child-alpha-settled"]')
    .tap();
  const followUp = panel.locator('[data-web-shell-subsession-batch-follow-up]');
  await expect(followUp).toContainText('Follow up (2)');
  await followUp.tap();
  const followUpDialog = page.getByTestId('subsessions-follow-up-dialog');
  await expect(followUpDialog).toBeVisible();
  await followUpDialog
    .getByRole('textbox', { name: 'Follow-up message' })
    .fill('Please verify the mobile checklist.');
  await followUpDialog.getByTestId('subsessions-follow-up-confirm').tap();
  await expect(followUpDialog).toHaveCount(0);
  const followUpResults = panel.locator(
    '[data-web-shell-subsession-batch-results="followUp"]',
  );
  await expect(followUpResults).toContainText('1 of 2 succeeded');
  await expect(
    followUpResults.locator('[data-web-shell-subsession-batch-result]'),
  ).toHaveCount(2);
  await expect(
    followUpResults.locator('[data-web-shell-subsession-batch-result]').nth(1),
  ).toContainText('destination session is busy');
  await page.screenshot({
    path: resolve(SUBSESSION_EVIDENCE_DIR, `${prefix}-after-follow-up.png`),
  });

  await panel
    .locator('[data-web-shell-subsession-select="child-alpha-run"]')
    .tap();
  await panel
    .locator('[data-web-shell-subsession-select="child-alpha-wait"]')
    .tap();
  const stop = panel.locator('[data-web-shell-subsession-batch-stop]');
  await expect(stop).toContainText('Stop (2)');
  await stop.tap();
  const stopDialog = page.getByTestId('subsessions-stop-dialog');
  await expect(stopDialog).toBeVisible();
  await expect(stopDialog).toContainText(
    'Cancel active turns in 2 selected sub-sessions?',
  );
  await stopDialog.getByTestId('subsessions-stop-confirm').tap();
  await expect(stopDialog).toHaveCount(0);
  const stopResults = panel.locator(
    '[data-web-shell-subsession-batch-results="stop"]',
  );
  await expect(stopResults).toContainText('2 of 2 succeeded');
  await expect(
    stopResults.locator('[data-web-shell-subsession-batch-result="success"]'),
  ).toHaveCount(2);
  await page.screenshot({
    path: resolve(SUBSESSION_EVIDENCE_DIR, `${prefix}-after-stop.png`),
  });
  const overflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
});
