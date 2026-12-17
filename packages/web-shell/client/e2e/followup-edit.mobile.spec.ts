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
  const edits = page.locator('[data-web-shell-followup-edit]');
  await expect(edits).toHaveCount(2);
  const editor = page.locator('textarea[data-web-shell-composer-editor]');
  await editor.fill('unsent draft');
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
});
