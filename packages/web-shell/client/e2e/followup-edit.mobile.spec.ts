/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

test('touch fills the collapsed composer and sends only after editing @smoke', async ({
  page,
}, info) => {
  const sessionId = 'edit-followup';
  const promptId = 'turn-one';
  const daemon = await installMockDaemon(
    page,
    createWebShellDaemonScenario({ sessionId }),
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
  const prompt = 'Review '.repeat(80) + 'final details';
  await daemon.sendEvent({
    v: 1,
    id: 4,
    type: 'followup_suggestion',
    data: {
      sessionId,
      promptId: 'history',
      daemonPromptId: promptId,
      suggestion: '',
      suggestions: ['Compare versions', prompt],
    },
  });
  const rows = page.locator('[data-web-shell-followup-row]');
  const chips = page.locator('[data-web-shell-followup-chip]');
  await expect(rows).toHaveCount(2);
  await expect(chips).toHaveCount(2);
  await expect(chips.locator('svg:first-child')).toHaveCount(2);
  await expect(page.locator('[data-web-shell-followup-edit]')).toHaveCount(0);

  const replyBox = await page.getByText('Release ready').first().boundingBox();
  const row0 = await rows.nth(0).boundingBox();
  const row1 = await rows.nth(1).boundingBox();
  const chip0 = await chips.nth(0).boundingBox();
  const chip1 = await chips.nth(1).boundingBox();

  expect(replyBox).not.toBeNull();
  expect(row0).not.toBeNull();
  expect(row1).not.toBeNull();
  expect(chip0).not.toBeNull();
  expect(chip1).not.toBeNull();

  // Flush-left alignment with the assistant reply above.
  expect(Math.abs(row0!.x - replyBox!.x)).toBeLessThanOrEqual(2);
  expect(Math.abs(row1!.x - replyBox!.x)).toBeLessThanOrEqual(2);

  // Compact visual row height on mobile while preserving non-overlapping >=44px touch targets.
  expect(row0!.height).toBeLessThanOrEqual(40);
  expect(chip0!.height).toBeGreaterThanOrEqual(43.9);
  expect(chip1!.height).toBeGreaterThanOrEqual(43.9);
  expect(chip1!.y).toBeGreaterThanOrEqual(chip0!.y + chip0!.height - 0.5);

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
