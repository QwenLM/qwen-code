// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonCapabilities } from '@qwen-code/sdk/daemon';
import type { SessionWithRunningCommands } from '../session-catalog/running-commands.js';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}

const managed = vi.hoisted(() => {
  const fleet = {
    snapshot: {
      sessions: [],
      pendingQueue: [],
      workspaces: [],
      corroboratedLocalCwdByWorkspaceId: new Map(),
      canImportLocalDirectory: false,
      enrichedSessionCount: 0,
      unenrichedSessionIds: new Set(),
      truncated: false,
      partialWarnings: [],
    },
    loading: false,
    error: null,
    reload: vi.fn(async () => {}),
  };
  return {
    state: {
      enabled: false,
      fleet,
      reload: vi.fn(async () => {}),
      providerFilter: 'all' as 'all' | 'local' | 'managed',
      setProviderFilter: vi.fn(),
      managedCount: 0,
      managedAttentionCount: 0,
      filterCounts: {
        all: 0,
        attention: 0,
        error: 0,
        running: 0,
        background: 0,
        prAttention: 0,
        prMerged: 0,
        idle: 0,
      },
      onOpenSession: vi.fn(),
    },
  };
});

vi.mock('./managed/use-managed-fleet', () => ({
  useOverviewManagedFleet: () => managed.state,
}));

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
  sessions: SessionWithRunningCommands[];
  loading: boolean;
};
let otherWorkspaceSessions: Record<string, SessionWithRunningCommands[]>;

const workspaceByCwd = vi.fn((cwd: string) => ({
  listWorkspaceSessionsPage: vi.fn(async () => ({
    sessions: otherWorkspaceSessions[cwd] ?? [],
  })),
}));
const workspaceClient = {
  listWorkspaceSessionsPage: vi.fn(async (cwd: string) => ({
    sessions: otherWorkspaceSessions[cwd] ?? [],
  })),
  workspaceByCwd,
  listStandaloneSessionsPage: vi.fn(async () => ({ sessions: [] })),
  archiveSessionsData: vi.fn(),
  deleteSessionsData: vi.fn(),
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
  useScopedSessions: () => ({
    ...sessionsState,
    reload: vi.fn(async () => sessionsState.sessions),
  }),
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

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('SessionOverviewPanel running command fleet wiring', () => {
  let container: HTMLDivElement | null = null;
  let portalRoot: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    managed.state.enabled = false;
    managed.state.providerFilter = 'all';
    connectionState = {
      workspaceCwd: '/w',
      capabilities: {
        features: ['session_archive', 'workspace_qualified_rest_core'],
        workspaceCwd: '/w',
        workspaces: [
          { id: 'w-p', cwd: '/w', primary: true, trusted: true },
          { id: 'w-b', cwd: '/wsB', primary: false, trusted: true },
        ],
      },
    };
    sessionsState = {
      loading: false,
      sessions: [
        {
          sessionId: 'alpha',
          displayName: 'Alpha',
          workspaceCwd: '/w',
          updatedAt: '2026-12-16T01:00:00Z',
          runningCommands: [{ kind: 'foreground', runtimeMs: 5200 }],
        },
      ],
    };
    otherWorkspaceSessions = {
      '/wsB': [
        {
          sessionId: 'beta',
          displayName: 'Beta',
          workspaceCwd: '/wsB',
          updatedAt: '2026-12-16T01:00:00Z',
          runningCommands: [
            { kind: 'background', runtimeMs: 9000, silentMs: 100 },
          ],
        } as SessionWithRunningCommands,
      ],
    };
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

  async function renderPanel(onOpen: ReturnType<typeof vi.fn>) {
    container = document.createElement('div');
    portalRoot = document.createElement('div');
    document.body.append(container, portalRoot);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <SessionOverviewPanel onOpenSession={onOpen} />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  function fleetButton(): HTMLButtonElement | undefined {
    return Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('Running Commands'));
  }

  it('counts searched local cards and opens the chosen command owner', async () => {
    const onOpen = vi.fn();
    await renderPanel(onOpen);
    await vi.waitFor(() => {
      expect(fleetButton()?.textContent).toContain('2');
    });
    const input =
      container!.querySelector<HTMLInputElement>('input[aria-label]')!;
    await act(async () => {
      setInputValue(input, 'Alpha');
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(fleetButton()?.textContent).toContain('1');
    });
    await act(async () => {
      fleetButton()!.click();
      await Promise.resolve();
    });
    const rows = document.querySelectorAll('[data-command-owner]');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain('/w');
    await act(async () => {
      (rows[0] as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(onOpen.mock.calls[0]?.slice(0, 2)).toEqual(['alpha', '/w']);
  });

  it('hides the fleet control while the managed-only provider filter is active', async () => {
    managed.state.enabled = true;
    managed.state.providerFilter = 'managed';
    await renderPanel(vi.fn());
    await vi.waitFor(() => {
      expect(container!.textContent).toContain('Managed');
    });
    expect(fleetButton()).toBeUndefined();
  });
});
