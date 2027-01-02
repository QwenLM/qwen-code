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
import type {
  DaemonCapabilities,
  DaemonSessionSubSessionTaskStatus,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import type { DaemonProductSessionContext } from '../../daemon/session/types';
import { I18nProvider, type WebShellLanguage } from '../../i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}

let connectionState: {
  sessionId?: string;
  clientId?: string;
  capabilities?: DaemonCapabilities;
  workspaceCwd?: string;
  sessionContext?: DaemonProductSessionContext;
  status?: string;
};
let sessionsState: {
  sessions: DaemonSessionSummary[];
  loading: boolean;
  error?: Error;
  stale?: boolean;
  nextCursor?: string;
  truncated?: boolean;
  liveMergeFailed?: boolean;
};
let otherWorkspaceSessions: Record<string, DaemonSessionSummary[]>;
let tasksByParent: Map<string, DaemonSessionSubSessionTaskStatus[]>;

const sessionCatalogController = vi.hoisted(() => ({
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
}));
const sessionsReload = vi.fn(async () => sessionsState.sessions);
const statusReload = vi.fn(async () => ({ full: { sessions: [] } }));

let workspaceActions: {
  deleteSession: ReturnType<typeof vi.fn>;
  archiveSession: ReturnType<typeof vi.fn>;
  renameSession: ReturnType<typeof vi.fn>;
  bindSessionPr: ReturnType<typeof vi.fn>;
  exportSession: ReturnType<typeof vi.fn>;
  restoreWorktreeSession: ReturnType<typeof vi.fn>;
  cancel?: ReturnType<typeof vi.fn>;
  releaseSession?: ReturnType<typeof vi.fn>;
};

let workspaceClient: {
  listWorkspaceSessionsPage: ReturnType<typeof vi.fn>;
  workspaceByCwd: ReturnType<typeof vi.fn>;
  archiveSessionsData: ReturnType<typeof vi.fn>;
  deleteSessionsData: ReturnType<typeof vi.fn>;
  listStandaloneSessionsPage: ReturnType<typeof vi.fn>;
  renameStandaloneSession: ReturnType<typeof vi.fn>;
  exportStandaloneSession: ReturnType<typeof vi.fn>;
  archiveStandaloneSessions: ReturnType<typeof vi.fn>;
  deleteStandaloneSessions: ReturnType<typeof vi.fn>;
  detachSession: ReturnType<typeof vi.fn>;
  updateSessionMetadata: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
  closeSession: ReturnType<typeof vi.fn>;
  sessionTasks: ReturnType<typeof vi.fn>;
  sessionContext: ReturnType<typeof vi.fn>;
  sendToSubSession: ReturnType<typeof vi.fn>;
  supportsLinkedSubSessionSend: boolean;
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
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
  useWorkspaceEventSignals: () => ({ subSessionTaskVersions: {} }),
}));

vi.mock('../../hooks/useScopedSessions', () => ({
  useScopedSessions: () => ({
    ...sessionsState,
    reload: sessionsReload,
  }),
}));

vi.mock('../../session-catalog/workspace-session-live-state', () => ({
  useWorkspaceSessionLiveState: () => new Map(),
}));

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

function makeSession(
  id: string,
  extra: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: id,
    workspaceCwd: '/ws-primary',
    updatedAt: '2026-12-15T10:00:00.000Z',
    ...extra,
  };
}

