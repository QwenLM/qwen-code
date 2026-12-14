/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionPrInfo,
  DaemonWorkspaceCapability,
  DaemonWorkspaceGitStatus,
} from '@qwen-code/sdk/daemon';
import type {
  ManagedAgentPendingAction,
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedAgentWorkspace,
  ManagedSessionWorktree,
  ManagedSessionWorktreeOptions,
  ManagedTaskPage,
} from './managed-agent-provider';
import type { SessionCard } from '../overview/overview-model';
import {
  combineOverviewFilterCounts,
  countManagedFleetFilters,
  deriveManagedFleetStatus,
  EMPTY_MANAGED_TASK_BREAKDOWN,
  fetchManagedFleetSnapshot,
  isNonDefaultGitBranch,
  matchesManagedFleetFilter,
  matchesManagedFleetSearch,
  normalizeManagedPendingActions,
  reprojectManagedFleetLocalSignals,
  resolveManagedGitSignal,
  resolveSharedLocalWorkspace,
  summarizeManagedActivity,
  summarizeManagedTasks,
} from './managed-fleet-adapter';

function makeSession(
  overrides: Partial<ManagedAgentSessionSummary> = {},
): ManagedAgentSessionSummary {
  return {
    sessionId: 'ms-1',
    title: 'Fix fleet parity',
    workspace: { workspaceId: 'ws-1', cwdRelative: '.' },
    createdAt: 1_700_000_000_000,
    admittedAt: 1_700_000_000_000,
    updatedAt: 1_700_000_010_000,
    phase: 'completed',
    lifecycleStatus: 'active',
    runtimeReady: true,
    runtimeState: 'ready',
    capabilities: {
      canSend: true,
      canCancel: false,
      actions: true,
      childAgents: true,
      tasks: true,
      diagnostics: true,
    },
    ...overrides,
  };
}

function makeWorkspace(
  overrides: Partial<ManagedAgentWorkspace> = {},
): ManagedAgentWorkspace {
  return {
    workspaceId: 'ws-1',
    displayName: 'qwen-code',
    state: 'active',
    canCreateSession: true,
    defaultCwdRelative: '.',
    ...overrides,
  };
}

function makeLocalWorkspace(
  overrides: Partial<DaemonWorkspaceCapability> = {},
): DaemonWorkspaceCapability {
  return {
    id: 'local-1',
    cwd: '/home/dev/qwen-code',
    displayName: 'qwen-code',
    primary: true,
    trusted: true,
    ...overrides,
  };
}

function makeLocalCard(overrides: Partial<SessionCard> = {}): SessionCard {
  return {
    sessionId: 'local-s1',
    label: 'Local PR session',
    status: 'idle',
    isCurrent: false,
    workspaceCwd: '/home/dev/qwen-code',
    gitBranch: 'feat/managed-fleet',
    hasActivePrompt: false,
    hasRunningBackgroundTasks: false,
    pendingPromptCount: 0,
    isLive: false,
    hasPrNeedsAction: false,
    hasPrMergedPendingCleanup: false,
    ...overrides,
  };
}

const sampleOpenPr: DaemonSessionPrInfo = {
  number: 20600,
  url: 'https://github.com/QwenLM/qwen-code/pull/20600',
  state: 'open',
  activity: {
    observedAt: '2026-12-15T09:50:00.000Z',
    mergeable: 'conflicting',
    checks: 'failing',
    failingChecksTotal: 2,
  },
};

