/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Page, type TestInfo } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

const STORAGE_KEY = 'qwen:followup:v1';

async function setupFollowupSession(page: Page, info: TestInfo) {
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
  return {
    sessionId,
    other,
    answer,
    suggestions,
    scenario,
    options,
    daemon,
    ready,
    chips,
    ghost,
  };
}

test('restores verified follow-ups on session switch and same-tab reload @smoke', async ({
  page,
}, info) => {
  const {
    sessionId,
    other,
    answer,
    suggestions,
    scenario,
    daemon,
    ready,
    chips,
    ghost,
  } = await setupFollowupSession(page, info);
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
  const cached = await page.evaluate(
    (name) => sessionStorage.getItem(name),
    STORAGE_KEY,
  );
  expect(cached).toContain(suggestions[0]);
  expect(cached).not.toContain(answer);
  expect(
    await page.evaluate((name) => localStorage.getItem(name), STORAGE_KEY),
  ).toBeNull();
  await daemon.sendEvent(
    userTextEvent('Next request', { sessionId, promptId: 'next', id: 5 }),
  );
  await expect(chips).toHaveCount(0);
  expect(
    await page.evaluate((name) => sessionStorage.getItem(name), STORAGE_KEY),
  ).toBeNull();
});

test('does not restore inherited follow-ups in a fresh tab @smoke', async ({
  page,
}, info) => {
  const { sessionId, answer, suggestions, scenario, options } =
    await setupFollowupSession(page, info);
  const cached = await page.evaluate(
    (name) => sessionStorage.getItem(name),
    STORAGE_KEY,
  );
  expect(cached).toContain(suggestions[0]);
  expect(cached).not.toContain(answer);
  expect(
    await page.evaluate((name) => localStorage.getItem(name), STORAGE_KEY),
  ).toBeNull();
  const peer = await page.context().newPage();
  // A newly opened window can inherit the opener's session storage.
  await peer.addInitScript(
    ({ name, value }) => sessionStorage.setItem(name, value),
    { name: STORAGE_KEY, value: cached! },
  );
  const peerDaemon = await installMockDaemon(peer, scenario, options);
  await peer.goto(`/session/${sessionId}?lang=en`);
  await peerDaemon.sse.waitForConnection(sessionId);
  await peerDaemon.sendEvent(replayCompleteEvent({ sessionId }));
  await expect(peer.getByText(answer, { exact: true }).first()).toBeVisible();
  await expect(peer.locator('[data-web-shell-followup-chip]')).toHaveCount(0);
  await expect(peer.locator('.cm-followup-ghost')).toHaveCount(0);
  expect(
    await peer.evaluate((name) => sessionStorage.getItem(name), STORAGE_KEY),
  ).toBeNull();
  await peer.close();
});
