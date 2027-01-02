// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi } from 'vitest';
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  STANDALONE_SESSIONS_CAPABILITY,
  type DaemonCapabilities,
  type DaemonSessionSummary,
  type DaemonStandaloneSessionSummary,
} from '@qwen-code/sdk/daemon';
import type { DaemonProductSessionContext } from '../../daemon/session/types';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import type { ManagedAgentProvider } from '../managed/managed-agent-provider';
import type { OverviewSideSessionHost } from './overview-side-session-types';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}

let mockContainerWidth = 1280;
const resizeCallbacks = new Set<() => void>();

class MockResizeObserver {
  private readonly callback: ResizeObserverCallback;
  private readonly listener: () => void;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    this.listener = () => {
      this.callback([], this as unknown as ResizeObserver);
    };
    resizeCallbacks.add(this.listener);
  }

  observe() {}
  unobserve() {}
  disconnect() {
    resizeCallbacks.delete(this.listener);
  }
}

globalThis.ResizeObserver =
  MockResizeObserver as unknown as typeof ResizeObserver;

export let connectionState: {
  sessionId?: string;
  clientId?: string;
  status?: 'connected' | 'disconnected' | 'connecting';
  capabilities?: DaemonCapabilities;
  workspaceCwd?: string;
  sessionContext?: DaemonProductSessionContext;
};
export let sessionsState: {
  sessions: DaemonSessionSummary[];
  loading: boolean;
  error?: Error;
};
export let otherState: {
  sessions: DaemonSessionSummary[];
  loading: boolean;
  notReadyCwds: string[];
  erroredCwds?: string[];
};
let standaloneSessions: DaemonStandaloneSessionSummary[];

export function setStandaloneSessions(
  sessions: DaemonStandaloneSessionSummary[],
): void {
  standaloneSessions = sessions;
}

const sessionCatalogController = vi.hoisted(() => ({
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
}));
export const catalogController = sessionCatalogController;
export const sessionsReload = vi.fn(async () => sessionsState.sessions);
export const otherReload = vi.fn(async () => {});
export const statusReload = vi.fn(async () => ({ full: { sessions: [] } }));
export const standaloneListPage = vi.fn();

export let workspaceActions: Record<string, ReturnType<typeof vi.fn>>;
export let workspaceClient: Record<string, ReturnType<typeof vi.fn>>;

const NestedSessionCtx = React.createContext<{
  sessionId?: string;
  workspaceCwd?: string;
  sessionContext?: DaemonProductSessionContext;
}>({});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DaemonSessionProvider: ({
    sessionId,
    workspaceCwd,
    sessionContext,
    children,
  }: {
    sessionId?: string;
    workspaceCwd?: string;
    sessionContext?: DaemonProductSessionContext;
    children?: React.ReactNode;
  }) =>
    React.createElement(
      NestedSessionCtx.Provider,
      { value: { sessionId, workspaceCwd, sessionContext } },
      children,
    ),
  useSession: () => {
    const nested = React.useContext(NestedSessionCtx);
    return {
      connection: {
        status: 'connected',
        sessionId: nested.sessionId,
        sessionArchived: false,
        workspaceCwd: nested.workspaceCwd,
        sessionContext: nested.sessionContext,
      },
    };
  },
  useConnection: () => connectionState,
  useActions: () => workspaceActions,
  useStatusReport: () => ({
    report: { full: { sessions: [] } },
    reload: statusReload,
  }),
  useWorkspace: () => ({
    client: workspaceClient,
    actions: workspaceActions,
    capabilities: connectionState.capabilities,
    workspaceCwd: connectionState.workspaceCwd,
  }),
}));

vi.mock('../../daemon/session/session-event-stream.js', () => ({
  useSuspendDaemonSessionEventStream: vi.fn(),
}));

vi.mock('../ChatPane', () => ({
  ChatPane: ({
    sessionId,
    embedded,
  }: {
    sessionId?: string;
    embedded?: boolean;
  }) =>
    React.createElement(
      'div',
      {
        'data-testid': 'mock-side-chat-pane',
        'data-session-id': sessionId,
        'data-embedded': String(Boolean(embedded)),
      },
      `ChatPane:${sessionId}`,
    ),
}));

vi.mock('../../hooks/useScopedSessions', () => ({
  useScopedSessions: () => ({
    ...sessionsState,
    reload: sessionsReload,
  }),
}));

vi.mock('../../hooks/useOtherWorkspaceSessions', () => ({
  useOtherWorkspaceSessions: () => ({
    sessions: otherState.sessions,
    loading: otherState.loading,
    queriedCwds: [],
    notReadyCwds: otherState.notReadyCwds,
    erroredCwds: otherState.erroredCwds ?? [],
    reload: otherReload,
  }),
}));

