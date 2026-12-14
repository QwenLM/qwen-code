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
    expect(container.textContent).toContain('1 个子代理');
    expect(container.textContent).toContain('1 个后台命令');
    expect(container.textContent).toContain('2 处未提交');
    expect(container.textContent).not.toContain('sessionsOverview.fleet.');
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
