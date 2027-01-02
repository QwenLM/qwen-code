/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import {
  DEFAULT_DAEMON_CAPABILITIES_FEATURES,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  userTextEvent,
  turnCompleteEvent,
} from './utils/mockDaemon';

for (const bound of [false, true]) {
  test(`manual Managed send with ${bound ? 'matching' : 'different'} daemon`, async ({
    page,
  }, info) => {
    const scenario = createWebShellDaemonScenario({
      capabilities: {
        features: [
          ...DEFAULT_DAEMON_CAPABILITIES_FEATURES,
          'session_sub_session_send',
          'session_sub_session_send_managed',
        ],
        managedSubSessionBinding: bound ? 'current' : 'other',
      },
      events: [
        userTextEvent('Prepare release notes.', { id: 1 }),
        turnCompleteEvent('release', { id: 2 }),
      ],
    });
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(info.project.use.baseURL),
    });
    await page.route('**/session/*?theme=*', async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        body: (await response.text()).replace(
          '<head>',
          '<head><meta name="qwen-managed-app" content="true">',
        ),
      });
    });
    await page.route('**/managed/boot', (route) =>
      route.fulfill({
        json: {
          mode: 'managed',
          productScope: 'local:demo',
          agentId: 'qwen-code',
          enableWorkspaceBinding: true,
          managedSubSessionBinding: 'current',
        },
      }),
    );
    await page.route('**/api/agent/web-shell/v1/**', (route) =>
      route.fulfill({ json: { items: [], workspaces: [], sessions: [] } }),
    );
    const sends: unknown[] = [];
    const prompts: string[] = [];
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (request.method() === 'POST' && path.endsWith('/prompt'))
        prompts.push(path);
    });
    await page.route(
      `**/session/${scenario.sessionId}/sub-sessions`,
      (route) => {
        sends.push(route.request().postDataJSON());
        return route.fulfill({
          status: 202,
          json: { sessionId: 'child', managedWorkspaceId: 'docs' },
        });
      },
    );
    await page.goto(
      `/session/${scenario.sessionId}?theme=${bound ? 'dark' : 'light'}`,
    );
    await daemon.sse.waitForConnection(scenario.sessionId);
    await daemon.sendEvent(
      replayCompleteEvent({ sessionId: scenario.sessionId, replayedCount: 2 }),
    );
    const editor = page.locator(
      '[data-web-shell-composer-editor] .cm-content:visible',
    );
    await editor.click();
    const draft = '/send --workspace managed:docs Review the release notes';
    await page.keyboard.insertText(draft);
    await expect(editor).toContainText(draft);
    if (bound) await page.screenshot({ path: info.outputPath('draft.png') });
    await editor.press('Enter');
    if (bound) {
      await expect(editor).not.toContainText('Review the release notes');
      expect(sends).toEqual([
        {
          workspace: 'managed:docs',
          prompt: 'Review the release notes',
          managedSubSessionBinding: 'current',
        },
      ]);
    } else {
      await expect(
        page.getByText('Managed Agents is unavailable on this daemon.').first(),
      ).toBeVisible();
      await expect(editor).toContainText(draft);
    }
    await page.screenshot({
      path: info.outputPath(bound ? 'accepted.png' : 'refused.png'),
    });
    await page.waitForTimeout(500);
    expect(sends).toHaveLength(bound ? 1 : 0);
    expect(prompts).toEqual([]);
  });
}
