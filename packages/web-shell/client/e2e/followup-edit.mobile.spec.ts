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

test('touch preview sends only the edited model suggestion @smoke', async ({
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
  const edits = page.locator('[data-web-shell-followup-edit]');
  await expect(rows).toHaveCount(2);
  await expect(chips).toHaveCount(2);
  await expect(edits).toHaveCount(2);
  const editor = page.locator('textarea[data-web-shell-composer-editor]');
  await editor.fill('unsent draft');

  const replyBox = await page.getByText('Release ready').first().boundingBox();
  const row0 = await rows.nth(0).boundingBox();
  const row1 = await rows.nth(1).boundingBox();
  const chip0 = await chips.nth(0).boundingBox();
  const chip1 = await chips.nth(1).boundingBox();
  const edit0 = await edits.nth(0).boundingBox();
  const edit1 = await edits.nth(1).boundingBox();

  expect(replyBox).not.toBeNull();
  expect(row0).not.toBeNull();
  expect(row1).not.toBeNull();
  expect(chip0).not.toBeNull();
  expect(chip1).not.toBeNull();
  expect(edit0).not.toBeNull();
  expect(edit1).not.toBeNull();

  // Flush-left alignment with the assistant reply above.
  expect(Math.abs(row0!.x - replyBox!.x)).toBeLessThanOrEqual(2);
  expect(Math.abs(row1!.x - replyBox!.x)).toBeLessThanOrEqual(2);

  // Attached edit triggers align vertically across rows with no floating gap.
  expect(Math.abs(edit0!.x - edit1!.x)).toBeLessThanOrEqual(1);
  const gap0 = edit0!.x - (chip0!.x + chip0!.width);
  const gap1 = edit1!.x - (chip1!.x + chip1!.width);
  expect(gap0).toBeGreaterThanOrEqual(0);
  expect(gap0).toBeLessThanOrEqual(2);
  expect(gap1).toBeGreaterThanOrEqual(0);
  expect(gap1).toBeLessThanOrEqual(2);

  // Compact visual row height on mobile while preserving non-overlapping >=44px touch targets.
  expect(row0!.height).toBeLessThanOrEqual(40);
  expect(chip0!.height).toBeGreaterThanOrEqual(43.9);
  expect(chip1!.height).toBeGreaterThanOrEqual(43.9);
  expect(chip1!.y).toBeGreaterThanOrEqual(chip0!.y + chip0!.height - 0.5);
  expect(edit0!.height).toBeGreaterThanOrEqual(43.9);
  expect(edit0!.width).toBeGreaterThanOrEqual(43.9);
  expect(edit1!.height).toBeGreaterThanOrEqual(43.9);
  expect(edit1!.width).toBeGreaterThanOrEqual(43.9);
  expect(edit1!.y).toBeGreaterThanOrEqual(edit0!.y + edit0!.height - 0.5);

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
});
