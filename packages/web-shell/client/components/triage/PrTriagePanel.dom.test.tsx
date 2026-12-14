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
  DaemonGitWorktree,
  DaemonGitWorktreeStatus,
  DaemonSessionListPage,
  DaemonSessionPrInfo,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { I18nProvider, loadLanguage, type WebShellLanguage } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store';
import { prTriageDomId } from './triage-model';

const ALPHA = '/repo/alpha';
const BETA = '/repo/beta';
const UNTRUSTED = '/repo/untrusted';
const cardId = (n: number, cwd: string) =>
  `[data-testid="pr-triage-card-${prTriageDomId(n, cwd)}"]`;
const actionId = (prefix: string, n: number, cwd: string) =>
  `[data-testid="${prefix}${prTriageDomId(n, cwd)}"]`;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const FRESH_AT = '2026-12-14T10:00:00.000Z';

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
  const worktreesByCwd = new Map<string, DaemonGitWorktree[]>();
  const statusByPath = new Map<string, DaemonGitWorktreeStatus>();

  const refreshSessionPr = vi.fn(
    async (
      _cwd: string,
      _sessionId: string,
      prNumber: number,
    ): Promise<DaemonSessionPrInfo> => ({
      number: prNumber,
      url: `https://github.com/QwenLM/qwen-code/pull/${prNumber}`,
      state: 'open',
    }),
  );
  const archiveSessionsData = vi.fn(
    async (_cwd: string, sessionIds: string[]) => ({
      archived: sessionIds,
      alreadyArchived: [],
      notFound: [],
      errors: [],
    }),
  );
  const workspaceGitRemoveWorktree = vi.fn(
    async (_cwd: string, path: string) => ({
      removed: true as const,
      path,
    }),
  );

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
    refreshSessionPr: (sessionId: string, prNumber: number) =>
      refreshSessionPr(cwd, sessionId, prNumber),
    archiveSessionsData: (sessionIds: string[]) =>
      archiveSessionsData(cwd, sessionIds),
    workspaceGitWorktrees: async () => ({
      v: 1 as const,
      available: true,
      worktrees: worktreesByCwd.get(cwd) ?? [],
    }),
    workspaceGitWorktreeStatus: async (path: string) =>
      statusByPath.get(path) ?? { available: false },
    workspaceGitRemoveWorktree: (path: string, opts?: { force?: boolean }) => {
      workspaceGitRemoveWorktree(cwd, path, opts);
      return Promise.resolve({ removed: true as const, path });
    },
  }));

  const mockClient = {
    listWorkspaceSessionsPage,
    workspaceByCwd,
    refreshSessionPr,
    archiveSessionsData,
    workspaceGitRemoveWorktree,
    __pagesByCwd: pagesByCwd,
    __worktreesByCwd: worktreesByCwd,
    __statusByPath: statusByPath,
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
        features: [
          'session_pr_refresh',
          'session_archive',
          'workspace_qualified_rest_core',
        ],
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
    useSessions: () => ({
      releaseSession: vi.fn(),
    }),
  };
});

const { PrTriagePanel } = await import('./PrTriagePanel');

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 15));
  });
}