describe('managed-fleet-adapter pure helpers', () => {
  it('derives status priority across approvals, questions, errors, active tasks, and idle', () => {
    const idleSession = makeSession({ phase: 'completed' });
    const approval = normalizeManagedPendingActions(idleSession, 'qwen-code', [
      {
        actionId: 'act-1',
        sessionId: 'ms-1',
        functionCallId: 'fc-1',
        toolName: 'run_shell_command',
        inputRevision: 1,
        policyRevision: 'p1',
        expiresAt: 1_700_000_099_000,
        options: [{ id: 'allow', label: 'Allow' }],
      },
    ]);
    const question = normalizeManagedPendingActions(idleSession, 'qwen-code', [
      {
        actionId: 'act-q',
        kind: 'question',
        sessionId: 'ms-1',
        functionCallId: 'fc-2',
        toolName: 'ask_user_question',
        inputRevision: 1,
        policyRevision: 'p1',
        expiresAt: 1_700_000_099_000,
        questions: [
          {
            id: 'q1',
            prompt: 'Proceed with deploy?',
            required: true,
            multiple: false,
            allowText: true,
            options: [],
          },
        ],
      },
    ]);

    expect(
      deriveManagedFleetStatus(
        idleSession,
        approval,
        question,
        EMPTY_MANAGED_TASK_BREAKDOWN,
      ),
    ).toBe('needsApproval');
    expect(
      deriveManagedFleetStatus(
        idleSession,
        [],
        question,
        EMPTY_MANAGED_TASK_BREAKDOWN,
      ),
    ).toBe('askUserQuestion');
    expect(
      deriveManagedFleetStatus(
        makeSession({ phase: 'failed' }),
        [],
        [],
        EMPTY_MANAGED_TASK_BREAKDOWN,
      ),
    ).toBe('error');
    expect(
      deriveManagedFleetStatus(
        makeSession({ phase: 'agent_running' }),
        [],
        [],
        EMPTY_MANAGED_TASK_BREAKDOWN,
      ),
    ).toBe('running');
    expect(
      deriveManagedFleetStatus(idleSession, [], [], {
        ...EMPTY_MANAGED_TASK_BREAKDOWN,
        activeTotal: 1,
        backgroundShells: 1,
      }),
    ).toBe('running');
    expect(
      deriveManagedFleetStatus(idleSession, [], [], {
        ...EMPTY_MANAGED_TASK_BREAKDOWN,
        failedCount: 1,
      }),
    ).toBe('error');
    expect(
      deriveManagedFleetStatus(
        makeSession({
          phase: 'completed',
          recovery: {
            state: 'operator_required',
            nextTurnAllowed: false,
            actions: { cancel: false, retry: false, recheck: true },
          },
        }),
        [],
        [],
        EMPTY_MANAGED_TASK_BREAKDOWN,
      ),
    ).toBe('error');
    expect(
      deriveManagedFleetStatus(
        idleSession,
        [],
        [],
        EMPTY_MANAGED_TASK_BREAKDOWN,
      ),
    ).toBe('idle');
  });

  it('normalizes pending actions including child-agent ownership and control-char sanitization', () => {
    const parent = makeSession({
      sessionId: 'parent-1',
      title: 'Parent \x1b[31mSession\x1b[0m',
    });
    const actions: ManagedAgentPendingAction[] = [
      {
        actionId: 'act-child',
        sessionId: 'child-99',
        functionCallId: 'fc-9',
        toolName: 'run_shell_command',
        inputRevision: 1,
        policyRevision: 'pol-1',
        createdAt: 1_700_000_005_000,
        expiresAt: 1_700_000_060_000,
        options: [{ id: 'allow', label: 'Allow' }],
        inputPreview: {
          text: JSON.stringify({
            toolName: 'run_shell_command',
            input: { command: 'npm test \x1b[32m--watch\x1b[0m' },
          }),
          truncated: false,
          byteLength: 80,
        },
      },
      {
        actionId: 'act-question',
        kind: 'question',
        sessionId: 'parent-1',
        functionCallId: 'fc-10',
        toolName: 'ask_user_question',
        inputRevision: 1,
        policyRevision: 'pol-1',
        createdAt: 1_700_000_002_000,
        expiresAt: 1_700_000_060_000,
        questions: [
          {
            id: 'q-1',
            prompt: 'Target branch?\x07',
            required: true,
            multiple: false,
            allowText: true,
            options: [],
          },
        ],
      },
    ];

    const normalized = normalizeManagedPendingActions(
      parent,
      'qwen-code',
      actions,
    );
    expect(normalized).toHaveLength(2);
    expect(normalized[0]).toMatchObject({
      actionId: 'act-question',
      kind: 'question',
      ownerSessionId: 'parent-1',
      actionSessionId: 'parent-1',
      isChildSession: false,
      sessionTitle: 'Parent \\u001b[31mSession\\u001b[0m',
      summary: 'Target branch?\\u0007',
    });
    expect(normalized[1]).toMatchObject({
      actionId: 'act-child',
      kind: 'approval',
      ownerSessionId: 'parent-1',
      actionSessionId: 'child-99',
      isChildSession: true,
      summary: 'run_shell_command: npm test \\u001b[32m--watch\\u001b[0m',
    });
    expect(normalized[1]?.summary).not.toContain('\x1b');
    expect(normalized[1]?.summary).toContain('\\u001b');
    expect(normalized[0]?.summary).not.toContain('\x07');
    expect(normalized[0]?.summary).toContain('\\u0007');
  });

  it('summarizes tasks across kinds and respects server activeChildCount on pagination', () => {
    const page: ManagedTaskPage = {
      data: [
        {
          taskId: 't-child-1',
          sessionId: 'ms-1',
          childSessionId: 'child-1',
          kind: 'child_agent',
          state: 'running',
          createdAt: 100,
          startedAt: 110,
          artifactRefs: [],
          actionCapabilities: ['cancel'],
        },
        {
          taskId: 't-shell-1',
          sessionId: 'ms-1',
          kind: 'background_shell',
          state: 'running',
          createdAt: 105,
          startedAt: 115,
          artifactRefs: [],
          actionCapabilities: ['cancel'],
        },
        {
          taskId: 't-mon-1',
          sessionId: 'ms-1',
          kind: 'monitor',
          state: 'waiting',
          createdAt: 106,
          artifactRefs: [],
          actionCapabilities: ['cancel'],
        },
        {
          taskId: 't-wf-1',
          sessionId: 'ms-1',
          kind: 'workflow',
          state: 'pending',
          createdAt: 107,
          artifactRefs: [],
          actionCapabilities: [],
        },
        {
          taskId: 't-auto-1',
          sessionId: 'ms-1',
          kind: 'automation_run',
          state: 'failed',
          createdAt: 90,
          settledAt: 95,
          artifactRefs: [],
          actionCapabilities: [],
        },
      ],
      hasMore: true,
      nextCursor: 'cursor-2',
      activeChildCount: 4,
    };

    const summary = summarizeManagedTasks(page);
    expect(summary.childAgents).toBe(4);
    expect(summary.backgroundShells).toBe(1);
    expect(summary.monitors).toBe(1);
    expect(summary.workflows).toBe(1);
    expect(summary.failedCount).toBe(1);
    expect(summary.activeTotal).toBe(7);
    expect(summary.items[0]?.state).not.toBe('failed');

    // recovery_blocked tasks must count as failed/blocked, NOT actively running
    const blockedTasks = summarizeManagedTasks({
      data: [
        {
          taskId: 't-blocked-1',
          sessionId: 'ms-1',
          kind: 'background_shell',
          state: 'recovery_blocked',
          createdAt: 100,
          artifactRefs: [],
          actionCapabilities: [],
        },
      ],
      hasMore: false,
    });
    expect(blockedTasks.activeTotal).toBe(0);
    expect(blockedTasks.failedCount).toBe(1);
    expect(
      deriveManagedFleetStatus(
        makeSession({ phase: 'completed' }),
        [],
        [],
        blockedTasks,
      ),
    ).toBe('error');
  });

  it('summarizes running tool invocations from session-activity', () => {
    const summary = summarizeManagedActivity({
      schemaVersion: 1,
      sessionId: 'ms-1',
      scope: 'self',
      readRevision: '1',
      coverageStartSequence: '1',
      coveredThroughSequence: '5',
      startedAt: 100,
      availability: 'available',
      coverageReasons: [],
      kind: 'tools',
      hasMore: false,
      nextCursor: null,
      items: [
        {
          invocationId: 'inv-1',
          assistantMessageId: 'm1',
          ordinal: 1,
          toolName: 'read_file',
          functionCallId: 'fc-1',
          providerCallId: null,
          executionCallId: null,
          taskId: null,
          toolKind: 'builtin',
          serverId: null,
          admission: 'allowed',
          execution: 'success',
          delivery: 'complete',
          capture: 'complete',
          file: null,
          skill: null,
          requestSequence: '1',
          requestedAt: 100,
        },
        {
          invocationId: 'inv-2',
          assistantMessageId: 'm1',
          ordinal: 2,
          toolName: 'run_shell_command\x1b[31m',
          functionCallId: 'fc-2',
          providerCallId: null,
          executionCallId: null,
          taskId: null,
          toolKind: 'builtin',
          serverId: null,
          admission: 'allowed',
          execution: 'running',
          delivery: 'pending',
          capture: 'partial',
          file: null,
          skill: null,
          requestSequence: '2',
          requestedAt: 200,
        },
      ],
    });

    expect(summary).toEqual({
      runningTools: 1,
      latestToolName: 'run_shell_command\\u001b[31m',
    });
    expect(summary?.latestToolName).not.toContain('\x1b');
    expect(summary?.latestToolName).toContain('\\u001b');
  });

  it('enforces safe corroboration for shared local git workspaces and rejects ambiguity or mismatch', () => {
    const ws = makeWorkspace({ workspaceId: 'ws-1', displayName: 'qwen-code' });
    const localWs = makeLocalWorkspace({
      cwd: '/home/dev/qwen-code',
      displayName: 'qwen-code',
      trusted: true,
    });
    const localGitByCwd = new Map<string, DaemonWorkspaceGitStatus>([
      [
        localWs.cwd,
        {
          v: 2,
          workspaceCwd: localWs.cwd,
          branch: 'feat/managed-fleet',
          staged: 2,
          unstaged: 1,
          ahead: 3,
        },
      ],
    ]);
    const matchingOpts: ManagedSessionWorktreeOptions = {
      supported: true,
      currentBranch: 'feat/managed-fleet',
      baseCommit: '3fe1f393ad93',
      branches: ['main', 'feat/managed-fleet'],
    };

    // Pass: localDirectoryImport enabled + unique name + trusted + matching git branch
    expect(
      resolveSharedLocalWorkspace({
        workspace: ws,
        allManagedWorkspaces: [ws],
        localWorkspaces: [localWs],
        canImportLocalDirectory: true,
        managedWorktreeOptions: matchingOpts,
        localGitByCwd,
      })?.cwd,
    ).toBe('/home/dev/qwen-code');

    // Reject when localDirectoryImport is false and no explicit mapping
    expect(
      resolveSharedLocalWorkspace({
        workspace: ws,
        allManagedWorkspaces: [ws],
        localWorkspaces: [localWs],
        canImportLocalDirectory: false,
        managedWorktreeOptions: matchingOpts,
        localGitByCwd,
      }),
    ).toBeUndefined();

    // Reject when local workspace is untrusted
    expect(
      resolveSharedLocalWorkspace({
        workspace: ws,
        allManagedWorkspaces: [ws],
        localWorkspaces: [{ ...localWs, trusted: false }],
        canImportLocalDirectory: true,
        managedWorktreeOptions: matchingOpts,
        localGitByCwd,
      }),
    ).toBeUndefined();

    // Reject when duplicate displayName causes ambiguity
    expect(
      resolveSharedLocalWorkspace({
        workspace: ws,
        allManagedWorkspaces: [ws, makeWorkspace({ workspaceId: 'ws-2' })],
        localWorkspaces: [localWs],
        canImportLocalDirectory: true,
        managedWorktreeOptions: matchingOpts,
        localGitByCwd,
      }),
    ).toBeUndefined();

    // Reject when Managed workspace is not a git repo (supported: false)
    expect(
      resolveSharedLocalWorkspace({
        workspace: ws,
        allManagedWorkspaces: [ws],
        localWorkspaces: [localWs],
        canImportLocalDirectory: true,
        managedWorktreeOptions: { supported: false, branches: [] },
        localGitByCwd,
      }),
    ).toBeUndefined();

    // Reject when branch sets disagree (different repo with same folder name)
    expect(
      resolveSharedLocalWorkspace({
        workspace: ws,
        allManagedWorkspaces: [ws],
        localWorkspaces: [localWs],
        canImportLocalDirectory: true,
        managedWorktreeOptions: {
          supported: true,
          currentBranch: 'other-repo-main',
          branches: ['other-repo-main'],
        },
        localGitByCwd,
      }),
    ).toBeUndefined();
  });

  it('reuses read-only PRs only on non-default branches and keeps isolated worktree separate from checkout dirty counts', () => {
    const localWs = makeLocalWorkspace();
    const localGit: DaemonWorkspaceGitStatus = {
      v: 2,
      workspaceCwd: localWs.cwd,
      branch: 'feat/managed-fleet',
      staged: 1,
      unstaged: 2,
      ahead: 1,
      behind: 0,
    };
    const localSessions = [
      makeLocalCard({
        gitBranch: 'feat/managed-fleet',
        prs: [sampleOpenPr],
      }),
      makeLocalCard({
        sessionId: 'local-main',
        gitBranch: 'main',
        prs: [
          {
            number: 99999,
            url: 'https://github.com/QwenLM/qwen-code/pull/99999',
            state: 'open',
          },
        ],
      }),
    ];

    // Non-worktree session on shared checkout inherits read-only dirty/ahead AND branch-matched PR
    const sharedCheckoutSignal = resolveManagedGitSignal({
      session: makeSession(),
      workspaceOptions: {
        supported: true,
        currentBranch: 'feat/managed-fleet',
        baseCommit: '3fe1f393ad93',
        branches: ['main', 'feat/managed-fleet'],
      },
      sharedLocalWorkspace: localWs,
      sharedLocalGit: localGit,
      localSessions,
    });
    expect(sharedCheckoutSignal?.branch).toBe('feat/managed-fleet');
    expect(sharedCheckoutSignal?.sharedLocalDirtyCount).toBe(3);
    expect(sharedCheckoutSignal?.sharedLocalAhead).toBe(1);
    expect(sharedCheckoutSignal?.readOnlyPrs).toHaveLength(1);
    expect(sharedCheckoutSignal?.readOnlyPrs[0]?.number).toBe(20600);
    expect(sharedCheckoutSignal?.hasPrNeedsAction).toBe(true);

    // Isolated session worktree keeps its own branch and NEVER inherits main checkout dirty counts
    const wt: ManagedSessionWorktree = {
      id: 'wt-1',
      sessionId: 'ms-1',
      workspaceId: 'ws-1',
      branch: 'feat/managed-fleet',
      baseCommit: 'abcdef123456',
      cwdRelative: '.',
      operationId: 'op-1',
      state: 'ready',
      revision: 1,
    };
    const worktreeSignal = resolveManagedGitSignal({
      session: makeSession({ worktree: wt }),
      sharedLocalWorkspace: localWs,
      sharedLocalGit: localGit,
      localSessions,
    });
    expect(worktreeSignal?.source).toBe('worktree');
    expect(worktreeSignal?.sharedLocalDirtyCount).toBeUndefined();
    expect(worktreeSignal?.readOnlyPrs).toHaveLength(1);

    // Default branch (`main`) NEVER cross-links PRs
    expect(isNonDefaultGitBranch('main')).toBe(false);
    expect(isNonDefaultGitBranch('HEAD')).toBe(false);
    expect(isNonDefaultGitBranch('feat/managed-fleet')).toBe(true);
    const mainSignal = resolveManagedGitSignal({
      session: makeSession(),
      workspaceOptions: {
        supported: true,
        currentBranch: 'main',
        branches: ['main'],
      },
      sharedLocalWorkspace: localWs,
      sharedLocalGit: { ...localGit, branch: 'main' },
      localSessions,
    });
    expect(mainSignal?.readOnlyPrs).toHaveLength(0);
  });
});

