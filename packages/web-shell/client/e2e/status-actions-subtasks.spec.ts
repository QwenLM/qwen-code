/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

const features = [
  'session_events',
  'session_source_metadata',
  'workspace_settings',
  'workspace_session_live_state',
  'workspace_session_metadata',
  'workspace_qualified_rest_core',
  'session_sub_session_send',
  'session_shell_command',
];

function taskScenario(sessionId: string) {
  return createWebShellDaemonScenario({
    workspaceCwd: `/tmp/${sessionId}`,
    sessionId,
    capabilities: { features },
    displayName: 'S6 session',
    events: [
      userTextEvent('Check subtasks', { id: 1, sessionId }),
      assistantTextEvent('Subtasks reported.', { id: 2, sessionId }),
    ],
    sessions: [
      {
        sessionId,
        workspaceCwd: `/tmp/${sessionId}`,
        displayName: 'S6 session',
        clientCount: 1,
        hasActivePrompt: false,
        updatedAt: new Date().toISOString(),
      },
    ],
  });
}

async function mountWithTasks(
  page: import('@playwright/test').Page,
  testInfo: import('@playwright/test').TestInfo,
  sessionId: string,
  subSessions: Record<string, unknown>[],
) {
  const scenario = taskScenario(sessionId);
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const now = Date.now();
  let taskRequests = 0;
  await page.route(
    (url) =>
      url.pathname.endsWith(`/session/${sessionId}/tasks`) &&
      url.searchParams.get('includeSubSessions') === 'true',
    (route) => {
      taskRequests += 1;
      return route.fulfill({
        json: {
          v: 1,
          sessionId,
          now,
          tasks: [],
          subSessions,
        },
      });
    },
  );
  await page.goto(`/session/${sessionId}?lang=en`);
  await daemon.sse.waitForConnection(sessionId);
  await daemon.sendEvent(replayCompleteEvent({ sessionId, replayedCount: 2 }));
  await expect(
    page.getByText('Subtasks reported.', { exact: false }).first(),
  ).toBeVisible();
  return { daemon, taskRequests: () => taskRequests };
}

const editorValue = (page: import('@playwright/test').Page) =>
  page
    .locator('[data-web-shell-composer-editor]:visible')
    .first()
    .evaluate((el) =>
      el instanceof HTMLTextAreaElement ? el.value : el.textContent,
    );

