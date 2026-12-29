/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { resolve } from 'node:path';
import type { Page, TestInfo } from '@playwright/test';
import type {
  DaemonSessionSubSessionTaskStatus,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  DEFAULT_DAEMON_CAPABILITIES_FEATURES,
  createWebShellDaemonScenario,
  installMockDaemon,
  type WebShellDaemonScenario,
} from './mockDaemon';

export const SANITIZED_PRIMARY_WORKSPACE = '/tmp/sanitized-workspace-alpha';
export const SANITIZED_SECONDARY_WORKSPACE = '/tmp/sanitized-workspace-beta';
export const SUBSESSION_EVIDENCE_DIR = process.env[
  'QWEN_SUBSESSIONS_EVIDENCE_DIR'
]
  ? resolve(process.env['QWEN_SUBSESSIONS_EVIDENCE_DIR']!)
  : resolve(process.cwd(), '../../.qwen/e2e-tests/ss-s7-f224f4-subsessions');

export function makeSanitizedSession(
  sessionId: string,
  displayName: string,
  patch: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId,
    workspaceCwd: SANITIZED_PRIMARY_WORKSPACE,
    createdAt: '2026-12-15T08:00:00.000Z',
    updatedAt: '2026-12-15T10:00:00.000Z',
    displayName,
    clientCount: 0,
    hasActivePrompt: false,
    ...patch,
  };
}

export function createSubSessionsOverviewScenario(): WebShellDaemonScenario {
  return createWebShellDaemonScenario({
    workspaceCwd: SANITIZED_PRIMARY_WORKSPACE,
    sessionId: 'parent-alpha',
    displayName: 'Parent · Release checklist',
    sessions: [
      makeSanitizedSession('parent-alpha', 'Parent · Release checklist', {
        workspaceCwd: SANITIZED_PRIMARY_WORKSPACE,
        updatedAt: '2026-12-15T10:00:00.000Z',
        clientCount: 1,
        hasActivePrompt: false,
      }),
      makeSanitizedSession(
        'child-alpha-run',
        'Child · Update migration guide',
        {
          workspaceCwd: SANITIZED_PRIMARY_WORKSPACE,
          parentSessionId: 'parent-alpha',
          updatedAt: '2026-12-15T10:05:00.000Z',
          clientCount: 1,
          hasActivePrompt: true,
          branch: { name: 'feature/migration', baseBranch: 'main' },
        },
      ),
      makeSanitizedSession(
        'child-alpha-wait',
        'Child · Confirm rollout choice',
        {
          workspaceCwd: SANITIZED_PRIMARY_WORKSPACE,
          parentSessionId: 'parent-alpha',
          updatedAt: '2026-12-15T10:06:00.000Z',
          clientCount: 1,
          hasActivePrompt: true,
          isWaitingForUserQuestion: true,
        },
      ),
      makeSanitizedSession('child-alpha-settled', 'Child · Summary settled', {
        workspaceCwd: SANITIZED_PRIMARY_WORKSPACE,
        parentSessionId: 'parent-alpha',
        updatedAt: '2026-12-15T09:40:00.000Z',
        clientCount: 0,
        hasActivePrompt: false,
        prs: [
          {
            number: 9012,
            url: 'https://github.com/example/repo/pull/9012',
            state: 'open',
            activity: {
              observedAt: '2026-12-15T09:40:00Z',
              checks: 'failing',
              failingChecksTotal: 1,
            },
          },
        ],
      }),
      makeSanitizedSession(
        'child-alpha-unknown',
        'Child · Live but task unknown',
        {
          workspaceCwd: SANITIZED_PRIMARY_WORKSPACE,
          parentSessionId: 'parent-alpha',
          updatedAt: '2026-12-15T09:55:00.000Z',
          clientCount: 1,
          hasActivePrompt: true,
          branch: { name: 'feature/unknown-delivery', baseBranch: 'main' },
        },
      ),
      makeSanitizedSession('parent-beta', 'Parent · Beta hardening', {
        workspaceCwd: SANITIZED_SECONDARY_WORKSPACE,
        updatedAt: '2026-12-15T09:30:00.000Z',
        clientCount: 0,
        hasActivePrompt: false,
      }),
      makeSanitizedSession('child-beta-fail', 'Child · Reproduce beta issue', {
        workspaceCwd: SANITIZED_SECONDARY_WORKSPACE,
        parentSessionId: 'parent-beta',
        updatedAt: '2026-12-15T09:35:00.000Z',
        clientCount: 0,
        hasActivePrompt: false,
        hasTurnError: true,
        activeWorkState: 'idle',
        prs: [
          {
            number: 9013,
            url: 'https://github.com/example/repo/pull/9013',
            state: 'merged',
          },
        ],
      }),
      makeSanitizedSession('child-beta-lost', 'Child · Lost contact task', {
        workspaceCwd: SANITIZED_SECONDARY_WORKSPACE,
        parentSessionId: 'parent-beta',
        updatedAt: '2026-12-15T09:50:00.000Z',
        clientCount: 0,
        hasActivePrompt: false,
        activeWorkState: 'idle',
      }),
    ],
    capabilities: {
      features: [
        ...DEFAULT_DAEMON_CAPABILITIES_FEATURES,
        'workspace_session_live_state',
        'workspace_session_metadata',
        'workspace_qualified_rest_core',
        'session_archive',
        'session_sub_session_send',
        'session_sub_session_send_daemon',
      ],
      workspaceCwd: SANITIZED_PRIMARY_WORKSPACE,
      workspaces: [
        {
          id: 'sanitized-ws-alpha',
          cwd: SANITIZED_PRIMARY_WORKSPACE,
          primary: true,
          trusted: true,
        },
        {
          id: 'sanitized-ws-beta',
          cwd: SANITIZED_SECONDARY_WORKSPACE,
          primary: false,
          trusted: true,
        },
      ],
    },
  });
}

