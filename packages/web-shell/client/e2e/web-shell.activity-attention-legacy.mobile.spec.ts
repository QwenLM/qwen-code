import { expect, test, type Page, type TestInfo } from '@playwright/test';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const primary = '/tmp/attention-primary';
const collapsed = '/tmp/attention-collapsed';

async function mountAttention(
  page: Page,
  testInfo: TestInfo,
  features: string[],
  waiting = true,
) {
  const sessions: DaemonSessionSummary[] = [
    {
      sessionId: 'current-primary',
      workspaceCwd: primary,
      displayName: 'Current chat',
      sourceType: 'default',
    },
    {
      sessionId: 'collapsed-approval',
      workspaceCwd: collapsed,
      displayName: 'Collapsed approval request',
      sourceType: 'channel',
      isWaitingForPermission: waiting,
      hasActivePrompt: false,
      clientCount: 0,
    },
  ];
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: primary,
    sessionId: 'current-primary',
    sessions,
    capabilities: {
      sessionLiveStatePollIntervalMs: 30_000,
      features: [
        'session_events',
        'session_organization',
        'workspace_qualified_rest_core',
        ...features,
      ],
      workspaces: [
        { id: 'attention-primary', cwd: primary, primary: true, trusted: true },
        {
          id: 'attention-collapsed',
          cwd: collapsed,
          primary: false,
          trusted: true,
        },
      ],
    },
  });
  const requests: URL[] = [];
  page.on('request', (request) => requests.push(new URL(request.url())));
  await page.addInitScript((workspaceId) => {
    localStorage.setItem(
      `qwen.web-shell.sidebar.workspace-expanded:${workspaceId}`,
      'false',
    );
  }, 'attention-collapsed');
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto('/?language=en-US&instanceId=host&instanceType=dsw');
  await page.getByRole('button', { name: 'Toggle menu', exact: true }).click();
  await expect(
    page.getByRole('dialog', { name: 'Workspace sidebar', exact: true }),
  ).toBeVisible();
  const attentionRoots = (cwd = collapsed) =>
    requests.filter(
      (url) =>
        decodeURIComponent(url.pathname) === `/workspaces/${cwd}/sessions` &&
        url.searchParams.get('size') === '100',
    );
  return { requests, attentionRoots };
}

test('shows waiting attention in a collapsed workspace without live state @smoke', async ({
  page,
}, testInfo) => {
  const { attentionRoots } = await mountAttention(page, testInfo, []);
  await expect(page.locator('[data-activity-attention]')).toBeVisible();
  await expect(page.getByText('Collapsed approval request')).toHaveCount(0);
  expect(attentionRoots()).toHaveLength(1);
  expect(attentionRoots()[0]!.searchParams.has('sourceType')).toBe(false);
});

test('keeps a session outside the Tasks source filter observable without fanning out to idle workspaces @smoke', async ({
  page,
}, testInfo) => {
  const { requests, attentionRoots } = await mountAttention(page, testInfo, [
    'session_source_metadata',
    'workspace_session_live_state',
  ]);
  await expect(page.locator('[data-activity-attention]')).toBeVisible();
  expect(
    requests.some(
      (url) =>
        decodeURIComponent(url.pathname) ===
          `/workspaces/${collapsed}/sessions` &&
        url.searchParams.get('sourceType') === 'default',
    ),
  ).toBe(true);
  // Idle primary workspace must not receive an unfiltered size=100 root.
  expect(attentionRoots(primary)).toHaveLength(0);
  const closedRoots = attentionRoots(collapsed);
  expect(closedRoots.length).toBeGreaterThanOrEqual(1);
  expect(closedRoots.every((url) => !url.searchParams.has('sourceType'))).toBe(
    true,
  );
  await page
    .getByRole('button', { name: 'View activity', exact: true })
    .click();
  await expect(
    page.getByText('Collapsed approval request', { exact: true }),
  ).toBeVisible();
  expect(attentionRoots(collapsed)).toHaveLength(closedRoots.length);
});

test('sends zero closed-Activity compatibility roots on modern daemons with source filtering when no unloaded session needs attention @smoke', async ({
  page,
}, testInfo) => {
  const { attentionRoots } = await mountAttention(
    page,
    testInfo,
    ['session_source_metadata', 'workspace_session_live_state'],
    false,
  );
  await expect(
    page.getByRole('button', { name: 'View activity', exact: true }),
  ).toBeVisible();
  await expect(
    page
      .locator(`[data-sidebar-workspace="${primary}"]`)
      .getByText('Current chat', { exact: true }),
  ).toBeVisible();
  await expect(page.locator('[data-activity-attention]')).toHaveCount(0);
  expect(attentionRoots(primary)).toHaveLength(0);
  expect(attentionRoots(collapsed)).toHaveLength(0);
});
