/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  permissionRequestEvent,
} from './utils/mockDaemon';
import {
  gotoSession,
  installScenario,
  resolveBaseURL,
} from './visuals/harness';

for (const [width, action] of [
  [375, 'read'],
  [390, 'reset'],
] as const) {
  test(`keeps the MCP approval action readable at ${width}px @smoke`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 800 });
    const toolName = `mcp__workspace__all_projects_${action}`;
    const scenario = createWebShellDaemonScenario({
      events: [
        permissionRequestEvent('mcp-empty', {
          id: 1,
          toolCall: {
            kind: 'other',
            title: '{}',
            rawInput: {},
            _meta: { toolName },
          },
        }),
      ],
    });
    const daemon = await installScenario(
      page,
      scenario,
      resolveBaseURL(testInfo),
    );
    await gotoSession(page, scenario, daemon, width === 375 ? 'light' : 'dark');

    const panel = page.locator('[data-web-shell-permission-panel]');
    const title = panel.getByText(`Needs approval · ${toolName}`, {
      exact: true,
    });
    await expect(title).toBeVisible();
    expect(
      await title.evaluate(
        (el) =>
          el.scrollWidth <= el.clientWidth &&
          el.scrollHeight <= el.clientHeight,
      ),
    ).toBe(true);
    const reject = panel.getByRole('radio', { name: 'Reject' });
    await expect(reject).toBeChecked();
    await expect(reject).toBeInViewport({ ratio: 1 });
    await expect(
      panel.getByRole('radio', { name: 'Yes, allow once' }),
    ).toBeInViewport({ ratio: 1 });
  });
}