vi.mock(
  '../../session-catalog/workspace-session-live-state',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('../../session-catalog/workspace-session-live-state')
    >()),
    useWorkspaceSessionLiveState: () => new Map(),
  }),
);

vi.mock(
  '../../session-catalog/session-catalog-hooks',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('../../session-catalog/session-catalog-hooks')
    >()),
    useSessionCatalogController: () => sessionCatalogController,
  }),
);

const { SessionOverviewPanel } = await import('../SessionOverviewPanel');

export let container: HTMLDivElement;
export let root: Root;

export function makeSession(
  id: string,
  extra: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: id,
    workspaceCwd: '/ws-primary',
    displayName: `Session ${id}`,
    updatedAt: '2026-12-14T10:00:00.000Z',
    ...extra,
  };
}

export function makeStandalone(
  id: string,
  extra: Partial<DaemonStandaloneSessionSummary> = {},
): DaemonStandaloneSessionSummary {
  return {
    ...makeSession(id, { workspaceCwd: '/internal/standalone' }),
    sourceType: 'standalone',
    context: { kind: 'standalone' },
    displayName: `Standalone ${id}`,
    ...extra,
  };
}

export function click(element: Element): void {
  element.dispatchEvent(
    new MouseEvent('click', { bubbles: true, cancelable: true }),
  );
}

export async function flushAsync(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

export function cardIds(): string[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(
      '[data-testid="live-monitor-card"]',
    ),
  ).map((el) => el.getAttribute('data-session-id') ?? '');
}

export function viewSwitchButton(mode: 'list' | 'cards'): HTMLButtonElement {
  return container.querySelector(
    `[data-testid="overview-view-${mode}"]`,
  ) as HTMLButtonElement;
}