function seedMultiWorkspacePrs() {
  mockClient.__pagesByCwd.set('/repo/alpha', {
    v: 1,
    workspaceCwd: '/repo/alpha',
    hasMore: false,
    sessions: [
      {
        sessionId: 's-ready',
        workspaceCwd: '/repo/alpha',
        displayName: 'Ship fast path',
        updatedAt: '2026-12-14T12:00:00.000Z',
        prs: [
          {
            number: 101,
            url: 'https://github.com/QwenLM/qwen-code/pull/101',
            state: 'open',
            activity: {
              observedAt: FRESH_AT,
              commentsObservedAt: FRESH_AT,
              checks: 'passing',
              mergeable: 'mergeable',
              mergeStateStatus: 'clean',
              reviewDecision: 'approved',
              approvedBy: ['alice'],
              approvedByTotal: 1,
              unresolvedReviewThreads: 0,
            },
          },
        ],
      },
      {
        sessionId: 's-dirty-closeout',
        workspaceCwd: '/repo/alpha',
        displayName: 'Merged with local WIP',
        updatedAt: '2026-12-14T09:00:00.000Z',
        worktree: {
          path: '/repo/alpha/.qwen/worktrees/dirty-wt',
          branch: 'feat/dirty-wt',
        },
        prs: [
          {
            number: 105,
            url: 'https://github.com/QwenLM/qwen-code/pull/105',
            state: 'merged',
          },
        ],
      },
    ],
  });
  mockClient.__pagesByCwd.set('/repo/beta', {
    v: 1,
    workspaceCwd: '/repo/beta',
    hasMore: false,
    sessions: [
      {
        sessionId: 's-cr',
        workspaceCwd: '/repo/beta',
        displayName: 'Fix review feedback',
        updatedAt: '2026-12-14T11:00:00.000Z',
        prs: [
          {
            number: 202,
            url: 'https://github.com/QwenLM/qwen-code/pull/202',
            state: 'open',
            activity: {
              observedAt: FRESH_AT,
              commentsObservedAt: FRESH_AT,
              checks: 'failing',
              failingChecksTotal: 2,
              failingChecks: ['linux-unit'],
              reviewDecision: 'changes_requested',
              unresolvedReviewThreads: 3,
            },
          },
        ],
      },
      {
        sessionId: 's-clean-closeout',
        workspaceCwd: '/repo/beta',
        displayName: 'Merged clean task',
        updatedAt: '2026-12-14T08:00:00.000Z',
        worktree: {
          path: '/repo/beta/.qwen/worktrees/clean-wt',
          branch: 'feat/clean-wt',
        },
        prs: [
          {
            number: 206,
            url: 'https://github.com/QwenLM/qwen-code/pull/206',
            state: 'merged',
          },
        ],
      },
    ],
  });

  mockClient.__worktreesByCwd.set('/repo/alpha', [
    {
      path: '/repo/alpha/.qwen/worktrees/dirty-wt',
      branch: 'feat/dirty-wt',
      detached: false,
      bare: false,
      isMain: false,
      isWorkspace: false,
    },
  ]);
  mockClient.__statusByPath.set('/repo/alpha/.qwen/worktrees/dirty-wt', {
    available: true,
    staged: 1,
    unstaged: 2,
    untracked: 0,
    conflicted: 0,
  });
  mockClient.__worktreesByCwd.set('/repo/beta', [
    {
      path: '/repo/beta/.qwen/worktrees/clean-wt',
      branch: 'feat/clean-wt',
      detached: false,
      bare: false,
      isMain: false,
      isWorkspace: false,
    },
  ]);
  mockClient.__statusByPath.set('/repo/beta/.qwen/worktrees/clean-wt', {
    available: true,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
  });
}

