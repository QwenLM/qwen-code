/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { openPrDetailsByHover } from './utils/prDetailsHover';
import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

for (const width of [1360, 390]) {
  test(`Event Inbox PR targets the event binding and embedded session at ${width}px @smoke`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    const workspaceCwd = '/tmp/inbox-pr';
    const pr = {
      number: 42,
      url: 'https://github.com/example/project/pull/42',
      state: 'open' as const,
      activity: {
        headSha: 'a'.repeat(40),
        observedAt: new Date().toISOString(),
        checks: 'failing' as const,
        reviewDecision: 'changes_requested' as const,
        failingChecksTotal: 2,
      },
    };
    const scenario = createWebShellDaemonScenario({
      workspaceCwd,
      sessionId: 'outer',
      sessions: [
        { workspaceCwd, sessionId: 'outer', displayName: 'Outer' },
        {
          workspaceCwd,
          sessionId: 'worker',
          displayName: 'Worker',
          hasActivePrompt: false,
          prs: [
            pr,
            {
              number: 43,
              url: 'https://github.com/other/repo/pull/43',
              state: 'open',
            },
          ],
        },
      ],
      capabilities: {
        features: [
          'session_events',
          'session_source_metadata',
          'workspace_session_live_state',
          'session_pr_refresh',
          'session_pr_actions',
          'session_pr_merge',
          'workspace_qualified_rest_core',
          'autofix_pr_watches',
        ],
      },
    });
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    await page.route('**/autofix-pr/fleet', (route) =>
      route.fulfill({ status: 404, json: {} }),
    );
    await page.route('**/autofix-pr/watches', (route) =>
      route.fulfill({
        json: { available: true, root: workspaceCwd, watches: [] },
      }),
    );
    const refreshes: string[] = [];
    await page.route('**/prs/*/refresh', async (route) => {
      refreshes.push(new URL(route.request().url()).pathname);
      await route.fulfill({ json: { pr } });
    });
    await page.goto('/event-inbox');
    await page.locator('[data-event-kind="pr_attention"]').first().click();
    const side = page.getByTestId('event-inbox-side-pane');
    await expect(side).toHaveAttribute('data-session-id', 'worker');
    const trigger = side.locator('[data-web-shell-session-pr-summary]');
    await expect(trigger).toHaveAccessibleName(/42/);
    const fix = side.getByTestId('event-inbox-pr-fix');
    await expect(fix).toBeVisible();
    // Narrow layouts route a tap to the action sheet; desktop hovers open details.
    if (width <= 520) {
      await trigger.click();
    } else {
      await openPrDetailsByHover(page, trigger);
    }
    const refresh = page.locator(
      `[data-web-shell-session-pr-refresh="${pr.url}"]`,
    );
    await expect(refresh).toBeVisible();
    await expect(page.getByTestId('autofix-pr-action')).toHaveAttribute(
      'data-autofix-pr-state',
      'start',
    );
    await expect(
      page.locator(`[data-web-shell-session-pr-actions-trigger="${pr.url}"]`),
    ).toHaveCount(0);
    for (const action of ['merge', 'update-branch', 'dismiss-review']) {
      await expect(
        page.locator(`[data-web-shell-session-pr-${action}="${pr.url}"]`),
      ).toBeVisible();
    }
    expect(refreshes).toEqual([]);
    await refresh.click();
    await expect
      .poll(() => refreshes)
      .toEqual([expect.stringMatching(/\/session\/worker\/prs\/42\/refresh$/)]);
    await expect(refresh).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(side).toBeVisible();
    await fix.click();
    await expect(page.getByRole('alertdialog')).toContainText(pr.url);
    await page.keyboard.press('Escape');
    expect(daemon.promptRequests()).toHaveLength(0);
    await fix.click();
    await page.getByTestId('event-inbox-pr-send').click();
    await expect.poll(() => daemon.promptRequests().length).toBe(1);
    const request = daemon.promptRequests()[0]!;
    expect(request.path).toMatch(/\/session\/worker\/prompt$/);
    expect(JSON.stringify(request.body)).toContain(pr.url);
    expect(JSON.stringify(request.body)).toContain('CI');
    // The daemon has admitted the prompt but has not finished the turn.
    await expect(page.locator('[data-event-kind="pr_attention"]')).toHaveCount(
      0,
    );
  });
}
