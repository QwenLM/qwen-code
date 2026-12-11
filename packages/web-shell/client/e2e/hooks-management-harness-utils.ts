/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, type Page } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

export const HOOKS_MGMT_CWD = '/tmp/qwen-hooks-mgmt-e2e';

// Mirrors the daemon's enriched GET /workspaces/:cwd/hooks response: one
// healthy project hook, one statically broken project hook, one user http
// hook, one key-disabled project hook with a legacy-timeout warning, and one
// broken ephemeral session hook (no disable switch: the persistent list
// cannot address session entries).
export const hooksManagementStatus = {
  v: 1,
  workspaceCwd: HOOKS_MGMT_CWD,
  initialized: true,
  disabled: false,
  allHooksDisabled: false,
  disabledHookKeys: ['v1:Stop:*:off1'],
  brokenCount: 2,
  hooks: [
    {
      kind: 'hook',
      eventName: 'PreToolUse',
      matcher: 'Bash',
      source: 'project',
      enabled: true,
      hookKey: 'v1:PreToolUse:Bash:proj1',
      health: { status: 'ok' },
      config: {
        type: 'command',
        command: 'bash scripts/lint.sh',
        name: 'lint-before-tool',
      },
    },
    {
      kind: 'hook',
      eventName: 'PreToolUse',
      matcher: 'Bash',
      source: 'project',
      enabled: true,
      hookKey: 'v1:PreToolUse:Bash:broken1',
      health: {
        status: 'broken',
        code: 'missing_script',
        message: 'script not found: scripts/old-check.sh',
      },
      config: {
        type: 'command',
        command: 'bash scripts/old-check.sh',
        name: 'old-check',
      },
    },
    {
      kind: 'hook',
      eventName: 'PostToolUse',
      source: 'user',
      enabled: true,
      hookKey: 'v1:PostToolUse:*:user1',
      health: { status: 'ok' },
      config: {
        type: 'http',
        url: 'https://hooks.example.dev/notify',
        name: 'notify',
      },
    },
    {
      kind: 'hook',
      eventName: 'Stop',
      source: 'project',
      enabled: false,
      disabledReason: 'disabled_by_key',
      hookKey: 'v1:Stop:*:off1',
      health: {
        status: 'warning',
        code: 'legacy_ms_timeout',
        message: 'timeout 30000 is read as legacy milliseconds',
      },
      config: {
        type: 'command',
        command: 'echo done',
        timeout: 30000,
        name: 'legacy-timeout',
      },
    },
    {
      kind: 'hook',
      eventName: 'PreToolUse',
      matcher: 'Bash',
      source: 'session',
      enabled: true,
      hookKey: 'v1:PreToolUse:Bash:session1',
      health: {
        status: 'broken',
        code: 'missing_script',
        message: 'script not found: scripts/session-gone.sh',
      },
      config: {
        type: 'command',
        command: 'bash scripts/session-gone.sh',
        name: 'session-ephemeral',
      },
    },
  ],
  events: {},
};

export async function openHooksManagementHarness(
  page: Page,
  baseURL: string,
  opts: { management?: boolean; lang?: string } = {},
): Promise<void> {
  const scenario = createWebShellDaemonScenario({
    capabilities: {
      workspaces: [
        {
          id: 'project',
          cwd: HOOKS_MGMT_CWD,
          primary: true,
          trusted: true,
        },
      ],
    },
  });
  scenario.workspaceOverviews[HOOKS_MGMT_CWD] = {
    hooks: hooksManagementStatus as never,
  };
  await installMockDaemon(page, scenario, { baseURL });
  const langQuery = opts.lang ? `?lang=${opts.lang}` : '';
  await page.goto(`/e2e/hooks-management-harness.html${langQuery}`);
  const dialog = page.locator('[role="dialog"]');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('PreToolUse');
  if (opts.management !== false) {
    if (opts.lang) {
      await expect(dialog.locator('[role="switch"]').first()).toBeVisible();
    } else {
      await expect(dialog).toContainText('Disable all hooks');
    }
  }
}
