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
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}

let connectionState: {
  sessionId?: string;
  capabilities?: DaemonCapabilities;
  workspaceCwd?: string;
};
let sessionsState: {
  sessions: DaemonSessionSummary[];
  loading: boolean;
};
let standaloneSessions: DaemonStandaloneSessionSummary[];

const sessionsReload = vi.fn(async () => sessionsState.sessions);
const workspaceClient = {
  listWorkspaceSessionsPage: vi.fn(async () => ({ sessions: [] })),
  workspaceByCwd: vi.fn(() => ({
    listWorkspaceSessionsPage: vi.fn(async () => ({ sessions: [] })),
    refreshSessionPr: vi.fn(),
    updateSessionPrBranch: vi.fn(),
    listSessionPrBlockingReviews: vi.fn(async () => ({
      state: 'open' as const,
      reviews: [],
    })),
    dismissSessionPrReview: vi.fn(),
    workspaceGitHubPullRequests: vi.fn(async () => ({
      v: 1,
      available: true,
      pullRequests: [],
    })),
  })),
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
  useSessionCatalogController: () => ({
    refreshWorkspace: vi.fn(),
    renamed: vi.fn(),
  }),
}));
vi.mock('../hooks/useExternalLinkOpener', () => ({
  useExternalLinkOpener: () => () => false,
}));

const { SessionOverviewPanel } = await import('./SessionOverviewPanel');

function stackSessions(workspaceCwd: string): DaemonSessionSummary[] {
  return [
    {
      sessionId: 'parent',
      workspaceCwd,
      displayName: 'Parent',
      updatedAt: '2027-01-01T00:00:00Z',
      prs: [
        {
          number: 41,
          url: 'https://github.com/acme/widgets/pull/41',
          state: 'merged',
          source: 'create',
          headRefName: 'feat/0',
          baseRefName: 'release/1',
        },
      ],
    },
    {
      sessionId: 'child',
      workspaceCwd,
      displayName: 'Child',
      updatedAt: '2027-01-01T00:00:01Z',
      prs: [
        {
          number: 42,
          url: 'https://github.com/acme/widgets/pull/42',
          state: 'open',
          source: 'create',
          headRefName: 'feat/b',
          baseRefName: 'feat/0',
        },
      ],
    },
  ];
}

describe('SessionOverviewPanel stack retarget workspace gate', () => {
  let container: HTMLDivElement | null = null;
  let portalRoot: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    connectionState = {
      sessionId: 'parent',
      workspaceCwd: '/w',
      capabilities: {
        features: ['workspace_qualified_rest_core', 'session_sub_session_send'],
        workspaceCwd: '/w',
        workspaces: [{ id: 'w-p', cwd: '/w', primary: true, trusted: true }],
      },
    };
    sessionsState = { sessions: stackSessions('/w'), loading: false };
    standaloneSessions = [];
    container = document.createElement('div');
    portalRoot = document.createElement('div');
    document.body.append(container, portalRoot);
    root = createRoot(container);
  });

  afterEach(() => {
    if (root) act(() => root!.unmount());
    container?.remove();
    portalRoot?.remove();
    root = null;
    container = null;
    portalRoot = null;
    vi.clearAllMocks();
  });

  async function openOverviewStack(options: {
    workspaceCwd?: string;
    workspaces: DaemonWorkspaceCapability[];
    features?: string[];
    cwd?: string;
    sessions?: DaemonSessionSummary[];
    send?: ReturnType<typeof vi.fn>;
  }) {
    const send = options.send ?? vi.fn().mockResolvedValue(undefined);
    connectionState = {
      sessionId: 'parent',
      workspaceCwd: options.cwd ?? '/w',
      capabilities: {
        features: options.features ?? [
          'workspace_qualified_rest_core',
          'session_sub_session_send',
        ],
        workspaceCwd: options.cwd ?? '/w',
        workspaces: options.workspaces,
      },
    };
    sessionsState = {
      sessions: options.sessions ?? stackSessions(options.cwd ?? '/w'),
      loading: false,
    };
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <SessionOverviewPanel
              workspaceCwd={options.workspaceCwd}
              onOpenSession={vi.fn()}
              onSendStackRetarget={send}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    const badge = await vi.waitFor(() => {
      const element = container!.querySelector<HTMLButtonElement>(
        '[data-web-shell-overview-stack="1/2"]',
      );
      expect(element).not.toBeNull();
      return element!;
    });
    await act(async () => {
      badge.click();
      await Promise.resolve();
    });
    return { send };
  }

  const trigger = () =>
    portalRoot?.querySelector('[data-testid="overview-retarget-trigger"]');

  it('offers and dispatches retarget for a trusted primary workspace', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    await openOverviewStack({
      workspaces: [{ id: 'w-p', cwd: '/w', primary: true, trusted: true }],
      send,
    });
    expect(trigger()).not.toBeNull();
    await act(async () => {
      portalRoot!
        .querySelector<HTMLButtonElement>(
          '[data-testid="overview-retarget-trigger"]',
        )!
        .click();
    });
    await act(async () => {
      portalRoot!
        .querySelector<HTMLButtonElement>(
          '[data-testid="overview-retarget-confirm"]',
        )!
        .click();
    });
    expect(send).toHaveBeenCalledWith(
      'child',
      expect.stringContaining('PR #42'),
    );
  });

  it.each<[string, () => Parameters<typeof openOverviewStack>[0]]>([
    [
      'untrusted primary',
      () => ({
        workspaces: [{ id: 'w-p', cwd: '/w', primary: true, trusted: false }],
      }),
    ],
    [
      'live primary',
      () => ({
        workspaces: [
          {
            id: 'w-p',
            cwd: '/w',
            primary: true,
            trusted: true,
            kind: 'live' as const,
          },
        ],
      }),
    ],
    [
      'unqualified secondary',
      () => ({
        cwd: '/wsB',
        workspaces: [
          { id: 'w-p', cwd: '/w', primary: true, trusted: true },
          { id: 'w-b', cwd: '/wsB', primary: false, trusted: true },
        ],
        features: ['session_sub_session_send'],
      }),
    ],
    [
      'mismatched locked workspace',
      () => ({
        workspaceCwd: '/other',
        workspaces: [{ id: 'w-p', cwd: '/w', primary: true, trusted: true }],
      }),
    ],
  ])('withholds retarget for %s', async (_label, options) => {
    const send = vi.fn().mockResolvedValue(undefined);
    await openOverviewStack({ ...options(), send });
    expect(trigger()).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });
});
