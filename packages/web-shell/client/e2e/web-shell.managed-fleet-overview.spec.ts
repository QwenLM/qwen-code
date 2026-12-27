/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Page, type TestInfo } from './utils/test';
import type {
  JavaAgentEvent,
  JavaAgentSession,
  JavaAgentTranscript,
} from '../components/managed/java-managed-agent-client';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const WORKSPACE_CWD = '/tmp/managed-fleet-e2e/qwen-code';
const MANAGED_WORKSPACE_ID = 'ws-managed-qwen-code';
const APPROVAL_SESSION_ID = 'ms-fleet-approval';
const WORKER_SESSION_ID = 'ms-fleet-worker';
const QUESTION_SESSION_ID = 'ms-fleet-question';

async function installFusionFleetScenario(page: Page, testInfo: TestInfo) {
  const baseURL = String(testInfo.project.use.baseURL);
  let githubPrRequests = 0;
  const actionBatchRequests: Array<Array<Record<string, unknown>>> = [];

  const scenario = createWebShellDaemonScenario({
    workspaceCwd: WORKSPACE_CWD,
    sessionId: 'local-idle-1',
    displayName: 'Local PR monitor',
    gitStatus: {
      v: 2,
      workspaceCwd: WORKSPACE_CWD,
      branch: 'feat/managed-fleet-parity',
      staged: 1,
      unstaged: 1,
      ahead: 2,
      behind: 0,
    },
    sessions: [
      {
        sessionId: 'local-approval-1',
        displayName: 'Local hotfix approval',
        workspaceCwd: WORKSPACE_CWD,
        isWaitingForPermission: true,
        hasActivePrompt: true,
        clientCount: 1,
        updatedAt: '2026-12-15T09:58:00.000Z',
        branch: { name: 'fix/local-hotfix', baseBranch: 'main' },
      },
      {
        sessionId: 'local-idle-1',
        displayName: 'Local PR monitor',
        workspaceCwd: WORKSPACE_CWD,
        hasActivePrompt: false,
        clientCount: 1,
        updatedAt: '2026-12-15T09:50:00.000Z',
        branch: { name: 'feat/managed-fleet-parity', baseBranch: 'main' },
        prs: [
          {
            number: 20688,
            url: 'https://github.com/QwenLM/qwen-code/pull/20688',
            state: 'open',
            activity: {
              observedAt: '2026-12-15T09:50:00.000Z',
              checks: 'failing',
              failingChecksTotal: 1,
            },
          },
        ],
      },
    ],
    capabilities: {
      workspaceCwd: WORKSPACE_CWD,
      features: [
        'session_events',
        'session_source_metadata',
        'workspace_session_live_state',
        'session_archive',
        'workspace_session_metadata',
      ],
      workspaces: [
        {
          id: 'ws-local-1',
          cwd: WORKSPACE_CWD,
          displayName: 'qwen-code',
          primary: true,
          trusted: true,
        },
      ],
    },
  });

  await installMockDaemon(page, scenario, { baseURL });

  // Track GitHub PR list requests and let them fall through to the mock daemon.
  await page.route(`${baseURL}/**`, async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (
      request.method() === 'GET' &&
      (/^\/workspaces\/.+\/github\/prs\/?$/.test(pathname) ||
        /^\/workspace\/github\/prs\/?$/.test(pathname))
    ) {
      githubPrRequests += 1;
    }
    await route.fallback();
  });

  const now = Date.now();
  const managedSessions: JavaAgentSession[] = [
    {
      sessionId: APPROVAL_SESSION_ID,
      title: 'Managed CI release gate',
      agentId: 'qwen-code',
      status: 'active',
      createdAt: now - 120_000,
      updatedAt: now - 10_000,
      workspace: {
        workspaceId: MANAGED_WORKSPACE_ID,
        cwdRelative: '.',
        contextRevision: 1,
        state: 'ready',
      },
      worktree: {
        id: 'wt-approval-1',
        sessionId: APPROVAL_SESSION_ID,
        workspaceId: MANAGED_WORKSPACE_ID,
        branch: 'feat/managed-worktree-gate',
        baseCommit: '3fe1f393ad93',
        cwdRelative: '.',
        operationId: 'op-wt-1',
        state: 'ready',
        revision: 1,
      },
      activeTurn: {
        turnId: 'turn-approval-1',
        sessionId: APPROVAL_SESSION_ID,
        status: 'running',
        submittedAt: now - 30_000,
      },
      environment: { state: 'ready' },
      lastSequence: 2,
      capabilities: {
        tasks: true,
        artifacts: false,
        actions: true,
        actionQueryBatch: true,
        childAgents: true,
        diagnostics: true,
        workspaceTurns: true,
      },
    },
    {
      sessionId: WORKER_SESSION_ID,
      title: 'Managed fleet worker',
      agentId: 'qwen-code',
      status: 'active',
      createdAt: now - 180_000,
      updatedAt: now - 5_000,
      workspace: {
        workspaceId: MANAGED_WORKSPACE_ID,
        cwdRelative: '.',
        contextRevision: 1,
        state: 'ready',
      },
      activeTurn: {
        turnId: 'turn-worker-1',
        sessionId: WORKER_SESSION_ID,
        status: 'running',
        submittedAt: now - 25_000,
      },
      environment: { state: 'ready' },
      lastSequence: 1,
      capabilities: {
        tasks: true,
        artifacts: false,
        actions: true,
        actionQueryBatch: true,
        childAgents: true,
        diagnostics: true,
        workspaceTurns: true,
      },
    },
    {
      sessionId: QUESTION_SESSION_ID,
      title: 'Managed rollout planner',
      agentId: 'qwen-code',
      status: 'active',
      createdAt: now - 240_000,
      updatedAt: now - 40_000,
      workspace: {
        workspaceId: MANAGED_WORKSPACE_ID,
        cwdRelative: 'packages/web-shell',
        contextRevision: 1,
        state: 'ready',
      },
      activeTurn: {
        turnId: 'turn-q-1',
        sessionId: QUESTION_SESSION_ID,
        status: 'running',
        submittedAt: now - 45_000,
      },
      environment: { state: 'ready' },
      lastSequence: 1,
      capabilities: {
        tasks: true,
        artifacts: false,
        actions: true,
        actionQueryBatch: true,
        diagnostics: false,
        workspaceTurns: true,
      },
    },
  ];

  const pendingBySession: Record<string, unknown[]> = {
    [APPROVAL_SESSION_ID]: [
      {
        actionId: 'act-child-shell',
        kind: 'permission',
        state: 'requested',
        sessionId: 'ms-child-agent-42',
        source: { kind: 'tool_call', id: 'fc-shell-1' },
        turnId: 'turn-approval-1',
        functionCallId: 'fc-shell-1',
        toolName: 'run_shell_command',
        inputRevision: 1,
        policyRevision: 'pol-1',
        createdAt: now - 9_000,
        expiresAt: now + 300_000,
        options: [
          { id: 'allow', label: 'Allow once' },
          { id: 'deny', label: 'Deny' },
        ],
        inputPreview: {
          text: JSON.stringify({
            toolName: 'run_shell_command',
            input: { command: 'npm run test:ci' },
          }),
          truncated: false,
          byteLength: 74,
        },
      },
    ],
    [QUESTION_SESSION_ID]: [
      {
        actionId: 'act-question-1',
        kind: 'question',
        state: 'requested',
        sessionId: QUESTION_SESSION_ID,
        source: { kind: 'tool_call', id: 'fc-q-1' },
        turnId: 'turn-q-1',
        functionCallId: 'fc-q-1',
        toolName: 'ask_user_question',
        inputRevision: 1,
        policyRevision: 'pol-2',
        createdAt: now - 8_000,
        expiresAt: now + 300_000,
        questions: [
          {
            id: 'q-window',
            prompt: 'Select target rollout window?',
            required: true,
            multiple: false,
            allowText: true,
            options: [{ id: 'now', label: 'Now' }],
          },
        ],
      },
    ],
  };

  const sessionEvents: JavaAgentEvent[] = [
    {
      sequence: 1,
      eventId: 'ev-1',
      createdAt: now - 30_000,
      sessionId: APPROVAL_SESSION_ID,
      turnId: 'turn-approval-1',
      type: 'turn.accepted',
      data: { input: [{ type: 'text', text: 'Run CI verification' }] },
      terminal: false,
    },
    {
      sequence: 2,
      eventId: 'ev-2',
      createdAt: now - 10_000,
      sessionId: APPROVAL_SESSION_ID,
      turnId: 'turn-approval-1',
      type: 'turn.started',
      data: {},
      terminal: false,
    },
  ];

  const unmatchedManagedPaths = new Set<string>();
  await page.route('**/api/agent/web-shell/v1/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace(
      '/api/agent/web-shell/v1',
      '',
    );
    const body = (request.postDataJSON?.() ?? {}) as Record<string, unknown>;
    const respond = (json: unknown, status = 200) =>
      route.fulfill({ status, json });

    if (path === '/sessions/query') {
      return respond({ data: managedSessions, hasMore: false });
    }
    if (path === '/sessions/get') {
      const found =
        managedSessions.find((s) => s.sessionId === body['sessionId']) ??
        managedSessions[0];
      return respond(found);
    }
    if (path === '/session-options/query') {
      return respond({
        approvalMode: 'default',
        availableApprovalModes: ['default'],
        modelSelectionSupported: false,
        reasoningEffortSupported: false,
      });
    }
    if (path === '/workspaces/query') {
      return respond({
        data: [
          {
            workspaceId: MANAGED_WORKSPACE_ID,
            displayName: 'qwen-code',
            state: 'active',
            canCreateSession: true,
            defaultCwdRelative: '.',
          },
        ],
        hasMore: false,
        capabilities: {
          workspaceBinding: true,
          localDirectoryImport: true,
        },
      });
    }
    if (path === '/workspaces/worktrees/query') {
      return respond({
        data: [managedSessions[0]!.worktree],
      });
    }
    if (path === '/workspaces/worktrees/options') {
      return respond({
        supported: true,
        currentBranch: 'feat/managed-fleet-parity',
        baseCommit: '3fe1f393ad93',
        branches: [
          'main',
          'feat/managed-fleet-parity',
          'feat/managed-worktree-gate',
        ],
      });
    }
    if (path === '/actions/query-batch') {
      const targets = Array.isArray(body['targets'])
        ? (body['targets'] as Array<Record<string, unknown>>)
        : [];
      actionBatchRequests.push(targets);
      return respond({
        results: targets.map((target) => {
          const sid = String(target['sessionId'] ?? '');
          return {
            sessionId: sid,
            page: { data: pendingBySession[sid] ?? [], hasMore: false },
          };
        }),
      });
    }
    if (path === '/actions/query') {
      const sid = String(body['sessionId'] ?? '');
      return respond({ data: pendingBySession[sid] ?? [], hasMore: false });
    }
    if (path === '/tasks/query') {
      const sid = String(body['sessionId'] ?? '');
      if (sid === WORKER_SESSION_ID) {
        return respond({
          data: [
            {
              taskId: 'task-child-99',
              sessionId: WORKER_SESSION_ID,
              childSessionId: 'ms-sub-99',
              kind: 'child_agent',
              state: 'running',
              createdAt: now - 20_000,
              startedAt: now - 18_000,
              artifactRefs: [],
              actionCapabilities: ['cancel'],
            },
            {
              taskId: 'task-child-100',
              sessionId: WORKER_SESSION_ID,
              childSessionId: 'ms-sub-100',
              kind: 'child_agent',
              state: 'running',
              createdAt: now - 19_000,
              startedAt: now - 17_000,
              artifactRefs: [],
              actionCapabilities: ['cancel'],
            },
            {
              taskId: 'task-shell-77',
              sessionId: WORKER_SESSION_ID,
              kind: 'background_shell',
              state: 'running',
              createdAt: now - 15_000,
              startedAt: now - 14_000,
              artifactRefs: [],
              actionCapabilities: ['cancel'],
            },
          ],
          hasMore: false,
          activeChildCount: 2,
        });
      }
      return respond({ data: [], hasMore: false });
    }
    if (path === '/session-activity/query') {
      const sid = String(body['sessionId'] ?? '');
      if (sid === WORKER_SESSION_ID) {
        return respond({
          schemaVersion: 1,
          sessionId: WORKER_SESSION_ID,
          scope: 'self',
          readRevision: '1',
          coverageStartSequence: '1',
          coveredThroughSequence: '3',
          startedAt: now - 20_000,
          availability: 'available',
          coverageReasons: [],
          kind: 'tools',
          hasMore: false,
          nextCursor: null,
          items: [
            {
              invocationId: 'inv-1',
              assistantMessageId: 'msg-1',
              ordinal: 1,
              toolName: 'run_shell_command',
              functionCallId: 'fc-run-1',
              providerCallId: null,
              executionCallId: null,
              taskId: 'task-shell-77',
              toolKind: 'builtin',
              serverId: null,
              admission: 'allowed',
              execution: 'running',
              delivery: 'pending',
              capture: 'partial',
              file: null,
              skill: null,
              requestSequence: '1',
              requestedAt: now - 4_000,
            },
          ],
        });
      }
      return respond({
        schemaVersion: 1,
        sessionId: sid,
        scope: 'self',
        readRevision: null,
        coverageStartSequence: null,
        coveredThroughSequence: null,
        startedAt: null,
        availability: 'not_recorded',
        coverageReasons: [],
        kind: 'tools',
        hasMore: false,
        nextCursor: null,
        items: [],
      });
    }
    if (path === '/transcript/query') {
      return respond({
        items: [],
        events: sessionEvents,
        coveredSequence: 2,
        lastSequence: 2,
        hasMore: false,
      } satisfies JavaAgentTranscript);
    }
    if (path === '/events/stream') {
      return route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        body: ': keepalive\n\n',
      });
    }
    if (path.endsWith('/user-messages/query')) {
      return respond({ paused: false, messages: [] });
    }
    if (path === '/session-recovery/query') {
      return respond({
        state: 'ready',
        reasonCode: 'ready',
        nextTurnAllowed: true,
        actions: { cancel: false, retry: false, recheck: false },
      });
    }
    if (path === '/session-skills/query') return respond({ skills: [] });
    if (path === '/session-mcp/query') return respond({ servers: [] });
    if (path === '/session-side-queries/list')
      return respond({ data: [], hasMore: false });
    if (path === '/artifacts/query')
      return respond({ data: [], hasMore: false });
    if (path === '/deliverables/query')
      return respond({ data: [], nextCursor: null, hasMore: false });
    if (path === '/session-stats/query') {
      return respond({
        schemaVersion: 1,
        sessionId: String(body['sessionId'] ?? ''),
        readRevision: null,
        availability: 'not_recorded',
        coverageReasons: [],
        sourceSequence: null,
        statistics: null,
      });
    }
    unmatchedManagedPaths.add(path);
    return respond({ data: [], hasMore: false });
  });

  await page.goto('/?managed=0&managedProvider=java&managedWorkspace=1');
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page
    .getByRole('button', { name: 'Session Overview', exact: true })
    .click();

  return {
    getGithubPrRequests: () => githubPrRequests,
    getActionBatchRequests: () =>
      actionBatchRequests.map((targets) => [...targets]),
    getUnmatchedManagedPaths: () => [...unmatchedManagedPaths],
  };
}