let taskCounter = 0;
function makeTask(
  overrides: Partial<DaemonSessionSubSessionTaskStatus> & {
    sessionId: string;
    workspaceCwd: string;
  },
): DaemonSessionSubSessionTaskStatus {
  taskCounter += 1;
  return {
    kind: 'session',
    id: `task-${taskCounter}`,
    label: overrides.label ?? overrides.sessionId,
    status: 'completed',
    startTime: 1000,
    runtimeMs: 100,
    byPerson: true,
    ...overrides,
  };
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;
const onOpenSession = vi.fn();
const onOpenInPanel = vi.fn();

function renderPanel(
  language: WebShellLanguage = 'en',
  parentScope?: React.ComponentProps<
    typeof SessionOverviewPanel
  >['parentScope'],
): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language={language}>
        <SessionOverviewPanel
          parentScope={parentScope}
          onOpenSession={onOpenSession}
          onOpenSessionInPanel={onOpenInPanel}
        />
      </I18nProvider>,
    );
  });
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function click(el: Element): void {
  el.dispatchEvent(
    new MouseEvent('click', { bubbles: true, cancelable: true }),
  );
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function subSessionLabels(): string[] {
  return Array.from(
    container!.querySelectorAll(
      '[data-web-shell-subsession-row] [data-web-shell-subsession-open-title]',
    ),
  ).map((el) => el.textContent?.trim() ?? '');
}

beforeEach(() => {
  onOpenSession.mockReset();
  onOpenInPanel.mockReset();
  otherWorkspaceSessions = {};
  tasksByParent = new Map();
  connectionState = {
    sessionId: 'current-session',
    clientId: 'client-1',
    workspaceCwd: '/ws-primary',
    status: 'connected',
    capabilities: {
      features: [
        'session_archive',
        'session_sub_session_send',
        'session_sub_session_send_daemon',
      ],
      workspaceCwd: '/ws-primary',
      workspaces: [
        { cwd: '/ws-primary', primary: true, trusted: true },
        { cwd: '/ws-trusted', primary: false, trusted: true },
      ],
    },
  };
  sessionsState = { sessions: [], loading: false };
  sessionCatalogController.refreshWorkspace.mockReset();
  sessionsReload.mockClear();
  statusReload.mockClear();
  workspaceActions = {
    deleteSession: vi.fn(async () => true),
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
    cancel: vi.fn(async () => undefined),
    releaseSession: vi.fn(async () => undefined),
  };
  workspaceClient = {
    listWorkspaceSessionsPage: vi.fn(async (cwd: string) => ({
      sessions: otherWorkspaceSessions[cwd] ?? [],
    })),
    workspaceByCwd: vi.fn((cwd: string) => ({
      listWorkspaceSessionsPage: vi.fn(async () => ({
        sessions: otherWorkspaceSessions[cwd] ?? [],
      })),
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
      updateSessionMetadata: vi.fn(async () => ({ displayName: 'Renamed' })),
      exportSession: vi.fn(async () => ({
        content: '<html></html>',
        filename: 'session.html',
        mimeType: 'text/html',
        format: 'html',
      })),
    })),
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
    listStandaloneSessionsPage: vi.fn(async () => ({ sessions: [] })),
    renameStandaloneSession: vi.fn(async () => undefined),
    exportStandaloneSession: vi.fn(async () => ({
      content: '<html></html>',
      filename: 'session.html',
      mimeType: 'text/html',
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
    })),
    detachSession: vi.fn(async () => undefined),
    updateSessionMetadata: vi.fn(async () => ({ prs: [] })),
    cancel: vi.fn(async () => undefined),
    closeSession: vi.fn(async () => undefined),
    sessionContext: vi.fn(async (sessionId: string) => ({
      sessionId,
      state: {},
    })),
    sessionTasks: vi.fn(async (sessionId: string) => ({
      tasks: [],
      subSessions: tasksByParent.get(sessionId) ?? [],
    })),
    sendToSubSession: vi.fn(async () => ({ sessionId: 'child-primary' })),
    supportsLinkedSubSessionSend: true,
  };
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

describe('SessionOverviewPanel SubSessions view integration', () => {
  const parent = {
    sessionId: 'current-session',
    workspaceCwd: '/ws-primary',
    tasks: [makeTask({ sessionId: 'child', workspaceCwd: '/ws-primary' })],
    refresh: vi.fn(),
  };

  it.each([
    ['stale', { stale: true }],
    ['truncated', { truncated: true }],
    ['nextCursor', { nextCursor: 'next-page' }],
    ['liveMergeFailed', { liveMergeFailed: true }],
  ] as const)(
    'keeps task-only child rows guarded when the scoped catalog is incomplete (%s)',
    async (_name, marker) => {
      sessionsState = { sessions: [], loading: false, ...marker };
      renderPanel('en', parent);
      await flushAsync();
      const title = container!.querySelector<HTMLButtonElement>(
        '[data-web-shell-subsession-open-title="child"]',
      )!;
      expect(title).not.toBeNull();
      expect(title.disabled).toBe(true);
    },
  );

  it.each(['parent', 'global'])(
    'scopes model queries in the %s overview',
    async (view) => {
      connectionState.capabilities!.features = ['session_context'];
      sessionsState.sessions = [
        makeSession('child', { clientCount: 1 }),
        makeSession('unrelated', { clientCount: 1 }),
      ];
      renderPanel('en', view === 'parent' ? parent : undefined);
      await flushAsync();
      if (view === 'parent') {
        expect(subSessionLabels()).toEqual(['child']);
        expect(workspaceClient.sessionContext).not.toHaveBeenCalled();
      } else {
        expect(workspaceClient.sessionContext).toHaveBeenCalledWith(
          'unrelated',
        );
      }
    },
  );

  it.each([false, true])(
    'requires an explicit action to restore a removed child (capability %s)',
    async (enabled) => {
      if (enabled)
        connectionState.capabilities!.features = [
          'session_worktree_restore_v1',
        ];
      sessionsState.sessions = [
        makeSession('child', {
          worktree: {
            slug: 'removed',
            path: '/ws-primary/.qwen/worktrees/removed',
            branch: '',
            worktreeRemoved: { archiveKey: 'removed.tar.gz' },
            canRestore: true,
          },
        }),
      ];
      const restored = {
        sessionId: 'child',
        detach: vi.fn(async () => undefined),
      };
      workspaceActions.restoreWorktreeSession.mockResolvedValue(restored);
      onOpenSession.mockImplementationOnce((...args) => {
        args[4]?.onRestoreAccepted?.();
      });
      renderPanel('en', parent);
      await flushAsync();
      const title = container!.querySelector<HTMLButtonElement>(
        '[data-web-shell-subsession-open-title="child"]',
      )!;
      expect(title.disabled).toBe(true);
      expect(
        container!.querySelector('[data-web-shell-subsession-open-panel]'),
      ).toBeNull();
      act(() => title.click());
      expect(workspaceActions.restoreWorktreeSession).not.toHaveBeenCalled();
      expect(onOpenInPanel).not.toHaveBeenCalled();
      expect(onOpenSession).not.toHaveBeenCalled();
      const restore = Array.from(container!.querySelectorAll('button')).find(
        (button) =>
          button.textContent === 'Restore snapshot and switch to this session',
      );
      if (!enabled) {
        expect(restore).toBeUndefined();
        expect(container!.textContent).toContain(
          'Snapshot is unavailable for this workspace',
        );
        return;
      }
      await act(async () => restore!.click());
      expect(
        workspaceActions.restoreWorktreeSession,
      ).toHaveBeenCalledExactlyOnceWith('child', {
        workspaceCwd: '/ws-primary',
      });
      expect(onOpenSession).toHaveBeenCalledExactlyOnceWith(
        'child',
        '/ws-primary',
        undefined,
        restored,
        expect.objectContaining({ onRestoreAccepted: expect.any(Function) }),
      );
      expect(restored.detach).not.toHaveBeenCalled();
    },
  );

  it('switches to grouped sub-sessions, reuses search and workspace catalog, and opens local rows through the overview route', async () => {
    sessionsState.sessions = [
      makeSession('parent-primary', {
        displayName: 'Parent Primary',
      }),
      makeSession('child-primary', {
        displayName: 'Primary Child',
        parentSessionId: 'parent-primary',
        hasActivePrompt: true,
      }),
    ];
    otherWorkspaceSessions['/ws-trusted'] = [
      makeSession('parent-secondary', {
        workspaceCwd: '/ws-trusted',
        displayName: 'Parent Secondary',
      }),
      makeSession('child-secondary', {
        workspaceCwd: '/ws-trusted',
        displayName: 'Secondary Child',
        parentSessionId: 'parent-secondary',
      }),
    ];
    tasksByParent.set('parent-primary', [
      makeTask({
        sessionId: 'child-primary',
        workspaceCwd: '/ws-primary',
        status: 'running',
      }),
    ]);
    tasksByParent.set('parent-secondary', [
      makeTask({
        sessionId: 'child-secondary',
        workspaceCwd: '/ws-trusted',
        status: 'completed',
      }),
    ]);
    renderPanel();
    await flushAsync();
    expect(
      container!.querySelector('[data-web-shell-session-table-viewport]'),
    ).not.toBeNull();

    act(() =>
      click(
        container!.querySelector(
          '[data-web-shell-overview-view="subSessions"]',
        )!,
      ),
    );
    await flushAsync();
    expect(
      container!.querySelector('[data-web-shell-subsessions]'),
    ).not.toBeNull();
    expect(
      container!.querySelector('[data-web-shell-session-table-viewport]'),
    ).toBeNull();
    expect(subSessionLabels()).toEqual(['Primary Child', 'Secondary Child']);
    const workspaceGroups = Array.from(
      container!.querySelectorAll('[data-web-shell-subsession-workspace]'),
    ).map((el) => el.getAttribute('data-web-shell-subsession-workspace'));
    expect(workspaceGroups).toEqual(['/ws-primary', '/ws-trusted']);
    const taskCalls = workspaceClient.sessionTasks.mock.calls.map(
      (call) => call[0] as string,
    );
    expect(taskCalls.sort()).toEqual(['parent-primary', 'parent-secondary']);
    expect(taskCalls).not.toContain('child-primary');
    expect(taskCalls).not.toContain('child-secondary');

    const search = container!.querySelector(
      'input[aria-label="Search title, branch, PR or ID…"]',
    ) as HTMLInputElement;
    expect(search).not.toBeNull();
    act(() => setInputValue(search, 'Secondary'));
    expect(subSessionLabels()).toEqual(['Secondary Child']);
    act(() => setInputValue(search, ''));
    expect(subSessionLabels()).toEqual(['Primary Child', 'Secondary Child']);

    act(() =>
      click(
        container!.querySelector(
          '[data-web-shell-subsession-open-panel="child-primary"]',
        )!,
      ),
    );
    expect(onOpenSession.mock.calls[0]?.slice(0, 2)).toEqual([
      'child-primary',
      '/ws-primary',
    ]);
    expect(onOpenInPanel).not.toHaveBeenCalled();

    act(() =>
      click(
        container!.querySelector('[data-web-shell-overview-view="sessions"]')!,
      ),
    );
    await flushAsync();
    expect(
      container!.querySelector('[data-web-shell-session-table-viewport]'),
    ).not.toBeNull();
    expect(container!.querySelector('[data-web-shell-subsessions]')).toBeNull();
    act(() => {
      container!
        .querySelector('[data-web-shell-overview-view="sessions"]')!
        .dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
        );
    });
    await flushAsync();
    expect(
      container!.querySelector('[data-web-shell-subsessions]'),
    ).not.toBeNull();
  });

  it('keeps focus on the overview tab when switching to and from AI triage', async () => {
    sessionsState = {
      sessions: [makeSession('focus-session')],
      loading: false,
    };
    renderPanel();
    await flushAsync();
    const tab = (view: string) =>
      container!.querySelector<HTMLButtonElement>(
        `#sessions-overview-tab-${view}`,
      )!;
    const selected = () =>
      container!.querySelector<HTMLButtonElement>(
        '[data-web-shell-overview-view][aria-selected="true"]',
      );
    const key = (view: string, keyName: string) => {
      act(() => {
        tab(view).focus();
        tab(view).dispatchEvent(
          new KeyboardEvent('keydown', { key: keyName, bubbles: true }),
        );
      });
    };

    key('sessions', 'ArrowRight');
    await flushAsync();
    expect(selected()).toBe(tab('subSessions'));
    expect(document.activeElement).toBe(tab('subSessions'));

    key('subSessions', 'ArrowRight');
    await flushAsync();
    expect(selected()).toBe(tab('supervisor'));
    expect(document.activeElement).toBe(tab('supervisor'));

    key('supervisor', 'ArrowLeft');
    await flushAsync();
    expect(selected()).toBe(tab('subSessions'));
    expect(document.activeElement).toBe(tab('subSessions'));

    act(() => click(tab('supervisor')));
    await flushAsync();
    expect(selected()).toBe(tab('supervisor'));
    expect(document.activeElement).toBe(tab('supervisor'));

    act(() => click(tab('sessions')));
    await flushAsync();
    expect(selected()).toBe(tab('sessions'));
    expect(document.activeElement).toBe(tab('sessions'));
  });
});