for (const mobile of [false, true]) {
  test.describe(mobile ? 'touch' : 'desktop', () => {
    test.use({
      isMobile: mobile,
      hasTouch: mobile,
      viewport: mobile
        ? { width: 390, height: 844 }
        : { width: 1280, height: 800 },
    });

    test('completed subtasks offer summary and integration drafts without sending', async ({
      page,
    }, info) => {
      const sessionId = `s6-completed-${mobile ? 'touch' : 'desktop'}`;
      const workspaceCwd = `/tmp/${sessionId}`;
      const now = Date.now();
      const { daemon, taskRequests } = await mountWithTasks(
        page,
        info,
        sessionId,
        [
          {
            kind: 'session',
            id: 'one',
            sessionId: 'child-one',
            workspaceCwd,
            label: 'Release notes',
            status: 'completed',
            startTime: now - 2000,
            endTime: now,
            runtimeMs: 2000,
            byPerson: false,
          },
          {
            kind: 'session',
            id: 'two',
            sessionId: 'child-two',
            workspaceCwd,
            label: 'Docs check',
            status: 'completed',
            startTime: now - 1500,
            endTime: now - 500,
            runtimeMs: 1000,
            byPerson: false,
          },
        ],
      );
      const transcript = page.locator('[data-web-shell-message-list]');
      const group = transcript.getByRole('group', {
        name: 'From session status',
      });
      await expect(group).toBeVisible();
      await expect(page.locator('[data-web-shell-intent-chips]')).toHaveCount(
        0,
      );
      const summary = group.getByRole('button', {
        name: 'Insert draft: summarize results',
      });
      const integration = group.getByRole('button', {
        name: 'Insert draft: check integration',
      });
      await expect(summary).toHaveCount(1);
      await expect(integration).toHaveCount(1);
      const input = page.locator(
        mobile
          ? 'textarea[data-web-shell-composer-editor]'
          : '[data-web-shell-composer-editor] .cm-content',
      );
      await input.click();
      const callsBeforeSpace = taskRequests();
      await input.press('Space');
      await expect(summary).toHaveCount(0, { timeout: 2000 });
      await expect(integration).toHaveCount(0, { timeout: 2000 });
      expect(taskRequests()).toBe(callsBeforeSpace);
      await input.press('Backspace');
      await expect(summary).toBeVisible({ timeout: 2000 });
      await expect(integration).toBeVisible({ timeout: 2000 });
      expect(taskRequests()).toBe(callsBeforeSpace);
      if (!mobile) {
        const editor = page.locator(
          '[data-web-shell-composer-editor] .cm-content',
        );
        await editor.click();
        await page.keyboard.type('!');
        const shell = page
          .locator('span[aria-hidden="true"]')
          .filter({ hasText: /^!$/ });
        await expect(shell).toBeVisible();
        await expect(integration).toHaveCount(0);
        await expect(summary).toHaveCount(0);
        await editor.press('Escape');
        await expect(integration).toBeVisible();
      }
      if (mobile) await integration.tap();
      else await integration.click();
      await expect
        .poll(() => editorValue(page))
        .toContain('Check how these completed subtasks fit together');
      await expect.poll(() => editorValue(page)).toContain('Release notes');
      await expect.poll(() => editorValue(page)).toContain('Docs check');
      const inserted = await editorValue(page);
      await expect(summary).toHaveCount(0);
      await expect(integration).toHaveCount(0);
      await expect.poll(() => editorValue(page)).toBe(inserted);
      await input.focus();
      await input.press('ControlOrMeta+A');
      await input.press('Space');
      await expect(summary).toHaveCount(0);
      await input.press('Backspace');
      await expect(summary).toBeVisible();
      expect(daemon.promptRequests()).toHaveLength(0);
      expect(daemon.modelRequests()).toHaveLength(0);
    });

    test('partial failures offer analysis and retry drafts without sending', async ({
      page,
    }, info) => {
      const sessionId = `s6-partial-${mobile ? 'touch' : 'desktop'}`;
      const workspaceCwd = `/tmp/${sessionId}`;
      const now = Date.now();
      const { daemon } = await mountWithTasks(page, info, sessionId, [
        {
          kind: 'session',
          id: 'one',
          sessionId: 'child-one',
          workspaceCwd,
          label: 'Release notes',
          status: 'completed',
          startTime: now - 2000,
          endTime: now - 1000,
          runtimeMs: 1000,
          byPerson: false,
        },
        {
          kind: 'session',
          id: 'two',
          sessionId: 'child-two',
          workspaceCwd,
          label: 'Docs check',
          status: 'failed',
          startTime: now - 1500,
          endTime: now,
          runtimeMs: 1500,
          byPerson: false,
        },
      ]);
      const tasks = page.getByTestId('composer-task-chips');
      const intentGroup = tasks
        .getByRole('toolbar')
        .locator('[data-web-shell-intent-chips]');
      await expect(intentGroup).toHaveAccessibleName('From session status');
      const failedChip = intentGroup.getByRole('button', {
        name: 'View failed subtasks',
      });
      await expect(failedChip).toHaveCount(1);
      const transcript = page.locator('[data-web-shell-message-list]');
      await expect(
        transcript.getByRole('button', { name: 'View failed subtasks' }),
      ).toHaveCount(0);
      const group = transcript.getByRole('group', {
        name: 'From session status',
      });
      await expect(group).toBeVisible();
      const analyze = group.getByRole('button', {
        name: 'Insert draft: analyze failed subtasks',
      });
      const retry = group.getByRole('button', {
        name: 'Insert draft: retry failed subtasks',
      });
      await expect(analyze).toHaveCount(1);
      await expect(retry).toHaveCount(1);
      await expect(
        intentGroup.getByRole('button', {
          name: 'Insert draft: analyze failed subtasks',
        }),
      ).toHaveCount(0);
      await expect(
        intentGroup.getByRole('button', {
          name: 'Insert draft: retry failed subtasks',
        }),
      ).toHaveCount(0);
      await expect(
        group.getByRole('button', {
          name: 'Insert draft: summarize results',
        }),
      ).toHaveCount(0);
      if (mobile) await analyze.tap();
      else await analyze.click();
      await expect
        .poll(() => editorValue(page))
        .toContain('Some subtasks failed while others completed');
      await expect.poll(() => editorValue(page)).toContain('- Docs check');
      await expect.poll(() => editorValue(page)).toContain('- Release notes');
      await expect(analyze).toHaveCount(0);
      await expect(retry).toHaveCount(0);
      await expect(failedChip).toBeVisible();
      const dismiss = tasks.getByRole('button', {
        name: 'Dismiss status suggestions',
      });
      if (!mobile) await failedChip.hover();
      await dismiss.click();
      await expect(intentGroup).toHaveCount(0);
      expect(daemon.promptRequests()).toHaveLength(0);
      expect(daemon.modelRequests()).toHaveLength(0);
    });

    test('acknowledging failures does not change batch draft suggestions', async ({
      page,
    }, info) => {
      const sessionId = `s6-ack-${mobile ? 'touch' : 'desktop'}`;
      const workspaceCwd = `/tmp/${sessionId}`;
      const now = Date.now();
      const task = (
        id: string,
        label: string,
        status: 'completed' | 'failed',
        extra: Record<string, unknown> = {},
      ) => ({
        kind: 'session',
        id: `task-${id}`,
        sessionId: `child-${id}`,
        workspaceCwd,
        label,
        status,
        startTime: now - 2000,
        endTime: now,
        runtimeMs: 2000,
        byPerson: false,
        ...extra,
      });
      await mountWithTasks(page, info, sessionId, [
        task('a', 'Alpha done', 'completed'),
        task('b', 'Beta done', 'completed'),
        task('c', 'Gamma failed', 'failed'),
        task('d', 'Delta unknown', 'failed', { lostContact: true }),
      ]);
      const tasks = page.getByTestId('composer-task-chips');
      const intentGroup = tasks
        .getByRole('toolbar')
        .locator('[data-web-shell-intent-chips]');
      const failedChip = intentGroup.getByRole('button', {
        name: 'View failed subtasks',
      });
      await expect(failedChip).toHaveCount(1);
      const transcript = page.locator('[data-web-shell-message-list]');
      const draftGroup = transcript.getByRole('group', {
        name: 'From session status',
      });
      await expect(draftGroup).toHaveCount(0);
      const fleetChip = tasks.locator(
        'button[data-kind="session"][data-fleet="true"]',
      );
      await expect(fleetChip).toBeVisible();
      const acknowledge = async (childSessionId: string) => {
        const list = page.getByTestId('composer-task-list');
        if ((await list.count()) === 0) {
          if (mobile) await fleetChip.tap();
          else await fleetChip.click();
        }
        await expect(list).toBeVisible();
        const row = list.locator(
          `[data-testid="composer-task-row"][data-session-id="${childSessionId}"]`,
        );
        const button = row.getByText('Acknowledge', { exact: true });
        if (mobile) await button.tap();
        else await button.click();
      };
      await acknowledge('child-d');
      await expect(failedChip).toHaveCount(1);
      await expect(draftGroup).toHaveCount(0);
      await acknowledge('child-c');
      await expect(failedChip).toHaveCount(0);
      await expect(draftGroup).toHaveCount(0);
      await expect(
        transcript.getByRole('button', {
          name: 'Insert draft: summarize results',
        }),
      ).toHaveCount(0);
      await expect(
        transcript.getByRole('button', {
          name: 'Insert draft: check integration',
        }),
      ).toHaveCount(0);
    });
  });
}