test('unifies Local and Managed fleet in Session Overview and routes pending approvals directly to Managed chat', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const {
    getGithubPrRequests,
    getActionBatchRequests,
    getUnmatchedManagedPaths,
  } = await installFusionFleetScenario(page, testInfo);

  const panel = page.locator('[data-web-shell-session-panel]');
  await expect(
    panel.locator('[data-web-shell-fleet-provider-tabs]'),
  ).toBeVisible();
  await expect
    .poll(() =>
      getActionBatchRequests().some(
        (targets) =>
          targets
            .map((target) => String(target['sessionId'] ?? ''))
            .sort()
            .join(',') ===
          [APPROVAL_SESSION_ID, QUESTION_SESSION_ID, WORKER_SESSION_ID]
            .sort()
            .join(','),
      ),
    )
    .toBe(true);
  const fleetBatch = getActionBatchRequests().find(
    (targets) =>
      targets
        .map((target) => String(target['sessionId'] ?? ''))
        .sort()
        .join(',') ===
      [APPROVAL_SESSION_ID, QUESTION_SESSION_ID, WORKER_SESSION_ID]
        .sort()
        .join(','),
  );
  expect(
    fleetBatch?.find((target) => target['sessionId'] === APPROVAL_SESSION_ID),
  ).toMatchObject({ includeChildren: true });

  // Provider tabs show combined totals: Local 2, Managed 3, All 5, Managed attention 2
  await expect(
    panel.locator('[data-web-shell-fleet-provider-filter="all"]'),
  ).toContainText('5');
  await expect(
    panel.locator('[data-web-shell-fleet-provider-filter="local"]'),
  ).toContainText('2');
  await expect(
    panel.locator('[data-web-shell-fleet-provider-filter="managed"]'),
  ).toContainText('3');
  await expect(
    panel.locator('[data-web-shell-fleet-managed-attention-count]'),
  ).toHaveText('2');

  // Pending Managed approvals & questions queue surfaces both child-agent approval and question
  const pendingQueue = panel.locator('[data-web-shell-managed-pending-queue]');
  await expect(pendingQueue).toBeVisible();
  await expect(pendingQueue).toContainText('Sub-task');
  await expect(pendingQueue).toContainText(
    'run_shell_command: npm run test:ci',
  );
  await expect(pendingQueue).toContainText('Select target rollout window?');

  // Managed fleet rows display worktree branch, shared read-only git, read-only PR, tasks, and live tool
  const approvalRow = panel.locator(
    `[data-web-shell-managed-fleet-row="${APPROVAL_SESSION_ID}"]`,
  );
  await expect(approvalRow).toContainText('Managed');
  await expect(approvalRow).toContainText('feat/managed-worktree-gate');

  const workerRow = panel.locator(
    `[data-web-shell-managed-fleet-row="${WORKER_SESSION_ID}"]`,
  );
  await expect(workerRow).toContainText('feat/managed-fleet-parity');
  await expect(
    workerRow.locator('[data-web-shell-managed-shared-git]'),
  ).toContainText('2 uncommitted');
  await expect(
    workerRow.locator('[data-web-shell-managed-shared-git]'),
  ).toContainText('+2 ahead');
  await expect(
    workerRow.locator('[data-web-shell-managed-readonly-pr]'),
  ).toContainText('#20688');
  await expect(
    workerRow.locator('[data-web-shell-managed-task-pill="child_agent"]'),
  ).toContainText('2 Child Agents');
  await expect(
    workerRow.locator('[data-web-shell-managed-task-pill="background_shell"]'),
  ).toContainText('1 Background Shell');
  await expect(
    workerRow.locator('[data-web-shell-managed-running-tool]'),
  ).toContainText('Running: run_shell_command');

  // Zero redundant GitHub API requests fired for Managed fleet rendering
  expect(getGithubPrRequests()).toBe(0);

  // Expand inline task drawer on the running Managed worker
  await workerRow
    .locator(`[data-web-shell-managed-tasks-toggle="${WORKER_SESSION_ID}"]`)
    .click();
  const drawer = workerRow.locator(
    `[data-web-shell-managed-tasks-drawer="${WORKER_SESSION_ID}"]`,
  );
  await expect(drawer).toBeVisible();
  await expect(drawer).toContainText('task-child-99');
  await expect(drawer).toContainText('task-shell-77');

  // Verify zero horizontal overflow on desktop
  const desktopOverflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  expect(desktopOverflow).toBeLessThanOrEqual(1);

  // Filter strictly to Local, then strictly to Managed, then back to All
  await panel.locator('[data-web-shell-fleet-provider-filter="local"]').click();
  await expect(
    panel.locator('[data-web-shell-managed-fleet-section]'),
  ).toHaveCount(0);
  await expect(
    panel.locator('[data-web-shell-session-table-viewport]'),
  ).toBeVisible();

  await panel
    .locator('[data-web-shell-fleet-provider-filter="managed"]')
    .click();
  await expect(
    panel.locator('[data-web-shell-session-table-viewport]'),
  ).toHaveCount(0);
  await expect(
    panel.locator('[data-web-shell-managed-fleet-section]'),
  ).toBeVisible();

  await panel.locator('[data-web-shell-fleet-provider-filter="all"]').click();

  // Clicking Respond on the child-agent approval opens the owning Managed session directly
  await pendingQueue
    .locator(`[data-web-shell-managed-pending-open="${APPROVAL_SESSION_ID}"]`)
    .click();
  await expect(page.locator('[data-testid="managed-home"]')).toBeVisible();
  await expect(panel).toHaveCount(0);
  await expect(
    page
      .getByTestId('approval-overlay')
      .getByText('run_shell_command', { exact: true }),
  ).toBeVisible();

  // Reopen Session Overview and click the already-connected Local session to confirm clean exit from Managed home
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page
    .getByRole('button', { name: 'Session Overview', exact: true })
    .click();
  await expect(panel).toBeVisible();
  await panel
    .getByRole('button', { name: 'Local PR monitor', exact: true })
    .click();
  await expect(page.locator('[data-testid="managed-home"]')).toBeHidden();

  expect(getGithubPrRequests()).toBe(0);
  expect(getUnmatchedManagedPaths()).toEqual([]);
});

test('keeps the overview side pane on Local rows and out of the Managed-only tab', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await installFusionFleetScenario(page, testInfo);

  const panel = page.locator('[data-web-shell-session-panel]');
  const sidePane = page.locator('[data-web-shell-overview-side-pane]');
  const sideToggle = panel.locator('[data-web-shell-overview-side-toggle]');

  await panel
    .getByRole('button', { name: 'Local PR monitor', exact: true })
    .click();
  await expect(sidePane).toBeVisible();
  await expect(sidePane).toHaveAttribute(
    'data-web-shell-overview-side-session-id',
    'local-idle-1',
  );

  // The Managed-only tab hides the Local queue, so the side pane and its
  // toolbar toggle must not linger over rows the user cannot see.
  await panel
    .locator('[data-web-shell-fleet-provider-filter="managed"]')
    .click();
  await expect(sidePane).toHaveCount(0);
  await expect(sideToggle).toHaveCount(0);

  await panel.locator('[data-web-shell-fleet-provider-filter="local"]').click();
  await expect(sideToggle).toBeVisible();
  await expect(sidePane).toHaveCount(0);
});
