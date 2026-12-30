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
  SANITIZED_PRIMARY_WORKSPACE,
  SANITIZED_SECONDARY_WORKSPACE,
  SUBSESSION_EVIDENCE_DIR,
  subSessionTasksByParent,
  type InstallSubSessionsOverviewOptions,
} from './utils/subSessionsOverviewFixture';
import { replayCompleteEvent } from './utils/mockDaemon';

test.use({ viewport: { width: 1280, height: 900 } });

async function openOverview(
  page: Page,
  testInfo: TestInfo,
  options: InstallSubSessionsOverviewOptions = {},
) {
  const { scenario, daemon } = await installSubSessionsOverviewDaemon(
    page,
    testInfo,
    options,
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
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page
    .locator('[data-web-shell-sidebar-more]')
    .getByRole('button', { name: 'Session Overview', exact: true })
    .click();
  const panel = page.locator('[data-web-shell-session-panel]');
  await expect(panel).toBeVisible();
  return { scenario, daemon, panel };
}

function ensureEvidenceDir(): void {
  mkdirSync(SUBSESSION_EVIDENCE_DIR, { recursive: true });
}

test('groups cross-parent sub-sessions by workspace, filters, opens in the side panel, and batches follow-ups @smoke', async ({
  page,
}, testInfo) => {
  const childSessionRequests: string[] = [];
  const taskRequests: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/session/child-')) {
      childSessionRequests.push(url.pathname);
    }
    if (url.pathname.endsWith('/tasks')) {
      taskRequests.push(url.pathname);
    }
  });

  const { panel } = await openOverview(page, testInfo);
  ensureEvidenceDir();
  const webVisibleTaskKeys = new Set([
    'kind',
    'id',
    'sessionId',
    'workspaceCwd',
    'label',
    'status',
    'startTime',
    'endTime',
    'runtimeMs',
    'byPerson',
    'waitingForInput',
    'trackingStatus',
    'daemonLink',
    'workspaceId',
    'workspaceGeneration',
    'lostContact',
  ]);
  for (const task of Object.values(subSessionTasksByParent()).flat()) {
    expect(
      Object.keys(task).filter((key) => !webVisibleTaskKeys.has(key)),
    ).toEqual([]);
    for (const waitOnly of [
      'result',
      'resultTruncated',
      'resultUnavailable',
      'unavailableReason',
      'delivery',
    ]) {
      expect(task).not.toHaveProperty(waitOnly);
    }
  }
  await page.screenshot({
    path: resolve(SUBSESSION_EVIDENCE_DIR, 'desktop-before-sessions.png'),
  });

  await panel.locator('[data-web-shell-overview-view="subSessions"]').click();
  await expect(panel.locator('[data-web-shell-subsessions]')).toBeVisible();
  await expect(panel.locator('[data-web-shell-subsession-row]')).toHaveCount(7);

  const workspaceGroups = panel.locator(
    '[data-web-shell-subsession-workspace]',
  );
  await expect(workspaceGroups).toHaveCount(3);
  await expect(workspaceGroups.nth(0)).toHaveAttribute(
    'data-web-shell-subsession-workspace',
    SANITIZED_PRIMARY_WORKSPACE,
  );
  await expect(workspaceGroups.nth(1)).toHaveAttribute(
    'data-web-shell-subsession-workspace',
    SANITIZED_SECONDARY_WORKSPACE,
  );
  await expect(workspaceGroups.nth(2)).toHaveAttribute(
    'data-web-shell-subsession-workspace',
    '/srv/sanitized-sandbox/repo',
  );
  await expect(
    panel.locator('[data-web-shell-subsession-workspace]').nth(2),
  ).toContainText('linked-sandbox');
  await expect(panel.getByText('Parent · Beta hardening')).toBeVisible();
  await expect(
    panel.locator('[data-web-shell-subsession-parent-group]').filter({
      hasText: 'Parent · Release checklist',
    }),
  ).toHaveCount(2);

  // Activity and task delivery stay distinct: an active child with no task
  // record is still Unknown, never Completed.
  const unknownRow = panel.locator(
    '[data-web-shell-subsession-row="child-alpha-unknown"]',
  );
  await expect(
    unknownRow.locator('[data-web-shell-subsession-session-status="running"]'),
  ).toContainText('Session: Running');
  const unknownTask = unknownRow.locator(
    '[data-web-shell-subsession-task-status="unknown"]',
  );
  await expect(unknownTask).toHaveAttribute(
    'data-task-unknown-reason',
    'not-recorded',
  );
  await expect(unknownTask).toContainText('Unknown (no task record)');

  const trackedRow = panel.locator(
    '[data-web-shell-subsession-row="child-alpha-run"]',
  );
  const trackedTask = trackedRow.locator(
    '[data-web-shell-subsession-task-status="running"]',
  );
  await expect(trackedTask).toHaveAttribute(
    'data-tracking-status',
    'no-progress',
  );
  await expect(
    trackedTask.locator(
      '[data-web-shell-subsession-tracking-status="no-progress"]',
    ),
  ).toContainText('no progress yet');

  const waitingRow = panel.locator(
    '[data-web-shell-subsession-row="child-alpha-wait"]',
  );
  await expect(
    waitingRow.locator(
      '[data-web-shell-subsession-session-status="askUserQuestion"]',
    ),
  ).toContainText('Session: User input needed');
  await expect(
    waitingRow.locator('[data-web-shell-subsession-task-status="waiting"]'),
  ).toContainText('Task: Needs your answer');

  const settledRow = panel.locator(
    '[data-web-shell-subsession-row="child-alpha-settled"]',
  );
  await expect(
    settledRow.locator('[data-web-shell-subsession-task-status="completed"]'),
  ).toContainText('Task: Completed');
  await expect(
    settledRow.locator('[data-testid="pr-quick-signal"]'),
  ).toContainText('#9012');

  const interruptedTaskRow = panel.locator(
    '[data-web-shell-subsession-row="child-beta-fail"]',
  );
  await expect(
    interruptedTaskRow.locator(
      '[data-web-shell-subsession-session-status="error"]',
    ),
  ).toContainText('Session: Error');
  await expect(
    interruptedTaskRow.locator(
      '[data-web-shell-subsession-task-status="interrupted"]',
    ),
  ).toContainText('Task: Interrupted');
  await expect(
    interruptedTaskRow.locator('[data-testid="pr-quick-signal"]'),
  ).toContainText('#9013');

  const lostRow = panel.locator(
    '[data-web-shell-subsession-row="child-beta-lost"]',
  );
  await expect(
    lostRow.locator('[data-web-shell-subsession-session-status="idle"]'),
  ).toContainText('Session: Idle');
  const lostTask = lostRow.locator(
    '[data-web-shell-subsession-task-status="unknown"]',
  );
  await expect(lostTask).toHaveAttribute(
    'data-task-unknown-reason',
    'contact-lost',
  );
  await expect(lostTask).toContainText('Unknown (contact lost)');

  const filters = panel.locator('[data-web-shell-subsession-filter]');
  const rowLabels = () =>
    panel.locator('[data-web-shell-subsession-open-title]').allTextContents();
  await filters.filter({ hasText: 'Waiting for input' }).click();
  await expect(panel.locator('[data-web-shell-subsession-row]')).toHaveCount(1);
  expect(await rowLabels()).toEqual(['Child · Confirm rollout choice']);
  await filters.filter({ hasText: /^Error/ }).click();
  await expect(panel.locator('[data-web-shell-subsession-row]')).toHaveCount(2);
  expect(await rowLabels()).toEqual([
    'Child · Lost contact task',
    'Child · Reproduce beta issue',
  ]);
  await filters.filter({ hasText: /^Running/ }).click();
  await expect(panel.locator('[data-web-shell-subsession-row]')).toHaveCount(3);
  expect(await rowLabels()).toEqual([
    'Child · Update migration guide',
    'Child · Live but task unknown',
    'Child · Remote benchmark run',
  ]);
  await filters.filter({ hasText: /^All/ }).click();
  await filters.filter({ hasText: 'PR needs action' }).click();
  await expect(panel.locator('[data-web-shell-subsession-row]')).toHaveCount(1);
  expect(await rowLabels()).toEqual(['Child · Summary settled']);
  await filters.filter({ hasText: 'PR merged' }).click();
  await expect(panel.locator('[data-web-shell-subsession-row]')).toHaveCount(1);
  expect(await rowLabels()).toEqual(['Child · Reproduce beta issue']);
  await filters.filter({ hasText: /^All/ }).click();
  await expect(panel.locator('[data-web-shell-subsession-row]')).toHaveCount(7);

  const search = panel.getByRole('textbox', {
    name: 'Search title, branch, PR or ID…',
  });
  await search.fill('Reproduce beta');
  await expect(panel.locator('[data-web-shell-subsession-row]')).toHaveCount(1);
  expect(await rowLabels()).toEqual(['Child · Reproduce beta issue']);
  await search.fill('');
  await expect(panel.locator('[data-web-shell-subsession-row]')).toHaveCount(7);

  // The view only queried parent task lists; no child transcript or child
  // session endpoint was touched before the user explicitly opens one.
  expect(childSessionRequests).toEqual([]);
  expect(
    taskRequests.every(
      (path) =>
        path === '/session/parent-alpha/tasks' ||
        path === '/session/parent-beta/tasks',
    ),
  ).toBe(true);
  expect(taskRequests.some((path) => path.includes('/child-'))).toBe(false);

  await page.screenshot({
    path: resolve(SUBSESSION_EVIDENCE_DIR, 'desktop-after-subsessions.png'),
  });

  const followUpBodies: Array<Record<string, unknown>> = [];
  await page.route(
    (url) => url.pathname === '/session/parent-alpha/sub-sessions',
    async (route) => {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      followUpBodies.push(body);
      if (body['targetSessionId'] === 'child-alpha-run') {
        await route.fulfill({
          status: 202,
          json: { sessionId: 'child-alpha-run', taskId: 'task-e2e' },
        });
        return;
      }
      await route.fulfill({
        status: 409,
        json: {
          code: 'sub_session_send_refused',
          error:
            'Open the destination worktree session before sending a follow-up.',
        },
      });
    },
  );

  await panel
    .locator('[data-web-shell-subsession-select="child-alpha-run"]')
    .click();
  await panel
    .locator('[data-web-shell-subsession-select="child-alpha-settled"]')
    .click();
  await panel.locator('[data-web-shell-subsession-batch-follow-up]').click();
  const followUpDialog = page.getByTestId('subsessions-follow-up-dialog');
  await expect(followUpDialog).toBeVisible();
  await expect(
    followUpDialog.getByTestId('subsessions-follow-up-confirm'),
  ).toBeDisabled();
  await page.screenshot({
    path: resolve(
      SUBSESSION_EVIDENCE_DIR,
      'desktop-after-follow-up-dialog.png',
    ),
  });
  await followUpDialog
    .getByRole('textbox', { name: 'Follow-up message' })
    .fill('Please verify the migration checklist.');
  await expect(
    followUpDialog.getByTestId('subsessions-follow-up-confirm'),
  ).toBeEnabled();
  await followUpDialog.getByTestId('subsessions-follow-up-confirm').click();
  await expect(followUpDialog).toHaveCount(0);
  await expect(
    panel.locator('[data-web-shell-subsession-batch-results="followUp"]'),
  ).toContainText('1 of 2 succeeded');
  const resultItems = panel.locator(
    '[data-web-shell-subsession-batch-results="followUp"] [data-web-shell-subsession-batch-result]',
  );
  await expect(resultItems).toHaveCount(2);
  await expect(resultItems.nth(0)).toHaveAttribute(
    'data-web-shell-subsession-batch-result',
    'success',
  );
  await expect(resultItems.nth(1)).toHaveAttribute(
    'data-web-shell-subsession-batch-result',
    'unknown',
  );
  await expect(resultItems.nth(1)).toContainText(
    'Open the destination worktree session before sending a follow-up.',
  );
  expect(followUpBodies).toHaveLength(2);
  expect(followUpBodies.map((body) => body['targetSessionId']).sort()).toEqual([
    'child-alpha-run',
    'child-alpha-settled',
  ]);
  expect(followUpBodies[0]?.['prompt']).toBe(
    'Please verify the migration checklist.',
  );

  await panel
    .locator('[data-web-shell-subsession-select="child-alpha-run"]')
    .click();
  await panel
    .locator('[data-web-shell-subsession-select="child-alpha-wait"]')
    .click();
  await expect(
    panel.locator('[data-web-shell-subsession-batch-stop]'),
  ).toContainText('Stop (2)');
  await panel.locator('[data-web-shell-subsession-batch-stop]').click();
  const stopDialog = page.getByTestId('subsessions-stop-dialog');
  await expect(stopDialog).toBeVisible();
  await expect(stopDialog).toContainText(
    'Cancel active turns in 2 selected sub-sessions?',
  );
  await stopDialog.getByTestId('subsessions-stop-confirm').click();
  await expect(stopDialog).toHaveCount(0);
  const stopResults = panel.locator(
    '[data-web-shell-subsession-batch-results="stop"]',
  );
  await expect(stopResults).toContainText('2 of 2 succeeded');
  await expect(
    stopResults.locator('[data-web-shell-subsession-batch-result="success"]'),
  ).toHaveCount(2);
  await page.screenshot({
    path: resolve(SUBSESSION_EVIDENCE_DIR, 'desktop-after-stop-results.png'),
  });

  await panel
    .locator('[data-web-shell-subsession-open-panel="child-alpha-run"]')
    .click();
  const sidePanel = page.locator(
    '[data-web-shell-overview-side-session-id="child-alpha-run"]',
  );
  await expect(sidePanel).toBeVisible();
  await expect(panel).toBeVisible();
  await expect
    .poll(() =>
      childSessionRequests.some((path) =>
        path.startsWith('/session/child-alpha-run/'),
      ),
    )
    .toBe(true);
  await page.screenshot({
    path: resolve(SUBSESSION_EVIDENCE_DIR, 'desktop-after-right-panel.png'),
  });
});