export function setInputValue(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

const defaultHost: OverviewSideSessionHost = {
  onError: vi.fn(),
  onSlashCommand: vi.fn(),
};

let rectSpy: ReturnType<typeof vi.spyOn>;

export function recreateMonitorRoot(): void {
  root = createRoot(container);
}

export function setMockContainerWidth(width: number): void {
  mockContainerWidth = width;
}

export function makeManagedProvider(): ManagedAgentProvider {
  const sessions = [
    {
      sessionId: 'ms-1',
      title: 'Managed task',
      workspace: { workspaceId: 'ws-m1', cwdRelative: '.' },
      createdAt: 1_700_000_000_000,
      admittedAt: 1_700_000_000_000,
      updatedAt: 1_700_000_020_000,
      phase: 'agent_running',
      lifecycleStatus: 'active',
      runtimeReady: true,
      runtimeState: 'ready',
      capabilities: {
        canSend: false,
        canCancel: true,
        actions: true,
        tasks: true,
      },
    },
  ];
  return {
    storageKey: 'overview-monitor-view-test',
    canCancel: true,
    listSessions: vi.fn(async () => ({ sessions })),
    workspaceBinding: {
      agentId: 'qwen-code',
      list: vi.fn(async () => ({
        data: [
          {
            workspaceId: 'ws-m1',
            displayName: 'qwen-code',
            state: 'active',
            canCreateSession: true,
          },
        ],
        supported: true,
        canImportLocalDirectory: true,
      })),
      get: vi.fn(),
      createEmpty: vi.fn(),
    },
    actions: { listPending: vi.fn(async () => []), respond: vi.fn() },
    tasks: {
      list: vi.fn(async () => ({ data: [], hasMore: false })),
      get: vi.fn(),
      listEvents: vi.fn(),
    },
    sessionWorktrees: {
      list: vi.fn(async () => ({ data: [] })),
      options: vi.fn(async () => ({
        supported: true,
        currentBranch: 'main',
        baseCommit: 'abc',
        branches: ['main'],
      })),
      inspect: vi.fn(),
      cleanup: vi.fn(),
    },
    getSession: vi.fn(),
    getTranscript: vi.fn(),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
    subscribeEvents: vi.fn(),
  } as unknown as ManagedAgentProvider;
}

export function renderPanel(options?: {
  language?: WebShellLanguage;
  sideSessionHost?: OverviewSideSessionHost | null;
  managedFleet?: React.ComponentProps<
    typeof SessionOverviewPanel
  >['managedFleet'];
}) {
  const onOpenSession = vi.fn();
  const onOpenSplit = vi.fn();
  const host =
    options?.sideSessionHost === null
      ? undefined
      : (options?.sideSessionHost ?? defaultHost);
  act(() => {
    root.render(
      <I18nProvider language={options?.language ?? 'en'}>
        <WebShellPortalRootContext.Provider value={null}>
          <SessionOverviewPanel
            onOpenSession={onOpenSession}
            onOpenSplit={onOpenSplit}
            includeOtherWorkspaces
            manageLiveState={false}
            sideSessionHost={host}
            managedFleet={options?.managedFleet}
          />
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
  });
  return { onOpenSession, onOpenSplit };
}

export function resetOverviewMonitorHarness(): void {
  window.localStorage.clear();
  mockContainerWidth = 1280;
  window.innerWidth = 1024;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  rectSpy = vi
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-web-shell-overview-split')) {
        return {
          x: 0,
          y: 0,
          top: 0,
          left: 0,
          right: mockContainerWidth,
          bottom: 800,
          width: mockContainerWidth,
          height: 800,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return {
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: 600,
        bottom: 40,
        width: 600,
        height: 40,
        toJSON: () => ({}),
      } as DOMRect;
    });

  connectionState = {
    sessionId: 's-current',
    clientId: 'cli-1',
    status: 'connected',
    workspaceCwd: '/ws-primary',
    capabilities: {
      v: 1,
      mode: 'http-bridge',
      modelServices: [],
      features: [
        'session_archive',
        'workspace_session_metadata',
        'session_worktree_restore_v1',
        'workspace_session_live_state',
        STANDALONE_SESSIONS_CAPABILITY,
      ],
      workspaceCwd: '/ws-primary',
      workspaces: [
        {
          id: 'ws-primary',
          cwd: '/ws-primary',
          displayName: 'Primary',
          primary: true,
          trusted: true,
        },
        {
          id: 'ws-secondary',
          cwd: '/ws-secondary',
          displayName: 'Secondary',
          primary: false,
          trusted: true,
        },
      ],
    },
  };
  sessionsState = { sessions: [], loading: false };
  otherState = { sessions: [], loading: false, notReadyCwds: [] };
  standaloneSessions = [];

  sessionCatalogController.refreshWorkspace.mockReset();
  sessionCatalogController.renamed.mockReset();
  sessionsReload.mockClear();
  otherReload.mockClear();
  statusReload.mockClear();
  standaloneListPage
    .mockReset()
    .mockImplementation(async () => ({ sessions: standaloneSessions }));

  workspaceActions = {
    deleteSession: vi.fn(async () => {}),
    archiveSession: vi.fn(async () => true),
    renameSession: vi.fn(async () => ({ displayName: 'Renamed' })),
    bindSessionPr: vi.fn(async () => ({ prs: [] })),
    exportSession: vi.fn(async () => ({
      content: '<html></html>',
      filename: 'session.html',
      mimeType: 'text/html',
      format: 'html',
    })),
    restoreWorktreeSession: vi.fn(),
    cancel: vi.fn(async () => {}),
    releaseSession: vi.fn(async () => {}),
  };
  workspaceClient = {
    listWorkspaceSessionsPage: vi.fn(async () => ({ sessions: [] })),
    workspaceByCwd: vi.fn(() => workspaceClient),
    archiveSessionsData: vi.fn(async (ids: string[]) => ({
      archived: ids,
      alreadyArchived: [],
      notFound: [],
      errors: [],
    })),
    deleteSessionsData: vi.fn(async (ids: string[]) => ({
      removed: ids,
      notFound: [],
      errors: [],
    })),
    listStandaloneSessionsPage: standaloneListPage,
    renameStandaloneSession: vi.fn(async () => {}),
    exportStandaloneSession: vi.fn(async () => ({
      content: '<html></html>',
      filename: 'session.html',
      mimeType: 'text/html',
      format: 'html',
    })),
    archiveStandaloneSessions: vi.fn(async (ids: string[]) => ({
      archived: ids,
      alreadyArchived: [],
      notFound: [],
      errors: [],
    })),
    deleteStandaloneSessions: vi.fn(async (ids: string[]) => ({
      removed: ids,
      notFound: [],
      fileCleanupPending: [],
      errors: [],
    })),
    detachSession: vi.fn(async () => {}),
    updateSessionMetadata: vi.fn(async () => ({ prs: [] })),
    cancel: vi.fn(async () => {}),
    closeSession: vi.fn(async () => {}),
    subscribeEvents: vi.fn(() => {
      throw new Error('overview cards view must not open per-session SSE');
    }),
  };
}

export function cleanupOverviewMonitorHarness(): void {
  act(() => root.unmount());
  container.remove();
  rectSpy.mockRestore();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  window.localStorage.clear();
  window.innerWidth = 1024;
}
