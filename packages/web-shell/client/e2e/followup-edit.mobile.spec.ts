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

test('touch preview sends only the edited model suggestion @smoke', async ({
  page,
}, info) => {
  const prompt = 'Review '.repeat(80) + 'final details';
  const daemon = await openFollowupList(page, info, 'edit-followup', [
    'Compare versions',
    prompt,
  ]);
  const chips = page.locator('[data-web-shell-followup-chip]');
  const edits = page.locator('[data-web-shell-followup-edit]');
  const expand = page.locator('[data-web-shell-followup-expand]');
  await expect(chips).toHaveCount(1);
  await expect(chips).toHaveText('Compare versions');
  await expect(edits).toHaveCount(1);
  await expect(expand).toHaveAttribute('aria-expanded', 'false');
  await expect(expand).toHaveAttribute('aria-label', 'Show 1 more suggestion');
  const expandBox = await expand.boundingBox();
  expect(expandBox?.height).toBeGreaterThanOrEqual(43.9);
  expect(expandBox?.width).toBeGreaterThanOrEqual(43.9);

  const editor = page.locator('textarea[data-web-shell-composer-editor]');
  await editor.fill('unsent draft');
  await expect(editor).toBeFocused();
  await expand.tap();
  await expect(chips).toHaveCount(2);
  await expect(edits).toHaveCount(2);
  await expect(expand).toHaveAttribute('aria-expanded', 'true');
  await expect(expand).toHaveAttribute('aria-label', 'Show fewer suggestions');
  await expect(editor).toHaveValue('unsent draft');
  await expect(editor).toBeFocused();

  const target = await edits.last().boundingBox();
  expect(target?.height).toBeGreaterThanOrEqual(43.9);
  expect(target?.width).toBeGreaterThanOrEqual(43.9);
  await edits.last().tap();
  const dialog = page.getByRole('dialog', {
    name: 'Preview and edit suggestion',
  });
  const field = dialog.getByRole('textbox');
  await expect(field).toHaveValue(prompt);
  await field.fill('  ');
  const send = dialog.getByRole('button', { name: 'Send' });
  await expect(send).toBeDisabled();
  await field.fill('核对版本\n列出变化');
  expect(daemon.promptRequests()).toHaveLength(0);
  await send.tap();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expect(daemon.promptRequests()[0]?.body).toMatchObject({
    prompt: [{ type: 'text', text: '核对版本\n列出变化' }],
  });
  await expect(editor).toHaveValue('unsent draft');
  await expect(edits).toHaveCount(0);
  await expect(chips).toHaveCount(0);
});

test('@smoke touch multi-suggestion list expands, collapses and keeps first-row actions', async ({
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
  await expect(edits).toHaveCount(1);
  const firstEdit = await edits.first().boundingBox();
  expect(firstEdit?.height).toBeGreaterThanOrEqual(43.9);
  expect(firstEdit?.width).toBeGreaterThanOrEqual(43.9);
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
  await expect(edits).toHaveCount(3);
  await expect(expand).toHaveAttribute('aria-expanded', 'true');
  await expect(editor).toHaveValue('unsent draft');
  await expect(editor).toBeFocused();
  await expand.tap();
  await expect(chips).toHaveText([suggestions[0]]);
  await expect(edits).toHaveCount(1);
  await expect(expand).toHaveAttribute('aria-expanded', 'false');
  await expect(editor).toHaveValue('unsent draft');
  await expect(editor).toBeFocused();
  expect(daemon.promptRequests()).toHaveLength(0);
  expect(daemon.modelRequests()).toHaveLength(0);

  await edits.first().tap();
  const dialog = page.getByRole('dialog', {
    name: 'Preview and edit suggestion',
  });
  await expect(dialog.getByRole('textbox')).toHaveValue(suggestions[0]);
  await dialog.getByRole('button', { name: 'Close' }).tap();
  await expect(dialog).toHaveCount(0);
  await expect(editor).toHaveValue('unsent draft');
  await expect(daemon.promptRequests()).toHaveLength(0);

  await chips.first().tap();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expect(daemon.promptRequests()[0]?.body).toMatchObject({
    prompt: [{ type: 'text', text: suggestions[0] }],
  });
  await expect(editor).toHaveValue('unsent draft');
  await expect(chips).toHaveCount(0);
  expect(daemon.modelRequests()).toHaveLength(0);
});
