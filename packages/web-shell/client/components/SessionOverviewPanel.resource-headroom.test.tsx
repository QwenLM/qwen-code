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
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const sessionCatalogController = vi.hoisted(() => ({
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
}));

let connectionState: {
  sessionId?: string;
  capabilities?: DaemonCapabilities;
  workspaceCwd?: string;
};

const workspaceClient = {
  listWorkspaceSessionsPage: vi.fn(async () => ({ sessions: [] })),
  workspaceByCwd: vi.fn(() => ({
    listWorkspaceSessionsPage: vi.fn(async () => ({ sessions: [] })),
  })),
  archiveSessionsData: vi.fn(),
  deleteSessionsData: vi.fn(),
  listStandaloneSessionsPage: vi.fn(async () => ({ sessions: [] })),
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
  useScopedSessions: () => ({
    sessions: [],
    loading: false,
    reload: vi.fn(async () => []),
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

describe('SessionOverviewPanel toolbar resource headroom', () => {
  let container: HTMLDivElement | null = null;
  let portalRoot: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    connectionState = {
      workspaceCwd: '/w',
      capabilities: {
        features: ['session_archive'],
        workspaceCwd: '/w',
        workspaces: [{ id: 'w-p', cwd: '/w', primary: true, trusted: true }],
      },
    };
    container = document.createElement('div');
    portalRoot = document.createElement('div');
    document.body.append(container, portalRoot);
    root = createRoot(container);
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

  it('renders toolbar headroom pills when resourceHealth is provided and routes clicks to Daemon Status tabs', () => {
    const GiB = 1024 ** 3;
    const onInspectDaemonResource = vi.fn();

    act(() => {
      root!.render(
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <I18nProvider initialLanguage="en">
            <SessionOverviewPanel
              onOpenSession={vi.fn()}
              resourceHealth={{
                loadAdmission: {
                  enabled: true,
                  overloaded: false,
                  reason: null,
                  loadRatio: 0.9,
                  eventLoopLagP99Ms: 14,
                  sampledAtMs: 5_000,
                },
                hostMemory: {
                  enabled: true,
                  level: 'ok',
                  source: 'meminfo',
                  scope: 'host',
                  usedBytes: 40 * GiB,
                  availableBytes: 24 * GiB,
                  totalBytes: 64 * GiB,
                  usedRatio: 0.625,
                  sampledAtMs: 5_000,
                },
                diskSpace: {
                  enabled: true,
                  level: 'ok',
                  sampledAtMs: 5_000,
                  mounts: [],
                  headroom: {
                    minFreeBytes: 132 * GiB,
                    minFreeTotalBytes: 1000 * GiB,
                    minFreeRatio: 0.132,
                  },
                },
              }}
              onInspectDaemonResource={onInspectDaemonResource}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });

    const toolbarPills = container!.querySelector(
      '[data-daemon-resource-pills="toolbar"]',
    );
    expect(toolbarPills).not.toBeNull();
    act(() => {
      toolbarPills!
        .querySelector<HTMLButtonElement>('[data-daemon-resource-pill="load"]')!
        .click();
    });
    act(() => {
      toolbarPills!
        .querySelector<HTMLButtonElement>('[data-daemon-resource-pill="disk"]')!
        .click();
    });
    expect(onInspectDaemonResource.mock.calls).toEqual([
      ['metrics'],
      ['overview'],
    ]);
  });

  it('omits toolbar headroom pills when resourceHealth is undefined (managed mode or older daemon)', () => {
    act(() => {
      root!.render(
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <I18nProvider initialLanguage="en">
            <SessionOverviewPanel
              onOpenSession={vi.fn()}
              onInspectDaemonResource={vi.fn()}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });

    expect(
      container!.querySelector('[data-daemon-resource-pills="toolbar"]'),
    ).toBeNull();
  });
});
