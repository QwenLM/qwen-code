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
  DaemonCapabilities,
  DaemonClient,
  DaemonSessionListPage,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { I18nProvider, loadLanguage, type WebShellLanguage } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// Vaul/Radix Drawer uses ResizeObserver & PointerEvent/matchMedia in jsdom.
if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
if (typeof window.matchMedia !== 'function') {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

const { workspaceRef, mockClient } = vi.hoisted(() => {
  const workspaces: DaemonWorkspaceCapability[] = [
    {
      id: 'ws-a',
      cwd: '/repo/alpha',
      displayName: 'Alpha',
      primary: true,
      trusted: true,
    },
    {
      id: 'ws-b',
      cwd: '/repo/beta',
      displayName: 'Beta',
      primary: false,
      trusted: true,
    },
    {
      id: 'ws-u',
      cwd: '/repo/untrusted',
      displayName: 'Untrusted',
      primary: false,
      trusted: false,
    },
  ];
  const pagesByCwd = new Map<string, DaemonSessionListPage>();
  const respondToSessionPermission = vi.fn(async () => true);
  const respondToPermission = vi.fn(async () => true);
  const sessionStatus = vi.fn(async () => ({
    sessionId: 's-hydr',
    workspaceCwd: '/repo/beta',
    displayName: 'Hydrated Task',
    isWaitingForPermission: true,
    pendingInteractions: [
      {
        kind: 'permission' as const,
        requestId: 'req-hydr',
        action: {
          title: 'Bash: git status',
          type: 'execute',
          input: { command: 'git status' },
        },
        options: [
          { optionId: 'allow_once', label: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', label: 'Deny', kind: 'reject_once' },
        ],
      },
    ],
  }));
  const listWorkspaceSessionsPage = vi.fn(async (cwd?: string) => {
    const target = cwd || '/repo/alpha';
    return (
      pagesByCwd.get(target) ?? {
        v: 1,
        workspaceCwd: target,
        sessions: [],
        hasMore: false,
      }
    );
  });
  const workspaceByCwd = vi.fn((cwd: string) => ({
    listWorkspaceSessionsPage: () => listWorkspaceSessionsPage(cwd),
  }));
  const mockClient = {
    listWorkspaceSessionsPage,
    workspaceByCwd,
    respondToSessionPermission,
    respondToPermission,
    sessionStatus,
    __pagesByCwd: pagesByCwd,
  };
  const workspaceRef: {
    current: {
      client: DaemonClient;
      workspaceCwd: string;
      capabilities: DaemonCapabilities;
    };
  } = {
    current: {
      client: mockClient as unknown as DaemonClient,
      workspaceCwd: '/repo/alpha',
      capabilities: {
        v: 1,
        version: '0.30.0',
        workspaceCwd: '/repo/alpha',
        workspaces,
        features: ['session_permission_vote'],
      },
    },
  };
  return { workspaceRef, mockClient };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/web-shell/daemon-react-sdk')
    >();
  return {
    ...actual,
    useWorkspace: () => workspaceRef.current,
  };
});

const { AttentionQueueCoordinator } = await import('./TriageWorkspaceMount');

async function seedWorkspacePage(
  cwd: string,
  sessions: DaemonSessionSummary[],
) {
  mockClient.__pagesByCwd.set(cwd, {
    v: 1,
    workspaceCwd: cwd,
    sessions,
    hasMore: false,
  });
  const store = getSessionCatalogStore(workspaceRef.current.client);
  await store.loadOnce({
    routeKind: 'legacy',
    workspaceCwd: cwd,
    options: { archiveState: 'active' },
  });
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe('AttentionQueueCoordinator DOM behavior', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.clearAllMocks();
    mockClient.__pagesByCwd.clear();
    getSessionCatalogStore(workspaceRef.current.client).dispose();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    getSessionCatalogStore(workspaceRef.current.client).dispose();
    container.remove();
  });

  async function renderCoordinator(
    props: {
      language?: WebShellLanguage;
      lockedWorkspaceCwd?: string;
      onOpenSession?: (sessionId: string, workspaceCwd: string) => void;
      onOpenPrTriage?: () => void;
    } = {},
  ) {
    const lang = props.language ?? 'en';
    await loadLanguage(lang);
    const onOpenSession = props.onOpenSession ?? vi.fn();
    const onOpenPrTriage = props.onOpenPrTriage ?? vi.fn();
    act(() => {
      root.render(
        <WebShellPortalRootContext.Provider value={container}>
          <I18nProvider language={lang}>
            <AttentionQueueCoordinator
              enabled={true}
              lockedWorkspaceCwd={props.lockedWorkspaceCwd}
              onOpenSession={onOpenSession}
              onOpenPrTriage={onOpenPrTriage}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });
    await flush();
    return { onOpenSession, onOpenPrTriage };
  }

  it('renders zero DOM footprint when no blockers exist across loaded workspaces', async () => {
    await seedWorkspacePage('/repo/alpha', [
      {
        sessionId: 's-idle',
        workspaceCwd: '/repo/alpha',
        displayName: 'Quiet chat',
      },
    ]);
    await renderCoordinator();
    expect(
      container.querySelector('[data-testid="attention-queue-bar"]'),
    ).toBeNull();
    expect(container.textContent).toBe('');
  });

  it('aggregates blockers across trusted workspaces, excludes untrusted/out-of-lock workspaces, and approves in-place with auto-advance', async () => {
    await seedWorkspacePage('/repo/alpha', [
      {
        sessionId: 's-err',
        workspaceCwd: '/repo/alpha',
        displayName: 'Build job',
        hasTurnError: true,
        turnError: { message: 'Compilation failed' },
        updatedAt: '2026-12-14T10:00:00.000Z',
      },
    ]);
    await seedWorkspacePage('/repo/beta', [
      {
        sessionId: 's-hydr',
        workspaceCwd: '/repo/beta',
        displayName: 'Hydrated Task',
        isWaitingForPermission: true,
        updatedAt: '2026-12-14T11:00:00.000Z',
      },
    ]);
    await seedWorkspacePage('/repo/untrusted', [
      {
        sessionId: 's-secret',
        workspaceCwd: '/repo/untrusted',
        displayName: 'Untrusted secret',
        isWaitingForPermission: true,
      },
    ]);

    const { onOpenSession } = await renderCoordinator();
    const bar = container.querySelector('[data-testid="attention-queue-bar"]');
    expect(bar).not.toBeNull();
    // 2 trusted blockers only (untrusted excluded)
    expect(bar?.textContent).toContain('2 needing attention');
    expect(
      container.querySelector('[data-testid="attention-chip-permission"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="attention-chip-turn_error"]'),
    ).not.toBeNull();

    // Open Queue Mode drawer
    const openBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="attention-queue-open-btn"]',
    );
    expect(openBtn?.className).toContain('min-h-[44px]');
    act(() => openBtn?.click());
    await flush();

    // Item 1 (permission) hydrated lazily via sessionStatus
    expect(mockClient.sessionStatus).toHaveBeenCalledWith('s-hydr');
    expect(
      container.querySelector('[data-testid="attention-queue-progress"]')
        ?.textContent,
    ).toBe('1 of 2');
    expect(
      container.querySelector('[data-testid="attention-permission-card"]')
        ?.textContent,
    ).toContain('Bash: git status');

    // Approve in-place
    const allowBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="attention-permission-option-allow_once"]',
    );
    expect(allowBtn?.className).toContain('min-h-[44px]');
    await act(async () => {
      allowBtn?.click();
      await Promise.resolve();
    });
    await flush();

    expect(mockClient.respondToSessionPermission).toHaveBeenCalledWith(
      's-hydr',
      'req-hydr',
      { outcome: { outcome: 'selected', optionId: 'allow_once' } },
    );

    // Auto-advanced to item 2 (turn_error on /repo/alpha)
    expect(
      container.querySelector('[data-testid="attention-queue-progress"]')
        ?.textContent,
    ).toBe('1 of 1');
    expect(
      container.querySelector('[data-testid="attention-error-card"]')
        ?.textContent,
    ).toContain('Compilation failed');

    // Jump to session passes exact cross-workspace cwd
    const jumpBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="attention-open-session-btn"]',
    );
    act(() => jumpBtn?.click());
    expect(onOpenSession).toHaveBeenCalledWith('s-err', '/repo/alpha');
  });

  it('supports skip and restore-skipped in Queue Mode and isolates lockedWorkspaceCwd', async () => {
    await seedWorkspacePage('/repo/alpha', [
      {
        sessionId: 's-q',
        workspaceCwd: '/repo/alpha',
        displayName: 'Clarify API',
        isWaitingForUserQuestion: true,
        pendingInteractions: [
          {
            kind: 'user_question',
            requestId: 'q-1',
            questions: [{ header: 'Scope', question: 'Keep legacy endpoint?' }],
          },
        ],
      },
    ]);
    await seedWorkspacePage('/repo/beta', [
      {
        sessionId: 's-beta',
        workspaceCwd: '/repo/beta',
        displayName: 'Beta blocker',
        hasTurnError: true,
      },
    ]);

    await renderCoordinator({ lockedWorkspaceCwd: '/repo/alpha' });
    const bar = container.querySelector('[data-testid="attention-queue-bar"]');
    expect(bar?.textContent).toContain('1 needing attention');

    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="attention-queue-open-btn"]',
        )
        ?.click(),
    );
    await flush();

    expect(
      container.querySelector('[data-testid="attention-question-card"]')
        ?.textContent,
    ).toContain('Keep legacy endpoint?');

    // Skip single item -> shows skipped empty state with restore button
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="attention-skip-btn"]')
        ?.click(),
    );
    await flush();
    expect(
      container.querySelector('[data-testid="attention-queue-empty-state"]')
        ?.textContent,
    ).toContain('1 item skipped');

    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="attention-restore-skipped-btn"]',
        )
        ?.click(),
    );
    await flush();
    expect(
      container.querySelector('[data-testid="attention-question-card"]'),
    ).not.toBeNull();
  });

  it('renders localized zh-CN copy in bar and drawer', async () => {
    await seedWorkspacePage('/repo/alpha', [
      {
        sessionId: 's-pr-zh',
        workspaceCwd: '/repo/alpha',
        displayName: '修复路由',
        prs: [
          {
            number: 88,
            url: 'https://github.com/QwenLM/qwen-code/pull/88',
            state: 'open',
            activity: {
              observedAt: '2026-12-14T10:00:00.000Z',
              reviewDecision: 'changes_requested',
              unresolvedReviewThreads: 2,
            },
          },
        ],
      },
    ]);

    await renderCoordinator({ language: 'zh-CN' });
    const bar = container.querySelector('[data-testid="attention-queue-bar"]');
    expect(bar?.textContent).toContain('待处理 1 项');
    expect(bar?.textContent).toContain('PR 决策（1）');
    expect(bar?.textContent).toContain('PR 作战室');

    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="attention-chip-pr_decision"]',
        )
        ?.click(),
    );
    await flush();

    const drawer = container.querySelector(
      '[data-testid="attention-queue-drawer"]',
    );
    expect(drawer?.textContent).toContain('待我处理队列');
    expect(drawer?.textContent).toContain('第 1 / 1 项');
    expect(drawer?.textContent).toContain('PR #88 需决策');
  });

  it('wakes immediately on live-state permission updates, supports in-place reject with auto-advance, and opens PR Triage from bar', async () => {
    await seedWorkspacePage('/repo/alpha', [
      {
        sessionId: 's-live-perm',
        workspaceCwd: '/repo/alpha',
        displayName: 'Live deploy',
        updatedAt: '2026-12-14T11:00:00.000Z',
        prs: [
          {
            number: 99,
            url: 'https://github.com/QwenLM/qwen-code/pull/99',
            state: 'open',
            activity: {
              observedAt: '2026-12-14T11:00:00.000Z',
              mergeable: 'conflicting',
            },
          },
        ],
      },
    ]);

    mockClient.sessionStatus.mockResolvedValueOnce({
      sessionId: 's-live-perm',
      workspaceCwd: '/repo/alpha',
      displayName: 'Live deploy',
      isWaitingForPermission: true,
      pendingInteractions: [
        {
          kind: 'permission',
          requestId: 'req-deny-1',
          action: {
            title: 'Bash: rm -rf /tmp/demo',
            type: 'execute',
            input: { command: 'rm -rf /tmp/demo' },
          },
          options: [
            { optionId: 'allow_once', label: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', label: 'Deny', kind: 'reject_once' },
          ],
        },
      ],
    });

    const { onOpenPrTriage } = await renderCoordinator();
    // Initially only 1 blocker (PR conflict)
    expect(
      container.querySelector('[data-testid="attention-queue-bar"]')
        ?.textContent,
    ).toContain('1 needing attention');

    // Push a live-state update flipping isWaitingForPermission=true
    const store = getSessionCatalogStore(workspaceRef.current.client);
    const listingCallsBefore =
      mockClient.listWorkspaceSessionsPage.mock.calls.length;
    act(() => {
      store.applyLiveState('/repo/alpha', [
        {
          sessionId: 's-live-perm',
          clientCount: 1,
          hasActivePrompt: true,
          isWaitingForPermission: true,
          isWaitingForUserQuestion: false,
        },
      ]);
    });
    await flush();

    // Waking must stay passive: no listing refetch on a live-state flip.
    expect(mockClient.listWorkspaceSessionsPage.mock.calls.length).toBe(
      listingCallsBefore,
    );
    expect(
      container.querySelector('[data-testid="attention-queue-bar"]')
        ?.textContent,
    ).toContain('2 needing attention');

    // Direct PR Triage shortcut on bar
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="attention-open-pr-triage-btn"]',
        )
        ?.click(),
    );
    expect(onOpenPrTriage).toHaveBeenCalledTimes(1);

    // Open drawer -> card 1 is permission, reject it -> auto-advances to PR decision
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="attention-queue-open-btn"]',
        )
        ?.click(),
    );
    await flush();

    const denyBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="attention-permission-option-reject_once"]',
    );
    expect(denyBtn).not.toBeNull();
    await act(async () => {
      denyBtn?.click();
      await Promise.resolve();
    });
    await flush();

    expect(mockClient.respondToSessionPermission).toHaveBeenCalledWith(
      's-live-perm',
      'req-deny-1',
      { outcome: { outcome: 'selected', optionId: 'reject_once' } },
    );
    expect(
      container.querySelector('[data-testid="attention-pr-card"]')?.textContent,
    ).toContain('PR #99');
  });

  it('keeps an in-flight detail hydration alive across unrelated live-state ticks', async () => {
    await seedWorkspacePage('/repo/beta', [
      {
        sessionId: 's-hydr',
        workspaceCwd: '/repo/beta',
        displayName: 'Hydrated Task',
        isWaitingForPermission: true,
        updatedAt: '2026-12-14T11:00:00.000Z',
      },
    ]);

    // Hold the detail read open so a live-state tick lands mid-flight.
    let resolveStatus: ((value: unknown) => void) | undefined;
    mockClient.sessionStatus.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStatus = resolve;
        }) as ReturnType<typeof mockClient.sessionStatus>,
    );

    await renderCoordinator();
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="attention-queue-open-btn"]',
        )
        ?.click(),
    );
    await flush();
    expect(mockClient.sessionStatus).toHaveBeenCalledTimes(1);

    // An unrelated volatile patch rebuilds the queue items while the read is
    // still in flight; it must not discard the pending hydration.
    const store = getSessionCatalogStore(workspaceRef.current.client);
    act(() => {
      store.applyLiveState('/repo/beta', [
        {
          sessionId: 's-hydr',
          clientCount: 2,
          hasActivePrompt: true,
          isWaitingForPermission: true,
          isWaitingForUserQuestion: false,
        },
      ]);
    });
    await flush();
    expect(mockClient.sessionStatus).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveStatus?.({
        sessionId: 's-hydr',
        workspaceCwd: '/repo/beta',
        displayName: 'Hydrated Task',
        isWaitingForPermission: true,
        pendingInteractions: [
          {
            kind: 'permission',
            requestId: 'req-hydr',
            action: {
              title: 'Bash: git status',
              type: 'execute',
              input: { command: 'git status' },
            },
            options: [
              {
                optionId: 'allow_once',
                label: 'Allow once',
                kind: 'allow_once',
              },
            ],
          },
        ],
      });
      await Promise.resolve();
    });
    await flush();

    const card = container.querySelector(
      '[data-testid="attention-permission-card"]',
    );
    expect(card?.textContent).toContain('Bash: git status');
    expect(
      container.querySelector(
        '[data-testid="attention-permission-option-allow_once"]',
      ),
    ).not.toBeNull();
  });
});
