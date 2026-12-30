/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';
import { completeReplay } from './visuals/harness';

test('manual side task creates on send and retries only on the allocated child', async ({
  page,
}, info) => {
  const scenario = createWebShellDaemonScenario();
  scenario.capabilities.features.push('session_side_task');
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(info.project.use.baseURL),
  });
  await page.route('**/list?*', (route) =>
    route.fulfill({
      json: { kind: 'list', path: '.', truncated: false, entries: [] },
    }),
  );
  let creates = 0;
  const prompts: string[] = [];
  await page.route(`**/session/${scenario.sessionId}/side-task`, (route) => {
    if (++creates === 1)
      return route.fulfill({ status: 400, json: { error: 'rejected' } });
    return route.fulfill({
      json: {
        sessionId: 'previous-session',
        workspaceCwd: scenario.workspaceCwd,
        attached: false,
        clientId: 'fixture-side',
        createdAt: '2026-07-03T00:00:00.000Z',
        hasActivePrompt: false,
        displayName: 'Side task',
        parentSessionId: scenario.sessionId,
        state: scenario.state,
      },
    });
  });
  await page.route('**/session/previous-session/prompt', (route) => {
    prompts.push(route.request().postData() ?? '');
    return prompts.length === 1
      ? route.fulfill({ status: 400, json: { error: 'rejected' } })
      : route.fallback();
  });
  await page.setViewportSize({ width: 1540, height: 940 });
  await page.goto(`/session/${scenario.sessionId}?composer=codemirror`);
  await completeReplay(page, daemon, scenario.sessionId);
  const add = page.getByRole('button', { name: 'Add panel', exact: true });
  await page.getByRole('button', { name: /^Browse workspace files:/ }).click();
  await expect(add).toBeVisible();
  const draft = page.getByTestId('side-task-draft');
  const editor = draft.locator('.cm-content');
  for (let i = 0; i < 2; i++) {
    await add.click();
    const newTask = page.getByText('New side task', { exact: true });
    await newTask.click();
    await expect(newTask).not.toBeAttached();
    await expect(editor).toBeFocused();
    await expect(page.getByRole('tab', { name: /Side task/ })).toHaveCount(1);
  }
  await editor.fill('discard this side task');
  const storedDraft = () =>
    page.evaluate(
      () =>
        Object.entries(localStorage).filter(
          ([key, value]) =>
            key.startsWith('qwen-web-shell-pending-task-draft:') &&
            value.includes('discard this side task'),
        ).length,
    );
  await expect.poll(storedDraft).toBe(1);
  await page.getByRole('button', { name: 'Close Side task' }).click();
  await expect(draft).toHaveCount(0);
  expect(await storedDraft()).toBe(0);
  await add.click();
  await page.getByText('New side task', { exact: true }).click();
  await expect(editor).toBeFocused();
  expect(creates).toBe(0);
  await editor.fill('Check this context');
  await editor.press('Enter');
  await expect(draft.getByRole('alert')).toBeVisible();
  await expect(editor).toHaveText('Check this context');
  await editor.press('Enter');
  await completeReplay(page, daemon, 'previous-session');
  const resend = page
    .getByTestId('chat-pane')
    .getByRole('button', { name: /resend/i });
  await expect(resend).toBeVisible();
  expect(prompts).toHaveLength(1);
  await resend.click();
  await expect.poll(() => prompts.length).toBe(2);
  expect(prompts.every((body) => body.includes('Check this context'))).toBe(
    true,
  );
  expect(creates).toBe(2);
});
