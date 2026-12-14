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
  const defaultFeatures = [
    'workspace_session_live_state',
    'workspace_session_live_state_batch',
    'standalone_sessions_v1',
  ];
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
    {
      cwd: '/work/live',
      displayName: 'live',
      primary: false,
      trusted: true,
      kind: 'live',
    },
  ];
  const connectionValue = {
    sessionId: 'run-0',
    workspaceCwd: '/work/qwen-code',
    sessionContext: { kind: 'workspace' as const, cwd: '/work/qwen-code' },
    capabilities: {
      features: [...defaultFeatures],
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
    defaultFeatures,
    primarySessions: [] as DaemonSessionSummary[],
    otherSessions: [] as DaemonSessionSummary[],
    otherLoading: false,
    notReadyCwds: [] as string[],
    otherHookEnabled: undefined as boolean | undefined,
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
  useOtherWorkspaceSessions: (enabled?: boolean) => {
    state.otherHookEnabled = enabled;
    return {
      sessions: enabled === false ? [] : state.otherSessions,
      loading: state.otherLoading,
      queriedCwds: ['/work/backend-api'],
      notReadyCwds: state.notReadyCwds,
      reload: state.reloadOther,
    };
  },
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
  state.otherLoading = false;
  state.notReadyCwds = [];
  state.otherHookEnabled = undefined;
  state.connectionValue.capabilities.features = [...state.defaultFeatures];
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

    const stopLabels = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="live-monitor-card-stop"]',
      ),
    ).map((el) => el.getAttribute('aria-label'));
    expect(stopLabels).toContain('Stop Slice Worker A');
    expect(stopLabels).toContain('Stop API Deploy');
    expect(new Set(stopLabels).size).toBe(stopLabels.length);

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
    expect(onOpenSession).toHaveBeenCalledWith('child-1', '/work/qwen-code');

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

  it('treats loading and not-ready cross-workspace catalogs as incomplete instead of empty', () => {
    state.otherLoading = true;
    mountMonitor();
    expect(
      container.querySelector('[data-testid="monitor-empty-state"]'),
    ).toBeNull();
    expect(container.querySelectorAll('.animate-pulse')).toHaveLength(8);

    state.otherLoading = false;
    state.notReadyCwds = ['/work/backend-api'];
    mountMonitor();
    expect(
      container.querySelector('[data-testid="monitor-empty-state"]'),
    ).toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Failed to load sessions.',
    );
  });

  it('locks other-workspace and standalone fetching when a workspace cwd is locked', async () => {
    state.primarySessions = [
      makeSession('locked-1', { hasActivePrompt: true }),
    ];
    state.otherSessions = [
      makeSession('foreign-1', {
        workspaceCwd: '/work/backend-api',
        hasActivePrompt: true,
      }),
    ];
    state.listStandalonePage.mockResolvedValue({
      sessions: [
        {
          sessionId: 'solo-locked',
          displayName: 'Solo locked',
          hasActivePrompt: true,
        },
      ],
      nextCursor: undefined,
    });

    mountMonitor({ workspaceCwd: '/work/qwen-code' });
    await act(async () => {
      await Promise.resolve();
    });

    expect(state.otherHookEnabled).toBe(false);
    expect(state.listStandalonePage).not.toHaveBeenCalled();
    expect(
      Array.from(
        container.querySelectorAll('[data-testid="live-monitor-card"]'),
      ).map((el) => el.getAttribute('data-session-id')),
    ).toEqual(['locked-1']);
  });

  it('does not fetch standalone sessions when the daemon lacks the capability', async () => {
    state.connectionValue.capabilities.features = [
      'workspace_session_live_state',
      'workspace_session_live_state_batch',
    ];
    state.primarySessions = [
      makeSession('hosted-1', { hasActivePrompt: true }),
    ];
    mountMonitor();
    await act(async () => {
      await Promise.resolve();
    });
    expect(state.listStandalonePage).not.toHaveBeenCalled();
    expect(
      Array.from(
        container.querySelectorAll('[data-testid="live-monitor-card"]'),
      ).map((el) => el.getAttribute('data-session-id')),
    ).toEqual(['hosted-1']);
  });

  it('excludes standalone cards from split selection and hides their checkbox', async () => {
    state.listStandalonePage.mockResolvedValue({
      sessions: [
        {
          sessionId: 'solo-1',
          displayName: 'Solo scratchpad',
          isWaitingForPermission: true,
          updatedAt: '2026-12-14T11:00:00.000Z',
        },
      ],
      nextCursor: undefined,
    });
    state.primarySessions = [
      makeSession('hosted-1', { hasActivePrompt: true }),
    ];
    const onOpenSplit = vi.fn();
    mountMonitor({ onOpenSplit });
    await act(async () => {
      await Promise.resolve();
    });

    const soloCard = container.querySelector<HTMLElement>(
      '[data-session-id="solo-1"]',
    );
    expect(soloCard).not.toBeNull();
    expect(soloCard!.querySelector('[role="checkbox"]')).toBeNull();
    expect(container.querySelectorAll('[role="checkbox"]')).toHaveLength(1);

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="monitor-open-top-split"]',
        )!
        .click();
    });
    expect(onOpenSplit).toHaveBeenCalledTimes(1);
    expect(onOpenSplit.mock.calls[0]![0]).toEqual(['hosted-1']);
  });

  it('keeps fetched standalone pages on a later page failure and warns, then clears stale cards when capability disappears', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    state.listStandalonePage
      .mockResolvedValueOnce({
        sessions: [
          {
            sessionId: 'solo-page-1',
            displayName: 'Solo page one',
            hasActivePrompt: true,
            updatedAt: '2026-12-14T10:00:00.000Z',
          },
        ],
        nextCursor: 'cursor-2',
      })
      .mockRejectedValueOnce(new Error('page two exploded'));

    mountMonitor();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(warnSpy).toHaveBeenCalledWith(
      '[LiveMonitorGrid] failed to list standalone sessions:',
      expect.any(Error),
    );
    expect(
      container.querySelector('[data-session-id="solo-page-1"]'),
    ).not.toBeNull();

    state.connectionValue.capabilities.features = [
      'workspace_session_live_state',
      'workspace_session_live_state_batch',
    ];
    mountMonitor();
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-session-id="solo-page-1"]'),
    ).toBeNull();
    warnSpy.mockRestore();
  });

  it('delegates live-workspace classification to the host and shows unresolved-thread PR chips', () => {
    state.primarySessions = [
      makeSession('live-1', {
        workspaceCwd: '/work/live',
        displayName: 'Live session',
        hasActivePrompt: true,
        prs: [
          {
            number: 901,
            url: 'https://github.com/QwenLM/qwen-code/pull/901',
            state: 'open',
            activity: {
              observedAt: '2026-12-14T10:00:00.000Z',
              checks: 'passing',
              unresolvedReviewThreads: 3,
            },
          },
        ],
      }),
      makeSession('thread-1', {
        displayName: 'One thread',
        hasActivePrompt: true,
        prs: [
          {
            number: 902,
            url: 'https://github.com/QwenLM/qwen-code/pull/902',
            state: 'open',
            activity: {
              observedAt: '2026-12-14T10:00:00.000Z',
              checks: 'passing',
              unresolvedReviewThreads: 1,
            },
          },
        ],
      }),
    ];
    const { onOpenSession } = mountMonitor();

    expect(container.textContent).toContain('3 threads');
    expect(container.textContent).toContain('1 thread');

    act(() => {
      container
        .querySelector<HTMLElement>('[data-session-id="live-1"]')!
        .querySelector<HTMLButtonElement>(
          '[data-testid="live-monitor-card-open"]',
        )!
        .click();
    });
    expect(onOpenSession).toHaveBeenCalledWith('live-1', '/work/live');
  });
});
