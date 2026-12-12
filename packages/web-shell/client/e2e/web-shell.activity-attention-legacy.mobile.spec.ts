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
  const attentionRoots = () =>
    requests.filter(
      (url) =>
        decodeURIComponent(url.pathname) ===
          `/workspaces/${collapsed}/sessions` &&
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

test('keeps a session outside the Tasks source filter observable @smoke', async ({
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
  const closedRoots = attentionRoots();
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
  expect(attentionRoots()).toHaveLength(closedRoots.length);
});

test('does not add the compatibility root without source filtering @smoke', async ({
  page,
}, testInfo) => {
  const { attentionRoots } = await mountAttention(
    page,
    testInfo,
    ['workspace_session_live_state'],
    false,
  );
  await expect(
    page.getByRole('button', { name: 'View activity', exact: true }),
  ).toBeVisible();
  await expect(page.locator('[data-activity-attention]')).toHaveCount(0);
  expect(attentionRoots()).toHaveLength(0);
});
