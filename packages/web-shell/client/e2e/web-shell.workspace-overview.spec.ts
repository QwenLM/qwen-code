/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Page, type TestInfo } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

const PRIMARY_CWD = '/tmp/qwen-web-shell-e2e';
const SECONDARY_CWD = '/tmp/qwen-api-service';

function createScenario(): WebShellDaemonScenario {
  return createWebShellDaemonScenario({
    workspaceCwd: PRIMARY_CWD,
    displayName: 'Run auth migration',
    capabilities: {
      features: [
        'session_events',
        'permission_vote',
        'session_permission_vote',
        'session_scope_override',
        'session_source_metadata',
        'workspace_settings',
        'workspace_voice',
        'workspace_runtime_removal',
      ],
      workspaces: [
        { id: 'ws-primary', cwd: PRIMARY_CWD, primary: true, trusted: true },
        {
          id: 'ws-api',
          cwd: SECONDARY_CWD,
          primary: false,
          trusted: true,
          removable: true,
        },
      ],
    },
    gitStatus: { v: 2, workspaceCwd: PRIMARY_CWD, branch: 'main' },
    // The secondary workspace answers with its own counts so a row showing
    // another workspace's facets would be caught.
    workspaceOverviews: {
      [SECONDARY_CWD]: {
        skills: {
          skills: [
            {
              kind: 'skill',
              status: 'ok',
              name: 'a',
              description: '',
              level: 'project',
              modelInvocable: true,
            },
            {
              kind: 'skill',
              status: 'ok',
              name: 'b',
              description: '',
              level: 'project',
              modelInvocable: true,
            },
            {
              kind: 'skill',
              status: 'ok',
              name: 'c',
              description: '',
              level: 'project',
              modelInvocable: true,
            },
          ],
        },
        memory: { fileCount: 2, ruleCount: 7 },
        mcp: { servers: [] },
      },
    },
    mcp: {
      servers: [
        {
          kind: 'mcp_server',
          name: 'github',
          configOrigin: 'workspace_settings',
          status: 'ok',
          transport: 'stdio',
          disabled: false,
          mcpStatus: 'connected',
        },
        {
          kind: 'mcp_server',
          name: 'jira',
          status: 'error',
          error: 'spawn failed',
          transport: 'stdio',
          disabled: false,
          mcpStatus: 'disconnected',
        },
        {
          kind: 'mcp_server',
          name: 'legacy',
          status: 'ok',
          transport: 'stdio',
          disabled: true,
          disabledReason: 'config',
        },
      ],
    },
    skills: {
      skills: [
        {
          kind: 'skill',
          status: 'ok',
          name: 'review',
          description: 'Review a PR',
          level: 'project',
          modelInvocable: true,
        },
        {
          kind: 'skill',
          status: 'ok',
          name: 'deploy',
          description: 'Deploy',
          level: 'user',
          modelInvocable: true,
          disabledReason: 'default',
        },
      ],
    },
  });
}

async function installScenario(
  page: Page,
  scenario: WebShellDaemonScenario,
  testInfo: TestInfo,
): Promise<MockDaemonController> {
  return installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
}

async function gotoSession(
  page: Page,
  scenario: WebShellDaemonScenario,
  daemon: MockDaemonController,
): Promise<void> {
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
}

/**
 * Facet names requested for one workspace, in request order. `hooks` stays
 * out: the project-hooks approval card probes it once per mount, which is not
 * sidebar overview traffic and would break the exact facet counts below.
 */
function overviewRequests(
  daemon: MockDaemonController,
  workspaceCwd: string,
): string[] {
  const prefix = `/workspaces/${encodeURIComponent(workspaceCwd)}/`;
  return daemon.requests
    .filter(
      (request) =>
        request.method === 'GET' &&
        request.path.startsWith(prefix) &&
        /\/(mcp|skills|extensions|channels|memory)$/.test(request.path),
    )
    .map((request) => request.path.slice(prefix.length));
}