test('stopping queued sends preserves in-flight delivery and result focus @smoke', async ({
  page,
}, testInfo) => {
  const { panel } = await openOverview(page, testInfo);
  await panel.locator('[data-web-shell-overview-view="subSessions"]').click();
  await expect(panel.locator('[data-web-shell-subsession-row]')).toHaveCount(7);
  const sends: string[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/session/parent-alpha/sub-sessions', async (route) => {
    const sessionId = route.request().postDataJSON().targetSessionId as string;
    sends.push(sessionId);
    await held;
    await route.fulfill({ status: 202, json: { sessionId } });
  });
  await panel.locator('[data-web-shell-subsession-select-all]').click();
  await panel.locator('[data-web-shell-subsession-batch-follow-up]').click();
  const dialog = page.getByTestId('subsessions-follow-up-dialog');
  await dialog
    .getByRole('textbox', { name: 'Follow-up message' })
    .fill('Check queue');
  await dialog.getByTestId('subsessions-follow-up-confirm').click();
  const results = panel.locator(
    '[data-web-shell-subsession-batch-results="followUp"]',
  );
  try {
    await expect.poll(() => sends.length).toBe(4);
    await expect(results).toContainText('4 sending · 3 queued');
    const stop = results.getByRole('button', { name: 'Stop queued sends' });
    await stop.focus();
    await page.keyboard.press('Enter');
    await expect(
      results.locator('[data-web-shell-subsession-batch-result="unsent"]'),
    ).toHaveCount(3);
    await expect(results).toContainText('4 sending');
    expect(await results.evaluate((el) => el === document.activeElement)).toBe(
      true,
    );
    expect(sends).toHaveLength(4);
  } finally {
    release();
  }
  await expect(results).toContainText('4 of 7 succeeded');
  expect(sends).toHaveLength(4);
  await page.keyboard.press('Tab');
  await expect(results.getByRole('button', { name: 'Dismiss' })).toBeFocused();
});

