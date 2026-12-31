// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  flushSidebar,
  installSidebarDomShims,
  sidebarSessionPage,
  useResolvedWebShellSessions,
  useSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';

const mocks = createSidebarMocks({
  connection: { capabilities: undefined },
});
const {
  connection,
  workspace,
  workspaceActions,
  active,
  pinned,
  archived,
  refreshSessionCatalogQueries,
  useSessionCatalogQueries,
  loadSession,
} = mocks;
const sessionCatalogController = {
  refreshQueries: refreshSessionCatalogQueries,
  invalidateWorkspace: vi.fn(),
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
  toggleSessionPinned: vi.fn(),
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => mocks.connection,
  useActions: () => mocks.actions,
  useWorkspace: () => mocks.workspace,
  useWorkspaceActions: () => mocks.workspaceActions,
  useChannels: () => mocks.channels,
  useSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
  useStreamingState: () => 'idle',
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: {
    enabled?: boolean;
    archiveState?: string;
    group?: string;
  }) => useResolvedWebShellSessions(mocks, options),
  useSessionCatalogController: () => sessionCatalogController,
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: (
    client: typeof mocks.workspace.client,
    query: { workspaceCwd: string; options?: Record<string, unknown> },
    options: { autoLoad?: boolean; enabled?: boolean },
  ) => useSidebarSessionCatalogQuery(client, query, options),
  useSessionCatalogQueries,
}));

// Capture the creation callbacks the sidebar hands to its recents sections
// so the handler guard can be driven directly: a disabled DOM button would
// dispatch nothing and make the assertion vacuous.
const capturedEntries = vi.hoisted(() => ({
  recent: undefined as
    | { onNewSession?: () => void; newSessionDisabled?: boolean }
    | undefined,
  standalone: undefined as
    | { onNewSession?: () => void; newSessionDisabled?: boolean }
    | undefined,
}));

vi.mock('./RecentSessions', () => ({
  RecentSessions: (props: {
    onNewSession?: () => void;
    newSessionDisabled?: boolean;
  }) => {
    capturedEntries.recent = props;
    return null;
  },
}));

vi.mock('./StandaloneRecents', () => ({
  StandaloneRecents: (props: {
    onNewSession?: () => void;
    newSessionDisabled?: boolean;
  }) => {
    capturedEntries.standalone = props;
    return null;
  },
}));

const capturedChrome = vi.hoisted(() => ({
  menu: undefined as { actions?: Record<string, unknown> } | undefined,
  section: undefined as { gitBranchWanted?: boolean } | undefined,
}));

vi.mock('./WorkspaceMenu', () => ({
  WorkspaceMenu: (props: { actions?: Record<string, unknown> }) => {
    capturedChrome.menu = props;
    return null;
  },
}));

vi.mock('./WorkspaceSection', async () => {
  const React = await import('react');
  return {
    WorkspaceSection: (props: {
      gitBranchWanted?: boolean;
      headerActions?: (
        visible: boolean,
        extras: Record<string, unknown>,
      ) => unknown;
    }) => {
      capturedChrome.section = props;
      // The workspace menu is rendered through the section's header-actions
      // render prop; pass a real gitBranch so worktree creation is eligible
      // and removing `!overloadPaused` makes the paused assertion fail.
      return React.createElement(
        React.Fragment,
        null,
        props.headerActions?.(true, {
          overview: undefined,
          gitBranch: 'main',
        }) as never,
      );
    },
    isAbsolutePath: (value: string) => value.startsWith('/'),
  };
});

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');
type SidebarProps = ComponentProps<typeof WebShellSidebar>;

installSidebarDomShims();

let root: Root;
let container: HTMLDivElement;
const onNewSession = vi.fn(() => false);
const onError = vi.fn();

