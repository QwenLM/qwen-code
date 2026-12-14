// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonSessionSummary,
  DaemonStandaloneSessionSummary,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { DaemonAvailabilityContext } from '../../daemon/availability-context';

const state = vi.hoisted(() => {
  const cancelMock = vi.fn(async () => {});
  const subscribeEventsMock = vi.fn(() => {
    throw new Error('LiveMonitorGrid must not open per-session SSE streams');
  });
  const listStandalonePage = vi.fn(async () => ({
    sessions: [] as DaemonStandaloneSessionSummary[],
    nextCursor: undefined as string | undefined,
  }));
  const workspaces = [
    {
      cwd: '/work/qwen-code',
      displayName: 'qwen-code',
      primary: true,
      trusted: true,
    },
    {
      cwd: '/work/backend-api',
      displayName: 'backend-api',
      primary: false,
      trusted: true,
    },
  ];
  const connectionValue = {
    sessionId: 'run-0',
    workspaceCwd: '/work/qwen-code',
    sessionContext: { kind: 'workspace' as const, cwd: '/work/qwen-code' },
    capabilities: {
      features: [
        'workspace_session_live_state',
        'workspace_session_live_state_batch',
        'standalone_sessions_v1',
      ],
      workspaces,
    },
  };
  const workspaceValue = {
    capabilities: {
      workspaceCwd: '/work/qwen-code',
      workspaces,
    },
    client: {
      cancel: cancelMock,
      subscribeEvents: subscribeEventsMock,
      listStandaloneSessionsPage: listStandalonePage,
      getSessionsLiveState: vi.fn(),
    },
  };
  return {
    primarySessions: [] as DaemonSessionSummary[],
    otherSessions: [] as DaemonSessionSummary[],
    cancelMock,
    subscribeEventsMock,
    reloadPrimary: vi.fn(async () => []),
    reloadOther: vi.fn(async () => {}),
    listStandalonePage,
    connectionValue,
    workspaceValue,
  };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => state.connectionValue,
  useWorkspace: () => state.workspaceValue,
}));

vi.mock('../../hooks/useScopedSessions', () => ({
  useScopedSessions: () => ({
    sessions: state.primarySessions,
    loading: false,
    error: undefined,
    reload: state.reloadPrimary,
  }),
}));

vi.mock('../../hooks/useOtherWorkspaceSessions', () => ({
  useOtherWorkspaceSessions: () => ({
    sessions: state.otherSessions,
    loading: false,
    queriedCwds: ['/work/backend-api'],
    notReadyCwds: [],
    reload: state.reloadOther,
  }),
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWorkspaceLiveStateCoverage: () => ({
    isEnabled: () => true,
  }),
}));

vi.mock('../../session-catalog/workspace-session-live-state', () => ({
  useWorkspaceSessionLiveState: () => undefined,
}));

const { LiveMonitorGrid } = await import('./LiveMonitorGrid');

