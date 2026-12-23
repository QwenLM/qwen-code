/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Page, type TestInfo } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

async function setup(page: Page, testInfo: TestInfo) {
  const sessionId = 'followup-group';
  const workspaceCwd = '/tmp/followup-group';
  const promptId = 'turn-one';
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId,
    displayName: sessionId,
    supportedCommands: {
      availableCommands: [
        {
          name: 'review',
          description: 'Review changed code',
          _meta: { source: 'skill' },
        },
      ],
      availableSkills: ['review'],
    },
    sessions: [
      {
        sessionId,
        workspaceCwd,
        displayName: sessionId,
        updatedAt: new Date().toISOString(),
        clientCount: 1,
        hasActivePrompt: false,
      },
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const ready = async () => {
    await daemon.sse.waitForConnection(sessionId);
    await daemon.sendEvent(replayCompleteEvent({ sessionId }));
  };
  await page.goto(`/session/${sessionId}?lang=en`);
  await ready();
  const answer = 'Release ready';
  const userEvent = userTextEvent('Check release', {
    sessionId,
    promptId,
    id: 1,
  });
  const answerEvent = {
    v: 1 as const,
    id: 2,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        sessionId,
        content: { type: 'text', text: answer },
        _meta: { promptId },
      },
    },
  };
  await daemon.sendEvent(userEvent);
  await daemon.sendEvent(answerEvent);
  await daemon.sendEvent(turnCompleteEvent(promptId, { sessionId, id: 3 }));
  await expect(page.getByText(answer, { exact: true }).first()).toBeVisible();
  return {
    daemon,
    scenario,
    history: [userEvent, answerEvent],
    sessionId,
    promptId,
    answer,
    ready,
  };
}

