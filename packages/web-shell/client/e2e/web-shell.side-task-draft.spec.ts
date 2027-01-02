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
  const parentPrompts: string[] = [];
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
  await page.route('**/session/*/prompt', (route) => {
    const url = route.request().url();
    const body = route.request().postData() ?? '';
    if (!url.includes('/session/previous-session/')) {
      parentPrompts.push(body);
      return route.fallback();
    }
    prompts.push(body);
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
  expect(parentPrompts).toHaveLength(0);
  await resend.click();
  await expect.poll(() => prompts.length).toBe(2);
  const submitted = prompts.map(
    (body) =>
      JSON.parse(body) as {
        prompt: Array<{ type: string; text: string }>;
        idempotencyKey: string;
      },
  );
  expect(
    submitted.every(
      (body) =>
        body.prompt.length === 1 &&
        body.prompt[0]?.type === 'text' &&
        body.prompt[0]?.text === 'Check this context',
    ),
  ).toBe(true);
  expect(submitted[0]?.idempotencyKey).toMatch(/.{8,}/);
  expect(submitted[0]?.idempotencyKey).toBe(submitted[1]?.idempotencyKey);
  expect(parentPrompts).toHaveLength(0);
  expect(creates).toBe(2);
});

test('manual draft tab, text and attachments survive reload without creating a child', async ({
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
  await page.route('**/session/*/side-task', (route) => {
    creates += 1;
    return route.fulfill({ status: 500, json: { error: 'unexpected create' } });
  });
  await page.setViewportSize({ width: 1540, height: 940 });
  await page.goto(`/session/${scenario.sessionId}?composer=codemirror`);
  await completeReplay(page, daemon, scenario.sessionId);
  await page.getByRole('button', { name: /^Browse workspace files:/ }).click();
  await page.getByRole('button', { name: 'Add panel', exact: true }).click();
  await page.getByText('New side task', { exact: true }).click();
  const editor = page.getByTestId('side-task-draft').locator('.cm-content');
  await expect(editor).toBeFocused();
  await editor.fill('draft survives reload');
  await editor.evaluate((element) => {
    const transfer = new DataTransfer();
    transfer.items.add(
      new File(['kept across reload'], 'reload-note.txt', {
        type: 'text/plain',
      }),
    );
    element.dispatchEvent(
      new ClipboardEvent('paste', {
        clipboardData: transfer,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await expect.soft(page.getByText('reload-note.txt')).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() =>
        Object.values(localStorage).some((value) =>
          value.includes('draft survives reload'),
        ),
      ),
    )
    .toBe(true);
  await page.reload();
  await completeReplay(page, daemon, scenario.sessionId);
  const draft = page.getByTestId('side-task-draft');
  await expect(draft).toBeVisible();
  await expect(draft.locator('.cm-content')).toHaveText(
    'draft survives reload',
  );
  await expect.soft(page.getByText('reload-note.txt')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(draft).toBeVisible();
  await expect
    .poll(async () => {
      const box = await draft.boundingBox();
      return box ? Math.round(box.x + box.width) : 0;
    })
    .toBeLessThanOrEqual(390);
  expect(creates).toBe(0);
});
