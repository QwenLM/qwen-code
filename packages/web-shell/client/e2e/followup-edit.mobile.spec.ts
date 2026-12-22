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

async function openFollowupList(
  page: Page,
  info: TestInfo,
  sessionId: string,
  suggestions: readonly string[],
) {
  const promptId = 'turn-one';
  const daemon = await installMockDaemon(
    page,
    createWebShellDaemonScenario({
      sessionId,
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
    }),
    { baseURL: String(info.project.use.baseURL) },
  );
  await page.goto(`/session/${sessionId}?lang=en`);
  await daemon.sse.waitForConnection(sessionId);
  await daemon.sendEvent(replayCompleteEvent({ sessionId }));
  await daemon.sendEvent(
    userTextEvent('Check release', { sessionId, promptId, id: 1 }),
  );
  await daemon.sendEvent({
    v: 1,
    id: 2,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        sessionId,
        content: { type: 'text', text: 'Release ready' },
        _meta: { promptId },
      },
    },
  });
  await daemon.sendEvent(turnCompleteEvent(promptId, { sessionId, id: 3 }));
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
  return daemon;
}

test('touch fills the collapsed composer and sends only after editing @smoke', async ({
  page,
}, info) => {
  const prompt = 'Review '.repeat(80) + 'final details';
  const daemon = await openFollowupList(page, info, 'edit-followup', [
    'Compare versions',
    prompt,
  ]);
  const chips = page.locator('[data-web-shell-followup-chip]');
  const expand = page.locator('[data-web-shell-followup-expand]');
  await expect(chips).toHaveCount(1);
  await expect(page.locator('[data-web-shell-followup-edit]')).toHaveCount(0);
  await expand.tap();
  await expect(chips).toHaveCount(2);
  await expect(chips.locator('svg:first-child')).toHaveCount(2);
  await expect(page.locator('[data-web-shell-followup-edit]')).toHaveCount(0);
  const editor = page.locator('textarea[data-web-shell-composer-editor]');
  await editor.fill('unsent draft');
  await page.getByRole('button', { name: 'Hide keyboard' }).tap();
  await page.locator('[data-web-shell-mobile-collapse-composer]').tap();
  await expect(editor).toBeHidden();
  const target = await chips.last().boundingBox();
  expect(target?.height).toBeGreaterThanOrEqual(43.9);
  await chips.last().tap();
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue('unsent draft\n' + prompt);
  await expect(chips).toHaveCount(0);
  expect(daemon.promptRequests()).toHaveLength(0);
  await editor.fill('核对版本\n列出变化');
  await page.locator('[data-web-shell-composer-submit]').tap();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expect(daemon.promptRequests()[0]?.body).toMatchObject({
    prompt: [{ type: 'text', text: '核对版本\n列出变化' }],
  });
});