test('dismiss one suggestion or the entire group without sending @smoke', async ({
  page,
}, testInfo) => {
  const { daemon, sessionId, promptId } = await setup(page, testInfo);
  await daemon.sendEvent({
    v: 1,
    id: 4,
    type: 'followup_suggestion',
    data: {
      sessionId,
      promptId: 'history',
      daemonPromptId: promptId,
      suggestion: '',
      suggestions: ['Run tests', 'Review changes', 'Open diff'],
    },
  });
  const chips = page.locator('[data-web-shell-followup-chip]');
  const dismiss = page.locator('[data-web-shell-followup-dismiss-item]');
  const all = page.getByRole('button', { name: 'Dismiss all suggestions' });
  const ghost = page.locator('.cm-followup-ghost');
  await expect(ghost).toHaveText('Run tests');
  await expect(chips).toHaveText(['Review changes', 'Open diff']);
  await expect(all).toHaveCSS('opacity', '0');
  await expect(dismiss.first()).toHaveCSS('opacity', '0');
  const assertAlignedWithBody = async () => {
    const bodyBox = (await page
      .locator('[data-assistant-body]')
      .first()
      .boundingBox())!;
    const chipBox = (await chips.first().boundingBox())!;
    const iconBox = (await chips.first().locator('svg').first().boundingBox())!;
    expect(Math.abs(chipBox.x - bodyBox.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(iconBox.x - bodyBox.x)).toBeLessThanOrEqual(1);
    const overflow = await page
      .locator('[data-web-shell-message-list]')
      .evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  };
  await assertAlignedWithBody();
  await chips.first().hover();
  await assertAlignedWithBody();
  await chips.last().hover();
  await expect(all).toHaveCSS('opacity', '1');
  await expect(dismiss.last()).toHaveCSS('opacity', '1');
  const groupBox = (await all.boundingBox())!;
  const itemBox = (await dismiss.last().boundingBox())!;
  expect(groupBox.x).toBeGreaterThan(itemBox.x + itemBox.width / 2);
  await expect(dismiss.first()).toHaveCSS('opacity', '0');
  await dismiss.last().click();
  await expect(chips).toHaveText(['Review changes']);
  await expect(ghost).toHaveText('Run tests');

  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.click();
  await page.keyboard.type('draft');
  await expect(chips).toHaveText(['Run tests', 'Review changes']);
  await page.mouse.move(0, 0);
  await dismiss.first().focus();
  await expect(dismiss.first()).toHaveCSS('opacity', '1');
  await expect(all).toHaveCSS('opacity', '1');
  await all.click();
  await expect(chips).toHaveCount(0);
  await expect(editor).toContainText('draft');
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('desktop multi options complete from the first ghost and keep it on mismatch @smoke', async ({
  page,
}, testInfo) => {
  const { daemon, sessionId, promptId } = await setup(page, testInfo);
  const suggestions = ['Run tests', 'Review changes', 'Open diff'];
  await daemon.sendEvent({
    v: 1,
    id: 4,
    type: 'followup_suggestion',
    data: {
      sessionId,
      promptId: 'history',
      daemonPromptId: promptId,
      suggestion: '',
      suggestions,
    },
  });
  const chips = page.locator('[data-web-shell-followup-chip]');
  const ghost = page.locator(
    '[data-web-shell-composer-editor] .cm-followup-ghost',
  );
  await expect(ghost).toHaveText(suggestions[0]);
  await expect(chips).toHaveText(suggestions.slice(1));

  const firstChip = chips.first();
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 10_000);
  await firstChip.hover();
  await page.clock.runFor(16);
  await expect(firstChip).not.toHaveAttribute('title');
  await expect(
    page.locator('[data-web-shell-portal-root]').getByRole('tooltip'),
  ).toHaveText('Review changes');
  await page.clock.resume();

  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.click();
  await page.keyboard.type('zzz');
  await expect(ghost).toHaveCount(0);
  await expect(chips).toHaveText(suggestions);

  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('Backspace');
  await page.keyboard.type('Run');
  await expect(ghost).toHaveText(' tests');
  await editor.press('Tab');
  await expect(ghost).toHaveCount(0);
  await expect(editor).toHaveText(suggestions[0]);
  await editor.press('ControlOrMeta+A');
  await editor.press('Backspace');
  await expect(ghost).toHaveText(suggestions[0]);
  await expect(chips).toHaveText(suggestions.slice(1));
  expect(daemon.promptRequests()).toHaveLength(0);
  expect(daemon.modelRequests()).toHaveLength(0);
});

test('a replayed single ghost survives reload only until explicitly dismissed @smoke', async ({
  page,
}, testInfo) => {
  // Three full page loads: the first replay proves the frame reaches the editor.
  test.slow();
  const { daemon, scenario, history, sessionId, promptId, answer, ready } =
    await setup(page, testInfo);
  const frame = {
    v: 1 as const,
    id: 4,
    type: 'followup_suggestion' as const,
    data: {
      sessionId,
      promptId: 'history',
      daemonPromptId: promptId,
      suggestion: 'Run tests',
    },
  };
  scenario.events = [...history, frame];
  const ghost = page.locator(
    '[data-web-shell-composer-editor] .cm-followup-ghost',
  );
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  const reload = async () => {
    await page.reload();
    await ready();
    await expect(page.getByText(answer, { exact: true }).first()).toBeVisible();
    await editor.click();
  };
  await reload();
  await expect(ghost).toHaveText(frame.data.suggestion);
  await editor.press('Escape');
  await expect(ghost).toHaveCount(0);
  await reload();
  // A negative assertion before the ghost's 300 ms debounce would pass even on replay.
  await page.waitForTimeout(600);
  await expect(ghost).toHaveCount(0);
  expect(daemon.promptRequests()).toHaveLength(0);
  expect(daemon.modelRequests()).toHaveLength(0);
});

test('Escape ignores a suggestion group after menus and same-tab restore does not revive it @smoke', async ({
  page,
}, testInfo) => {
  const { daemon, scenario, history, sessionId, promptId, answer, ready } =
    await setup(page, testInfo);
  const suggestions = ['Run tests', 'Review changes', 'Open diff'];
  await daemon.sendEvent({
    v: 1,
    id: 4,
    type: 'followup_suggestion',
    data: {
      sessionId,
      promptId: 'history',
      daemonPromptId: promptId,
      suggestion: '',
      suggestions,
    },
  });
  const chips = page.locator('[data-web-shell-followup-chip]');
  const ghost = page.locator(
    '[data-web-shell-composer-editor] .cm-followup-ghost',
  );
  const slashMenu = page.locator('[data-web-shell-slash-menu]');
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await expect(ghost).toHaveText(suggestions[0]);
  await expect(chips).toHaveText(suggestions.slice(1));

  await editor.click();
  await page.keyboard.type('/rev');
  await expect(slashMenu).toBeVisible();
  await expect(chips).toHaveText(suggestions);
  await page.keyboard.press('Escape');
  await expect(slashMenu).toBeHidden();
  await expect(chips).toHaveText(suggestions);
  await expect(ghost).toHaveCount(0);

  await page.keyboard.press('Escape');
  await expect(chips).toHaveCount(0);
  await expect(ghost).toHaveCount(0);
  await expect(editor).toContainText('/rev');
  expect(
    await page.evaluate(() => sessionStorage.getItem('qwen:followup:v1')),
  ).toBeNull();
  expect(
    await page.evaluate(() =>
      sessionStorage.getItem('qwen:followup:ignored:v1'),
    ),
  ).not.toBeNull();
  expect(daemon.promptRequests()).toHaveLength(0);
  expect(daemon.modelRequests()).toHaveLength(0);

  const groupFrame = {
    v: 1 as const,
    id: 4,
    type: 'followup_suggestion' as const,
    data: {
      sessionId,
      promptId: 'history',
      daemonPromptId: promptId,
      suggestion: '',
      suggestions,
    },
  };
  scenario.events = [...history, groupFrame];
  await page.reload();
  await ready();
  await expect(page.getByText(answer, { exact: true }).first()).toBeVisible();
  await daemon.sendEvent(turnCompleteEvent(promptId, { sessionId, id: 5 }));
  await daemon.sendEvent({ ...groupFrame, id: 6 });
  // Wait past the 300 ms ghost debounce so a revived group/ghost would surface.
  await page.waitForTimeout(600);
  await expect(chips).toHaveCount(0);
  await expect(ghost).toHaveCount(0);
  expect(daemon.promptRequests()).toHaveLength(0);
  expect(daemon.modelRequests()).toHaveLength(0);
});
