/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { test, expect } from './utils/test';
import {
  assistantTextEvent,
  DEFAULT_DAEMON_CAPABILITIES_FEATURES,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

for (const mobile of [false, true]) {
  test.describe(mobile ? 'phone' : 'desktop', () => {
    test.use({
      viewport: mobile
        ? { width: 375, height: 760 }
        : { width: 1280, height: 820 },
      hasTouch: mobile,
      isMobile: mobile,
    });
    test('search all launches and return to the parent', async ({
      page,
    }, testInfo) => {
      const events = [
        userTextEvent('Review launches', { id: 1 }),
        assistantTextEvent('Review progress and next steps.\n\n'.repeat(100), {
          id: 2,
        }),
        turnCompleteEvent('done', { id: 3 }),
      ];
      const scenario = createWebShellDaemonScenario({
        events,
        capabilities: {
          features: [
            ...DEFAULT_DAEMON_CAPABILITIES_FEATURES,
            'session_sub_session_send',
          ],
        },
      });
      const daemon = await installMockDaemon(page, scenario, {
        baseURL: String(testInfo.project.use.baseURL),
      });
      const { sessionId } = scenario;
      const taskRequests: string[] = [];
      page.on('request', (request) => {
        const url = new URL(request.url());
        if (
          url.pathname.endsWith('/tasks') &&
          url.searchParams.get('includeSubSessions') === 'true'
        ) {
          taskRequests.push(url.pathname);
        }
      });
      const subSessions = Array.from({ length: 68 }, (_, i) => ({
        kind: 'session',
        id: `task-${i + 1}`,
        sessionId: `launch-${i + 1}`,
        label: `Review module ${i + 1}`,
        workspaceCwd: i === 67 ? '/tmp/other' : '/tmp/qwen-web-shell-e2e',
        status: 'running',
        waitingForInput: i === 0,
        startTime: Date.now() - 1000,
        runtimeMs: 1000,
        byPerson: false,
      }));
      let currentSubSessions = subSessions;
      let holdTasks = false;
      let releaseTasks: (() => void) | undefined;
      let failedTaskResponses = 0;
      await page.route(
        (url) =>
          url.pathname.endsWith(`/session/${sessionId}/tasks`) &&
          url.searchParams.get('includeSubSessions') === 'true',
        async (route) => {
          if (holdTasks) {
            holdTasks = false;
            await new Promise<void>((resolve) => {
              releaseTasks = resolve;
            });
            await route.fulfill({ status: 500, json: { error: 'offline' } });
            failedTaskResponses += 1;
            return;
          }
          await route.fulfill({
            json: {
              v: 1,
              sessionId,
              now: Date.now(),
              tasks: [],
              subSessions: currentSubSessions,
            },
          });
        },
      );
      await page.goto(
        `/session/${sessionId}?theme=${mobile ? 'dark' : 'light'}`,
      );
      await daemon.sse.waitForConnection(sessionId);
      await daemon.sendEvent(
        replayCompleteEvent({ sessionId, replayedCount: events.length }),
      );
      const chip = page
        .getByTestId('composer-task-chips')
        .locator('button[data-kind="session"][data-fleet="true"]');
      const editor = page.locator(
        '[data-web-shell-composer-editor] .cm-content, textarea[data-web-shell-composer-editor]',
      );
      await editor.click();
      await page.keyboard.insertText('Unsent parent draft');
      const checkDraft = () =>
        mobile
          ? expect(editor).toHaveValue('Unsent parent draft')
          : expect(editor).toHaveText('Unsent parent draft');
      await checkDraft();
      const url = page.url();
      const transcript = page.locator('[data-web-shell-message-list]');
      const scrollTop = () => transcript.evaluate((el) => el.scrollTop);
      const anchor = await transcript.evaluate((el) => {
        el.scrollTop = (el.scrollHeight - el.clientHeight) / 2;
        return el.scrollTop;
      });
      expect(anchor).toBeGreaterThan(200);
      await chip.click();
      const entry = page.getByTestId('composer-fleet-open-overview');
      await expect(entry).toBeInViewport({ ratio: 0.99 });
      holdTasks = true;
      await daemon.sendEvent({
        v: 1,
        type: 'sub_session_task_changed',
        data: { sessionId },
      });
      await expect.poll(() => Boolean(releaseTasks)).toBe(true);
      await expect(entry).toBeVisible();
      releaseTasks!();
      await expect.poll(() => failedTaskResponses).toBe(1);
      await expect(entry).toBeVisible();
      if (mobile) await entry.tap();
      else await entry.click();
      const dialog = page
        .getByRole('dialog')
        .filter({ has: page.locator('[data-web-shell-subsessions]') });
      const rows = dialog.locator('[data-web-shell-subsession-row]');
      await expect(rows).toHaveCount(68);
      expect(
        await dialog.evaluate((el) => el.contains(document.activeElement)),
      ).toBe(true);
      expect(taskRequests.length).toBeGreaterThan(0);
      expect(new Set(taskRequests)).toEqual(
        new Set([`/session/${sessionId}/tasks`]),
      );
      expect(
        await dialog.evaluate(
          (el) =>
            el.scrollWidth <= el.clientWidth &&
            el.getBoundingClientRect().top >= 0 &&
            el.getBoundingClientRect().bottom <= window.innerHeight &&
            Array.from(el.querySelectorAll('button')).every(
              (b) => b.getBoundingClientRect().right <= window.innerWidth,
            ),
        ),
      ).toBe(true);
      await page.screenshot({ path: testInfo.outputPath('overview.png') });
      await rows.last().scrollIntoViewIfNeeded();
      await expect(rows.last()).toBeInViewport();
      const search = dialog.getByRole('searchbox');
      await search.fill('launch-68');
      await expect(rows).toHaveCount(1);
      await expect(rows).toHaveAttribute(
        'data-web-shell-subsession-row',
        'launch-68',
      );
      const select = rows.locator('[data-web-shell-subsession-select]');
      if (mobile) await select.tap();
      else await select.click();
      await expect(
        dialog.locator('[data-web-shell-subsession-batch-follow-up]'),
      ).toBeEnabled();
      await search.fill('');
      const waitingFilter = dialog.locator(
        '[data-web-shell-subsession-filter="waiting"]',
      );
      if (mobile) await waitingFilter.tap();
      else await waitingFilter.click();
      await expect(rows).toHaveCount(1);
      await expect(rows).toHaveAttribute(
        'data-web-shell-subsession-row',
        'launch-1',
      );
      const back = dialog.getByRole('button', { name: /^back$/i });
      if (mobile) await back.tap();
      else await back.click();
      await expect(chip).toBeFocused();
      await expect(chip).toBeInViewport();
      await checkDraft();
      await expect.poll(scrollTop).toBe(anchor);
      await expect(page).toHaveURL(url);
      await chip.click();
      await entry.click();
      await expect(rows).toHaveCount(68);
      await page.keyboard.press('Escape');
      await expect(chip).toBeFocused();
      await expect(chip).toBeInViewport();
      await checkDraft();
      await expect.poll(scrollTop).toBe(anchor);

      await chip.click();
      await entry.click();
      await expect(rows).toHaveCount(68);
      currentSubSessions = [];
      await daemon.sendEvent({
        v: 1,
        type: 'sub_session_task_changed',
        data: { sessionId },
      });
      await expect(rows).toHaveCount(0);
      await expect(chip).toHaveCount(0);
      if (mobile) await back.tap();
      else await back.click();
      await expect
        .poll(() =>
          page.evaluate(() =>
            Boolean(
              document.activeElement?.closest(
                '[data-web-shell-composer-editor]',
              ),
            ),
          ),
        )
        .toBe(true);
    });

    test('guards removed worktree child sessions in the parent overview', async ({
      page,
    }, testInfo) => {
      const events = [
        userTextEvent('Review launches', { id: 1 }),
        turnCompleteEvent('done', { id: 2 }),
      ];
      const workspaceCwd = '/tmp/qwen-web-shell-e2e';
      const scenario = createWebShellDaemonScenario({
        events,
        capabilities: {
          features: [
            ...DEFAULT_DAEMON_CAPABILITIES_FEATURES,
            'session_sub_session_send',
            'session_worktree_restore_v1',
            'session_context',
          ],
        },
        sessions: [
          {
            sessionId: 'unrelated',
            workspaceCwd,
            displayName: 'Unrelated live session',
            clientCount: 1,
            hasActivePrompt: false,
            updatedAt: '2026-07-01T12:00:00.000Z',
          },
          {
            sessionId: 'web-shell-e2e-session',
            workspaceCwd,
            displayName: 'Parent',
            clientCount: 1,
            hasActivePrompt: false,
            updatedAt: '2026-07-01T12:00:00.000Z',
          },
          {
            sessionId: 'launch-removed',
            workspaceCwd,
            displayName: 'Removed child',
            parentSessionId: 'web-shell-e2e-session',
            clientCount: 0,
            hasActivePrompt: false,
            updatedAt: '2026-07-01T12:00:00.000Z',
            worktree: {
              slug: 'reclaimed',
              path: `${workspaceCwd}/.qwen/worktrees/reclaimed`,
              branch: '',
              worktreeRemoved: { archiveKey: 'removed.tar.gz' },
              canRestore: true,
            },
          },
          {
            sessionId: 'launch-other',
            workspaceCwd,
            displayName: 'Other child',
            parentSessionId: 'web-shell-e2e-session',
            clientCount: 0,
            hasActivePrompt: false,
            updatedAt: '2026-07-01T12:00:00.000Z',
          },
        ],
      });
      const daemon = await installMockDaemon(page, scenario, {
        baseURL: String(testInfo.project.use.baseURL),
      });
      const { sessionId } = scenario;
      const subSessions = [
        {
          kind: 'session',
          id: 'task-removed',
          sessionId: 'launch-removed',
          label: 'Removed child',
          workspaceCwd,
          status: 'running',
          startTime: 1,
          runtimeMs: 10,
          byPerson: false,
        },
        {
          kind: 'session',
          id: 'task-other',
          sessionId: 'launch-other',
          label: 'Other child',
          workspaceCwd,
          status: 'running',
          startTime: 2,
          runtimeMs: 10,
          byPerson: false,
        },
      ];
      await page.route(
        (url) =>
          url.pathname.endsWith(`/session/${sessionId}/tasks`) &&
          url.searchParams.get('includeSubSessions') === 'true',
        (route) =>
          route.fulfill({
            json: { v: 1, sessionId, now: Date.now(), tasks: [], subSessions },
          }),
      );
      await page.goto(
        `/session/${sessionId}?theme=${mobile ? 'dark' : 'light'}`,
      );
      await daemon.sse.waitForConnection(sessionId);
      await daemon.sendEvent(
        replayCompleteEvent({ sessionId, replayedCount: events.length }),
      );
      const url = page.url();
      const restores: string[] = [];
      const unrelatedRequests: string[] = [];
      page.on('request', (request) => {
        if (request.url().endsWith('/session/unrelated/context')) {
          unrelatedRequests.push(request.url());
        }
      });
      await page.route(
        '**/session/launch-removed/worktree-restore',
        (route) => {
          restores.push(route.request().method());
          return route.fulfill({
            status: 409,
            json: { error: 'Snapshot expired' },
          });
        },
      );
      await page
        .getByTestId('composer-task-chips')
        .locator('button[data-kind="session"][data-fleet="true"]')
        .click();
      const entry = page.getByTestId('composer-fleet-open-overview');
      if (mobile) await entry.tap();
      else await entry.click();
      const dialog = page
        .getByRole('dialog')
        .filter({ has: page.locator('[data-web-shell-subsessions]') });
      const removed = dialog.locator(
        '[data-web-shell-subsession-open-title="launch-removed"]',
      );
      await expect(removed).toBeDisabled();
      await expect(
        dialog.locator(
          '[data-web-shell-subsession-open-panel="launch-removed"]',
        ),
      ).toHaveCount(0);
      const restore = dialog.getByRole('button', {
        name: 'Restore snapshot and switch to this session',
      });
      await expect(restore).toBeInViewport({ ratio: 0.99 });
      await page.screenshot({ path: testInfo.outputPath('restore.png') });
      expect(restores).toEqual([]);
      if (mobile) await restore.tap();
      else await restore.click();
      await expect(dialog.getByRole('alert')).toHaveText(
        'Could not confirm snapshot restoration. Check the connection and refresh the session list before retrying.',
      );
      await expect(dialog).not.toContainText('Snapshot expired');
      expect(restores).toEqual(['POST']);
      expect(unrelatedRequests).toEqual([]);
      await expect(page).toHaveURL(url);
      await expect(dialog).toBeVisible();

      const openPanel = dialog.locator(
        '[data-web-shell-subsession-open-panel="launch-other"]',
      );
      if (mobile) await openPanel.tap();
      else await openPanel.click();
      await expect(dialog).toHaveCount(0);
      await expect(page).toHaveURL(url);
      await expect(
        page.getByRole('tab', { name: /Other child/i }),
      ).toBeVisible();
    });

    test('keeps the overview reachable after acknowledging all issues', async ({
      page,
    }, testInfo) => {
      const events = [
        userTextEvent('Review launches', { id: 1 }),
        turnCompleteEvent('done', { id: 2 }),
      ];
      const workspaceCwd = '/tmp/qwen-web-shell-e2e';
      const scenario = createWebShellDaemonScenario({
        events,
        capabilities: {
          features: [
            ...DEFAULT_DAEMON_CAPABILITIES_FEATURES,
            'session_sub_session_send',
          ],
        },
        sessions: [
          {
            sessionId: 'web-shell-e2e-session',
            workspaceCwd,
            displayName: 'Parent',
            clientCount: 1,
            hasActivePrompt: false,
            updatedAt: '2026-07-01T12:00:00.000Z',
          },
        ],
      });
      const daemon = await installMockDaemon(page, scenario, {
        baseURL: String(testInfo.project.use.baseURL),
      });
      const { sessionId } = scenario;
      const subSessions = ['failed-1', 'failed-2'].map((id, index) => ({
        kind: 'session',
        id,
        sessionId: id,
        label: `Failed child ${index + 1}`,
        workspaceCwd,
        status: 'failed',
        startTime: index + 1,
        runtimeMs: 10,
        byPerson: false,
      }));
      await page.route(
        (url) =>
          url.pathname.endsWith(`/session/${sessionId}/tasks`) &&
          url.searchParams.get('includeSubSessions') === 'true',
        (route) =>
          route.fulfill({
            json: { v: 1, sessionId, now: Date.now(), tasks: [], subSessions },
          }),
      );
      await page.goto(
        `/session/${sessionId}?theme=${mobile ? 'dark' : 'light'}`,
      );
      await daemon.sse.waitForConnection(sessionId);
      await daemon.sendEvent(
        replayCompleteEvent({ sessionId, replayedCount: events.length }),
      );
      await page
        .getByTestId('composer-task-chips')
        .locator('button[data-kind="session"][data-fleet="true"]')
        .click();
      await page
        .getByRole('button', { name: 'Acknowledge all issues' })
        .click();
      await expect(
        page
          .getByTestId('composer-task-chips')
          .locator('button[data-kind="session"][data-fleet="true"]'),
      ).toHaveCount(0);
      const overviewChip = page
        .getByTestId('composer-task-chips')
        .locator('button[data-kind="session-overview"]');
      await expect(overviewChip).toBeVisible();
      if (mobile) await overviewChip.tap();
      else await overviewChip.click();
      const dialog = page
        .getByRole('dialog')
        .filter({ has: page.locator('[data-web-shell-subsessions]') });
      await expect(
        dialog.locator('[data-web-shell-subsession-row]'),
      ).toHaveCount(2);
    });
  });
}