test('dismiss individual suggestions without collapsing the touch list @smoke', async ({
  page,
}, info) => {
  const daemon = await openFollowupList(page, info, 'dismiss-option', [
    'Run tests',
    'Read notes',
    'Review changes',
  ]);
  const chips = page.locator('[data-web-shell-followup-chip]');
  const dismiss = page.locator('[data-web-shell-followup-dismiss-item]');
  await page.locator('[data-web-shell-followup-expand]').tap();
  await expect(dismiss).toHaveCount(3);
  await expect(dismiss.nth(1)).toHaveCSS('opacity', '1');
  await dismiss.nth(1).tap();
  await expect(chips).toHaveText(['Run tests', 'Review changes']);
  await dismiss.first().tap();
  await expect(chips).toHaveText(['Review changes']);
  await expect(dismiss).toHaveCount(0);
  await page.locator('[data-web-shell-followup-dismiss]').tap();
  await expect(chips).toHaveCount(0);
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('dismiss the collapsed group without sending or clearing the draft @smoke', async ({
  page,
}, info) => {
  const daemon = await openFollowupList(page, info, 'dismiss-followup', [
    'Review '.repeat(10),
    'Read notes',
  ]);
  const editor = page.locator('textarea[data-web-shell-composer-editor]');
  await editor.fill('保留草稿');
  const dismiss = page.locator('[data-web-shell-followup-dismiss]');
  await expect(dismiss).toBeVisible();
  expect((await dismiss.boundingBox())?.width).toBeGreaterThanOrEqual(43.9);
  expect(
    (await page.locator('[data-web-shell-followup-chips]').boundingBox())
      ?.height,
  ).toBeLessThan(45);
  await dismiss.tap();
  await expect(page.locator('[data-web-shell-followup-chips]')).toHaveCount(0);
  await expect(editor).toHaveValue('保留草稿');
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('Escape closes the touch slash menu before dismissing the group @smoke', async ({
  page,
}, info) => {
  const daemon = await openFollowupList(page, info, 'escape-followup', [
    'Run tests',
    'Review changes',
  ]);
  const editor = page.locator('textarea[data-web-shell-composer-editor]');
  const chips = page.locator('[data-web-shell-followup-chip]');
  const dismiss = page.locator('[data-web-shell-followup-dismiss]');
  const slashMenu = page.locator('[data-web-shell-slash-menu]');
  await editor.fill('/rev');
  await expect(slashMenu).toBeVisible();
  await expect(chips).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(slashMenu).toBeHidden();
  await expect(chips).toHaveCount(1);
  await expect(dismiss).toBeVisible();
  await expect(editor).toHaveValue('/rev');
  expect(
    await page.evaluate(() =>
      sessionStorage.getItem('qwen:followup:ignored:v1'),
    ),
  ).toBeNull();
  await page.keyboard.press('Escape');
  await expect(chips).toHaveCount(0);
  await expect(editor).toHaveValue('/rev');
  expect(daemon.promptRequests()).toHaveLength(0);
  expect(daemon.modelRequests()).toHaveLength(0);
});

test('@smoke touch multi-suggestion list expands, collapses and fills the draft', async ({
  page,
}, info) => {
  const suggestions = [
    'List changed files',
    'Summarize the diff',
    'Draft release notes',
  ] as const;
  const daemon = await openFollowupList(
    page,
    info,
    'collapse-followup',
    suggestions,
  );
  const chips = page.locator('[data-web-shell-followup-chip]');
  const edits = page.locator('[data-web-shell-followup-edit]');
  const expand = page.locator('[data-web-shell-followup-expand]');

  await expect(chips).toHaveCount(1);
  await expect(chips).toHaveText(suggestions[0]);
  await expect(edits).toHaveCount(0);
  await expect(expand).toHaveAttribute('aria-expanded', 'false');
  await expect(expand).toHaveAttribute('aria-label', 'Show 2 more suggestions');
  const expandBox = await expand.boundingBox();
  expect(expandBox?.height).toBeGreaterThanOrEqual(43.9);
  expect(expandBox?.width).toBeGreaterThanOrEqual(43.9);

  const editor = page.locator('textarea[data-web-shell-composer-editor]');
  await editor.fill('unsent draft');
  await expect(editor).toBeFocused();
  await expand.tap();
  await expect(chips).toHaveText([...suggestions]);
  await expect(edits).toHaveCount(0);
  await expect(expand).toHaveAttribute('aria-expanded', 'true');
  await expect(editor).toHaveValue('unsent draft');
  await expect(editor).toBeFocused();
  await expand.tap();
  await expect(chips).toHaveText([suggestions[0]]);
  await expect(expand).toHaveAttribute('aria-expanded', 'false');
  await expect(editor).toHaveValue('unsent draft');
  await expect(editor).toBeFocused();
  expect(daemon.promptRequests()).toHaveLength(0);
  expect(daemon.modelRequests()).toHaveLength(0);

  await chips.first().tap();
  await expect(editor).toHaveValue('unsent draft\n' + suggestions[0]);
  await expect(chips).toHaveCount(0);
  expect(daemon.promptRequests()).toHaveLength(0);
  expect(daemon.modelRequests()).toHaveLength(0);
});