test('shows workspace details on hover and no counts in the header', async ({
  page,
}, testInfo) => {
  const scenario = createScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);

  const sidebar = page.getByRole('complementary');
  const primaryHeader = sidebar.getByRole('button', {
    name: /^qwen-web-shell-e2e/,
  });
  await expect(primaryHeader).toHaveAttribute('aria-expanded', 'true');

  // The header itself carries no counts; they moved into the popover.
  await expect(primaryHeader.getByLabel('2 sessions')).toHaveCount(0);

  // Hovering the workspace header opens the details popover: full path,
  // branch, session counts, and every known facet, zeros included.
  await primaryHeader.hover();
  const primaryDetails = page.getByRole('dialog', {
    name: 'qwen-web-shell-e2e',
  });
  await expect(primaryDetails).toBeVisible();
  // The primary workspace lists two sessions; nothing is running.
  const primarySessions = primaryDetails.locator(
    '[data-web-shell-workspace-sessions]',
  );
  await expect(primarySessions).toHaveText('Sessions2');
  await expect(primarySessions).toHaveAttribute('title', '2 sessions');
  await expect(
    primaryDetails.locator('[data-web-shell-workspace-path]'),
  ).toHaveText(PRIMARY_CWD);
  const primaryMcp = primaryDetails.locator(
    '[data-web-shell-workspace-overview="mcp"]',
  );
  await expect(primaryMcp).toHaveText('MCP1/2');
  await expect(primaryMcp).toHaveAttribute(
    'title',
    'MCP: 1 of 3 connected, 1 failed, 1 disabled',
  );
  await expect(
    primaryDetails.locator('[data-web-shell-workspace-overview="skills"]'),
  ).toHaveText('Skills1');
  // The popover takes no persistent space, so known zeros show too.
  await expect(
    primaryDetails.locator('[data-web-shell-workspace-overview="extensions"]'),
  ).toHaveText('Extensions0');
  await expect(
    primaryDetails.locator('[data-web-shell-workspace-overview="channels"]'),
  ).toHaveText('Channels0');
  await expect(
    primaryDetails.locator('[data-web-shell-workspace-overview="context"]'),
  ).toHaveText('Context0');
  await page.mouse.move(0, 0);
  await expect(primaryDetails).toBeHidden();

  // The secondary row shows its own facets, not the primary's.
  const secondaryHeader = sidebar.getByRole('button', {
    name: /^qwen-api-service/,
  });
  await secondaryHeader.hover();
  const secondaryDetails = page.getByRole('dialog', {
    name: 'qwen-api-service',
  });
  await expect(secondaryDetails).toBeVisible();
  await expect(
    secondaryDetails.locator('[data-web-shell-workspace-overview="skills"]'),
  ).toHaveText('Skills3');
  await expect(
    secondaryDetails.locator('[data-web-shell-workspace-overview="context"]'),
  ).toHaveText('Context2');
  await expect(
    secondaryDetails.locator('[data-web-shell-workspace-overview="mcp"]'),
  ).toHaveText('MCP0');
  await page.mouse.move(0, 0);
  await expect(secondaryDetails).toBeHidden();

  // Each opened details popover requests exactly the default facet set
  // (hooks stay opt-in). The section owns the fetch and it is gated on open
  // state, so one open is one round and raw request counts are exact.
  const facets = (cwd: string) =>
    [...new Set(overviewRequests(daemon, cwd))].sort();
  await expect
    .poll(() => facets(PRIMARY_CWD))
    .toEqual(['channels', 'extensions', 'mcp', 'memory', 'skills']);
  await expect
    .poll(() => facets(SECONDARY_CWD))
    .toEqual(['channels', 'extensions', 'mcp', 'memory', 'skills']);
  // Once settled, nothing bursts within the settle window; the 30 s poll
  // itself is pinned by the clock-driven spec below.
  const settled = overviewRequests(daemon, PRIMARY_CWD).length;
  await page.waitForTimeout(1_500);
  expect(overviewRequests(daemon, PRIMARY_CWD)).toHaveLength(settled);

  // Expanding a row alone does not read facets; reopening its details does.
  const beforeCollapse = overviewRequests(daemon, SECONDARY_CWD).length;
  await secondaryHeader.click();
  await expect(secondaryHeader).toHaveAttribute('aria-expanded', 'false');
  await secondaryHeader.click();
  await expect(secondaryHeader).toHaveAttribute('aria-expanded', 'true');
  await expect(secondaryDetails).toBeHidden();
  await page.waitForTimeout(500);
  expect(overviewRequests(daemon, SECONDARY_CWD)).toHaveLength(beforeCollapse);
  await page.mouse.move(0, 0);
  await secondaryHeader.hover();
  await expect(secondaryDetails).toBeVisible();
  await expect
    .poll(() => overviewRequests(daemon, SECONDARY_CWD).length)
    .toBe(beforeCollapse + 5);
  expect(overviewRequests(daemon, PRIMARY_CWD)).toHaveLength(settled);
});