function makeSession(
  id: string,
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: id,
    workspaceCwd: '/work/qwen-code',
    displayName: `Task ${id}`,
    updatedAt: '2026-12-14T10:00:00.000Z',
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  state.primarySessions = [];
  state.otherSessions = [];
  state.cancelMock.mockReset().mockResolvedValue(undefined);
  state.subscribeEventsMock.mockClear();
  state.reloadPrimary.mockClear();
  state.reloadOther.mockClear();
  state.listStandalonePage.mockReset().mockResolvedValue({
    sessions: [],
    nextCursor: undefined,
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const availabilityStub = {
  getSnapshot: () => 'available',
  subscribe: () => () => {},
} as never;

function mountMonitor(
  props: {
    language?: 'en' | 'zh-CN';
    onOpenSession?: ReturnType<typeof vi.fn>;
    onOpenSplit?: ReturnType<typeof vi.fn>;
    workspaceCwd?: string;
  } = {},
) {
  const onOpenSession = props.onOpenSession ?? vi.fn();
  const onOpenSplit = props.onOpenSplit;
  act(() => {
    root.render(
      <I18nProvider language={props.language ?? 'en'}>
        <DaemonAvailabilityContext.Provider value={availabilityStub}>
          <LiveMonitorGrid
            onOpenSession={onOpenSession}
            onOpenSplit={onOpenSplit}
            workspaceCwd={props.workspaceCwd}
          />
        </DaemonAvailabilityContext.Provider>
      </I18nProvider>,
    );
  });
  return { onOpenSession, onOpenSplit };
}

describe('LiveMonitorGrid', () => {
  it('renders 18 concurrent active cards in attention-first order with zero SSE subscriptions', () => {
    state.primarySessions = [
      makeSession('idle-a', { updatedAt: '2026-12-14T11:00:00.000Z' }),
      makeSession('bg-1', { hasRunningBackgroundTasks: true }),
      makeSession('err-1', {
        hasTurnError: true,
        turnError: { message: 'Upstream 503' },
      }),
      makeSession('ask-1', { isWaitingForUserQuestion: true }),
      makeSession('perm-1', {
        isWaitingForPermission: true,
        prs: [
          {
            number: 404,
            url: 'https://github.com/QwenLM/qwen-code/pull/404',
            state: 'open',
            activity: {
              observedAt: '2026-12-14T10:00:00.000Z',
              checks: 'failing',
              failingChecksTotal: 2,
            },
          },
        ],
      }),
      ...Array.from({ length: 10 }, (_, idx) =>
        makeSession(`run-${idx}`, {
          hasActivePrompt: true,
          pendingPromptCount: idx === 0 ? 3 : 1,
          updatedAt: `2026-12-14T10:${String(10 + idx).padStart(2, '0')}:00.000Z`,
        }),
      ),
    ];
    state.otherSessions = Array.from({ length: 4 }, (_, idx) =>
      makeSession(`api-${idx}`, {
        workspaceCwd: '/work/backend-api',
        hasActivePrompt: true,
      }),
    );

    const onOpenSplit = vi.fn();
    mountMonitor({ onOpenSplit });

    expect(state.subscribeEventsMock).not.toHaveBeenCalled();

    const cards = Array.from(
      container.querySelectorAll<HTMLElement>(
        '[data-testid="live-monitor-card"]',
      ),
    );
    expect(cards).toHaveLength(18);
    expect(
      cards.slice(0, 3).map((el) => el.getAttribute('data-session-id')),
    ).toEqual(['perm-1', 'ask-1', 'err-1']);
    expect(container.textContent).toContain('#404');
    expect(container.textContent).toContain('CI failed (2)');
    expect(container.textContent).toContain('Upstream 503');
    expect(container.textContent).toContain('2 queued');

    const topSplitBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="monitor-open-top-split"]',
    );
    expect(topSplitBtn).not.toBeNull();
    act(() => topSplitBtn!.click());
    expect(onOpenSplit).toHaveBeenCalledTimes(1);
    expect(onOpenSplit.mock.calls[0]![0]).toHaveLength(6);
    expect(onOpenSplit.mock.calls[0]![0].slice(0, 3)).toEqual([
      'perm-1',
      'ask-1',
      'err-1',
    ]);
  });

  it('switches views (attention, workspace, lineage), focuses a family, opens sessions, and stops active turns', async () => {
    state.primarySessions = [
      makeSession('parent-1', {
        displayName: 'Fleet Coordinator',
        updatedAt: '2026-12-14T09:00:00.000Z',
      }),
      makeSession('child-1', {
        displayName: 'Slice Worker A',
        parentSessionId: 'parent-1',
        hasActivePrompt: true,
      }),
      makeSession('child-done', {
        displayName: 'Slice Worker Done',
        parentSessionId: 'parent-1',
      }),
      makeSession('err-2', {
        displayName: 'Broken Migration',
        hasTurnError: true,
        turnError: { message: 'Timeout' },
      }),
    ];
    state.otherSessions = [
      makeSession('api-run', {
        workspaceCwd: '/work/backend-api',
        displayName: 'API Deploy',
        hasActivePrompt: true,
      }),
    ];

    const { onOpenSession } = mountMonitor();

    // Switch to attention view
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="monitor-view-attention"]',
        )!
        .click();
    });
    expect(
      Array.from(
        container.querySelectorAll('[data-testid="live-monitor-card"]'),
      ).map((el) => el.getAttribute('data-session-id')),
    ).toEqual(['err-2']);

    // Switch to workspace view
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="monitor-view-workspace"]',
        )!
        .click();
    });
    expect(
      container.querySelectorAll('[data-testid="monitor-workspace-group"]'),
    ).toHaveLength(2);

    // Focus lineage from child card
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="monitor-view-active"]',
        )!
        .click();
    });
    const childCard = container.querySelector<HTMLElement>(
      '[data-session-id="child-1"]',
    )!;
    act(() => {
      childCard
        .querySelector<HTMLButtonElement>(
          '[data-testid="live-monitor-card-lineage"]',
        )!
        .click();
    });
    expect(
      container.querySelector('[data-testid="monitor-lineage-focus-bar"]'),
    ).not.toBeNull();
    expect(
      container.querySelectorAll('[data-testid="monitor-lineage-cluster"]'),
    ).toHaveLength(1);
    expect(
      container.querySelector('[data-session-id="parent-1"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-session-id="child-done"]'),
    ).not.toBeNull();

    // Open session from card
    act(() => {
      container
        .querySelector<HTMLElement>('[data-session-id="child-1"]')!
        .querySelector<HTMLButtonElement>(
          '[data-testid="live-monitor-card-open"]',
        )!
        .click();
    });
    expect(onOpenSession).toHaveBeenCalledWith('child-1', '/work/qwen-code', {
      kind: 'workspace',
      cwd: '/work/qwen-code',
    });

    // Stop active turn
    await act(async () => {
      container
        .querySelector<HTMLElement>('[data-session-id="child-1"]')!
        .querySelector<HTMLButtonElement>(
          '[data-testid="live-monitor-card-stop"]',
        )!
        .click();
    });
    expect(state.cancelMock).toHaveBeenCalledWith('child-1', undefined, {
      cancelReason: 'user',
    });
  });

  it('caps manual split selection at 6 cards and renders localized zh-CN copy', () => {
    state.primarySessions = Array.from({ length: 8 }, (_, idx) =>
      makeSession(`s-${idx}`, {
        displayName: `并发任务 ${idx}`,
        hasActivePrompt: true,
      }),
    );

    const onOpenSplit = vi.fn();
    mountMonitor({ language: 'zh-CN', onOpenSplit });

    expect(container.textContent).toContain('全部活跃');
    expect(container.textContent).toContain('异常与待干预');
    expect(container.textContent).toContain('按工作区分组');
    expect(container.textContent).toContain('父子任务聚合');

    const checkboxes = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="checkbox"]'),
    );
    expect(checkboxes).toHaveLength(8);
    for (let i = 0; i < 6; i += 1) {
      act(() => checkboxes[i]!.click());
    }
    expect(checkboxes[6]!.disabled).toBe(true);
    expect(container.textContent).toContain('已选 6/6');

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="monitor-open-selected-split"]',
        )!
        .click();
    });
    expect(onOpenSplit).toHaveBeenCalledTimes(1);
    expect(onOpenSplit.mock.calls[0]![0]).toHaveLength(6);
  });

  it('toggles idle sessions, filters by search query, reports stop failures, and keeps mobile touch targets', async () => {
    state.primarySessions = [
      makeSession('run-alpha', {
        displayName: 'Auth migration',
        hasActivePrompt: true,
      }),
      makeSession('idle-beta', {
        displayName: 'Archive cleanup',
      }),
    ];
    state.cancelMock.mockRejectedValueOnce(new Error('session already ended'));

    mountMonitor();

    // Idle hidden by default
    expect(
      container.querySelectorAll('[data-testid="live-monitor-card"]'),
    ).toHaveLength(1);

    // Reveal idle sessions
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="monitor-toggle-idle"]',
        )!
        .click();
    });
    expect(
      container.querySelectorAll('[data-testid="live-monitor-card"]'),
    ).toHaveLength(2);

    // Search filters visible cards
    const input = container.querySelector<HTMLInputElement>(
      '[data-testid="monitor-search-input"]',
    )!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(input, 'Auth');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(
      container.querySelectorAll('[data-testid="live-monitor-card"]'),
    ).toHaveLength(1);

    // Stop failure surfaces alert banner and keeps >=44px mobile touch class
    const stopBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="live-monitor-card-stop"]',
    )!;
    expect(stopBtn.className).toContain('min-h-11');
    await act(async () => {
      stopBtn.click();
    });
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Failed to stop turn.');
    expect(alert?.textContent).toContain('session already ended');
  });
});