describe('PrTriagePanel DOM behavior', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.clearAllMocks();
    mockClient.__pagesByCwd.clear();
    mockClient.__worktreesByCwd.clear();
    mockClient.__statusByPath.clear();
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

  async function renderPanel(
    props: {
      language?: WebShellLanguage;
      lockedWorkspaceCwd?: string;
      onOpenSession?: (sessionId: string, workspaceCwd: string) => void;
      onSessionArchived?: (sessionId: string, workspaceCwd: string) => void;
    } = {},
  ) {
    const lang = props.language ?? 'en';
    await loadLanguage(lang);
    const onOpenSession = props.onOpenSession ?? vi.fn();
    const onSessionArchived = props.onSessionArchived ?? vi.fn();
    act(() => {
      root.render(
        <WebShellPortalRootContext.Provider value={container}>
          <I18nProvider language={lang}>
            <PrTriagePanel
              lockedWorkspaceCwd={props.lockedWorkspaceCwd}
              onOpenSession={onOpenSession}
              onSessionArchived={onSessionArchived}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });
    await flush();
    return { onOpenSession, onSessionArchived };
  }

  it('renders cross-workspace buckets, direct inline signals without hover, filtering, single/batch refresh, and session jump', async () => {
    seedMultiWorkspacePrs();
    const { onOpenSession } = await renderPanel();

    // Direct inline signals visible without hover
    const crCard = container.querySelector(cardId(202, BETA));
    expect(crCard?.textContent).toContain('#202');
    expect(crCard?.textContent).toContain('Beta');
    expect(crCard?.textContent).toContain('Changes requested');
    expect(crCard?.textContent).toContain('3 unresolved');
    expect(crCard?.textContent).toContain('linux-unit');

    // Bucket filter
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-triage-bucket-ready"]',
        )
        ?.click(),
    );
    await flush();
    expect(container.querySelector(cardId(101, ALPHA))).not.toBeNull();
    expect(container.querySelector(cardId(202, BETA))).toBeNull();

    // Reset to all and filter by workspace Beta
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-triage-bucket-all"]',
        )
        ?.click(),
    );
    const select = container.querySelector<HTMLSelectElement>(
      '[data-testid="pr-triage-workspace-filter"]',
    );
    expect(select).not.toBeNull();
    act(() => {
      if (select) {
        select.value = '/repo/beta';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
    await flush();
    expect(container.querySelector(cardId(101, ALPHA))).toBeNull();
    expect(container.querySelector(cardId(202, BETA))).not.toBeNull();

    // Single PR refresh targets owning workspace
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          actionId('pr-triage-refresh-', 202, BETA),
        )
        ?.click();
      await Promise.resolve();
    });
    expect(mockClient.refreshSessionPr).toHaveBeenCalledWith(
      '/repo/beta',
      's-cr',
      202,
    );

    // Jump to session passes exact cross-workspace cwd
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          actionId('pr-triage-open-session-', 202, BETA),
        )
        ?.click(),
    );
    expect(onOpenSession).toHaveBeenCalledWith('s-cr', '/repo/beta');
  });

  it('previews and executes closeout: strictly skips dirty worktree while removing clean worktree with force:false', async () => {
    seedMultiWorkspacePrs();
    const { onSessionArchived } = await renderPanel();

    // 1) Dirty worktree closeout on /repo/alpha (#105)
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          actionId('pr-triage-closeout-', 105, ALPHA),
        )
        ?.click(),
    );
    await flush();

    expect(
      container.querySelector('[data-testid="pr-closeout-dirty-warning"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="pr-closeout-step-worktree"]')
        ?.textContent,
    ).toContain('3 uncommitted changes');

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="pr-closeout-run-btn"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();

    expect(mockClient.archiveSessionsData).toHaveBeenCalledWith('/repo/alpha', [
      's-dirty-closeout',
    ]);
    expect(mockClient.workspaceGitRemoveWorktree).not.toHaveBeenCalled();
    expect(onSessionArchived).toHaveBeenCalledWith(
      's-dirty-closeout',
      '/repo/alpha',
    );

    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-closeout-done-btn"]',
        )
        ?.click(),
    );
    await flush();

    // 2) Clean worktree closeout on /repo/beta (#206)
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          actionId('pr-triage-closeout-', 206, BETA),
        )
        ?.click(),
    );
    await flush();

    expect(
      container.querySelector('[data-testid="pr-closeout-dirty-warning"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="pr-closeout-step-worktree"]')
        ?.textContent,
    ).toContain('without --force');

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="pr-closeout-run-btn"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();

    expect(mockClient.archiveSessionsData).toHaveBeenCalledWith('/repo/beta', [
      's-clean-closeout',
    ]);
    expect(mockClient.workspaceGitRemoveWorktree).toHaveBeenCalledWith(
      '/repo/beta',
      '/repo/beta/.qwen/worktrees/clean-wt',
      { force: false },
    );
  });

  it('renders localized zh-CN bucket tabs and closeout labels', async () => {
    seedMultiWorkspacePrs();
    await renderPanel({ language: 'zh-CN' });

    const panel = container.querySelector('[data-testid="pr-triage-panel"]');
    expect(panel?.textContent).toContain('PR 交付作战室');
    expect(panel?.textContent).toContain('可直接合并');
    expect(panel?.textContent).toContain('需回应评审');
    expect(panel?.textContent).toContain('已合并待收尾');
    expect(panel?.textContent).toContain('一键收尾');
  });

  it('runs batch refresh across workspaces and confines results when lockedWorkspaceCwd is set', async () => {
    seedMultiWorkspacePrs();
    await renderPanel();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-triage-refresh-all"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();

    expect(mockClient.refreshSessionPr).toHaveBeenCalledWith(
      '/repo/alpha',
      's-ready',
      101,
    );
    expect(mockClient.refreshSessionPr).toHaveBeenCalledWith(
      '/repo/beta',
      's-cr',
      202,
    );

    // Locked workspace hides workspace dropdown and excludes other workspaces
    await renderPanel({ lockedWorkspaceCwd: '/repo/beta' });
    expect(
      container.querySelector('[data-testid="pr-triage-workspace-filter"]'),
    ).toBeNull();
    expect(container.querySelector(cardId(202, BETA))).not.toBeNull();
    expect(container.querySelector(cardId(101, ALPHA))).toBeNull();
  });

  it('excludes untrusted-workspace rows that the daemon merged into the primary page', async () => {
    seedMultiWorkspacePrs();
    // The daemon can merge another workspace's active rows into the primary
    // page. An untrusted one must not become an actionable triage card.
    const primaryPage = mockClient.__pagesByCwd.get('/repo/alpha')!;
    primaryPage.sessions.push({
      sessionId: 's-untrusted',
      workspaceCwd: '/repo/untrusted',
      displayName: 'Untrusted secret work',
      updatedAt: '2026-12-14T13:00:00.000Z',
      prs: [
        {
          number: 999,
          url: 'https://github.com/QwenLM/qwen-code/pull/999',
          state: 'open',
          activity: {
            observedAt: FRESH_AT,
            commentsObservedAt: FRESH_AT,
            checks: 'passing',
            mergeable: 'mergeable',
            mergeStateStatus: 'clean',
            reviewDecision: 'approved',
            unresolvedReviewThreads: 0,
          },
        },
      ],
    });

    const { onOpenSession } = await renderPanel();

    expect(container.querySelector(cardId(999, UNTRUSTED))).toBeNull();
    expect(container.textContent).not.toContain('Untrusted secret work');
    const select = container.querySelector<HTMLSelectElement>(
      '[data-testid="pr-triage-workspace-filter"]',
    );
    expect(select?.innerHTML).not.toContain('/repo/untrusted');
    // Trusted rows from the same merged page still render.
    expect(container.querySelector(cardId(101, ALPHA))).not.toBeNull();
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  it('keeps card test ids unique when two workspaces carry the same PR number', async () => {
    seedMultiWorkspacePrs();
    // PR numbers are per-repository, so both workspaces can bind #101.
    mockClient.__pagesByCwd.get('/repo/beta')!.sessions.push({
      sessionId: 's-beta-101',
      workspaceCwd: '/repo/beta',
      displayName: 'Same number elsewhere',
      updatedAt: '2026-12-14T10:30:00.000Z',
      prs: [
        {
          number: 101,
          url: 'https://github.com/QwenLM/qwen-code/pull/101',
          state: 'open',
        },
      ],
    });

    await renderPanel();

    const alphaCard = container.querySelector(cardId(101, ALPHA));
    const betaCard = container.querySelector(cardId(101, BETA));
    expect(alphaCard).not.toBeNull();
    expect(betaCard).not.toBeNull();
    expect(alphaCard?.getAttribute('data-testid')).not.toBe(
      betaCard?.getAttribute('data-testid'),
    );
    expect(
      new Set(
        Array.from(
          container.querySelectorAll('[data-testid^="pr-triage-card-101-"]'),
        ).map((el) => el.getAttribute('data-testid')),
      ).size,
    ).toBe(2);
  });
});