test('opens workspace menus with management entries for trusted workspaces', async ({
  page,
}, testInfo) => {
  const scenario = createScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  const runtime = `**/workspaces/${encodeURIComponent(PRIMARY_CWD)}/runtime`;
  await page.route(`${runtime}/{ensure,status}`, (route) =>
    route.fulfill({
      json: {
        v: 1,
        workspaceCwd: PRIMARY_CWD,
        state: 'active',
        runtimeLive: true,
        runtimeEpoch: 1,
        capabilities: {
          mcp: { state: 'ready', revision: 1, runtimeEpoch: 1 },
        },
      },
    }),
  );
  await page.route(`${runtime}/mcp`, (route) =>
    route.fulfill({
      json: { ...scenario.mcp, source: 'live', runtimeEpoch: 1 },
    }),
  );
  await gotoSession(page, scenario, daemon);

  const sidebar = page.getByRole('complementary');

  // A trusted secondary workspace exposes the management entries supported by
  // its capabilities and can still be removed.
  const secondaryRow = sidebar
    .getByRole('button', { name: /^qwen-api-service/ })
    .locator('..');
  await secondaryRow.hover();
  await secondaryRow.getByRole('button', { name: 'Workspace actions' }).click();
  const secondaryMenu = page.getByRole('menu');
  await expect(secondaryMenu.getByRole('menuitem')).toHaveText([
    'New session',
    'New worktree session',
    'Copy path',
    'Move up',
    'MCP0',
    'Extensions0',
    'Settings',
    'Reload runtime',
    'Remove workspace',
  ]);
  // "New worktree session" opens a draft in that workspace with the composer's
  // git mode armed for a worktree.
  await secondaryMenu
    .getByRole('menuitem', { name: 'New worktree session' })
    .click();
  await expect(secondaryMenu).toBeHidden();
  await expect(page.getByRole('button', { name: 'Worktree' })).toBeVisible();

  const primaryRow = sidebar
    .getByRole('button', { name: /^qwen-web-shell-e2e/ })
    .locator('..');
  await primaryRow.hover();
  await primaryRow.getByRole('button', { name: 'Workspace actions' }).click();
  const menu = page.getByRole('menu');
  // The primary row keeps Remove visible but disabled, with the reason rendered
  // inside the same menuitem (Radix keeps role=menuitem on a disabled item).
  await expect(menu.getByRole('menuitem')).toHaveText([
    'New session',
    'New worktree session',
    'Copy path',
    'Move down',
    'MCP1/2',
    'Skills1',
    'Extensions0',
    'Channels0',
    'Settings',
    'Reload runtime',
    'Remove workspacePrimary workspace cannot be removed',
  ]);
  const primaryRemove = menu.getByRole('menuitem', {
    name: /Remove workspace/,
  });
  await expect(primaryRemove).toHaveAttribute('aria-disabled', 'true');
  await expect(primaryRemove).toContainText(
    'Primary workspace cannot be removed',
  );
  await menu.getByRole('menuitem', { name: /^MCP/ }).click();
  const panel = page.getByRole('tabpanel', { name: 'MCP' });
  await expect(
    panel.getByRole('heading', { name: 'MCP Servers' }),
  ).toBeVisible();
  await expect(panel.getByText('github', { exact: true })).toBeVisible();
});

