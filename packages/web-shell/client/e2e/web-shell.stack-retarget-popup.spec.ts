/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  DEFAULT_DAEMON_CAPABILITIES_FEATURES,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

for (const width of [1280, 375]) {
  test(`retarget from Session Overview at ${width}px`, async ({
    page,
  }, testInfo) => {
    const narrow = width === 375;
    const evidence = (step: string) =>
      testInfo.outputPath(`${step}-${width}.png`);
    await page.setViewportSize({ width, height: 800 });
    await page.emulateMedia({ colorScheme: narrow ? 'dark' : 'light' });
    const scenario = createWebShellDaemonScenario({
      capabilities: {
        features: [
          ...DEFAULT_DAEMON_CAPABILITIES_FEATURES,
          'session_sub_session_send',
        ],
      },
    });
    const caller = scenario.sessions[0]!;
    const targetSessionId = 'dependent-pr';
    const branch = 'stack/sidebar-narrow-elm/05-title';
    caller.displayName = 'Merged parent';
    caller.prs = [
      {
        number: 41,
        url: 'https://github.com/acme/widgets/pull/41',
        state: 'merged',
        source: 'create',
        headRefName: branch,
        baseRefName: 'release/1',
      },
    ];
    scenario.sessions.push({
      sessionId: targetSessionId,
      workspaceCwd: caller.workspaceCwd,
      displayName: 'Dependent PR',
      clientCount: 0,
      hasActivePrompt: false,
      prs: [
        {
          number: 42,
          url: 'https://github.com/acme/widgets/pull/42',
          state: 'open',
          source: 'create',
          headRefName: 'feat/b',
          baseRefName: branch,
        },
      ],
    });
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    await page.goto(`/session/${caller.sessionId}?language=en-US`);
    await daemon.sse.waitForConnection(caller.sessionId);
    await daemon.sendEvent(
      replayCompleteEvent({
        sessionId: caller.sessionId,
        replayedCount: scenario.events.length,
      }),
    );
    if (narrow) {
      await page
        .getByRole('button', { name: 'Toggle menu', exact: true })
        .click();
      await page.locator('[data-web-shell-navigation-trigger]').click();
    } else {
      await page.getByRole('button', { name: 'More', exact: true }).click();
    }
    await page
      .locator('[data-web-shell-sidebar-more]')
      .getByRole('button', { name: 'Session Overview', exact: true })
      .click();
    const panel = page.locator('[data-web-shell-session-panel]');
    const badge = panel.locator('[data-web-shell-overview-stack^="1/"]');
    await expect(badge).toHaveAttribute('data-web-shell-overview-stack', '1/2');
    const overviewUrl = page.url();
    const sends: Array<{ path: string; body: Record<string, unknown> }> = [];
    await page.route(
      (url) => /\/session\/[^/]+\/sub-sessions$/.test(url.pathname),
      async (route) => {
        const request = route.request();
        if (request.method() !== 'POST') return route.fallback();
        sends.push({
          path: new URL(request.url()).pathname,
          body: request.postDataJSON() as Record<string, unknown>,
        });
        scenario.sessions.push({
          sessionId: 'next-pr',
          workspaceCwd: caller.workspaceCwd,
          displayName: 'Next PR',
          clientCount: 0,
          hasActivePrompt: false,
          prs: [
            {
              number: 43,
              url: 'https://github.com/acme/widgets/pull/43',
              state: 'open',
              source: 'create',
              headRefName: 'feat/c',
              baseRefName: 'feat/b',
            },
          ],
        });
        await route.fulfill({
          status: 202,
          json: { sessionId: targetSessionId, taskId: 'task-e2e' },
        });
      },
    );
    await badge.click();
    const details = page.locator('[data-web-shell-overview-stack-details]');
    await expect(details).toContainText('#42');
    await details.getByTestId('overview-retarget-trigger').focus();
    await page.keyboard.press('Escape');
    await expect(details).toBeHidden();
    await expect(badge).toBeFocused();
    await badge.press('Enter');
    await expect(details).toContainText('#42');
    const trigger = details.getByTestId('overview-retarget-trigger');
    const confirm = details.getByTestId('overview-retarget-confirm');
    const cancel = details.getByTestId('overview-retarget-cancel');
    await expect(trigger).toBeInViewport();
    await page.screenshot({
      path: evidence('after'),
      animations: 'disabled',
    });
    await trigger.press('Enter');
    await expect(cancel).toBeFocused();
    await expect(confirm).toBeInViewport();
    await expect(cancel).toBeInViewport();
    await expect(details).toContainText('release/1');
    await page.screenshot({
      path: evidence('confirm'),
      animations: 'disabled',
    });
    scenario.sessions[1]!.displayName = 'Unrelated session updated';
    await expect(panel).toContainText('Unrelated session updated');
    await expect(cancel).toBeFocused();
    await cancel.click();
    await expect(confirm).toBeHidden();
    await expect(trigger).toBeFocused();
    expect(sends).toHaveLength(0);
    await trigger.click();
    const catalogRefresh = page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        /\/sessions\/?$/.test(new URL(response.url()).pathname),
      { timeout: 15000 },
    );
    await confirm.click();
    await catalogRefresh;
    await expect(badge).toHaveAttribute('data-web-shell-overview-stack', '1/3');
    await expect(details).toContainText('#43');
    await expect(details).toContainText('Sync request sent');
    await expect.poll(() => sends.length).toBe(1);
    expect(sends[0]).toMatchObject({
      path: `/session/${caller.sessionId}/sub-sessions`,
      body: { targetSessionId, prompt: expect.stringContaining('PR #42') },
    });
    expect(sends[0]?.body['prompt']).toContain('release/1');
    await page.keyboard.press('Escape');
    await expect(details).toBeHidden();
    await expect(badge).toBeFocused();
    await expect(panel).toBeVisible();
    await badge.press('Enter');
    await expect(details).toContainText('Sync request sent');
    await expect(details.getByTestId('overview-retarget-trigger')).toHaveCount(
      0,
    );
    await expect(page).toHaveURL(overviewUrl);
    if (!narrow) {
      await page.keyboard.press('Escape');
      await expect(details).toBeHidden();
      await expect(badge).toBeFocused();
      await panel
        .getByRole('row')
        .filter({ hasText: 'Dependent PR' })
        .locator('[data-web-shell-session-status]')
        .click();
      const sidePane = page.locator('[data-web-shell-overview-side-pane]');
      await expect(sidePane).toBeVisible();
      await expect(sidePane).toHaveAttribute(
        'data-web-shell-overview-side-session-id',
        targetSessionId,
      );
      await sidePane.locator('[data-web-shell-overview-side-close]').click();
      await expect(sidePane).toHaveCount(0);
      await expect(badge).toBeVisible();
      await badge.click();
      await expect(details).toContainText('Sync request sent');
      await expect(
        details.getByTestId('overview-retarget-trigger'),
      ).toHaveCount(0);
    }
    expect(sends).toHaveLength(1);
    expect(daemon.promptRequests()).toHaveLength(0);
  });
}