test('keeps focus in the results panel when the queue drains automatically @smoke', async ({
  page,
}, testInfo) => {
  const { panel } = await openOverview(page, testInfo);
  await panel.locator('[data-web-shell-overview-view="subSessions"]').click();
  await expect(panel.locator('[data-web-shell-subsession-row]')).toHaveCount(7);
  const releases: Array<() => void> = [];
  await page.route('**/session/parent-alpha/sub-sessions', async (route) => {
    const sessionId = route.request().postDataJSON().targetSessionId as string;
    await new Promise<void>((resolve) => releases.push(resolve));
    await route.fulfill({ status: 202, json: { sessionId } });
  });
  try {
    await panel.locator('[data-web-shell-subsession-select-all]').click();
    await panel.locator('[data-web-shell-subsession-batch-follow-up]').click();
    const dialog = page.getByTestId('subsessions-follow-up-dialog');
    await dialog
      .getByRole('textbox', { name: 'Follow-up message' })
      .fill('Drain queue');
    await dialog.getByTestId('subsessions-follow-up-confirm').click();
    const results = panel.locator(
      '[data-web-shell-subsession-batch-results="followUp"]',
    );
    await expect(results).toHaveAttribute('role', 'region');
    await expect(results).toHaveAttribute('aria-label', 'Batch results');
    await expect.poll(() => releases.length).toBe(4);
    await expect(results).toContainText('4 sending · 3 queued');
    const stop = results.getByRole('button', { name: 'Stop queued sends' });
    await stop.focus();
    for (let i = 0; i < 3; i++) releases.shift()!();
    await expect.poll(() => releases.length).toBe(4);
    await expect(results).toContainText('4 sending · 0 queued');
    await expect(results).toBeFocused();
    await expect(
      results.getByRole('button', { name: 'Dismiss' }),
    ).toBeEnabled();
    while (releases.length > 0) releases.shift()!();
    await expect(results).toContainText('7 of 7 succeeded');
    await page.keyboard.press('Tab');
    await expect(
      results.getByRole('button', { name: 'Dismiss' }),
    ).toBeFocused();
  } finally {
    while (releases.length > 0) releases.shift()!();
  }
});