test('reads workspace metadata only while details or its menu are open @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await page.clock.install({ time: new Date('2026-01-01T00:00:00.000Z') });
  await page.clock.pauseAt(new Date('2026-01-01T01:00:00.000Z'));
  const gitReads = { cached: 0, blocking: 0 };
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (
      request.method() !== 'GET' ||
      url.pathname !== `/workspaces/${encodeURIComponent(PRIMARY_CWD)}/git`
    )
      return;
    if (url.searchParams.get('wait') === '1') gitReads.blocking++;
    else gitReads.cached++;
  });
  await gotoSession(page, scenario, daemon);
  const header = page.getByRole('complementary').getByRole('button', {
    name: /^qwen-web-shell-e2e/,
  });
  const details = page.getByRole('dialog', { name: 'qwen-web-shell-e2e' });
  await expect(header).toHaveAttribute('aria-expanded', 'true');
  await page.clock.runFor(60_000);
  await page.waitForTimeout(200);
  expect(overviewRequests(daemon, PRIMARY_CWD)).toHaveLength(0);
  expect(gitReads).toEqual({ cached: 0, blocking: 0 });

  await header.hover();
  await page.clock.runFor(300);
  await expect(details).toBeVisible();
  await expect.poll(() => overviewRequests(daemon, PRIMARY_CWD).length).toBe(5);
  await expect.poll(() => gitReads).toEqual({ cached: 1, blocking: 1 });
  expect([...new Set(overviewRequests(daemon, PRIMARY_CWD))].sort()).toEqual([
    'channels',
    'extensions',
    'mcp',
    'memory',
    'skills',
  ]);
  await page.clock.runFor(29_000);
  await page.waitForTimeout(200);
  expect(overviewRequests(daemon, PRIMARY_CWD)).toHaveLength(5);
  await page.clock.runFor(2_000);
  await expect
    .poll(() => overviewRequests(daemon, PRIMARY_CWD).length)
    .toBe(10);

  await page.mouse.move(0, 0);
  await page.clock.runFor(150);
  await expect(details).toBeHidden();
  await page.clock.runFor(60_000);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForTimeout(200);
  expect(overviewRequests(daemon, PRIMARY_CWD)).toHaveLength(10);
  expect(gitReads).toEqual({ cached: 1, blocking: 1 });

  await header.hover();
  await header
    .locator('..')
    .getByRole('button', { name: 'Workspace actions' })
    .click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  await expect
    .poll(() => overviewRequests(daemon, PRIMARY_CWD).length)
    .toBe(15);
  await expect.poll(() => gitReads).toEqual({ cached: 2, blocking: 2 });
  await page.clock.runFor(60_000);
  await expect
    .poll(() => overviewRequests(daemon, PRIMARY_CWD).length)
    .toBe(25);
  await expect.poll(() => gitReads).toEqual({ cached: 2, blocking: 3 });

  await page.keyboard.press('Escape');
  await page.locator('[data-web-shell-composer-editor] .cm-content').click();
  await page.clock.runFor(150);
  await expect(menu).toBeHidden();
  await expect(details).toBeHidden();
  await page.clock.runFor(60_000);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForTimeout(200);
  expect(overviewRequests(daemon, PRIMARY_CWD)).toHaveLength(25);
  expect(gitReads).toEqual({ cached: 2, blocking: 3 });
});

test('opens the workspace folder and terminal locally when the daemon is loopback', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: PRIMARY_CWD,
    displayName: 'Run auth migration',
    capabilities: {
      features: [
        'session_events',
        'permission_vote',
        'session_permission_vote',
        'session_scope_override',
        'session_source_metadata',
        'workspace_settings',
        'workspace_voice',
        'workspace_local_open',
        'workspace_local_terminal',
      ],
      workspaces: [
        { id: 'ws-primary', cwd: PRIMARY_CWD, primary: true, trusted: true },
      ],
    },
    gitStatus: { v: 2, workspaceCwd: PRIMARY_CWD, branch: 'main' },
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: scenario.events.length,
    }),
  );

  const sidebar = page.getByRole('complementary');
  const header = sidebar.getByRole('button', { name: /^qwen-web-shell-e2e/ });
  await expect(header).toBeVisible();

  // The hover popover's path row carries the open-locally buttons.
  await header.hover();
  const details = page.getByRole('dialog', { name: 'qwen-web-shell-e2e' });
  await expect(details).toBeVisible();
  const openRequests = () =>
    daemon.requests.filter(
      (request) =>
        request.method === 'POST' &&
        /\/workspaces\/.+\/open\/?$/.test(request.path),
    );
  const openButton = details.locator('[data-web-shell-open-workspace-folder]');
  await expect(openButton).toBeVisible();
  await openButton.click();
  await expect.poll(() => openRequests()).toHaveLength(1);

  const terminalButton = details.locator(
    '[data-web-shell-open-workspace-terminal]',
  );
  await expect(terminalButton).toBeVisible();
  await terminalButton.click();
  await expect.poll(() => openRequests()).toHaveLength(2);
  expect(openRequests()[1]?.body).toEqual({ target: 'terminal' });

  // The workspace menu offers the same actions. The button clicks focused
  // the popover content, which now holds the popover open (keyboard parity),
  // so dismiss it explicitly.
  await page.keyboard.press('Escape');
  await expect(details).toBeHidden();
  await header.hover();
  await header
    .locator('..')
    .getByRole('button', { name: 'Workspace actions' })
    .click();
  const menu = page.getByRole('menu');
  await expect(
    menu.getByRole('menuitem', { name: 'Open folder' }),
  ).toBeVisible();
  await expect(
    menu.getByRole('menuitem', { name: 'Open terminal' }),
  ).toBeVisible();
});
