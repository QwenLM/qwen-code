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
    test('search all launches in the right-panel tab and return to the parent', async ({
      page,
    }, testInfo) => {
      // Large fleet + batch dialog + fullscreen round trips exceed the default
      // budget on busy CI hosts.
      test.setTimeout(90_000);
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
      const panel = page.getByTestId('parent-sub-session-overview-tab');
      await expect(panel).toBeVisible();
      const overviewTab = page.getByRole('tab', { name: 'Sub-sessions' });
      await expect(overviewTab).toBeVisible();
      await expect(overviewTab).toHaveAttribute('aria-selected', 'true');
      if (!mobile) {
        // Desktop docks beside the parent conversation without a modal dialog.
        await expect(
          page
            .getByRole('dialog')
            .filter({ has: page.locator('[data-web-shell-subsessions]') }),
        ).toHaveCount(0);
        await expect(editor).toBeVisible();
      }
      const rows = panel.locator('[data-web-shell-subsession-row]');
      await expect(rows).toHaveCount(68);
      if (mobile) {
        await expect
          .poll(() =>
            page.evaluate(() =>
              Boolean(document.activeElement?.closest('[role="dialog"]')),
            ),
          )
          .toBe(true);
      } else {
        await expect
          .poll(() =>
            panel.evaluate((el) => el.contains(document.activeElement)),
          )
          .toBe(true);
      }
      expect(taskRequests.length).toBeGreaterThan(0);
      expect(new Set(taskRequests)).toEqual(
        new Set([`/session/${sessionId}/tasks`]),
      );
      const geometry = await panel.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return {
          overflowX: el.scrollWidth - el.clientWidth,
          top: rect.top,
          bottom: rect.bottom,
          viewportHeight: window.innerHeight,
          widestButtonRight: Math.max(
            ...Array.from(el.querySelectorAll('button')).map(
              (button) => button.getBoundingClientRect().right,
            ),
          ),
          viewportWidth: window.innerWidth,
        };
      });
      expect(geometry.overflowX).toBeLessThanOrEqual(0);
      expect(geometry.top).toBeGreaterThanOrEqual(0);
      expect(geometry.bottom).toBeLessThanOrEqual(geometry.viewportHeight);
      expect(geometry.widestButtonRight).toBeLessThanOrEqual(
        geometry.viewportWidth,
      );
      await page.screenshot({ path: testInfo.outputPath('overview.png') });
      await rows.last().scrollIntoViewIfNeeded();
      await expect(rows.last()).toBeInViewport();
      const search = panel.getByRole('searchbox');
      await search.fill('launch-68');
      await expect(rows).toHaveCount(1);
      await expect(rows).toHaveAttribute(
        'data-web-shell-subsession-row',
        'launch-68',
      );
      const select = rows.locator('[data-web-shell-subsession-select]');
      if (mobile) await select.tap();
      else await select.click();
      const batchFollowUp = panel.locator(
        '[data-web-shell-subsession-batch-follow-up]',
      );
      await expect(batchFollowUp).toBeEnabled();
      // The batch dialog must stack above the docked panel or the mobile drawer.
      if (mobile) await batchFollowUp.tap();
      else await batchFollowUp.click();
      const followUpDialog = page.getByTestId('subsessions-follow-up-dialog');
      await expect(followUpDialog).toBeVisible();
      await expect(followUpDialog.getByRole('textbox')).toBeFocused();
      await page.screenshot({
        path: testInfo.outputPath('batch-follow-up.png'),
      });
      await page.keyboard.press('Escape');
      await expect(followUpDialog).toHaveCount(0);
      await expect(panel).toBeVisible();
      await search.fill('');
      const waitingFilter = panel.locator(
        '[data-web-shell-subsession-filter="waiting"]',
      );
      if (mobile) await waitingFilter.tap();
      else await waitingFilter.click();
      await expect(rows).toHaveCount(1);
      await expect(rows).toHaveAttribute(
        'data-web-shell-subsession-row',
        'launch-1',
      );

      if (!mobile) {
        const fullscreenButton = page.getByRole('button', {
          name: 'Fullscreen',
        });
        await fullscreenButton.click();
        await expect(
          page.getByRole('button', { name: 'Exit fullscreen' }),
        ).toBeVisible();
        await page.screenshot({
          path: testInfo.outputPath('overview-fullscreen.png'),
        });
        await page.keyboard.press('Escape');
        await expect(
          page.getByRole('button', { name: 'Fullscreen' }),
        ).toBeVisible();
      }

      const closeTab = page.getByRole('button', {
        name: 'Close Sub-sessions',
      });
      if (mobile) await closeTab.tap();
      else await closeTab.click();
      await expect(panel).toHaveCount(0);
      await expect(chip).toBeFocused();
      await expect(chip).toBeInViewport();
      await checkDraft();
      if (mobile) {
        await expect.poll(scrollTop).toBe(anchor);
      } else {
        await expect.poll(scrollTop).toBeGreaterThan(200);
      }
      await expect(page).toHaveURL(url);

      if (mobile) {
        await chip.click();
        await entry.tap();
        await expect(rows).toHaveCount(68);
        await page.keyboard.press('Escape');
        await expect(panel).toHaveCount(0);
        await expect(chip).toBeFocused();
        await expect(chip).toBeInViewport();
        await checkDraft();
        await expect.poll(scrollTop).toBe(anchor);
      }

      await chip.click();
      if (mobile) await entry.tap();
      else await entry.click();
      await expect(rows).toHaveCount(68);
      currentSubSessions = [];
      await daemon.sendEvent({
        v: 1,
        type: 'sub_session_task_changed',
        data: { sessionId },
      });
      await expect(rows).toHaveCount(0);
      await expect(chip).toHaveCount(0);
      if (mobile) await closeTab.tap();
      else await closeTab.click();
      await expect(panel).toHaveCount(0);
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

    test('guards removed worktree child sessions and preserves overview state across child inspection', async ({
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
      const panel = page.getByTestId('parent-sub-session-overview-tab');
      await expect(panel).toBeVisible();
      const removed = panel.locator(
        '[data-web-shell-subsession-open-title="launch-removed"]',
      );
      await expect(removed).toBeDisabled();
      await expect(
        panel.locator(
          '[data-web-shell-subsession-open-panel="launch-removed"]',
        ),
      ).toHaveCount(0);
      const restore = panel.getByRole('button', {
        name: 'Restore snapshot and switch to this session',
      });
      await expect(restore).toBeInViewport({ ratio: 0.99 });
      await page.screenshot({ path: testInfo.outputPath('restore.png') });
      expect(restores).toEqual([]);
      if (mobile) await restore.tap();
      else await restore.click();
      await expect(panel.getByRole('alert')).toHaveText(
        'Could not confirm snapshot restoration. Check the connection and refresh the session list before retrying.',
      );
      await expect(panel).not.toContainText('Snapshot expired');
      expect(restores).toEqual(['POST']);
      expect(unrelatedRequests).toEqual([]);
      await expect(page).toHaveURL(url);
      await expect(panel).toBeVisible();

      // Filter the overview before inspecting a child session so we can prove
      // switching back preserves the triage state.
      const search = panel.getByRole('searchbox');
      await search.fill('Other');
      await expect(
        panel.locator('[data-web-shell-subsession-row]'),
      ).toHaveCount(1);

      const openPanel = panel.locator(
        '[data-web-shell-subsession-open-panel="launch-other"]',
      );
      if (mobile) await openPanel.tap();
      else await openPanel.click();
      await expect(page).toHaveURL(url);
      const childTab = page.getByRole('tab', { name: /Other child/i });
      const overviewTab = page.getByRole('tab', { name: 'Sub-sessions' });
      await expect(childTab).toBeVisible();
      await expect(childTab).toHaveAttribute('aria-selected', 'true');
      await expect
        .poll(() =>
          page.evaluate(() => {
            const el = document.activeElement as HTMLElement | null;
            return (
              el?.getAttribute('role') === 'tab' &&
              el.getAttribute('aria-selected') === 'true'
            );
          }),
        )
        .toBe(true);
      await expect(overviewTab).toBeVisible();
      await expect(overviewTab).toHaveAttribute('aria-selected', 'false');

      // Keep-alive must not poll the session list while the overview is hidden.
      const hiddenListRequests: string[] = [];
      const recordHiddenList = (request: { url(): string }) => {
        const url = new URL(request.url());
        if (url.pathname.endsWith('/sessions')) {
          hiddenListRequests.push(url.pathname);
        }
      };
      page.on('request', recordHiddenList);
      await page.waitForTimeout(4000);
      page.off('request', recordHiddenList);
      expect(hiddenListRequests).toEqual([]);

      // Re-entering from the composer chip must reactivate the kept-alive
      // overview tab (mobile exercises the tab strip instead).
      if (mobile) {
        await overviewTab.tap();
      } else {
        await page
          .getByTestId('composer-task-chips')
          .locator('button[data-kind="session"][data-fleet="true"]')
          .click();
        await page.getByTestId('composer-fleet-open-overview').click();
      }
      await expect(panel).toBeVisible();
      await expect(overviewTab).toHaveAttribute('aria-selected', 'true');
      await expect(search).toHaveValue('Other');
      await expect(
        panel.locator('[data-web-shell-subsession-row]'),
      ).toHaveCount(1);

      if (!mobile) {
        await expect(search).toBeFocused();
        const editor = page.locator(
          '[data-web-shell-composer-editor] .cm-content',
        );
        await editor.click();
        await page.keyboard.insertText('draft');
        await page.setViewportSize({ width: 990, height: 820 });
        await expect(
          page.getByRole('dialog').filter({ has: panel }),
        ).toBeVisible();
        await expect(panel.getByRole('searchbox')).toBeVisible();
        await page.keyboard.press('x');
        await expect(editor).toHaveText('draftx');
      }
    });

    test('restores the overview tab after a reload and prunes a foreign persisted tab', async ({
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
      });
      const daemon = await installMockDaemon(page, scenario, {
        baseURL: String(testInfo.project.use.baseURL),
      });
      const { sessionId } = scenario;
      await page.route(
        (url) =>
          url.pathname.endsWith(`/session/${sessionId}/tasks`) &&
          url.searchParams.get('includeSubSessions') === 'true',
        (route) =>
          route.fulfill({
            json: {
              v: 1,
              sessionId,
              now: Date.now(),
              tasks: [],
              subSessions: [
                {
                  kind: 'session',
                  id: 'task-1',
                  sessionId: 'launch-1',
                  label: 'Review module 1',
                  workspaceCwd,
                  status: 'running',
                  startTime: 1,
                  runtimeMs: 10,
                  byPerson: false,
                },
                {
                  kind: 'session',
                  id: 'task-2',
                  sessionId: 'launch-2',
                  label: 'Review module 2',
                  workspaceCwd,
                  status: 'running',
                  startTime: 2,
                  runtimeMs: 10,
                  byPerson: false,
                },
              ],
            },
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
      const entry = page.getByTestId('composer-fleet-open-overview');
      if (mobile) await entry.tap();
      else await entry.click();
      const panel = page.getByTestId('parent-sub-session-overview-tab');
      await expect(panel).toBeVisible();
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              window.localStorage.getItem(
                'qwen-code-web-shell-right-panel-state',
              ) ?? '',
          ),
        )
        .toContain('sub_sessions');
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              window.localStorage.getItem(
                'qwen-code-web-shell-right-panel-state',
              ) ?? '',
          ),
        )
        .toContain('"open":true');

      // A persisted overview tab from another session must be pruned on restore.
      await page.evaluate(() => {
        const key = 'qwen-code-web-shell-right-panel-state';
        const states = JSON.parse(
          window.localStorage.getItem(key) ?? '{}',
        ) as Record<string, unknown>;
        for (const [stateKey, value] of Object.entries(states)) {
          if (stateKey === 'v' || !value || typeof value !== 'object') {
            continue;
          }
          const state = value as { tabs?: unknown[] };
          state.tabs ??= [];
          state.tabs.push({
            id: 'sub-sessions:foreign-session',
            kind: 'sub_sessions',
            title: 'Sub-sessions',
            sessionId: 'foreign-session',
            workspaceCwd: '/tmp/qwen-web-shell-e2e',
          });
        }
        window.localStorage.setItem(key, JSON.stringify(states));
      });
      await page.reload();

      // A cold bootstrap (session context + replay) can outlast the default
      // expect budget on a loaded host; wait for the composer first.
      await expect(
        page.locator('[data-web-shell-composer-editor]').first(),
      ).toBeVisible({ timeout: 45_000 });
      await expect(panel).toBeVisible({ timeout: 30_000 });
      await expect(page.getByRole('tab', { name: 'Sub-sessions' })).toHaveCount(
        1,
      );
      await expect(
        page.getByRole('tab', { name: 'Sub-sessions' }),
      ).toHaveAttribute('aria-selected', 'true');
      await expect(
        panel.locator('[data-web-shell-subsession-row]'),
      ).toHaveCount(2);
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
      const panel = page.getByTestId('parent-sub-session-overview-tab');
      await expect(panel).toBeVisible();
      await expect(
        panel.locator('[data-web-shell-subsession-row]'),
      ).toHaveCount(2);

      if (!mobile) {
        await page.getByRole('button', { name: 'Close Sub-sessions' }).click();
        await expect(panel).toHaveCount(0);
        await page.locator('[data-web-shell-environment-toggle]').click();
        const envPanel = page.getByTestId('environment-panel');
        await expect(envPanel).toBeVisible();
        const envOverview = envPanel.getByTestId(
          'environment-sub-sessions-open-overview',
        );
        await expect(envOverview).toBeVisible();
        await envOverview.click();
        await expect(panel).toBeVisible();
        await expect(
          panel.locator('[data-web-shell-subsession-row]'),
        ).toHaveCount(2);
      }
    });
  });
}
