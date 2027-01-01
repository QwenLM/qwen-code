/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PromptRequest } from '@qwen-code/sdk/daemon';
import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  promptIdFor,
  turnCompleteEvent,
  replayCompleteEvent,
} from './utils/mockDaemon';

for (const width of [1280, 375]) {
  test(`retarget a stacked PR at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 800 });
    await page.emulateMedia({ colorScheme: width === 375 ? 'dark' : 'light' });
    const scenario = createWebShellDaemonScenario();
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
      baseURL: String(testInfo.project.use.baseURL),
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
    if (width > 600) {
      const shortcut = page.getByTestId('session-retarget-shortcut');
      await expect(shortcut).toHaveAccessibleName(/#41.*#42.*release\/1/);
      await shortcut.hover();
      await expect(
        page.getByRole('tooltip').filter({ hasText: 'release/1' }),
      ).toBeVisible();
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
    await page.screenshot({ path: testInfo.outputPath('running.png') });
    await daemon.sendEvent(
      turnCompleteEvent(
        promptIdFor(daemon.promptRequests()[0]!.body as PromptRequest),
        {
          sessionId: connection.sessionId,
        },
      ),
    );
    await expect(bar).toContainText('Base unconfirmed');
    await page.screenshot({ path: testInfo.outputPath('pending.png') });
    let checks = 0;
    await page.route('**/prs/42/refresh*', async (route) => {
      const pr = { ...target.prs![0], baseRefName: 'release/1' };
      if (++checks === 1) pr.url = 'https://github.com/other/widgets/pull/42';
      else target.prs = [pr];
      await route.fulfill({ json: { pr } });
    });
    const check = bar.getByRole('button', { name: 'Check base' });
    await check.click();
    await expect.poll(() => checks).toBe(1);
    await expect(check).toBeEnabled();
    await expect(bar).toContainText('Base unconfirmed');
    await check.click();
    await expect(bar.getByText('Remote base confirmed')).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath('confirmed.png'),
      animations: 'disabled',
    });
    expect(daemon.promptRequests()).toHaveLength(1);
  });
}
