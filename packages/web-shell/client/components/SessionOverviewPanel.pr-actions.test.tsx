// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonCapabilities,
  DaemonSessionSummary,
  DaemonStandaloneSessionSummary,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import { SESSION_PR_ACTIONS_FEATURE } from './sidebar/session-pr-actions';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}

const sessionCatalogController = vi.hoisted(() => ({
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
}));

let connectionState: {
  sessionId?: string;
  capabilities?: DaemonCapabilities;
  workspaceCwd?: string;
};
let sessionsState: {
  sessions: DaemonSessionSummary[];
  loading: boolean;
};
let otherWorkspaceSessions: Record<string, DaemonSessionSummary[]>;
let standaloneSessions: DaemonStandaloneSessionSummary[];

const updatePrimary = vi.fn(async () => ({
  updated: true,
  message: 'Updating primary.',
}));
const updateSecondary = vi.fn(async () => ({
  updated: true,
  message: 'Updating secondary.',
}));
const sessionsReload = vi.fn(async () => sessionsState.sessions);
const workspaceByCwd = vi.fn((cwd: string) => ({
  listWorkspaceSessionsPage: vi.fn(async () => ({
    sessions: otherWorkspaceSessions[cwd] ?? [],
  })),
  refreshSessionPr: vi.fn(async () => ({
    number: 22,
    url: 'https://github.com/o/r/pull/22',
    state: 'open' as const,
  })),
  updateSessionPrBranch: cwd === '/wsB' ? updateSecondary : updatePrimary,
  listSessionPrBlockingReviews: vi.fn(async () => ({
    state: 'open' as const,
    reviews: [],
  })),
  dismissSessionPrReview: vi.fn(async () => ({
    dismissed: true,
    reviewId: '1',
  })),
  workspaceGitHubPullRequests: vi.fn(async () => ({
    v: 1,
    workspaceCwd: cwd,
    available: true,
    pullRequests: [],
  })),
}));
const workspaceClient = {
  listWorkspaceSessionsPage: vi.fn(async (cwd: string) => ({
    sessions: otherWorkspaceSessions[cwd] ?? [],
  })),
  workspaceByCwd,
  archiveSessionsData: vi.fn(),
  deleteSessionsData: vi.fn(),
  listStandaloneSessionsPage: vi.fn(async () => ({
    sessions: standaloneSessions,
  })),
  renameStandaloneSession: vi.fn(),
  exportStandaloneSession: vi.fn(),
  archiveStandaloneSessions: vi.fn(),
  deleteStandaloneSessions: vi.fn(),
  detachSession: vi.fn(),
  updateSessionMetadata: vi.fn(),
};
const workspaceActions = {
  deleteSession: vi.fn(),
  archiveSession: vi.fn(),
  renameSession: vi.fn(),
  bindSessionPr: vi.fn(),
  exportSession: vi.fn(),
  restoreWorktreeSession: vi.fn(),
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => connectionState,
  useActions: () => workspaceActions,
  useStatusReport: () => ({ report: undefined, reload: vi.fn() }),
  useWorkspace: () => ({
    client: workspaceClient,
    actions: workspaceActions,
    capabilities: connectionState.capabilities,
    workspaceCwd: connectionState.workspaceCwd,
  }),
}));

vi.mock('../hooks/useScopedSessions', () => ({
  useScopedSessions: () => ({ ...sessionsState, reload: sessionsReload }),
}));

vi.mock('../session-catalog/workspace-session-live-state', () => ({
  useWorkspaceSessionLiveState: () => new Map(),
}));

vi.mock('../session-catalog/session-catalog-hooks', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../session-catalog/session-catalog-hooks')
  >()),
  useSessionCatalogController: () => sessionCatalogController,
}));

vi.mock('../hooks/useExternalLinkOpener', () => ({
  useExternalLinkOpener: () => () => false,
}));

const { SessionOverviewPanel } = await import('./SessionOverviewPanel');

