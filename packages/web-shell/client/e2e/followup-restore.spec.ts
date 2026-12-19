/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

test('restores verified follow-ups on return and reload only in the original tab @smoke', async ({
  page,
}, info) => {
  const workspaceCwd = '/tmp/followup';
  const sessionId = 'followup-a';
  const other = 'followup-b';
  const promptId = 'turn-one';
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId,
    displayName: sessionId,
    sessions: [sessionId, other].map((id) => ({
      sessionId: id,
      displayName: id,
      workspaceCwd,
      clientCount: 1,
      hasActivePrompt: false,
      updatedAt: new Date().toISOString(),
    })),
  });
  const options = { baseURL: String(info.project.use.baseURL) };
  const daemon = await installMockDaemon(page, scenario, options);
  const ready = async (id: string) => {
    await daemon.sse.waitForConnection(id);
    await daemon.sendEvent(replayCompleteEvent({ sessionId: id }));
  };
  const open = async (id: string) => {
    const count = async () =>
      (await daemon.sse.connections()).filter((c) => c.sessionId === id).length;
    const before = await count();
    await page
      .locator('[data-sidebar-shell]')
      .getByText(id, { exact: true })
      .first()
      .click();
    await expect.poll(count).toBeGreaterThan(before);
    await ready(id);
  };
  await page.goto(`/session/${sessionId}?lang=en`);
  await ready(sessionId);
  const user = userTextEvent('Check release', { sessionId, promptId, id: 1 });
  const answer = 'Release ready';
  await daemon.sendEvent(user);
  await daemon.sendEvent({
    v: 1,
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
  });
  await daemon.sendEvent(turnCompleteEvent(promptId, { sessionId, id: 3 }));
  const suggestions = ['Compare versions', 'Read notes'];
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
  const ghost = page.locator('.cm-followup-ghost');
  await expect(ghost).toHaveText(suggestions[0]);
  await expect(chips).toHaveText([suggestions[1]]);
  scenario.events = [user, assistantTextEvent(answer, { id: 2, sessionId })];
  scenario.branch = {
    sessionId: other,
    displayName: other,
    events: [userTextEvent('Another conversation')],
  };
  await open(other);
  await expect(
    page.getByText('Another conversation', { exact: true }).first(),
  ).toBeVisible();
  await expect(chips).toHaveCount(0);
  await expect(ghost).toHaveCount(0);
  await open(sessionId);
  await expect(page.getByText(answer, { exact: true }).first()).toBeVisible();
  await expect.soft(chips).toHaveText([suggestions[1]], { timeout: 5000 });
  await expect(ghost).toHaveText(suggestions[0], { timeout: 5000 });
  await page.reload();
  await ready(sessionId);
  await expect(page.getByText(answer, { exact: true }).first()).toBeVisible();
  await expect(chips).toHaveText([suggestions[1]]);
  await expect(ghost).toHaveText(suggestions[0]);
  await page.screenshot({ path: info.outputPath('restored.png') });
  expect(daemon.promptRequests()).toHaveLength(0);
  expect(daemon.modelRequests()).toHaveLength(0);
  const key = 'qwen:followup:v1';
  const cached = await page.evaluate(
    (name) => sessionStorage.getItem(name),
    key,
  );
  expect(cached).toContain(suggestions[0]);
  expect(cached).not.toContain(answer);
  expect(
    await page.evaluate((name) => localStorage.getItem(name), key),
  ).toBeNull();
  const peer = await page.context().newPage();
  // A newly opened window can inherit the opener's session storage.
  await peer.addInitScript(
    ({ name, value }) => sessionStorage.setItem(name, value),
    { name: key, value: cached! },
  );
  const peerDaemon = await installMockDaemon(peer, scenario, options);
  await peer.goto(`/session/${sessionId}?lang=en`);
  await peerDaemon.sse.waitForConnection(sessionId);
  await peerDaemon.sendEvent(replayCompleteEvent({ sessionId }));
  await expect(peer.getByText(answer, { exact: true }).first()).toBeVisible();
  await expect(peer.locator('[data-web-shell-followup-chip]')).toHaveCount(0);
  await expect(peer.locator('.cm-followup-ghost')).toHaveCount(0);
  expect(
    await peer.evaluate((name) => sessionStorage.getItem(name), key),
  ).toBeNull();
  await peer.close();
  await daemon.sendEvent(
    userTextEvent('Next request', { sessionId, promptId: 'next', id: 5 }),
  );
  await expect(chips).toHaveCount(0);
  expect(
    await page.evaluate((name) => sessionStorage.getItem(name), key),
  ).toBeNull();
});