test('offline queue entries stay selected across a filtered manual retry', async ({
  page,
}, testInfo) => {
  const { panel } = await openOverview(page, testInfo);
  await panel.locator('[data-web-shell-overview-view="subSessions"]').click();
  const local = panel.locator(
    '[data-web-shell-subsession-row]:not([data-daemon-link]) [data-web-shell-subsession-select]',
  );
  await expect(local).toHaveCount(6);
  const sends: string[] = [];
  const held = Promise.withResolvers<void>();
  await page.route('**/session/parent-alpha/sub-sessions', async (route) => {
    const sessionId = route.request().postDataJSON().targetSessionId as string;
    sends.push(sessionId);
    await held.promise;
    await route.fulfill({ status: 202, json: { sessionId } });
  });
  const submit = async (message: string) => {
    await panel.locator('[data-web-shell-subsession-batch-follow-up]').click();
    await page
      .getByRole('textbox', { name: 'Follow-up message' })
      .fill(message);
    await page.getByTestId('subsessions-follow-up-confirm').click();
  };
  const results = panel.locator('[data-web-shell-subsession-batch-results]');
  const offline = page.getByText(/You are currently offline/);
  try {
    for (const box of await local.all()) await box.click();
    await submit('Check progress');
    await expect.poll(() => sends.length).toBe(4);
    await expect(results).toContainText('4 sending · 2 queued');
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    await expect(offline).toBeVisible();
  } finally {
    held.resolve();
  }
  await expect(results).toContainText('4 of 6 succeeded');
  await expect(
    results.locator('[data-web-shell-subsession-batch-result="failure"]'),
  ).toHaveCount(2);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(offline).toBeHidden();
  const checked = panel.locator(
    '[data-web-shell-subsession-select][data-state="checked"]',
  );
  await expect(checked).toHaveCount(2);
  const [retry, hidden] = await checked.evaluateAll((boxes) =>
    boxes.map((box) => box.getAttribute('data-web-shell-subsession-select')!),
  );
  expect(sends).toHaveLength(4);
  expect(sends).not.toContain(retry);
  expect(sends).not.toContain(hidden);
  const search = panel.getByRole('textbox', {
    name: 'Search title, branch, PR or ID…',
  });
  await search.fill(retry!);
  await expect(
    panel.getByText('Clear all selections (1 hidden)'),
  ).toBeVisible();
  await submit('Retry just this one');
  await expect(results).toContainText('1 of 1 succeeded');
  await search.fill('');
  await expect(checked).toHaveCount(1);
  await expect(checked).toHaveAttribute(
    'data-web-shell-subsession-select',
    hidden!,
  );
  expect(sends).toHaveLength(5);
  expect(sends[4]).toBe(retry);
});