function renderSidebar(
  // Every prop a caller passes is declared here, typed from the component's own
  // surface so the helper cannot silently drift from it.
  props: {
    collapsed?: boolean;
    layout?: 'rail';
    activePage?: string;
    overloadPaused?: boolean;
    overloadDetail?: string;
    onOverloadRefused?: () => void;
    onInspectOverload?: () => void;
    onOpenDaemonStatus?: () => void;
    onNewWorktreeSession?: (cwd?: string) => void;
    onLoadStandaloneSession?: (id: string) => void;
    onStandaloneNotice?: (message: string) => void;
    diskSpace?: SidebarProps['diskSpace'];
    loadAdmission?: SidebarProps['loadAdmission'];
    hostMemory?: SidebarProps['hostMemory'];
    showResourceStrip?: SidebarProps['showResourceStrip'];
    onInspectDiskSpace?: () => void;
    daemonHealthStatus?: SidebarProps['daemonHealthStatus'];
    daemonIssueCount?: number;
    footer?: SidebarProps['footer'];
  } = {},
  language: 'en' | 'zh-CN' = 'en',
) {
  const sidebar = (
    <WebShellSidebar
      collapsed={false}
      onCollapsedChange={() => {}}
      onOpenSettings={() => {}}
      onOpenDaemonStatus={props.onOpenDaemonStatus ?? (() => {})}
      onOpenScheduledTasks={() => {}}
      onOpenWorkflows={() => {}}
      onOpenGoals={() => {}}
      onOpenSessions={() => {}}
      onOpenSplitView={() => {}}
      onLeaveCurrentStandaloneForDelete={async () => false}
      onNewSession={onNewSession}
      onLoadSession={loadSession}
      onError={onError}
      {...props}
    />
  );
  act(() => {
    root.render(<I18nProvider language={language}>{sidebar}</I18nProvider>);
  });
}

const strip = () =>
  container.querySelector<HTMLElement>('[data-web-shell-overload-strip]');
