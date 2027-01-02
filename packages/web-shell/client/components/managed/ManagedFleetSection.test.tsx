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
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import {
  EMPTY_MANAGED_FLEET_SNAPSHOT,
  EMPTY_MANAGED_TASK_BREAKDOWN,
  type ManagedFleetPendingItem,
  type ManagedFleetSessionItem,
} from './managed-fleet-adapter';
import {
  ManagedFleetPendingQueue,
  ManagedFleetProviderTabs,
  ManagedFleetSection,
  ManagedFleetSectionHeader,
} from './ManagedFleetSection';
import type { ManagedFleetState } from './use-managed-fleet';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let portalHost: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  portalHost = document.createElement('div');
  portalHost.setAttribute('data-test-portal-host', 'true');
  document.body.appendChild(container);
  document.body.appendChild(portalHost);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  portalHost.remove();
});

function renderWithProviders(
  node: React.ReactNode,
  language: WebShellLanguage = 'en',
) {
  act(() => {
    root.render(
      <I18nProvider language={language}>
        <WebShellPortalRootContext.Provider value={portalHost}>
          {node}
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
  });
}

const samplePending: ManagedFleetPendingItem[] = [
  {
    provider: 'managed',
    actionId: 'act-1',
    kind: 'approval',
    actionSessionId: 'child-99',
    ownerSessionId: 'ms-owner-1',
    isChildSession: true,
    workspaceId: 'ws-1',
    workspaceLabel: 'qwen-code',
    sessionTitle: 'Managed release build',
    toolName: 'run_shell_command',
    summary: 'run_shell_command: npm run build',
    createdAt: Date.now() - 15_000,
    expiresAt: Date.now() + 60_000,
  },
];

const sampleSession: ManagedFleetSessionItem = {
  provider: 'managed',
  sessionId: 'ms-owner-1',
  title: 'Managed release build',
  workspaceId: 'ws-1',
  workspaceLabel: 'qwen-code',
  cwdRelative: 'packages/web-shell',
  phase: 'agent_running',
  lifecycleStatus: 'active',
  status: 'needsApproval',
  updatedAt: Date.now() - 5_000,
  createdAt: Date.now() - 60_000,
  pendingApprovals: samplePending,
  pendingQuestions: [],
  tasksUnknown: false,
  tasks: {
    ...EMPTY_MANAGED_TASK_BREAKDOWN,
    total: 2,
    activeTotal: 2,
    childAgents: 1,
    backgroundShells: 1,
    items: [
      {
        taskId: 'task-child-1',
        kind: 'child_agent',
        state: 'running',
        childSessionId: 'child-99',
        updatedAt: Date.now() - 3_000,
      },
      {
        taskId: 'task-shell-1',
        kind: 'background_shell',
        state: 'running',
        stopRequested: true,
        updatedAt: Date.now() - 2_000,
      },
    ],
  },
  activity: {
    runningTools: 1,
    latestToolName: 'run_shell_command',
  },
  git: {
    branch: 'feat/managed-fleet',
    baseCommit: '3fe1f393',
    source: 'workspace',
    sharedLocalWorkspaceLabel: 'qwen-code',
    sharedLocalDirtyCount: 2,
    sharedLocalAhead: 1,
    readOnlyPrs: [
      {
        number: 20601,
        url: 'https://github.com/QwenLM/qwen-code/pull/20601',
        state: 'open',
      },
    ],
    hasPrNeedsAction: false,
    hasPrMergedPendingCleanup: false,
  },
  isCurrent: true,
};

describe('ManagedFleetSection components', () => {
  it('forwards refs across all exported wrappers for React 18/19 compatibility', () => {
    const tabsRef = React.createRef<HTMLDivElement>();
    const headerRef = React.createRef<HTMLDivElement>();
    const queueRef = React.createRef<HTMLElement>();
    const sectionRef = React.createRef<HTMLElement>();

    const fleet: ManagedFleetState = {
      snapshot: {
        ...EMPTY_MANAGED_FLEET_SNAPSHOT,
        sessions: [sampleSession],
        pendingQueue: samplePending,
      },
      loading: false,
      error: null,
      reload: vi.fn(async () => undefined),
    };

    renderWithProviders(
      <>
        <ManagedFleetProviderTabs
          ref={tabsRef}
          value="all"
          onChange={vi.fn()}
          localCount={2}
          managedCount={1}
          managedAttentionCount={1}
        />
        <ManagedFleetSectionHeader
          ref={headerRef}
          provider="managed"
          count={1}
        />
        <ManagedFleetPendingQueue
          ref={queueRef}
          items={samplePending}
          searchQuery=""
          statusFilter="all"
          onOpenSession={vi.fn()}
        />
        <ManagedFleetSection
          ref={sectionRef}
          fleet={fleet}
          statusFilter="all"
          searchQuery=""
          showSectionHeader={true}
          onOpenSession={vi.fn()}
        />
      </>,
    );

    expect(tabsRef.current).toBeInstanceOf(HTMLDivElement);
    expect(headerRef.current).toBeInstanceOf(HTMLDivElement);
    expect(queueRef.current).toBeInstanceOf(HTMLElement);
    expect(sectionRef.current).toBeInstanceOf(HTMLElement);
  });

  it('routes child-agent pending approval clicks to ownerSessionId and expands task details', () => {
    const onOpenSession = vi.fn();
    const fleet: ManagedFleetState = {
      snapshot: {
        ...EMPTY_MANAGED_FLEET_SNAPSHOT,
        sessions: [sampleSession],
        pendingQueue: samplePending,
        partialWarnings: ['activity'],
      },
      loading: false,
      error: null,
      reload: vi.fn(async () => undefined),
    };

    renderWithProviders(
      <>
        <ManagedFleetPendingQueue
          items={samplePending}
          searchQuery=""
          statusFilter="all"
          onOpenSession={onOpenSession}
        />
        <ManagedFleetSection
          fleet={fleet}
          statusFilter="all"
          searchQuery=""
          showSectionHeader={true}
          onOpenSession={onOpenSession}
        />
      </>,
      'en',
    );

    const queue = container.querySelector(
      '[data-web-shell-managed-pending-queue]',
    );
    expect(queue?.textContent).toContain('Managed');
    expect(queue?.textContent).toContain('Sub-task');
    expect(queue?.textContent).toContain('run_shell_command: npm run build');

    const respondBtn = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-managed-pending-open="ms-owner-1"]',
    );
    expect(respondBtn).not.toBeNull();
    act(() => {
      respondBtn?.click();
    });
    expect(onOpenSession).toHaveBeenCalledWith('ms-owner-1', 'ws-1');

    // Verify worktree/git, shared git, PR badge, tasks, running tool, and workspace display
    const row = container.querySelector(
      '[data-web-shell-managed-fleet-row="ms-owner-1"]',
    );
    expect(
      row?.querySelector('[data-web-shell-managed-workspace]')?.textContent,
    ).toBe('qwen-code / packages/web-shell');
    expect(
      row?.querySelector('[data-web-shell-managed-git-branch]')?.textContent,
    ).toContain('feat/managed-fleet');
    expect(
      row?.querySelector('[data-web-shell-managed-shared-git]')?.textContent,
    ).toContain('2 uncommitted');
    expect(
      row?.querySelector('[data-web-shell-managed-readonly-pr]')?.textContent,
    ).toContain('#20601');
    expect(
      row?.querySelector('[data-web-shell-managed-running-tool]')?.textContent,
    ).toContain('Running: run_shell_command');
    expect(
      container.querySelector('[data-web-shell-managed-partial-warning]')
        ?.textContent,
    ).toContain('activity');

    // Expand task drawer and inspect child + background shell tasks
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-managed-tasks-toggle="ms-owner-1"]',
    );
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    act(() => {
      toggle?.click();
    });
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    const drawer = container.querySelector(
      '[data-web-shell-managed-tasks-drawer="ms-owner-1"]',
    );
    expect(drawer?.textContent).toContain('task-child-1');
    expect(drawer?.textContent).toContain('task-shell-1');
    expect(drawer?.textContent).toContain('Stopping');
  });

  it('renders localized zh-CN copy without falling back to raw translation keys', () => {
    const fleet: ManagedFleetState = {
      snapshot: {
        ...EMPTY_MANAGED_FLEET_SNAPSHOT,
        sessions: [sampleSession],
        pendingQueue: samplePending,
      },
      loading: false,
      error: null,
      reload: vi.fn(async () => undefined),
    };

    renderWithProviders(
      <>
        <ManagedFleetProviderTabs
          value="all"
          onChange={vi.fn()}
          localCount={1}
          managedCount={1}
          managedAttentionCount={1}
        />
        <ManagedFleetPendingQueue
          items={samplePending}
          searchQuery=""
          statusFilter="all"
          onOpenSession={vi.fn()}
        />
        <ManagedFleetSection
          fleet={fleet}
          statusFilter="all"
          searchQuery=""
          showSectionHeader={true}
          onOpenSession={vi.fn()}
        />
      </>,
      'zh-CN',
    );

    expect(container.textContent).toContain('全部');
    expect(container.textContent).toContain('本地');
    expect(container.textContent).toContain('托管');
    expect(container.textContent).toContain('前往处理');
    expect(container.textContent).toContain('1 个子 Agent');
    expect(container.textContent).toContain('1 个后台 Shell');
    expect(container.textContent).toContain('2 处未提交');
    expect(container.textContent).not.toContain('sessionsOverview.fleet.');
  });

  it.each([
    ['workspaces', '工作区列表'],
    ['worktrees', '工作树状态'],
    ['actions', '待处理操作'],
    ['tasks', '任务列表'],
    ['activity', '工具活动'],
    ['localGit', '共享本地 Git'],
  ] as const)(
    'renders the localized partial-warning label instead of raw token %s',
    (token, label) => {
      const fleet: ManagedFleetState = {
        snapshot: {
          ...EMPTY_MANAGED_FLEET_SNAPSHOT,
          sessions: [sampleSession],
          partialWarnings: [token],
        },
        loading: false,
        error: null,
        reload: vi.fn(async () => undefined),
      };
      renderWithProviders(
        <ManagedFleetSection
          fleet={fleet}
          statusFilter="all"
          searchQuery=""
          showSectionHeader={false}
          onOpenSession={vi.fn()}
        />,
        'zh-CN',
      );
      const warning = container.querySelector(
        '[data-web-shell-managed-partial-warning]',
      );
      expect(warning?.textContent).toContain(label);
      expect(warning?.textContent).not.toContain(token);
    },
  );

  it('shows only the error notice (not empty state) when loading failed with no sessions and retries on click', () => {
    const reload = vi.fn(async () => undefined);
    const fleet: ManagedFleetState = {
      snapshot: EMPTY_MANAGED_FLEET_SNAPSHOT,
      loading: false,
      error: new Error('boom'),
      reload,
    };
    renderWithProviders(
      <ManagedFleetSection
        fleet={fleet}
        statusFilter="all"
        searchQuery=""
        showSectionHeader={false}
        onOpenSession={vi.fn()}
      />,
    );
    expect(
      container.querySelector('[data-web-shell-managed-error]')?.textContent,
    ).toContain('boom');
    expect(
      container.querySelector('[data-web-shell-managed-empty]'),
    ).toBeNull();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-managed-error] button',
        )
        ?.click();
    });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('shows a decorative running ring until the session needs approval', () => {
    const renderSession = (session: ManagedFleetSessionItem) =>
      renderWithProviders(
        <ManagedFleetSection
          fleet={{
            snapshot: { ...EMPTY_MANAGED_FLEET_SNAPSHOT, sessions: [session] },
            loading: false,
            error: null,
            reload: vi.fn(async () => undefined),
          }}
          statusFilter="all"
          searchQuery=""
          showSectionHeader={false}
          onOpenSession={vi.fn()}
        />,
      );
    renderSession({
      ...sampleSession,
      status: 'running',
      pendingApprovals: [],
    });
    const running = container.querySelector(
      '[data-web-shell-managed-status="running"]',
    );
    expect(running?.textContent).toBe('Running');
    const ring = running?.querySelector('svg[aria-hidden="true"]');
    expect(ring?.querySelector('circle[stroke-opacity]')).toBeTruthy();
    expect(ring?.classList.contains('motion-reduce:animate-none')).toBe(true);

    renderSession(sampleSession);
    const approval = container.querySelector(
      '[data-web-shell-managed-status="needsApproval"]',
    );
    expect(approval?.querySelector('svg.lucide-shield-alert')).toBeTruthy();
    expect(approval?.querySelector('circle[stroke-opacity]')).toBeNull();
  });

  it('applies search and status filters to Managed rows and renders empty/loading/truncated states', () => {
    const errorSession: ManagedFleetSessionItem = {
      ...sampleSession,
      sessionId: 'ms-error-2',
      title: 'Managed failure case',
      status: 'error',
      pendingApprovals: [],
      pendingQuestions: [],
      tasks: EMPTY_MANAGED_TASK_BREAKDOWN,
      activity: undefined,
      git: undefined,
      isCurrent: false,
    };
    const fleet: ManagedFleetState = {
      snapshot: {
        ...EMPTY_MANAGED_FLEET_SNAPSHOT,
        sessions: [sampleSession, errorSession],
        truncated: true,
      },
      loading: false,
      error: null,
      reload: vi.fn(async () => undefined),
    };
    renderWithProviders(
      <ManagedFleetSection
        fleet={fleet}
        statusFilter="attention"
        searchQuery="failure"
        showSectionHeader={false}
        onOpenSession={vi.fn()}
      />,
    );
    expect(
      container.querySelector(
        '[data-web-shell-managed-fleet-row="ms-error-2"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[data-web-shell-managed-fleet-row="ms-owner-1"]',
      ),
    ).toBeNull();
    expect(
      container.querySelector('[data-web-shell-managed-truncated]')
        ?.textContent,
    ).toContain('2');

    renderWithProviders(
      <ManagedFleetSection
        fleet={{
          ...fleet,
          loading: true,
          snapshot: EMPTY_MANAGED_FLEET_SNAPSHOT,
        }}
        statusFilter="all"
        searchQuery=""
        showSectionHeader={false}
        onOpenSession={vi.fn()}
      />,
    );
    expect(
      container.querySelector('[data-web-shell-managed-loading]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-managed-empty]'),
    ).toBeNull();

    renderWithProviders(
      <ManagedFleetSection
        fleet={{
          ...fleet,
          snapshot: {
            ...EMPTY_MANAGED_FLEET_SNAPSHOT,
            sessions: [sampleSession],
          },
        }}
        statusFilter="all"
        searchQuery="does-not-exist"
        showSectionHeader={false}
        onOpenSession={vi.fn()}
      />,
    );
    expect(
      container.querySelector('[data-web-shell-managed-empty]')?.textContent,
    ).toContain('No Managed sessions match');
  });

  it('routes row open clicks, child task navigation, and shows task preview overflow', () => {
    const onOpenSession = vi.fn();
    const manyTasks = Array.from({ length: 6 }, (_, index) => ({
      taskId: `task-${index}`,
      kind: 'background_shell' as const,
      state: 'running',
      updatedAt: Date.now() - index * 1_000,
    }));
    const expandedSession: ManagedFleetSessionItem = {
      ...sampleSession,
      tasks: {
        ...EMPTY_MANAGED_TASK_BREAKDOWN,
        total: 30,
        activeTotal: 30,
        backgroundShells: 30,
        items: manyTasks.map((task, index) =>
          index === 0 ? { ...task, childSessionId: 'child-99' } : task,
        ),
      },
    };
    const fleet: ManagedFleetState = {
      snapshot: {
        ...EMPTY_MANAGED_FLEET_SNAPSHOT,
        sessions: [expandedSession],
      },
      loading: false,
      error: null,
      reload: vi.fn(async () => undefined),
    };
    renderWithProviders(
      <ManagedFleetSection
        fleet={fleet}
        statusFilter="all"
        searchQuery=""
        showSectionHeader={false}
        onOpenSession={onOpenSession}
      />,
    );
    const openBtn = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-managed-open="ms-owner-1"]',
    );
    act(() => {
      openBtn?.click();
    });
    expect(onOpenSession).toHaveBeenCalledWith('ms-owner-1', 'ws-1');

    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-managed-tasks-toggle="ms-owner-1"]',
    );
    expect(toggle?.textContent).toContain('Show tasks (30)');
    act(() => {
      toggle?.click();
    });
    expect(
      container.querySelector(
        '[data-web-shell-managed-tasks-more="ms-owner-1"]',
      )?.textContent,
    ).toContain('24');
    const childBtn = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-managed-task-open-child="child-99"]',
    );
    expect(childBtn).not.toBeNull();
    act(() => {
      childBtn?.click();
    });
    expect(onOpenSession).toHaveBeenCalledWith('child-99', 'ws-1');
  });

  it('preserves the remaining sibling action when a same-ID action disappears', () => {
    const sibling = { ...samplePending[0]!, actionSessionId: 'child-100' };
    const renderQueue = (items: ManagedFleetPendingItem[]) =>
      renderWithProviders(
        <ManagedFleetPendingQueue
          items={items}
          searchQuery=""
          statusFilter="all"
          onOpenSession={vi.fn()}
        />,
      );
    renderQueue([...samplePending, sibling]);
    const selector = '[data-web-shell-managed-pending-open]';
    const buttons = container.querySelectorAll(selector);
    expect(buttons).toHaveLength(2);
    renderQueue([sibling]);
    expect(container.querySelector(selector)).toBe(buttons[1]);
  });

  it('shows distinct accessible names for Managed tab attention and Respond buttons', () => {
    const secondPending: ManagedFleetPendingItem = {
      ...samplePending[0]!,
      actionId: 'act-2',
      ownerSessionId: 'ms-owner-2',
      sessionTitle: 'Second managed release',
    };
    renderWithProviders(
      <>
        <ManagedFleetProviderTabs
          value="all"
          onChange={vi.fn()}
          localCount={1}
          managedCount={2}
          managedAttentionCount={2}
        />
        <ManagedFleetPendingQueue
          items={[samplePending[0]!, secondPending]}
          searchQuery=""
          statusFilter="all"
          onOpenSession={vi.fn()}
        />
      </>,
    );
    const managedTab = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-fleet-provider-filter="managed"]',
    );
    expect(managedTab?.textContent).toContain('2 needing attention');
    const respondButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-managed-pending-open]',
      ),
    );
    expect(
      respondButtons.map((button) => button.getAttribute('aria-label')),
    ).toEqual([
      'Respond: Managed release build',
      'Respond: Second managed release',
    ]);
  });

  it('marks unenriched sessions and renders recovery reasons with an empty task breakdown', () => {
    const unenriched: ManagedFleetSessionItem = {
      ...sampleSession,
      tasksUnknown: true,
      recovery: {
        state: 'operator_required',
        reasonCode: 'recovery_evidence_unavailable',
        nextTurnAllowed: false,
      },
      git: {
        branch: 'feat/wt-clean',
        source: 'workspace',
        sharedLocalWorkspaceLabel: 'qwen-code',
        sharedLocalDirtyCount: 1,
        readOnlyPrs: [],
        hasPrNeedsAction: false,
        hasPrMergedPendingCleanup: false,
      },
      tasks: EMPTY_MANAGED_TASK_BREAKDOWN,
    };
    const fleet: ManagedFleetState = {
      snapshot: {
        ...EMPTY_MANAGED_FLEET_SNAPSHOT,
        sessions: [unenriched],
        enrichedSessionCount: 0,
        unenrichedSessionIds: new Set(['ms-owner-1']),
      },
      loading: false,
      error: null,
      reload: vi.fn(async () => undefined),
    };
    renderWithProviders(
      <>
        <ManagedFleetPendingQueue
          items={[]}
          searchQuery=""
          statusFilter="all"
          onOpenSession={vi.fn()}
        />
        <ManagedFleetSection
          fleet={fleet}
          statusFilter="all"
          searchQuery=""
          showSectionHeader={false}
          onOpenSession={vi.fn()}
        />
      </>,
      'zh-CN',
    );
    expect(
      container.querySelector('[data-web-shell-managed-enrichment-notice]')
        ?.textContent,
    ).toContain('1');
    expect(
      container.querySelector('[data-web-shell-managed-tasks-unknown]')
        ?.textContent,
    ).toContain('任务未检查');
    expect(
      container.querySelector('[data-web-shell-managed-tasks-truncated]'),
    ).toBeNull();
    expect(
      container.querySelector(
        '[data-web-shell-managed-task-pill="automation_run"]',
      ),
    ).toBeNull();
    const recoveryPill = container.querySelector(
      '[data-web-shell-managed-recovery="operator_required"]',
    );
    expect(recoveryPill?.textContent?.trim()).toBeTruthy();
    expect(
      recoveryPill?.getAttribute('data-web-shell-managed-recovery-reason'),
    ).toBe('recovery_evidence_unavailable');
    expect(
      container.querySelector('[data-web-shell-managed-shared-git]')
        ?.textContent,
    ).toContain('qwen-code');
    expect(
      container.querySelector('[data-web-shell-managed-tasks-toggle]'),
    ).toBeNull();
  });

  it('renders enriched task kinds, truncated-task notice, localized task states, and suppresses Stopping on settled tasks', () => {
    const enriched: ManagedFleetSessionItem = {
      ...sampleSession,
      tasksUnknown: false,
      recovery: undefined,
      tasks: {
        total: 5,
        activeTotal: 4,
        failedCount: 0,
        childAgents: 0,
        backgroundShells: 0,
        monitors: 1,
        workflows: 0,
        delegations: 1,
        automationRuns: 1,
        channelDeliveries: 1,
        other: 0,
        hasMore: true,
        items: [
          {
            taskId: 'task-auto',
            kind: 'automation_run',
            state: 'running',
            updatedAt: Date.now() - 1_000,
          },
          {
            taskId: 'task-channel',
            kind: 'channel_delivery',
            state: 'paused',
            updatedAt: Date.now() - 2_000,
          },
          {
            taskId: 'task-monitor',
            kind: 'monitor',
            state: 'future_state',
            updatedAt: Date.now() - 3_000,
          },
          {
            taskId: 'task-done',
            kind: 'background_shell',
            state: 'completed',
            stopRequested: true,
            updatedAt: Date.now() - 4_000,
          },
          {
            taskId: 'task-delegation',
            kind: 'session_delegation',
            state: 'running',
            target: { sessionId: 'target-1', workspaceId: 'workspace-b' },
            updatedAt: Date.now() - 5_000,
          },
        ],
      },
    };
    const fleet: ManagedFleetState = {
      snapshot: {
        ...EMPTY_MANAGED_FLEET_SNAPSHOT,
        sessions: [enriched],
      },
      loading: false,
      error: null,
      reload: vi.fn(async () => undefined),
    };
    const onOpenSession = vi.fn();
    renderWithProviders(
      <ManagedFleetSection
        fleet={fleet}
        statusFilter="all"
        searchQuery=""
        showSectionHeader={false}
        onOpenSession={onOpenSession}
      />,
      'zh-CN',
    );
    expect(
      container.querySelector('[data-web-shell-managed-enrichment-notice]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-web-shell-managed-tasks-unknown]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-web-shell-managed-tasks-truncated]')
        ?.textContent,
    ).toContain('还有更多任务未加载');
    expect(
      container.querySelector(
        '[data-web-shell-managed-task-pill="automation_run"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[data-web-shell-managed-task-pill="channel_delivery"]',
      ),
    ).not.toBeNull();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-managed-tasks-toggle="ms-owner-1"]',
        )
        ?.click();
    });
    const drawer = container.querySelector(
      '[data-web-shell-managed-tasks-drawer="ms-owner-1"]',
    );
    expect(drawer?.textContent).not.toContain('停止中');
    expect(
      container.querySelector(
        '[data-web-shell-managed-task-item="task-channel"]',
      )?.textContent,
    ).toContain('已暂停');
    expect(
      container.querySelector(
        '[data-web-shell-managed-task-item="task-monitor"]',
      )?.textContent,
    ).toContain('未知状态');
    expect(drawer?.textContent).not.toContain('future_state');
    expect(
      container.querySelector(
        '[data-web-shell-managed-task-item="task-delegation"]',
      )?.textContent,
    ).toContain('跨工作区委派');
    expect(
      container.querySelector(
        '[data-web-shell-managed-task-pill="session_delegation"]',
      )?.textContent,
    ).toBe('1 个委派');
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-managed-task-open-target="target-1"]',
        )
        ?.click();
    });
    expect(onOpenSession).toHaveBeenCalledWith('target-1', 'workspace-b');
  });

  it('renders reused read-only PRs without creating Managed-scoped attention ack records', () => {
    window.localStorage.clear();
    const observedAt = new Date(Date.now() - 5_000).toISOString();
    const prSession: ManagedFleetSessionItem = {
      ...sampleSession,
      sessionId: 'ms-ephemeral-42',
      pendingApprovals: [],
      pendingQuestions: [],
      tasks: EMPTY_MANAGED_TASK_BREAKDOWN,
      git: {
        branch: 'feat/managed-fleet-parity',
        source: 'workspace',
        sharedLocalWorkspaceLabel: 'qwen-code',
        sharedLocalDirtyCount: 1,
        readOnlyPrs: [
          {
            number: 20688,
            url: 'https://github.com/QwenLM/qwen-code/pull/20688',
            state: 'open',
            activity: {
              observedAt,
              checks: 'failing',
              failingChecksTotal: 1,
              latestComment: {
                id: 'comment-1',
                author: 'reviewer',
                body: 'Please check this',
                createdAt: new Date(Date.now() + 1_000).toISOString(),
              },
            },
          },
        ],
        hasPrNeedsAction: true,
        hasPrMergedPendingCleanup: false,
      },
    };
    const fleet: ManagedFleetState = {
      snapshot: {
        ...EMPTY_MANAGED_FLEET_SNAPSHOT,
        sessions: [prSession],
      },
      loading: false,
      error: null,
      reload: vi.fn(async () => undefined),
    };
    renderWithProviders(
      <ManagedFleetSection
        fleet={fleet}
        statusFilter="all"
        searchQuery=""
        showSectionHeader={false}
        onOpenSession={vi.fn()}
      />,
    );
    expect(
      container.querySelector('[data-web-shell-managed-readonly-pr]'),
    ).not.toBeNull();
    expect(
      window.localStorage.getItem('qwen.webShell.prAttentionAck.v1'),
    ).toBeNull();
  });

  it('omits empty signal strip for isolated worktree rows and tolerates non-finite timestamps', () => {
    const isolatedSession: ManagedFleetSessionItem = {
      ...sampleSession,
      sessionId: 'ms-isolated-1',
      status: 'idle',
      updatedAt: Number.NaN,
      pendingApprovals: [],
      pendingQuestions: [],
      tasks: EMPTY_MANAGED_TASK_BREAKDOWN,
      activity: undefined,
      git: {
        branch: 'feat/wt-clean',
        source: 'worktree',
        worktreeState: 'ready',
        sharedLocalWorkspaceLabel: 'qwen-code',
        readOnlyPrs: [],
        hasPrNeedsAction: false,
        hasPrMergedPendingCleanup: false,
      },
      isCurrent: false,
    };
    const fleet: ManagedFleetState = {
      snapshot: {
        ...EMPTY_MANAGED_FLEET_SNAPSHOT,
        sessions: [isolatedSession],
      },
      loading: false,
      error: null,
      reload: vi.fn(async () => undefined),
    };

    renderWithProviders(
      <ManagedFleetSection
        fleet={fleet}
        statusFilter="all"
        searchQuery=""
        showSectionHeader={false}
        onOpenSession={vi.fn()}
      />,
    );

    expect(
      container.querySelector(
        '[data-web-shell-managed-fleet-row="ms-isolated-1"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[data-web-shell-managed-signals="ms-isolated-1"]',
      ),
    ).toBeNull();
    expect(
      container.querySelector('[data-web-shell-managed-updated]')?.textContent,
    ).toBe('');
  });
});
