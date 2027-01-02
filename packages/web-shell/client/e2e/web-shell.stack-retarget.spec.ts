/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PromptRequest } from '@qwen-code/sdk/daemon';
import { expect, test, type Page } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  promptIdFor,
  replayCompleteEvent,
  turnCompleteEvent,
} from './utils/mockDaemon';

const refreshedPr = {
  number: 42,
  url: 'https://github.com/acme/widgets/pull/42',
  state: 'open',
  source: 'create',
  headRefName: 'feat/b',
  baseRefName: 'release/1',
};

for (const width of [1280, 375]) {
  test(`retarget a stacked PR at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 800 });
    await page.emulateMedia({ colorScheme: width === 375 ? 'dark' : 'light' });
    const { daemon, bar, connection } = await openStack(
      page,
      String(testInfo.project.use.baseURL),
    );
    if (width > 600) {
      const shortcut = page.getByTestId('session-retarget-shortcut');
      await expect(shortcut).toHaveAccessibleName(/#41.*#42.*release\/1/);
      await shortcut.hover();
      await expect(
        page.getByRole('tooltip').filter({ hasText: 'release/1' }),
      ).toBeVisible();
      await expect(page.getByRole('tooltip')).toHaveCount(1);
      await shortcut.press('Enter');
    }
    const trigger = bar.getByTestId('session-retarget-trigger');
    await expect(trigger).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath('bar.png') });
    await trigger.press('Enter');
    await page.getByTestId('session-stack-sync-cancel').click();
    expect(daemon.promptRequests()).toHaveLength(0);
    await trigger.click();
    await page.getByTestId('session-stack-sync-confirm').click();
    await expect.poll(() => daemon.promptRequests().length).toBe(1);
    expect(daemon.promptRequests()[0].body).toMatchObject({
      prompt: [{ type: 'text', text: expect.stringContaining('PR #42') }],
    });
    await expect(bar).toContainText('Retarget in progress');
    await expect(bar.getByRole('button', { name: 'Check base' })).toBeFocused();
    await page.screenshot({ path: testInfo.outputPath('running.png') });
    await daemon.sendEvent(
      turnCompleteEvent(
        promptIdFor(daemon.promptRequests()[0]!.body as PromptRequest),
        { sessionId: connection.sessionId },
      ),
    );
    await expect(bar).toContainText('Base unconfirmed');
    await page.screenshot({ path: testInfo.outputPath('pending.png') });
    let checks = 0;
    await page.route('**/prs/42/refresh*', async (route) => {
      const pr = { ...refreshedPr };
      if (++checks === 1) pr.url = 'https://github.com/other/widgets/pull/42';
      await route.fulfill({ json: { pr } });
    });
    const check = bar.getByRole('button', { name: 'Check base' });
    await expect(check).toBeFocused();
    await page.keyboard.press('Enter');
    await expect.poll(() => checks).toBe(1);
    await expect(check).toBeEnabled();
    await expect(bar).toContainText('Base unconfirmed');
    await expect(check).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(bar.getByText('Remote base confirmed')).toBeVisible();
    await expect(bar.getByRole('button', { name: 'Close' })).toBeFocused();
    await page.screenshot({
      path: testInfo.outputPath('confirmed.png'),
      animations: 'disabled',
    });
    expect(daemon.promptRequests()).toHaveLength(1);
  });
}

test('keeps focus when a verified turn finishes after Check base', async ({
  page,
  baseURL,
}) => {
  const { daemon, bar, connection } = await openStack(page, baseURL!);
  await bar.getByTestId('session-retarget-trigger').press('Enter');
  await page.getByTestId('session-stack-sync-confirm').press('Enter');
  const check = bar.getByRole('button', { name: 'Check base' });
  await expect(check).toBeFocused();
  await page.route('**/prs/42/refresh*', (route) =>
    route.fulfill({ json: { pr: refreshedPr } }),
  );
  await Promise.all([
    page.waitForResponse('**/prs/42/refresh*'),
    page.keyboard.press('Enter'),
  ]);
  await expect(check).toBeFocused();
  await expect(bar).toContainText('Retarget in progress');
  await daemon.sendEvent(
    turnCompleteEvent(
      promptIdFor(daemon.promptRequests()[0]!.body as PromptRequest),
      { sessionId: connection.sessionId },
    ),
  );
  await expect(bar).toContainText('Remote base confirmed');
  await expect(bar.getByRole('button', { name: 'Close' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(bar.getByRole('button', { name: 'Close' })).toHaveCount(0);
  expect(daemon.promptRequests()).toHaveLength(1);
});

test('@smoke a removed retarget can be retried until it is delivered', async ({
  page,
  baseURL,
}) => {
  const scenario = createWebShellDaemonScenario({
    capabilities: {
      features: ['session_events', 'session_prompt'],
    },
    pendingPrompts: [],
  });
  const { daemon, bar } = await openStack(page, baseURL!, scenario);
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.click();
  await page.keyboard.insertText('Start a long task');
  await page.locator('[data-web-shell-composer-submit]').click();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  await daemon.sendEvent(
    assistantTextEvent('Running', { id: 2, sessionId: scenario.sessionId }),
  );
  await expect(page.getByText('Running', { exact: true })).toBeVisible();
  scenario.queueSubmittedPrompts = true;
  await editor.click();
  await page.keyboard.insertText('Unsent draft');
  const trigger = bar.getByTestId('session-retarget-trigger');
  const confirm = page.getByTestId('session-stack-sync-confirm');
  const queue = page.locator('[data-web-shell-queued-prompts]');
  async function enqueue() {
    await trigger.click();
    await confirm.click();
    await expect(queue).toContainText('PR #42');
    await expect.poll(() => scenario.pendingPrompts.length).toBe(1);
    await expect(
      queue.getByRole('button', { name: 'Delete', exact: true }),
    ).toBeEnabled();
    await expect(bar).toContainText('Queued');
  }
  await enqueue();
  await queue.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(queue).toBeHidden();
  expect(scenario.pendingPrompts).toHaveLength(0);
  await expect(bar).toContainText('Request failed or cancelled');
  await bar.getByRole('button', { name: 'Review retry' }).click();
  await enqueue();
  const { promptId, text } = scenario.pendingPrompts.shift()!;
  await daemon.sendEvent({
    id: 3,
    v: 1,
    type: 'pending_prompt_started',
    data: {
      sessionId: scenario.sessionId,
      promptId,
      text,
    },
  });
  await expect(queue).toBeHidden();
  await expect(bar).toContainText('Retarget in progress');
  await expect(bar).not.toContainText('Sync request sent');
  await expect(bar.getByRole('button', { name: 'Check base' })).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Close' })).toBeVisible();
  expect(
    daemon
      .promptRequests()
      .filter((request) => JSON.stringify(request.body).includes('PR #42')),
  ).toHaveLength(2);
  await expect(editor).toContainText('Unsent draft');
  await daemon.sendEvent(
    turnCompleteEvent(promptId, { sessionId: scenario.sessionId }),
  );
  await expect(bar).toContainText('Sync request sent');
  await expect(bar).toContainText('Base unconfirmed');
});

async function openStack(
  page: Page,
  baseURL: string,
  scenario = createWebShellDaemonScenario(),
) {
  scenario.capabilities.features.push('session_pr_refresh');
  const target = scenario.sessions[0]!;
  const from = 'stack/sidebar-narrow-elm/05-title';
  target.displayName = 'Dependent PR';
  target.prs = [
    {
      number: 42,
      url: 'https://github.com/acme/widgets/pull/42',
      state: 'open',
      source: 'create',
      headRefName: 'feat/b',
      baseRefName: from,
    },
  ];
  scenario.sessions.push({
    sessionId: 'stack-parent',
    workspaceCwd: target.workspaceCwd,
    displayName: 'Merged parent',
    clientCount: 0,
    hasActivePrompt: false,
    prs: [
      {
        number: 41,
        url: 'https://github.com/acme/widgets/pull/41',
        state: 'merged',
        source: 'create',
        headRefName: from,
        baseRefName: 'release/1',
      },
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL,
  });
  await page.goto(`/session/${scenario.sessionId}`);
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: 0,
    }),
  );
  const bar = page.getByTestId('session-retarget-bar');
  await expect(bar).toContainText('Retarget to release/1');
  return { daemon, bar, connection };
}