const newTaskButton = (label: string) =>
  container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container.appendChild(document.createElement('div')));
  connection.status = 'connected';
  connection.loadingTranscript = false;
  connection.error = undefined;
  connection.sessionId = null;
  connection.sessionContext = undefined;
  connection.workspaceCwd = '/tmp/project';
  connection.capabilities = undefined;
  workspace.capabilities = undefined;
  workspace.client.listWorkspaceSessionsPage
    .mockReset()
    .mockResolvedValue({ sessions: [] });
  workspace.client.listStandaloneSessionsPage
    .mockReset()
    .mockResolvedValue({ sessions: [] });
  workspaceActions.listSessionGroups.mockReset();
  workspaceActions.listSessionGroups.mockResolvedValue({
    groups: [],
    colorOptions: [],
  });
  active.sessions = [];
  active.data = active.sessions;
  pinned.sessions = [];
  pinned.data = pinned.sessions;
  archived.sessions = [];
  archived.data = archived.sessions;
  refreshSessionCatalogQueries.mockReset();
  useSessionCatalogQueries.mockReset();
  useSessionCatalogQueries.mockReturnValue([]);
  loadSession.mockReset();
  onNewSession.mockClear();
  onError.mockClear();
  capturedEntries.recent = undefined;
  capturedEntries.standalone = undefined;
  capturedChrome.section = undefined;
  capturedChrome.menu = undefined;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe('WebShellSidebar overload strip', () => {
  it('shows the strip and disables New task while paused', async () => {
    renderSidebar({
      overloadPaused: true,
      overloadDetail: 'Host load ratio 2.50, event-loop p99 20 ms (cpu_load).',
    });
    await flushSidebar();
    const element = strip();
    expect(element).not.toBeNull();
    expect(element!.textContent).toBe('System overloaded — new tasks paused');
    expect(element!.getAttribute('title')).toBe(
      'Host load ratio 2.50, event-loop p99 20 ms (cpu_load).',
    );
    expect(element!.getAttribute('aria-label')).toBe(
      'System overloaded — new tasks paused: Host load ratio 2.50, event-loop p99 20 ms (cpu_load).',
    );
    const button = newTaskButton('New session');
    expect(button).not.toBeNull();
    expect(button!.disabled).toBe(true);
    act(() => {
      button!.click();
    });
    expect(onNewSession).not.toHaveBeenCalled();
  });

  it('localizes the strip in zh-CN', async () => {
    renderSidebar({ overloadPaused: true }, 'zh-CN');
    await flushSidebar();
    expect(strip()!.textContent).toBe('系统过载 · 暂停新建');
    expect(newTaskButton('新建会话')!.disabled).toBe(true);
  });

  it('labels the strip without detail when none is provided', async () => {
    renderSidebar({ overloadPaused: true });
    await flushSidebar();
    expect(strip()!.getAttribute('aria-label')).toBe(
      'System overloaded — new tasks paused',
    );
    expect(strip()!.getAttribute('title')).toBeNull();
  });

  it('renders no strip and keeps New task enabled when not paused', async () => {
    renderSidebar();
    await flushSidebar();
    expect(strip()).toBeNull();
    const button = newTaskButton('New session');
    expect(button!.disabled).toBe(false);
    act(() => {
      button!.click();
    });
    await flushSidebar();
    expect(onNewSession).toHaveBeenCalledTimes(1);
  });

  it('guards the recents creation callbacks and explains the pause', async () => {
    // Enable the recents sections so their creation callbacks are handed to
    // the (mocked) components and can be captured.
    connection.capabilities = {
      features: ['workspace_qualified_rest_core'],
    } as typeof connection.capabilities;
    workspace.capabilities = {
      features: ['standalone_sessions_v1'],
    } as typeof workspace.capabilities;
    renderSidebar({ overloadPaused: true });
    await flushSidebar();
    // Drive the callbacks directly: the DOM buttons are disabled, so a click
    // would dispatch nothing and prove nothing about the handler guard.
    const entry = capturedEntries.recent ?? capturedEntries.standalone;
    expect(entry).toBeDefined();
    expect(entry!.newSessionDisabled).toBe(true);
    act(() => {
      entry!.onNewSession!();
    });
    expect(onNewSession).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'System overloaded — new tasks paused',
      }),
      'System overloaded — new tasks paused',
    );
  });

  it('uses the overload warning callback without invoking a creation action', async () => {
    connection.capabilities = {
      features: ['workspace_qualified_rest_core'],
    } as typeof connection.capabilities;
    workspace.capabilities = {
      features: ['standalone_sessions_v1'],
    } as typeof workspace.capabilities;
    const onOverloadRefused = vi.fn();
    renderSidebar({ overloadPaused: true, onOverloadRefused });
    await flushSidebar();
    const entry = capturedEntries.recent ?? capturedEntries.standalone;
    expect(entry).toBeDefined();
    expect(entry!.newSessionDisabled).toBe(true);

    act(() => {
      entry!.onNewSession!();
    });

    expect(onNewSession).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(onOverloadRefused).toHaveBeenCalledOnce();
  });

  it('omits workspace-menu creation actions and the git poll while paused', async () => {
    connection.capabilities = {
      features: ['workspace_qualified_rest_core'],
      workspaces: [
        {
          id: 'ws-1',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'ws-2',
          cwd: '/tmp/second',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof connection.capabilities;
    renderSidebar({ overloadPaused: true, onNewWorktreeSession: () => {} });
    await flushSidebar();
    expect(capturedChrome.section).toBeDefined();
    expect(capturedChrome.menu!.actions?.['newSession']).toBeUndefined();
    expect(
      capturedChrome.menu!.actions?.['newWorktreeSession'],
    ).toBeUndefined();
    // Every New-session button (nav button + per-workspace header button)
    // must be disabled, not only the first DOM match.
    const buttons = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="New session"], button[aria-label^="New session: "]',
      ),
    );
    expect(buttons.length).toBeGreaterThanOrEqual(2);
    expect(
      buttons.some((btn) => btn.getAttribute('aria-label') === 'New session'),
    ).toBe(true);
    expect(
      buttons.some((btn) =>
        btn.getAttribute('aria-label')?.startsWith('New session: '),
      ),
    ).toBe(true);
    for (const btn of buttons) {
      expect(btn.disabled).toBe(true);
    }
    // The blocking git poll's only consumer is hidden while paused.
    expect(capturedChrome.section!.gitBranchWanted).toBe(false);
  });

  it('keeps menu creation actions and the git poll when not paused', async () => {
    connection.capabilities = {
      features: ['workspace_qualified_rest_core'],
      workspaces: [
        {
          id: 'ws-1',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'ws-2',
          cwd: '/tmp/second',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof connection.capabilities;
    renderSidebar({ onNewWorktreeSession: () => {} });
    await flushSidebar();
    expect(capturedChrome.menu!.actions?.['newSession']).toBeTypeOf('function');
    expect(capturedChrome.menu!.actions?.['newWorktreeSession']).toBeTypeOf(
      'function',
    );
    expect(capturedChrome.section!.gitBranchWanted).toBe(true);
  });

  it('passes newSessionDisabled to StandaloneRecents when the sidebar mounts it', async () => {
    workspace.capabilities = {
      features: ['standalone_sessions_v1'],
    } as typeof workspace.capabilities;
    renderSidebar({
      overloadPaused: true,
      onLoadStandaloneSession: () => {},
      onStandaloneNotice: () => {},
    });
    await flushSidebar();
    // Assert directly on the standalone capture (no `recent ?? standalone`
    // union), so dropping `newSessionDisabled={newSessionDisabled}` on the
    // sidebar's `<StandaloneRecents>` turns this case red.
    expect(capturedEntries.standalone).toBeDefined();
    expect(capturedEntries.standalone!.newSessionDisabled).toBe(true);
  });

  it('honors newSessionDisabled on the standalone header button', async () => {
    const { StandaloneRecents: RealStandaloneRecents } = await vi.importActual<
      typeof import('./StandaloneRecents')
    >('./StandaloneRecents');
    workspace.capabilities = {
      features: ['standalone_sessions_v1'],
    } as typeof workspace.capabilities;
    // The clean-empty state renders no header at all; a load error mounts
    // the error-state header with the New session button.
    workspace.client.listStandaloneSessionsPage.mockRejectedValue(
      new Error('status unavailable'),
    );
    const standaloneNew = vi.fn();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <RealStandaloneRecents
            archiveState="active"
            currentSessionId={undefined}
            refreshKey={0}
            onNewSession={standaloneNew}
            newSessionDisabled
            onLoadSession={() => {}}
            onRenameSession={() => {}}
            onMutated={() => {}}
            onStatusChange={() => {}}
            onError={() => {}}
            onNotice={() => {}}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="New session"]',
    );
    expect(button).not.toBeNull();
    expect(button!.disabled).toBe(true);
    act(() => {
      button!.click();
    });
    expect(standaloneNew).not.toHaveBeenCalled();
  });

  it('shows the warning in the collapsed rail outside the hidden home column', async () => {
    renderSidebar({
      collapsed: true,
      layout: 'rail',
      overloadPaused: true,
      overloadDetail: 'Host load ratio 2.50, event-loop p99 20 ms (cpu_load).',
    });
    await flushSidebar();

    const element = strip();
    expect(element).not.toBeNull();
    expect(element!.closest('[data-web-shell-navigation-rail]')).not.toBeNull();
    expect(element!.closest('[hidden]')).toBeNull();
    expect(element!.getAttribute('title')).toBe(
      'System overloaded — new tasks paused: Host load ratio 2.50, event-loop p99 20 ms (cpu_load).',
    );
  });

  it('shows the compact rail warning on a non-home page when expanded', async () => {
    renderSidebar({
      collapsed: false,
      layout: 'rail',
      activePage: 'scheduled-tasks',
      overloadPaused: true,
    });
    await flushSidebar();

    const element = strip();
    expect(element).not.toBeNull();
    expect(element!.closest('[data-web-shell-navigation-rail]')).not.toBeNull();
    expect(element!.closest('[hidden]')).toBeNull();
    expect(element!.textContent).toBe('');
  });

  it('keeps exactly one warning when the home preview opens', async () => {
    renderSidebar({
      collapsed: true,
      layout: 'rail',
      overloadPaused: true,
    });
    await flushSidebar();
    const home = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-home-trigger]',
    );
    expect(home).not.toBeNull();
    const pointer = new MouseEvent('pointerover', {
      bubbles: true,
      composed: true,
    });
    Object.defineProperty(pointer, 'pointerType', { value: 'mouse' });
    act(() => {
      home!.dispatchEvent(pointer);
    });
    await flushSidebar();

    expect(home!.previousElementSibling).toBeNull();
    expect(
      document.querySelectorAll('[data-web-shell-overload-strip]'),
    ).toHaveLength(1);
    expect(
      document.querySelector(
        '[data-web-shell-home-popover] [data-web-shell-overload-strip]',
      ),
    ).not.toBeNull();
  });

  it('keeps the rail warning when selection mode carries into a non-home page', async () => {
    renderSidebar({
      collapsed: false,
      layout: 'rail',
      overloadPaused: true,
    });
    await flushSidebar();
    const select = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Select sessions"]',
    );
    expect(select).not.toBeNull();
    act(() => {
      select!.click();
    });
    expect(select!.getAttribute('aria-pressed')).toBe('true');
    expect(strip()).toBeNull();

    renderSidebar({
      collapsed: false,
      layout: 'rail',
      activePage: 'scheduled-tasks',
      overloadPaused: true,
    });
    await flushSidebar();

    const element = strip();
    expect(element).not.toBeNull();
    expect(element!.closest('[data-web-shell-navigation-rail]')).not.toBeNull();
    expect(element!.closest('[hidden]')).toBeNull();
  });

  it('keeps the rail warning when a channels section is collapsed', async () => {
    connection.capabilities = {
      features: ['session_source_metadata'],
    } as typeof connection.capabilities;
    renderSidebar({
      collapsed: true,
      layout: 'rail',
      activePage: 'channels',
      overloadPaused: true,
    });
    await flushSidebar();

    expect(
      container.querySelector('[data-web-shell-sidebar-section="channels"]'),
    ).not.toBeNull();
    const element = strip();
    expect(element).not.toBeNull();
    expect(element!.closest('[data-web-shell-navigation-rail]')).not.toBeNull();
    expect(element!.closest('[hidden]')).toBeNull();
  });

  it('keeps the rail warning in expanded channels, but not when healthy', async () => {
    connection.capabilities = {
      features: ['session_source_metadata'],
    } as typeof connection.capabilities;
    renderSidebar({
      collapsed: false,
      layout: 'rail',
      activePage: 'channels',
      overloadPaused: true,
    });
    await flushSidebar();

    expect(
      container.querySelector('[data-web-shell-sidebar-section="channels"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-navigation-rail]'),
    ).not.toBeNull();
    const element = strip();
    expect(element).not.toBeNull();
    expect(element!.closest('[data-web-shell-navigation-rail]')).not.toBeNull();
    expect(element!.closest('[hidden]')).toBeNull();

    renderSidebar({
      collapsed: false,
      layout: 'rail',
      activePage: 'channels',
      overloadPaused: false,
    });
    await flushSidebar();
    expect(strip()).toBeNull();
  });

  it('opens overload diagnostics when the strip is clicked, falling back to onOpenDaemonStatus', async () => {
    const onInspectOverload = vi.fn();
    const onOpenDaemonStatus = vi.fn();
    renderSidebar({
      overloadPaused: true,
      overloadDetail:
        'Host load ratio 0.39, event-loop p99 1102 ms (event_loop_lag).',
      onInspectOverload,
      onOpenDaemonStatus,
    });
    await flushSidebar();
    const element = strip();
    expect(element).not.toBeNull();
    expect(element!.tagName).toBe('BUTTON');
    act(() => {
      element!.click();
    });
    expect(onInspectOverload).toHaveBeenCalledTimes(1);
    expect(onOpenDaemonStatus).not.toHaveBeenCalled();

    // Without an explicit onInspectOverload, clicking falls back to onOpenDaemonStatus.
    onInspectOverload.mockClear();
    onOpenDaemonStatus.mockClear();
    renderSidebar({
      collapsed: true,
      layout: 'rail',
      overloadPaused: true,
      onOpenDaemonStatus,
    });
    await flushSidebar();
    const compact = strip();
    expect(compact).not.toBeNull();
    expect(compact!.tagName).toBe('BUTTON');
    act(() => {
      compact!.click();
    });
    expect(onOpenDaemonStatus).toHaveBeenCalledTimes(1);
  });

  it('suppresses duplicate rail hover tooltips on the overload strip while showing the focus popover for keyboard users (R1-9/R2-15)', async () => {
    renderSidebar({
      collapsed: true,
      layout: 'rail',
      overloadPaused: true,
      overloadDetail:
        'Host load ratio 0.39, event-loop p99 1102 ms (event_loop_lag).',
    });
    await flushSidebar();

    // Hovering the rail overload strip must not trigger the rail's floating
    // navigation-hint tooltip on top of the native title tooltip.
    const compact = strip();
    expect(compact).not.toBeNull();
    const pointer = new MouseEvent('pointerover', {
      bubbles: true,
      composed: true,
    });
    Object.defineProperty(pointer, 'pointerType', { value: 'mouse' });
    act(() => {
      compact!.dispatchEvent(pointer);
    });
    await flushSidebar();
    expect(
      document.querySelector('[data-web-shell-rail-tooltip], [role="tooltip"]'),
    ).toBeNull();

    // Keyboard focus (where native title never shows) DOES open the rail popover.
    act(() => {
      compact!.focus();
    });
    await flushSidebar();
    expect(document.body.textContent).toContain(
      'System overloaded — new tasks paused',
    );
    expect(document.body.textContent).toContain('event_loop_lag');
  });

  it('renders advisory disk warning/critical strips without disabling creation, stacks cleanly with overload, and supports rail hover/focus', async () => {
    const GIB = 1024 ** 3;
    const diskSpace = {
      enabled: true,
      level: 'critical' as const,
      sampledAtMs: 1_700_000_000_000,
      mounts: [
        {
          deviceKey: 'dev:1',
          probePath: '/home/dev',
          paths: ['/home/dev/.qwen', '/home/dev/repo'],
          roles: ['qwen_home', 'workspace'],
          level: 'critical' as const,
          reason: 'bytes',
          freeBytes: 512 * 1024 ** 2,
          totalBytes: 200 * GIB,
          freeRatio: 0.0025,
          freeInodes: 400_000,
          totalInodes: 2_000_000,
          freeInodeRatio: 0.2,
          warnEnterBytes: 5 * GIB,
          warnExitBytes: 6 * GIB,
          critEnterBytes: 1 * GIB,
          critExitBytes: 1.5 * GIB,
          warnEnterInodes: 50_000,
          warnExitInodes: 60_000,
          critEnterInodes: 10_000,
          critExitInodes: 15_000,
        },
      ],
    };
    const onInspectDiskSpace = vi.fn();
    const onOpenDaemonStatus = vi.fn();
    const diskStrip = () =>
      document.querySelector<HTMLButtonElement>('[data-web-shell-disk-strip]');

    // Disk critical alone: strip renders with level=critical, but creation stays enabled!
    renderSidebar({
      overloadPaused: false,
      diskSpace,
      onInspectDiskSpace,
      onOpenDaemonStatus,
    });
    await flushSidebar();
    expect(strip()).toBeNull();
    const diskBtn = diskStrip();
    expect(diskBtn).not.toBeNull();
    expect(diskBtn!.getAttribute('data-level')).toBe('critical');
    expect(diskBtn!.textContent).toContain('Disk almost full · 512 MB free');
    const createBtn = newTaskButton('New session');
    expect(createBtn).not.toBeNull();
    expect(createBtn!.disabled).toBe(false);
    act(() => {
      createBtn!.click();
    });
    await flushSidebar();
    expect(onNewSession).toHaveBeenCalledTimes(1);
    act(() => {
      diskBtn!.click();
    });
    expect(onInspectDiskSpace).toHaveBeenCalledTimes(1);
    expect(onOpenDaemonStatus).not.toHaveBeenCalled();

    // Coexistence: overload + disk both visible (2 stacked strips) in expanded and rail views.
    renderSidebar({
      overloadPaused: true,
      diskSpace,
      onOpenDaemonStatus,
    });
    await flushSidebar();
    expect(strip()).not.toBeNull();
    expect(diskStrip()).not.toBeNull();

    renderSidebar({
      collapsed: true,
      layout: 'rail',
      overloadPaused: true,
      diskSpace,
      onOpenDaemonStatus,
    });
    await flushSidebar();
    const railDisk = diskStrip();
    expect(railDisk).not.toBeNull();
    expect(strip()).not.toBeNull();
    expect(
      railDisk!.closest('[data-web-shell-navigation-rail]'),
    ).not.toBeNull();

    // Hovering the rail disk strip suppresses duplicate floating hint tooltip.
    const pointer = new MouseEvent('pointerover', {
      bubbles: true,
      composed: true,
    });
    Object.defineProperty(pointer, 'pointerType', { value: 'mouse' });
    act(() => {
      railDisk!.dispatchEvent(pointer);
    });
    await flushSidebar();
    expect(
      document.querySelector('[data-web-shell-rail-tooltip], [role="tooltip"]'),
    ).toBeNull();

    // Fallback click without explicit onInspectDiskSpace calls onOpenDaemonStatus.
    act(() => {
      railDisk!.click();
    });
    expect(onOpenDaemonStatus).toHaveBeenCalledTimes(1);
  });

  it('forwards daemonHealthStatus and daemonIssueCount to the footer DaemonStatusFooterButton', async () => {
    renderSidebar({
      daemonHealthStatus: 'warning',
      daemonIssueCount: 2,
      footer: { items: ['daemonStatus'] },
    });
    await flushSidebar();
    const button = container.querySelector<HTMLButtonElement>(
      'button[data-daemon-health="warning"]',
    );
    expect(button).not.toBeNull();
    expect(button!.getAttribute('aria-label')).toBe(
      'Daemon Status — Warning (2 issues)',
    );
    const badge = button!.querySelector('[data-daemon-health-badge="warning"]');
    expect(badge?.textContent).toBe('2');

    renderSidebar({
      daemonHealthStatus: 'ok',
      daemonIssueCount: 0,
      footer: { items: ['daemonStatus'] },
    });
    await flushSidebar();
    expect(container.querySelector('[data-daemon-health]')).toBeNull();
    expect(container.querySelector('[data-daemon-health-badge]')).toBeNull();
  });

  it('pins top-left headroom strip when showResourceStrip is enabled and appends live readout to footer hover title', async () => {
    const GiB = 1024 ** 3;
    const onInspectOverload = vi.fn();
    const onInspectDiskSpace = vi.fn();
    renderSidebar({
      footer: { items: ['daemonStatus'] },
      showResourceStrip: true,
      loadAdmission: {
        enabled: true,
        overloaded: false,
        reason: null,
        loadRatio: 0.7,
        eventLoopLagP99Ms: 12,
        sampledAtMs: 5_000,
      },
      hostMemory: {
        enabled: true,
        level: 'ok',
        source: 'meminfo',
        scope: 'host',
        usedBytes: 32 * GiB,
        availableBytes: 32 * GiB,
        totalBytes: 64 * GiB,
        usedRatio: 0.5,
        sampledAtMs: 5_000,
      },
      diskSpace: {
        enabled: true,
        level: 'ok',
        sampledAtMs: 5_000,
        mounts: [],
        headroom: {
          minFreeBytes: 180 * GiB,
          minFreeTotalBytes: 500 * GiB,
          minFreeRatio: 0.36,
        },
      },
      onInspectOverload,
      onInspectDiskSpace,
    });
    await flushSidebar();

    const pinned = container.querySelector(
      '[data-daemon-resource-pills="sidebar"]',
    );
    expect(pinned).not.toBeNull();
    const loadPill = pinned!.querySelector<HTMLButtonElement>(
      '[data-daemon-resource-pill="load"]',
    )!;
    act(() => loadPill.click());
    expect(onInspectOverload).toHaveBeenCalledTimes(1);

    const footerButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Daemon Status"]',
    );
    expect(footerButton?.getAttribute('title')).toBe(
      'Daemon Status\nLoad 0.7x · MEM 50% · DSK 180G',
    );
  });

  it.each([true, false])(
    'keeps Activity independent of pinned readings (%s)',
    async (showResourceStrip) => {
      const props = {
        layout: 'rail' as const,
        showResourceStrip,
        loadAdmission: {
          enabled: true,
          overloaded: false,
          reason: null,
          loadRatio: 0.5,
          eventLoopLagP99Ms: 5,
          sampledAtMs: 1000,
        },
      };
      renderSidebar(props);
      await flushSidebar();
      const activity = container.querySelector(
        '[data-web-shell-resource-trigger]',
      );
      expect(activity?.getAttribute('aria-label')).toContain('0.5x');
      expect(
        container.querySelector(
          '[data-web-shell-home-column] [data-daemon-resource-pill]',
        ) !== null,
      ).toBe(showResourceStrip);
      expect(
        container.querySelector(
          '[data-web-shell-unified-footer] [data-web-shell-rail-more-trigger]',
        ),
      ).toBeNull();
      renderSidebar({ ...props, collapsed: true });
      await flushSidebar();
      expect(container.querySelector('[data-web-shell-resource-trigger]')).toBe(
        activity,
      );
      expect(container.querySelector('[data-daemon-resource-pill]')).toBeNull();
      renderSidebar({ ...props, footer: { items: ['collapse'] } });
      await flushSidebar();
      expect(
        container.querySelector('[data-web-shell-resource-trigger]'),
      ).toBeNull();
    },
  );

  it('marks More only while disconnected, independently of pressure', async () => {
    const props = { layout: 'rail' as const, overloadPaused: true };
    for (const status of ['connecting', 'disconnected', 'connected'] as const) {
      connection.status = status;
      renderSidebar({ ...props, collapsed: status === 'connected' });
      await flushSidebar();
      const more = container.querySelector(
        '[data-web-shell-rail-more-trigger]',
      )!;
      expect(more.querySelector('.lucide-ellipsis')).not.toBeNull();
      expect(
        more
          .querySelector('[data-web-shell-status-ring]')
          ?.getAttribute('data-level'),
      ).toBe(status === 'disconnected' ? 'critical' : undefined);
    }
  });

  it('keeps one resource status dot on the rail trigger including overload pause', async () => {
    const healthyMemory = {
      enabled: true,
      level: 'ok' as const,
      source: 'meminfo' as const,
      scope: 'host' as const,
      usedBytes: 32 * 1024 ** 3,
      availableBytes: 32 * 1024 ** 3,
      totalBytes: 64 * 1024 ** 3,
      usedRatio: 0.5,
      sampledAtMs: 5_000,
    };
    const healthyLoad = {
      enabled: true,
      overloaded: false,
      reason: null,
      loadRatio: 0.7,
      eventLoopLagP99Ms: 12,
      sampledAtMs: 5_000,
    };
    renderSidebar({
      collapsed: true,
      layout: 'rail',
      showResourceStrip: true,
      loadAdmission: healthyLoad,
      hostMemory: healthyMemory,
    });
    await flushSidebar();
    let dots = container.querySelectorAll('[data-web-shell-status-ring]');
    expect(dots).toHaveLength(0);

    renderSidebar({
      collapsed: true,
      layout: 'rail',
      showResourceStrip: true,
      loadAdmission: { ...healthyLoad, loadRatio: 1.8 },
      hostMemory: healthyMemory,
    });
    await flushSidebar();
    dots = container.querySelectorAll('[data-web-shell-status-ring]');
    expect(dots).toHaveLength(1);
    expect(dots[0].getAttribute('data-level')).toBe('elevated');
    const elevatedTrigger = dots[0].closest(
      '[data-web-shell-resource-trigger]',
    );
    expect(elevatedTrigger).not.toBeNull();
    expect(elevatedTrigger?.getAttribute('aria-label')).toContain(
      'Resources elevated',
    );

    renderSidebar({
      collapsed: true,
      layout: 'rail',
      showResourceStrip: true,
      overloadPaused: true,
      loadAdmission: healthyLoad,
      hostMemory: healthyMemory,
    });
    await flushSidebar();
    dots = container.querySelectorAll('[data-web-shell-status-ring]');
    expect(dots).toHaveLength(1);
    expect(dots[0].getAttribute('data-level')).toBe('critical');
    const overloadTrigger = dots[0].closest(
      '[data-web-shell-resource-trigger]',
    );
    expect(overloadTrigger).not.toBeNull();
    expect(overloadTrigger?.getAttribute('aria-label')).toContain(
      'System overloaded — new tasks paused',
    );
  });
});