export function subSessionTasksByParent(): Record<
  string,
  DaemonSessionSubSessionTaskStatus[]
> {
  const now = Date.now();
  const base = {
    kind: 'session' as const,
    runtimeMs: 30_000,
    byPerson: true,
    waitingForInput: false,
  };
  return {
    'parent-alpha': [
      {
        ...base,
        id: 'task-alpha-run',
        sessionId: 'child-alpha-run',
        workspaceCwd: SANITIZED_PRIMARY_WORKSPACE,
        label: 'Child · Update migration guide',
        status: 'running',
        trackingStatus: 'no-progress',
        startTime: now - 30_000,
      },
      {
        ...base,
        id: 'task-alpha-wait',
        sessionId: 'child-alpha-wait',
        workspaceCwd: SANITIZED_PRIMARY_WORKSPACE,
        label: 'Child · Confirm rollout choice',
        status: 'running',
        waitingForInput: true,
        startTime: now - 20_000,
      },
      {
        ...base,
        id: 'task-alpha-settled',
        sessionId: 'child-alpha-settled',
        workspaceCwd: SANITIZED_PRIMARY_WORKSPACE,
        label: 'Child · Summary settled',
        status: 'completed',
        startTime: now - 120_000,
        endTime: now - 90_000,
      },
      {
        ...base,
        id: 'task-alpha-remote',
        sessionId: 'remote-child-alpha',
        workspaceCwd: '/srv/sanitized-sandbox/repo',
        label: 'Child · Remote benchmark run',
        status: 'running',
        daemonLink: 'linked-sandbox',
        workspaceId: 'sanitized-remote-ws',
        workspaceGeneration: 'sanitized-remote-gen',
        startTime: now - 15_000,
      },
    ],
    'parent-beta': [
      {
        ...base,
        id: 'task-beta-fail',
        sessionId: 'child-beta-fail',
        workspaceCwd: SANITIZED_SECONDARY_WORKSPACE,
        label: 'Child · Reproduce beta issue',
        status: 'interrupted',
        startTime: now - 180_000,
        endTime: now - 150_000,
      },
      {
        ...base,
        id: 'task-beta-lost',
        sessionId: 'child-beta-lost',
        workspaceCwd: SANITIZED_SECONDARY_WORKSPACE,
        label: 'Child · Lost contact task',
        status: 'failed',
        lostContact: true,
        startTime: now - 240_000,
        endTime: now - 210_000,
      },
    ],
  };
}

export interface InstallSubSessionsOverviewOptions {
  omitSubSessionsField?: boolean;
}

export async function installSubSessionsOverviewDaemon(
  page: Page,
  testInfo: TestInfo,
  options: InstallSubSessionsOverviewOptions = {},
): Promise<{
  scenario: WebShellDaemonScenario;
  daemon: Awaited<ReturnType<typeof installMockDaemon>>;
}> {
  const scenario = createSubSessionsOverviewScenario();
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const tasksByParent = subSessionTasksByParent();
  await page.route(
    (url) =>
      url.pathname.endsWith('/tasks') &&
      url.searchParams.get('includeSubSessions') === 'true',
    async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      const match = pathname.match(/\/session\/([^/]+)\/tasks$/);
      const sessionId = match ? decodeURIComponent(match[1]!) : '';
      await route.fulfill({
        json: {
          v: 1,
          sessionId,
          now: Date.now(),
          tasks: [],
          ...(options.omitSubSessionsField
            ? {}
            : { subSessions: tasksByParent[sessionId] ?? [] }),
        },
      });
    },
  );
  return { scenario, daemon };
}