describe('SessionOverviewPanel PR actions workspace routing and gating', () => {
  let container: HTMLDivElement | null = null;
  let portalRoot: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    connectionState = {
      workspaceCwd: '/w',
      capabilities: {
        features: [
          'session_archive',
          'workspace_qualified_rest_core',
          SESSION_PR_ACTIONS_FEATURE,
          'standalone_sessions_v1',
        ],
        workspaceCwd: '/w',
        workspaces: [
          { id: 'w-p', cwd: '/w', primary: true, trusted: true },
          { id: 'w-b', cwd: '/wsB', primary: false, trusted: true },
          { id: 'w-u', cwd: '/wsUntrusted', primary: false, trusted: false },
        ],
      },
    };
    sessionsState = {
      loading: false,
      sessions: [
        {
          sessionId: 's-untrusted',
          displayName: 'Untrusted PR',
          workspaceCwd: '/wsUntrusted',
          updatedAt: '2026-12-14T01:00:00Z',
          prs: [
            {
              number: 33,
              url: 'https://github.com/o/r/pull/33',
              state: 'open',
              activity: {
                observedAt: '2026-12-14T01:00:00Z',
                mergeStateStatus: 'behind',
              },
            },
          ],
        },
      ],
    };
    otherWorkspaceSessions = {
      '/wsB': [
        {
          sessionId: 's-secondary',
          displayName: 'Secondary PR',
          workspaceCwd: '/wsB',
          updatedAt: '2026-12-14T01:00:00Z',
          prs: [
            {
              number: 22,
              url: 'https://github.com/o/r/pull/22',
              state: 'open',
              activity: {
                observedAt: '2026-12-14T01:00:00Z',
                headSha: 'b'.repeat(40),
                mergeStateStatus: 'behind',
              },
            },
          ],
        },
      ],
    };
    standaloneSessions = [
      {
        sessionId: 's-standalone',
        displayName: 'Standalone PR',
        workspaceCwd: '/standalone',
        updatedAt: '2026-12-14T01:00:00Z',
        sourceType: 'standalone',
        context: { kind: 'standalone' },
        prs: [
          {
            number: 44,
            url: 'https://github.com/o/r/pull/44',
            state: 'open',
            activity: {
              observedAt: '2026-12-14T01:00:00Z',
              mergeStateStatus: 'behind',
            },
          },
        ],
      },
    ];
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    portalRoot?.remove();
    container = null;
    portalRoot = null;
  });

  it('routes secondary-workspace PR actions through /wsB and withholds actions for untrusted and standalone rows', async () => {
    container = document.createElement('div');
    portalRoot = document.createElement('div');
    document.body.append(container, portalRoot);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <SessionOverviewPanel onOpenSession={vi.fn()} />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    await vi.waitFor(() => {
      expect(
        container!.querySelector(
          'button[aria-label="Details for Secondary PR"]',
        ),
      ).not.toBeNull();
    });

    const openDetailsFor = async (label: string) => {
      const btn = container!.querySelector<HTMLButtonElement>(
        `button[aria-label="Details for ${label}"]`,
      )!;
      expect(btn).not.toBeNull();
      await act(async () => {
        btn.click();
        await Promise.resolve();
      });
    };

    // Secondary trusted session executes Update Branch via /wsB, never /w.
    await openDetailsFor('Secondary PR');
    const trigger = portalRoot.querySelector<HTMLButtonElement>(
      '[data-web-shell-session-pr-actions-trigger="https://github.com/o/r/pull/22"]',
    )!;
    expect(trigger).not.toBeNull();
    act(() => {
      trigger.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerType: 'mouse',
        }),
      );
      trigger.click();
    });
    const updateItem = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-pr-menu-update-branch]',
    )!;
    expect(updateItem).not.toBeNull();
    await act(async () => {
      updateItem.click();
      await Promise.resolve();
    });
    expect(workspaceByCwd).toHaveBeenCalledWith('/wsB');
    expect(updateSecondary).toHaveBeenCalledWith('s-secondary', 22, {
      expectedHeadSha: 'b'.repeat(40),
    });
    expect(updatePrimary).not.toHaveBeenCalled();
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/wsB',
    );

    // Untrusted session withholds PR actions.
    await openDetailsFor('Untrusted PR');
    expect(
      portalRoot.querySelector('[data-web-shell-session-pr-actions-trigger]'),
    ).toBeNull();

    // Standalone session withholds PR actions.
    await openDetailsFor('Standalone PR');
    expect(
      portalRoot.querySelector('[data-web-shell-session-pr-actions-trigger]'),
    ).toBeNull();
  });
});
