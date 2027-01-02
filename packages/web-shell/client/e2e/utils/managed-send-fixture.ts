/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import type { Page, TestInfo } from './test';
import {
  DEFAULT_DAEMON_CAPABILITIES_FEATURES,
  createWebShellDaemonScenario,
  installMockDaemon,
  userTextEvent,
  turnCompleteEvent,
} from './mockDaemon';

export async function installManagedSend(
  page: Page,
  info: TestInfo,
  mode: 'current' | 'other' | 'legacy',
  options: { workspaces?: DaemonWorkspaceCapability[] } = {},
) {
  const scenario = createWebShellDaemonScenario({
    capabilities: {
      features: [
        ...DEFAULT_DAEMON_CAPABILITIES_FEATURES,
        'session_sub_session_send',
        ...(mode === 'legacy' ? [] : ['session_sub_session_send_managed']),
      ],
      ...(mode === 'legacy' ? {} : { managedSubSessionBinding: mode }),
      ...(options.workspaces ? { workspaces: options.workspaces } : {}),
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
  return { scenario, daemon };
}