test('older daemons without subSessions report task delivery as unknown', async ({
  page,
}, testInfo) => {
  const taskRequests: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/tasks')) taskRequests.push(url.pathname);
  });
  const { panel } = await openOverview(page, testInfo, {
    omitSubSessionsField: true,
  });
  await panel.locator('[data-web-shell-overview-view="subSessions"]').click();
  await expect(
    panel.locator('[data-web-shell-subsession-unsupported-notice]'),
  ).toContainText(
    'This daemon does not report sub-session task status. Session activity is shown, but task delivery is unknown.',
  );
  const unknownTask = panel.locator(
    '[data-web-shell-subsession-row="child-alpha-run"] [data-web-shell-subsession-task-status="unknown"]',
  );
  await expect(unknownTask).toHaveAttribute(
    'data-task-unknown-reason',
    'unsupported',
  );
  await expect(unknownTask).toContainText(
    'Unknown (not reported by this daemon)',
  );
  await expect(
    panel.locator(
      '[data-web-shell-subsession-row="child-alpha-run"] [data-web-shell-subsession-session-status="running"]',
    ),
  ).toContainText('Session: Running');
  const callsBeforeRefresh = taskRequests.length;
  await panel.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(
    panel.getByRole('button', { name: 'Refresh', exact: true }),
  ).toBeEnabled();
  await page.waitForTimeout(300);
  expect(taskRequests.length).toBe(callsBeforeRefresh);
});