describe('fetchManagedFleetSnapshot orchestration', () => {
  it('aggregates sessions, actions, tasks, activity, worktrees, and fusion local git with bounded fan-out and partial resilience', async () => {
    const listPending = vi.fn(async (sessionId: string) => {
      if (sessionId === 'ms-approval') {
        return [
          {
            actionId: 'a-1',
            sessionId: 'ms-approval',
            functionCallId: 'fc-1',
            toolName: 'edit',
            inputRevision: 1,
            policyRevision: 'p1',
            createdAt: 1_700_000_020_000,
            expiresAt: 1_700_000_090_000,
            options: [{ id: 'allow', label: 'Allow' }],
          },
        ] satisfies ManagedAgentPendingAction[];
      }
      return [];
    });
    const listTasks = vi.fn(async (sessionId: string) => {
      if (sessionId === 'ms-running') {
        return {
          data: [
            {
              taskId: 'task-bg-1',
              sessionId: 'ms-running',
              kind: 'background_shell' as const,
              state: 'running' as const,
              createdAt: 1_700_000_015_000,
              artifactRefs: [],
              actionCapabilities: ['cancel' as const],
            },
          ],
          hasMore: false,
          activeChildCount: 2,
        };
      }
      return { data: [], hasMore: false };
    });
    const listActivity = vi.fn(async () => {
      throw new Error('diagnostics unavailable');
    });
    const listWorktrees = vi.fn(async () => ({ data: [] }));
    const worktreeOptions = vi.fn(async () => ({
      supported: true,
      currentBranch: 'feat/managed-fleet',
      baseCommit: '3fe1f393ad93',
      branches: ['main', 'feat/managed-fleet'],
    }));
    const readLocalWorkspaceGit = vi.fn(async () => ({
      v: 2 as const,
      workspaceCwd: '/home/dev/qwen-code',
      branch: 'feat/managed-fleet',
      unstaged: 4,
      ahead: 2,
    }));

    const provider = {
      storageKey: 'test-managed-provider',
      canCancel: true,
      listSessions: vi.fn(async () => ({
        sessions: [
          makeSession({
            sessionId: 'ms-idle',
            title: 'Idle session',
            phase: 'completed',
            updatedAt: 1_700_000_005_000,
          }),
          makeSession({
            sessionId: 'ms-running',
            title: 'Running worker',
            phase: 'agent_running',
            updatedAt: 1_700_000_015_000,
          }),
          makeSession({
            sessionId: 'ms-approval',
            title: 'Blocked approval',
            phase: 'agent_running',
            updatedAt: 1_700_000_020_000,
          }),
        ],
      })),
      workspaceBinding: {
        agentId: 'qwen-code',
        list: vi.fn(async () => ({
          data: [makeWorkspace()],
          supported: true,
          canImportLocalDirectory: true,
        })),
        get: vi.fn(),
        createEmpty: vi.fn(),
      },
      actions: {
        listPending,
        respond: vi.fn(),
      },
      tasks: {
        list: listTasks,
        get: vi.fn(),
        listEvents: vi.fn(),
      },
      diagnostics: {
        listActivity,
        getContextUsage: vi.fn(),
        getStatistics: vi.fn(),
        getResources: vi.fn(),
        listAgentTrace: vi.fn(),
      },
      sessionWorktrees: {
        list: listWorktrees,
        options: worktreeOptions,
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

    const snapshot = await fetchManagedFleetSnapshot(provider, {
      clientId: 'client-test',
      currentSessionId: 'ms-running',
      localWorkspaces: [makeLocalWorkspace()],
      localSessions: [
        makeLocalCard({
          gitBranch: 'feat/managed-fleet',
          prs: [sampleOpenPr],
        }),
      ],
      readLocalWorkspaceGit,
      maxEnrichedSessions: 2,
    });

    // Running sessions were prioritized for bounded enrichment (2 of 3)
    expect(snapshot.enrichedSessionCount).toBe(2);
    expect(listPending).toHaveBeenCalledTimes(2);
    expect(listTasks).toHaveBeenCalledTimes(2);
    // Workspace-level worktrees & local git probes were deduplicated to 1 call each
    expect(listWorktrees).toHaveBeenCalledTimes(1);
    expect(worktreeOptions).toHaveBeenCalledTimes(1);
    expect(readLocalWorkspaceGit).toHaveBeenCalledTimes(1);
    // Partial diagnostics error degraded cleanly without dropping fleet snapshot
    expect(snapshot.partialWarnings).toEqual(['activity']);
    // Sorted by status priority: needsApproval -> running -> idle
    expect(snapshot.sessions.map((s) => s.sessionId)).toEqual([
      'ms-approval',
      'ms-running',
      'ms-idle',
    ]);
    expect(snapshot.pendingQueue).toHaveLength(1);
    expect(snapshot.pendingQueue[0]?.ownerSessionId).toBe('ms-approval');
    expect(snapshot.sessions[1]?.isCurrent).toBe(true);
    expect(snapshot.sessions[1]?.tasks.childAgents).toBe(2);
    expect(snapshot.sessions[1]?.tasks.backgroundShells).toBe(1);
    expect(snapshot.sessions[1]?.git?.sharedLocalDirtyCount).toBe(4);
    expect(snapshot.sessions[1]?.git?.readOnlyPrs[0]?.number).toBe(20600);

    // Filtering, search, and combined counts align with Overview filters
    const managedCounts = countManagedFleetFilters(snapshot.sessions);
    expect(managedCounts.all).toBe(3);
    expect(managedCounts.attention).toBe(1);
    expect(managedCounts.running).toBe(1);
    expect(managedCounts.background).toBe(1);
    expect(managedCounts.prAttention).toBe(3);
    expect(managedCounts.idle).toBe(1);
    expect(matchesManagedFleetSearch(snapshot.sessions[0]!, '#20600')).toBe(
      true,
    );
    expect(matchesManagedFleetFilter(snapshot.sessions[1]!, 'background')).toBe(
      true,
    );

    const combined = combineOverviewFilterCounts(
      {
        all: 2,
        attention: 1,
        error: 0,
        running: 1,
        background: 0,
        prAttention: 0,
        prMerged: 0,
        idle: 0,
      },
      managedCounts,
      'all',
      true,
    );
    expect(combined.all).toBe(5);
    expect(combined.attention).toBe(2);

    // Re-projecting local PRs & currentSessionId updates snapshot in memory with zero network calls
    const reprojected = reprojectManagedFleetLocalSignals(snapshot, {
      currentSessionId: 'ms-idle',
      localSessions: [
        makeLocalCard({
          gitBranch: 'feat/managed-fleet',
          prs: [
            {
              ...sampleOpenPr,
              state: 'merged',
              activity: undefined,
            },
          ],
        }),
      ],
    });
    expect(reprojected.sessions[2]?.isCurrent).toBe(true);
    expect(reprojected.sessions[1]?.isCurrent).toBe(false);
    expect(reprojected.sessions[0]?.git?.hasPrMergedPendingCleanup).toBe(true);
    expect(reprojected.sessions[0]?.git?.hasPrNeedsAction).toBe(false);
  });

  it('skips actions, tasks, and includeChildren when omitted from session capabilities', async () => {
    const listPending = vi.fn(async () => []);
    const listTasks = vi.fn(async () => ({ data: [], hasMore: false }));
    const provider = {
      storageKey: 'cap-gate-test',
      canCancel: true,
      listSessions: vi.fn(async () => ({
        sessions: [
          makeSession({
            sessionId: 'ms-no-caps',
            capabilities: { canSend: true, canCancel: false },
          }),
          makeSession({
            sessionId: 'ms-actions-no-children',
            capabilities: {
              canSend: true,
              canCancel: false,
              actions: true,
            },
          }),
        ],
      })),
      actions: { listPending, respond: vi.fn() },
      tasks: { list: listTasks, get: vi.fn(), listEvents: vi.fn() },
    } as unknown as ManagedAgentProvider;

    await fetchManagedFleetSnapshot(provider, { clientId: 'c1' });
    expect(listTasks).not.toHaveBeenCalled();
    expect(listPending).toHaveBeenCalledTimes(1);
    expect(listPending).toHaveBeenCalledWith(
      'ms-actions-no-children',
      expect.not.objectContaining({ includeChildren: true }),
    );
  });

  it('rejects with AbortError when signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const provider = {
      storageKey: 'abort-test',
      canCancel: true,
      listSessions: vi.fn(),
    } as unknown as ManagedAgentProvider;

    await expect(
      fetchManagedFleetSnapshot(provider, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(provider.listSessions).not.toHaveBeenCalled();
  });
});
