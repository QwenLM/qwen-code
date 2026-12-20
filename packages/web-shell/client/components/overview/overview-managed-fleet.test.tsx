// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonCapabilities,
  DaemonSessionSummary,
  DaemonWorkspaceGitStatus,
} from '@qwen-code/sdk/daemon';
import type { DaemonProductSessionContext } from '../../daemon/session/types';
import { I18nProvider } from '../../i18n';
import type {
  ManagedAgentPendingAction,
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedAgentWorkspace,
} from '../managed/managed-agent-provider';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}

let connectionState: {
  sessionId?: string;
  clientId?: string;
  capabilities?: DaemonCapabilities;
  workspaceCwd?: string;
  sessionContext?: DaemonProductSessionContext;
};
let sessionsState: {
  sessions: DaemonSessionSummary[];
  loading: boolean;
  error?: Error;
};

const sessionsReload = vi.fn(async () => sessionsState.sessions);
const statusReload = vi.fn(async () => ({ full: { sessions: [] } }));
const workspaceGitMock = vi.fn<() => Promise<DaemonWorkspaceGitStatus>>();
const workspaceGitHubPullRequestsMock = vi.fn();
const workspaceGitHubResolvePullRequestMock = vi.fn();

const sessionCatalogController = vi.hoisted(() => ({
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
}));

let workspaceClient: Record<string, unknown>;
let workspaceActions: Record<string, unknown>;

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => connectionState,
  useActions: () => workspaceActions,
  useStatusReport: () => ({
    report: { full: { sessions: [] } },
    reload: statusReload,
  }),
  useWorkspace: () => ({
    client: workspaceClient,
    actions: workspaceActions,
    capabilities: connectionState.capabilities,
    workspaceCwd: connectionState.workspaceCwd,
  }),
}));

vi.mock('../../hooks/useScopedSessions', () => ({
  useScopedSessions: () => ({
    ...sessionsState,
    reload: sessionsReload,
  }),
}));

const emptyLiveState = new Map();

vi.mock('../../session-catalog/workspace-session-live-state', () => ({
  useWorkspaceSessionLiveState: () => emptyLiveState,
}));

vi.mock(
  '../../session-catalog/session-catalog-hooks',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('../../session-catalog/session-catalog-hooks')
    >()),
    useSessionCatalogController: () => sessionCatalogController,
  }),
);

const { SessionOverviewPanel } = await import('../SessionOverviewPanel');

let container: HTMLDivElement;
let root: Root;

async function flushPromises(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function makeManagedProvider(options: {
  sessions: ManagedAgentSessionSummary[];
  workspaces: ManagedAgentWorkspace[];
  actionsBySession?: Record<string, ManagedAgentPendingAction[]>;
  canImportLocalDirectory?: boolean;
}) {
  const listSessions = vi.fn(async () => ({ sessions: options.sessions }));
  const listPending = vi.fn(
    async (sessionId: string) => options.actionsBySession?.[sessionId] ?? [],
  );
  const listTasks = vi.fn(async (sessionId: string) =>
    sessionId === 'ms-running'
      ? {
          data: [
            {
              taskId: 'task-1',
              sessionId: 'ms-running',
              kind: 'background_shell' as const,
              state: 'running' as const,
              createdAt: 1_700_000_010_000,
              artifactRefs: [],
              actionCapabilities: [],
            },
          ],
          hasMore: false,
          activeChildCount: 0,
        }
      : { data: [], hasMore: false },
  );
  const provider = {
    storageKey: 'fusion-test-provider',
    canCancel: true,
    listSessions,
    workspaceBinding: {
      agentId: 'qwen-code',
      list: vi.fn(async () => ({
        data: options.workspaces,
        supported: true,
        canImportLocalDirectory: options.canImportLocalDirectory ?? true,
      })),
      get: vi.fn(),
      createEmpty: vi.fn(),
    },
    actions: { listPending, respond: vi.fn() },
    tasks: { list: listTasks, get: vi.fn(), listEvents: vi.fn() },
    sessionWorktrees: {
      list: vi.fn(async () => ({ data: [] })),
      options: vi.fn(async () => ({
        supported: true,
        currentBranch: 'feat/shared-branch',
        baseCommit: '3fe1f393ad93',
        branches: ['main', 'feat/shared-branch'],
      })),
      inspect: vi.fn(),
      cleanup: vi.fn(),
    },
    getSession: vi.fn(),
    getTranscript: vi.fn(),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
    subscribeEvents: vi.fn(),
  } as unknown as ManagedAgentProvider;
  return { provider, listSessions, listPending, listTasks };
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  workspaceGitMock.mockReset().mockResolvedValue({
    v: 2,
    workspaceCwd: '/home/dev/qwen-code',
    branch: 'feat/shared-branch',
    unstaged: 3,
    ahead: 1,
  });
  workspaceGitHubPullRequestsMock.mockReset();
  workspaceGitHubResolvePullRequestMock.mockReset();
  sessionsReload.mockClear();

  connectionState = {
    sessionId: 'local-1',
    clientId: 'client-1',
    workspaceCwd: '/home/dev/qwen-code',
    capabilities: {
      workspaceCwd: '/home/dev/qwen-code',
      features: ['workspace_session_live_state'],
      workspaces: [
        {
          id: 'w-local',
          cwd: '/home/dev/qwen-code',
          displayName: 'qwen-code',
          primary: true,
          trusted: true,
        },
      ],
    },
  };

  sessionsState = {
    loading: false,
    sessions: [
      {
        sessionId: 'local-1',
        displayName: 'Local active task',
        workspaceCwd: '/home/dev/qwen-code',
        updatedAt: '2026-12-15T10:00:00.000Z',
        hasActivePrompt: false,
        branch: { name: 'feat/shared-branch', baseBranch: 'main' },
        prs: [
          {
            number: 20699,
            url: 'https://github.com/QwenLM/qwen-code/pull/20699',
            state: 'open',
          },
        ],
      },
    ],
  };

  workspaceClient = {
    listWorkspaceSessionsPage: vi.fn(async () => ({ sessions: [] })),
    workspaceByCwd: vi.fn(() => ({
      workspaceGit: workspaceGitMock,
      workspaceGitHubPullRequests: workspaceGitHubPullRequestsMock,
      workspaceGitHubResolvePullRequest: workspaceGitHubResolvePullRequestMock,
      archiveSessionsData: vi.fn(),
      deleteSessionsData: vi.fn(),
      updateSessionMetadata: vi.fn(),
    })),
    archiveSessionsData: vi.fn(),
    deleteSessionsData: vi.fn(),
    listStandaloneSessionsPage: vi.fn(async () => ({ sessions: [] })),
    renameStandaloneSession: vi.fn(),
    exportStandaloneSession: vi.fn(),
    archiveStandaloneSessions: vi.fn(),
    deleteStandaloneSessions: vi.fn(),
    detachSession: vi.fn(),
    updateSessionMetadata: vi.fn(),
  };

  workspaceActions = {
    deleteSession: vi.fn(),
    archiveSession: vi.fn(),
    renameSession: vi.fn(),
    bindSessionPr: vi.fn(),
    unbindSessionPr: vi.fn(),
    exportSession: vi.fn(),
    restoreWorktreeSession: vi.fn(),
  };
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

describe('SessionOverviewPanel Managed fleet integration', () => {
  it('renders zero Managed chrome when managedFleet prop is omitted', async () => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionOverviewPanel onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
    });
    await flushPromises();

    expect(
      container.querySelector('[data-web-shell-fleet-provider-tabs]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-web-shell-managed-fleet-section]'),
    ).toBeNull();
    expect(container.textContent).toContain('Local active task');
  });

  it('aggregates Local + Managed sessions, filters by provider, routes Managed clicks, and makes zero GitHub API calls', async () => {
    const onOpenLocal = vi.fn();
    const onOpenManaged = vi.fn();
    const { provider, listSessions } = makeManagedProvider({
      workspaces: [
        {
          workspaceId: 'ws-m1',
          displayName: 'qwen-code',
          state: 'active',
          canCreateSession: true,
        },
      ],
      sessions: [
        {
          sessionId: 'ms-approval',
          title: 'Managed approval session',
          workspace: { workspaceId: 'ws-m1', cwdRelative: '.' },
          createdAt: 1_700_000_000_000,
          admittedAt: 1_700_000_000_000,
          updatedAt: 1_700_000_020_000,
          phase: 'agent_running',
          lifecycleStatus: 'active',
          runtimeReady: true,
          runtimeState: 'ready',
          capabilities: {
            canSend: false,
            canCancel: true,
            actions: true,
            tasks: true,
          },
        },
        {
          sessionId: 'ms-running',
          title: 'Managed background worker',
          workspace: { workspaceId: 'ws-m1', cwdRelative: '.' },
          createdAt: 1_700_000_000_000,
          admittedAt: 1_700_000_000_000,
          updatedAt: 1_700_000_015_000,
          phase: 'agent_running',
          lifecycleStatus: 'active',
          runtimeReady: true,
          runtimeState: 'ready',
          capabilities: {
            canSend: false,
            canCancel: true,
            actions: true,
            tasks: true,
          },
        },
      ],
      actionsBySession: {
        'ms-approval': [
          {
            actionId: 'act-approve-1',
            sessionId: 'ms-approval',
            functionCallId: 'fc-1',
            toolName: 'run_shell_command',
            inputRevision: 1,
            policyRevision: 'p1',
            createdAt: 1_700_000_020_000,
            expiresAt: Date.now() + 300_000,
            options: [{ id: 'allow', label: 'Allow' }],
          },
        ],
      },
    });

    connectionState.capabilities!.features.push(
      'session_context',
      'session_set_model',
    );
    sessionsState.sessions[0]!.clientCount = 1;
    workspaceClient['sessionContext'] = vi.fn(async (sessionId: string) => ({
      sessionId,
      workspaceCwd: '/home/dev/qwen-code',
      state: {},
    }));
    workspaceClient['setSessionModel'] = vi.fn();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionOverviewPanel
            onOpenSession={onOpenLocal}
            managedFleet={{
              provider,
              onOpenSession: onOpenManaged,
            }}
          />
        </I18nProvider>,
      );
    });
    await flushPromises();

    expect(container.querySelector('[aria-label="All models"]')).not.toBeNull();
    expect(workspaceClient['sessionContext']).toHaveBeenCalledExactlyOnceWith(
      'local-1',
    );
    // Provider tabs reflect accurate Local (1) + Managed (2) = All (3) counts
    expect(
      container.querySelector('[data-web-shell-fleet-provider-filter="all"]')
        ?.textContent,
    ).toContain('3');
    expect(
      container.querySelector('[data-web-shell-fleet-provider-filter="local"]')
        ?.textContent,
    ).toContain('1');
    expect(
      container.querySelector(
        '[data-web-shell-fleet-provider-filter="managed"]',
      )?.textContent,
    ).toContain('2');
    expect(
      container.querySelector('[data-web-shell-overview-filter="attention"]')
        ?.textContent,
    ).toContain('1');
    expect(
      container.querySelector('[data-web-shell-overview-filter="background"]')
        ?.textContent,
    ).toContain('1');

    // Read-only shared local git status & branch-matched PR reused with ZERO GitHub API calls
    expect(
      container.querySelector(
        '[data-web-shell-managed-fleet-row="ms-running"] [data-web-shell-managed-shared-git]',
      )?.textContent,
    ).toContain('3 uncommitted');
    expect(
      container.querySelector(
        '[data-web-shell-managed-fleet-row="ms-running"] [data-web-shell-managed-readonly-pr]',
      )?.textContent,
    ).toContain('#20699');
    expect(workspaceGitHubPullRequestsMock).not.toHaveBeenCalled();
    expect(workspaceGitHubResolvePullRequestMock).not.toHaveBeenCalled();

    // Clicking Managed pending approval routes ONLY to onOpenManaged, never Local onOpenLocal
    const respondBtn = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-managed-pending-open="ms-approval"]',
    );
    expect(respondBtn).not.toBeNull();
    act(() => {
      respondBtn?.click();
    });
    expect(onOpenManaged).toHaveBeenCalledWith('ms-approval', 'ws-m1');
    expect(onOpenLocal).not.toHaveBeenCalled();

    // Switching to Local hides Managed section & pending queue
    const localTab = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-fleet-provider-filter="local"]',
    );
    act(() => {
      localTab?.click();
    });
    expect(
      container.querySelector('[data-web-shell-managed-fleet-section]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-web-shell-managed-pending-queue]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-web-shell-session-table-viewport]'),
    ).not.toBeNull();

    // Switching to Managed hides Local table and shows Managed section + pending queue
    const managedTab = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-fleet-provider-filter="managed"]',
    );
    act(() => {
      managedTab?.click();
    });
    expect(
      container.querySelector('[data-web-shell-session-table-viewport]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-web-shell-managed-fleet-section]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-managed-pending-queue]'),
    ).not.toBeNull();

    expect(container.querySelector('[aria-label="All models"]')).toBeNull();
    expect(workspaceClient['setSessionModel']).not.toHaveBeenCalled();
    // Clicking Refresh reloads both Local and Managed
    const beforeManagedCalls = listSessions.mock.calls.length;
    const refreshButton = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes('Refresh'),
    );
    expect(refreshButton).toBeDefined();
    act(() => {
      refreshButton?.click();
    });
    await flushPromises();
    expect(listSessions.mock.calls.length).toBeGreaterThan(beforeManagedCalls);
    expect(sessionsReload).toHaveBeenCalled();
  });

  it('hides the Local workspace funnel and Local load-failure notice while viewing Managed', async () => {
    connectionState.workspaceCwd = undefined;
    connectionState.capabilities = {
      ...connectionState.capabilities,
      workspaces: [
        {
          id: 'w-local',
          cwd: '/home/dev/qwen-code',
          displayName: 'qwen-code',
          primary: true,
          trusted: true,
        },
        {
          id: 'w-other',
          cwd: '/home/dev/other',
          displayName: 'other',
          primary: false,
          trusted: true,
        },
      ],
    };
    sessionsState.error = new Error('local sessions failed');
    const { provider } = makeManagedProvider({
      workspaces: [
        {
          workspaceId: 'ws-m1',
          displayName: 'qwen-code',
          state: 'active',
          canCreateSession: true,
        },
      ],
      sessions: [],
    });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionOverviewPanel
            onOpenSession={vi.fn()}
            managedFleet={{ provider, onOpenSession: vi.fn() }}
          />
        </I18nProvider>,
      );
    });
    await flushPromises();

    const funnelButton = () =>
      Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('All workspaces'),
      );
    expect(funnelButton()).toBeDefined();
    expect(container.textContent).toContain('local sessions failed');

    const managedTab = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-fleet-provider-filter="managed"]',
    );
    act(() => {
      managedTab?.click();
    });
    expect(funnelButton()).toBeUndefined();
    expect(container.textContent).not.toContain('local sessions failed');
  });

  it('completes a Local rename without waiting on a hanging Managed refresh', async () => {
    const { provider, listSessions } = makeManagedProvider({
      workspaces: [
        {
          workspaceId: 'ws-m1',
          displayName: 'qwen-code',
          state: 'active',
          canCreateSession: true,
        },
      ],
      sessions: [],
    });
    listSessions
      .mockResolvedValueOnce({ sessions: [] })
      .mockImplementationOnce(() => new Promise(() => {}));
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SessionOverviewPanel
            onOpenSession={vi.fn()}
            managedFleet={{ provider, onOpenSession: vi.fn() }}
          />
        </I18nProvider>,
      );
    });
    await flushPromises();

    const renameButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Rename"]',
    );
    expect(renameButton).not.toBeNull();
    act(() => {
      renameButton?.click();
    });
    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Rename: Local active task"]',
    );
    expect(input).not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    act(() => {
      setter?.call(input, 'Renamed');
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const currentInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Rename: Local active task"]',
    );
    const form = currentInput?.closest('form');
    expect(form).not.toBeNull();
    act(() => {
      form?.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });
    await flushPromises();
    expect(workspaceActions.renameSession).toHaveBeenCalledWith('Renamed');
    expect(
      container.querySelector<HTMLButtonElement>('button[aria-label="Rename"]')
        ?.disabled,
    ).toBe(false);
  });
});
