// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { type DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import sidebarStyles from './WebShellSidebar.module.css';
import {
  createDaemonSdkMock,
  createSessionCatalogHooksMock,
  setupWorkspaceRemovalSidebarSuite,
  active,
  archived,
  capabilities,
  channelState,
  connection,
  listWorkspaceSessions,
  useChannels,
  useSessionCatalogPollingSpy,
  useSessions,
  workspace,
} from '../../test/workspaceRemovalSidebarHarness';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => createDaemonSdkMock());
vi.mock('../../session-catalog/session-catalog-hooks', () =>
  createSessionCatalogHooksMock(),
);

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

let container: HTMLDivElement;
let archivedSessionsTarget: HTMLDivElement;

const {
  renderSidebar,
  click,
  ensureWorkspaceExpanded,
  expandWorkspace,
  openArchiveSettings,
  switchSessionSource,
} = setupWorkspaceRemovalSidebarSuite(
  { I18nProvider, WebShellSidebar },
  {
    setContainer: (value) => {
      container = value;
    },
    setArchivedSessionsTarget: (value) => {
      archivedSessionsTarget = value;
    },
  },
);

describe('WebShellSidebar session source switch', () => {
  it('can hide the switch while keeping every catalog scoped to tasks', async () => {
    renderSidebar({ showSessionSourceSwitch: false });

    expect(container.querySelector('[aria-label="Session source"]')).toBeNull();
    expect(
      useSessions.mock.calls.every(
        ([options]) => options?.sourceType === 'default',
      ),
    ).toBe(true);

    await expandWorkspace('other');
    expect(listWorkspaceSessions).toHaveBeenCalled();
    expect(
      listWorkspaceSessions.mock.calls.every(
        ([options]) => options?.sourceType === 'default',
      ),
    ).toBe(true);
  });

  it('returns to task sessions when the switch is hidden at runtime', async () => {
    const taskSessions: DaemonSessionSummary[] = [
      {
        sessionId: 'task-session',
        displayName: 'Task session',
        workspaceCwd: '/tmp/project',
        sourceType: 'default',
      },
    ];
    const channelSessions: DaemonSessionSummary[] = [
      {
        sessionId: 'channel-session',
        displayName: 'Channel session',
        workspaceCwd: '/tmp/project',
        sourceType: 'channel',
      },
    ];
    useSessions.mockImplementation(
      (options?: { archiveState?: string; sourceType?: string }) => {
        if (options?.archiveState === 'archived') return archived;
        return options?.sourceType === 'channel'
          ? { ...active, sessions: channelSessions }
          : { ...active, sessions: taskSessions };
      },
    );

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    await switchSessionSource('Channels');
    expect(container.textContent).toContain('Channel session');

    renderSidebar({ showSessionSourceSwitch: false });

    expect(container.querySelector('[aria-label="Session source"]')).toBeNull();
    expect(container.textContent).toContain('Task session');
    expect(container.textContent).not.toContain('Channel session');
    expect(
      useSessions.mock.calls.findLast(
        ([options]) =>
          options?.archiveState === 'active' && options.group !== 'pinned',
      )?.[0]?.sourceType,
    ).toBe('default');

    renderSidebar();
    const tasksTab = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).find((button) => button.textContent?.trim() === 'Tasks');
    expect(tasksTab?.getAttribute('data-state')).toBe('active');
  });

  it('preserves channel completion state when hidden at runtime', async () => {
    const channelSession: DaemonSessionSummary = {
      sessionId: 'channel-session',
      displayName: 'Channel session',
      workspaceCwd: '/tmp/project',
      sourceType: 'channel',
      hasActivePrompt: true,
    };
    const taskSession: DaemonSessionSummary = {
      sessionId: 'task-session',
      displayName: 'Task session',
      workspaceCwd: '/tmp/project',
      sourceType: 'default',
    };
    let channelResult = {
      ...active,
      sessions: [channelSession],
      loading: false,
    };
    const taskResult = {
      ...active,
      sessions: [taskSession],
      loading: false,
    };
    useSessions.mockImplementation(
      (options?: { archiveState?: string; sourceType?: string }) => {
        if (options?.archiveState === 'archived') return archived;
        return options?.sourceType === 'channel' ? channelResult : taskResult;
      },
    );

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    await switchSessionSource('Channels');
    channelResult = { ...channelResult, loading: true };
    renderSidebar();
    channelResult = { ...channelResult, loading: false };
    renderSidebar();
    channelResult = { ...channelResult, loading: true };
    renderSidebar();
    channelResult = {
      ...channelResult,
      sessions: [{ ...channelSession, hasActivePrompt: false }],
      loading: false,
    };
    renderSidebar();

    const findChannelStatusDot = () =>
      Array.from(container.querySelectorAll<HTMLElement>('[role="button"]'))
        .find((candidate) => candidate.textContent?.includes('Channel session'))
        ?.querySelector('[class*="sessionStatusDot"]');
    expect(findChannelStatusDot()).not.toBeNull();

    renderSidebar({ showSessionSourceSwitch: false });
    expect(container.textContent).toContain('Task session');
    renderSidebar();
    await switchSessionSource('Channels');

    expect(findChannelStatusDot()).not.toBeNull();
  });

  it('never renders primary sessions from the inactive source', async () => {
    active.sessions.push(
      {
        sessionId: 'task-session',
        displayName: 'Task session',
        workspaceCwd: '/tmp/project',
        sourceType: 'default',
      },
      {
        sessionId: 'channel-session',
        displayName: 'Channel session',
        workspaceCwd: '/tmp/project',
        sourceType: 'channel',
      },
    );
    renderSidebar();
    await ensureWorkspaceExpanded('project');

    expect(container.textContent).toContain('Task session');
    expect(container.textContent).not.toContain('Channel session');

    await switchSessionSource('Channels');

    expect(container.textContent).not.toContain('Task session');
    expect(container.textContent).toContain('Channel session');
  });

  it('folds scheduled-task runs into one row below own sessions', async () => {
    const scheduledRun: DaemonSessionSummary = {
      sessionId: 'scheduled-run',
      displayName: 'Hourly review · 08-31 09:30',
      workspaceCwd: '/tmp/project',
      sourceType: 'default',
      sourceId: 'scheduled_task_run:task-1',
      parentSessionId: 'controller',
    };
    active.sessions = [
      { ...scheduledRun, needsContinuation: true },
      {
        ...scheduledRun,
        sessionId: 'scheduled-run-2',
        displayName: 'Investigate flake',
        isWaitingForPermission: true,
      },
      {
        sessionId: 'scheduled-child',
        displayName: 'Review follow-up',
        workspaceCwd: '/tmp/project',
        sourceType: 'workspace_send',
        parentSessionId: 'scheduled-run',
        isWaitingForUserQuestion: true,
      },
      {
        sessionId: 'own',
        displayName: 'Own session',
        workspaceCwd: '/tmp/project',
        sourceType: 'default',
      },
    ];
    renderSidebar();
    await ensureWorkspaceExpanded('project');

    const titles = () =>
      Array.from(
        container.querySelectorAll('[data-web-shell-session-title]'),
        (title) => title.textContent,
      );
    const group = () =>
      container.querySelector('section[aria-label="Hourly review"]')!;
    const header = () =>
      group().querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    expect(titles()).toEqual(['Own session']);
    expect(
      container.querySelector('section[aria-label="Ungrouped"]'),
    ).toBeNull();
    expect(
      group().querySelector('[data-web-shell-scheduled-task-group]'),
    ).not.toBeNull();
    expect(header().getAttribute('aria-expanded')).toBe('false');
    expect(header().textContent).toBe(
      'Hourly review1 Approval1 Input1 Continue· 2',
    );
    expect(
      header()
        .querySelector('[data-web-shell-group-waiting]')
        ?.getAttribute('aria-label'),
    ).toBe('3 sessions waiting for you');

    await act(async () => click(header()));
    // Own sessions stay first; the hidden prefix keeps the full run name.
    expect(titles()).toEqual([
      'Own session',
      'Hourly review · 08-31 09:30',
      'Investigate flake',
    ]);
    const runTitle = group().querySelector('[data-web-shell-session-title]')!;
    expect(runTitle.querySelector('.sr-only')?.textContent).toBe(
      'Hourly review · ',
    );
    expect(
      group().querySelector('[data-web-shell-scheduled-task-session]'),
    ).toBeNull();

    const childToggle = group().querySelector<HTMLButtonElement>(
      '[data-web-shell-session-tree-count]',
    )!;
    await act(async () => click(childToggle));
    expect(titles()).toEqual([
      'Own session',
      'Hourly review · 08-31 09:30',
      'Review follow-up',
      'Investigate flake',
    ]);
    expect(
      group().querySelector('[data-session-tree-depth="1"]')?.textContent,
    ).toContain('Review follow-up');
    expect(
      window.localStorage.getItem(
        'qwen-code-web-shell-collapsed-session-groups',
      ),
    ).toContain('expanded:scheduled-task:task-1');

    await act(async () => click(header()));
    expect(titles()).toEqual(['Own session']);
  });

  it('shows when a sub-session of a grouped run needs to continue', async () => {
    const session = {
      workspaceCwd: '/tmp/project',
      sourceType: 'default',
    };
    active.sessions = [
      {
        ...session,
        sessionId: 'scheduled-run',
        displayName: 'Hourly review · 08-31 09:30',
        sourceId: 'scheduled_task_run:task-1',
        parentSessionId: 'controller',
        color: 'blue',
      },
      {
        ...session,
        sessionId: 'scheduled-child',
        displayName: 'Review follow-up',
        parentSessionId: 'scheduled-run',
        needsContinuation: true,
      },
      { ...session, sessionId: 'own', displayName: 'Own session' },
    ];
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    workspace.capabilities = connection.capabilities;
    renderSidebar();
    await ensureWorkspaceExpanded('project');

    const section = (label: string) =>
      container.querySelector(`section[aria-label="${label}"]`)!;
    const titles = (label: string) =>
      Array.from(
        section(label).querySelectorAll('[data-web-shell-session-title]'),
        (title) => title.textContent,
      );
    expect(titles('Ungrouped')).toEqual(['Own session']);
    expect(titles('Blue')).toEqual(['Hourly review · 08-31 09:30']);

    const runToggle = section('Blue').querySelector<HTMLButtonElement>(
      '[data-web-shell-session-tree-count]',
    )!;
    expect(runToggle.getAttribute('aria-label')).toBe(
      '1 sub-session · Continue execution needed',
    );
    expect(runToggle.textContent).toContain('Continue');
    await act(async () => click(runToggle));
    expect(titles('Blue')).toEqual([
      'Hourly review · 08-31 09:30',
      'Review follow-up',
    ]);

    const groupHeader = section('Blue').querySelector<HTMLButtonElement>(
      'button[aria-expanded]',
    )!;
    await act(async () => click(groupHeader));
    expect(titles('Blue')).toEqual([]);
    expect(groupHeader.textContent).toBe('Blue1 Continue· 1');
  });

  it.each([
    {
      label: 'active work',
      activeWorkState: 'active' as const,
      selector: '[data-web-shell-session-active-work]',
    },
    {
      label: 'unknown activity',
      activeWorkState: 'unknown' as const,
      selector: '[aria-label="Background activity unknown"]',
    },
  ])('keeps the scheduled-task marker with $label status', async (scenario) => {
    active.sessions.push({
      sessionId: `scheduled-${scenario.activeWorkState}`,
      displayName: 'Hourly review · 08-31 09:30',
      workspaceCwd: '/tmp/project',
      sourceType: 'default',
      sourceId: 'scheduled_task_run:task-1',
      activeWorkState: scenario.activeWorkState,
      color: 'blue',
    });
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    workspace.capabilities = connection.capabilities;

    renderSidebar();
    await ensureWorkspaceExpanded('project');

    const row = container
      .querySelector('[data-web-shell-session-title]')
      ?.closest('[role="button"]');
    expect(
      row?.querySelector('[data-web-shell-scheduled-task-session]'),
    ).toBeTruthy();
    expect(Boolean(row?.querySelector(scenario.selector))).toBe(
      scenario.activeWorkState === 'active',
    );
    if (scenario.activeWorkState === 'active') {
      expect(
        row
          ?.querySelector(scenario.selector)
          ?.classList.contains(sidebarStyles.sessionStatusDotRunning),
      ).toBe(true);
    }
  });

  it('keeps the scheduled-task marker when a run is grouped by color', async () => {
    const organizedCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    connection.capabilities = organizedCapabilities;
    workspace.capabilities = organizedCapabilities;
    active.sessions.push({
      sessionId: 'scheduled-run',
      displayName: 'Hourly review · 08-31 09:30',
      workspaceCwd: '/tmp/project',
      sourceType: 'default',
      sourceId: 'scheduled_task_run:task-1',
      color: 'blue',
    });

    renderSidebar();
    await ensureWorkspaceExpanded('project');

    const colorGroup = container.querySelector('section[aria-label="Blue"]');
    const row = colorGroup
      ?.querySelector('[data-web-shell-session-title]')
      ?.closest('[role="button"]');
    expect(row).toBeTruthy();
    const sourceIcon = row?.querySelector(
      '[data-web-shell-scheduled-task-session]',
    );
    expect(sourceIcon).toBeTruthy();
    expect(sourceIcon?.closest('[class*="sessionMetaSlot"]')).toBeTruthy();
    expect(sourceIcon?.closest('[class*="sessionStatusSlot"]')).toBeNull();
  });

  it('keeps the scheduled-task marker in the archived row meta slot', async () => {
    archived.sessions.push({
      sessionId: 'archived-scheduled-run',
      displayName: 'Archived hourly review',
      workspaceCwd: '/tmp/project',
      sourceType: 'default',
      sourceId: 'scheduled_task_run:task-1',
      isArchived: true,
    });

    renderSidebar();
    await openArchiveSettings();

    const title = Array.from(
      container.querySelectorAll('[data-web-shell-session-title]'),
    ).find((candidate) => candidate.textContent === 'Archived hourly review');
    const sourceIcon = title
      ?.closest('[class*="sessionRow"]')
      ?.querySelector('[data-web-shell-scheduled-task-session]');
    expect(sourceIcon).toBeTruthy();
    expect(sourceIcon?.closest('[class*="archivedCardMeta"]')).toBeTruthy();
    expect(sourceIcon?.closest('[class*="sessionStatusSlot"]')).toBeNull();
  });

  it('preserves channel completion state while the tasks source is active', async () => {
    const channelSession: DaemonSessionSummary = {
      sessionId: 'channel-session',
      displayName: 'Channel session',
      workspaceCwd: '/tmp/project',
      sourceType: 'channel',
      hasActivePrompt: true,
    };
    const taskSession: DaemonSessionSummary = {
      sessionId: 'task-session',
      displayName: 'Task session',
      workspaceCwd: '/tmp/project',
      sourceType: 'default',
    };
    let channelResult = {
      ...active,
      sessions: [channelSession],
      loading: false,
    };
    let taskResult = {
      ...active,
      sessions: [taskSession],
      loading: false,
    };
    useSessions.mockImplementation(
      (options?: { archiveState?: string; sourceType?: string }) => {
        if (options?.archiveState === 'archived') return archived;
        return options?.sourceType === 'channel' ? channelResult : taskResult;
      },
    );
    renderSidebar();
    await ensureWorkspaceExpanded('project');

    await switchSessionSource('Channels');
    channelResult = { ...channelResult, loading: true };
    renderSidebar();
    channelResult = { ...channelResult, loading: false };
    renderSidebar();
    await switchSessionSource('Tasks');

    channelResult = {
      ...channelResult,
      sessions: [taskSession],
      loading: false,
    };
    await switchSessionSource('Channels');
    channelResult = { ...channelResult, loading: true };
    renderSidebar();
    channelResult = {
      ...channelResult,
      sessions: [{ ...channelSession, hasActivePrompt: false }],
      loading: false,
    };
    renderSidebar();

    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((candidate) => candidate.textContent?.includes('Channel session'));
    expect(row).toBeDefined();
    expect(row!.querySelector('[class*="sessionStatusDot"]')).not.toBeNull();

    // A Tasks-source reconcile while the channel marker exists must not wipe
    // it: the marker belongs to the inactive source and must survive.
    await switchSessionSource('Tasks');
    taskResult = {
      ...taskResult,
      sessions: [
        taskSession,
        {
          sessionId: 'second-task-session',
          displayName: 'Second task session',
          workspaceCwd: '/tmp/project',
          sourceType: 'default',
        },
      ],
    };
    renderSidebar();
    await act(async () => {
      await Promise.resolve();
    });

    await switchSessionSource('Channels');
    channelResult = { ...channelResult, sessions: [...channelResult.sessions] };
    renderSidebar();
    await act(async () => {
      await Promise.resolve();
    });

    const restoredRow = Array.from(
      container.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((candidate) => candidate.textContent?.includes('Channel session'));
    expect(restoredRow).toBeDefined();
    expect(
      restoredRow!.querySelector('[class*="sessionStatusDot"]'),
    ).not.toBeNull();
  });

  it('applies the source switch to the archived list', async () => {
    archived.sessions.push(
      {
        sessionId: 'archived-task-session',
        displayName: 'Archived task session',
        workspaceCwd: '/tmp/project',
        sourceType: 'default',
        isArchived: true,
      },
      {
        sessionId: 'archived-channel-session',
        displayName: 'Archived channel session',
        workspaceCwd: '/tmp/project',
        sourceType: 'channel',
        isArchived: true,
      },
    );
    renderSidebar({
      layout: 'rail',
      activePage: 'settings',
      primaryNav: { items: ['channels'] },
    });
    expect(container.querySelector('[class*="railLayout"]')).not.toBeNull();
    await openArchiveSettings();
    const filterTrigger =
      archivedSessionsTarget.querySelector<HTMLButtonElement>(
        'button[aria-label="Filter and sort archived conversations"]',
      )!;
    expect(filterTrigger).not.toBeNull();

    // Default "All conversations" includes both tasks and channels.
    expect(container.textContent).toContain('Archived task session');
    expect(container.textContent).toContain('Archived channel session');

    const pickArchiveFilterOption = async (label: string) => {
      await act(async () => {
        click(filterTrigger, true);
        await Promise.resolve();
      });
      const item = Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
      ).find((candidate) => candidate.textContent?.trim() === label)!;
      expect(item).toBeDefined();
      await act(async () => {
        click(item, true);
        await Promise.resolve();
      });
    };

    await pickArchiveFilterOption('Tasks');
    expect(
      useSessions.mock.calls.findLast(
        ([options]) => options?.archiveState === 'archived',
      )?.[0]?.sourceType,
    ).toBe('default');
    expect(container.textContent).toContain('Archived task session');
    expect(container.textContent).not.toContain('Archived channel session');

    await pickArchiveFilterOption('Channels');

    // Both halves of the archived application: the request carries the
    // channel sourceType, and the client-side dedupe filter keeps archived
    // task sessions out of the Channels option.
    expect(
      useSessions.mock.calls.findLast(
        ([options]) => options?.archiveState === 'archived',
      )?.[0]?.sourceType,
    ).toBe('channel');
    expect(container.textContent).toContain('Archived channel session');
    expect(container.textContent).not.toContain('Archived task session');
    expect(
      useSessions.mock.calls.findLast(
        ([options]) => options?.archiveState !== 'archived',
      )?.[0]?.sourceType,
    ).toBe('default');
  });

  it('switches primary and workspace-qualified lists from tasks to channels', async () => {
    renderSidebar();

    const sourceTabs = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    );
    const tasksTab = sourceTabs.find(
      (button) => button.textContent?.trim() === 'Tasks',
    );
    const channelsTab = sourceTabs.find(
      (button) => button.textContent?.trim() === 'Channels',
    );
    expect(tasksTab?.getAttribute('data-state')).toBe('active');
    expect(channelsTab).toBeDefined();
    expect(
      useSessions.mock.calls.find(
        ([options]) =>
          options?.archiveState === 'active' && options.group !== 'pinned',
      )?.[0]?.sourceType,
    ).toBe('default');

    await switchSessionSource('Channels');

    expect(channelsTab?.getAttribute('data-state')).toBe('active');
    expect(
      useSessions.mock.calls.findLast(
        ([options]) =>
          options?.archiveState === 'active' && options.group !== 'pinned',
      )?.[0]?.sourceType,
    ).toBe('channel');

    await expandWorkspace('other');
    expect(
      listWorkspaceSessions.mock.calls.some(
        ([options]) => options?.sourceType === 'channel',
      ),
    ).toBe(true);
  });

  it('hides the switch and keeps legacy session requests unfiltered', async () => {
    connection.capabilities = {
      ...capabilities,
      features: capabilities.features.filter(
        (feature) => feature !== 'session_source_metadata',
      ),
    };
    renderSidebar();

    expect(container.querySelector('[aria-label="Session source"]')).toBeNull();
    expect(
      useSessions.mock.calls.every(
        ([options]) => options?.sourceType === undefined,
      ),
    ).toBe(true);
    await expandWorkspace('other');
    expect(listWorkspaceSessions).toHaveBeenCalled();
    expect(
      listWorkspaceSessions.mock.calls.every(
        ([options]) => options?.sourceType === undefined,
      ),
    ).toBe(true);
  });

  it('polls channel sessions on the active-session interval', async () => {
    const channelCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'channel_management'],
    };
    connection.capabilities = channelCapabilities;
    workspace.capabilities = channelCapabilities;
    const setIntervalSpy = vi.spyOn(window, 'setInterval');
    const clearIntervalSpy = vi.spyOn(window, 'clearInterval');
    renderSidebar();
    await ensureWorkspaceExpanded('project');
    expect(useSessionCatalogPollingSpy).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      2_000,
    );
    expect(
      setIntervalSpy.mock.calls.some(([, timeout]) => timeout === 2_000),
    ).toBe(false);
    const channelsTab = await switchSessionSource('Channels');
    expect(channelsTab?.getAttribute('data-state')).toBe('active');
    // The channel source moves the primary session catalog onto the active
    // polling interval through the catalog store...
    expect(useSessionCatalogPollingSpy).toHaveBeenCalledWith(
      workspace.client,
      expect.anything(),
      2_000,
    );
    // ...and the channel catalog rides its own interval at the same cadence.
    const activePoll = setIntervalSpy.mock.calls.findLast(
      ([, timeout]) => timeout === 2_000,
    );
    expect(activePoll).toBeDefined();
    const activePollIndex = setIntervalSpy.mock.calls
      .map(([, timeout]) => timeout)
      .lastIndexOf(2_000);
    const activePollId = setIntervalSpy.mock.results[activePollIndex]?.value;
    channelState.reload.mockClear();

    await act(async () => {
      const callback = activePoll![0];
      expect(callback).toBeTypeOf('function');
      if (typeof callback === 'function') callback();
      await Promise.resolve();
    });

    expect(channelState.reload).toHaveBeenCalledOnce();

    // Leaving the Channels tab tears the interval down; otherwise the sidebar
    // keeps reloading the channel catalog while the Tasks tab is active.
    channelState.reload.mockClear();
    await switchSessionSource('Tasks');
    expect(clearIntervalSpy).toHaveBeenCalledWith(activePollId);
  });

  it('backs off the channel catalog poll while the channels hook errors', async () => {
    const channelCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'channel_management'],
    };
    connection.capabilities = channelCapabilities;
    workspace.capabilities = channelCapabilities;
    channelState.error = new Error('channels endpoint down');
    const setIntervalSpy = vi.spyOn(window, 'setInterval');

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    await switchSessionSource('Channels');

    // A persistently failing channels endpoint must not be re-requested on
    // the 2s active cadence; the poll downshifts like the sibling pollers.
    expect(
      setIntervalSpy.mock.calls.some(([, timeout]) => timeout === 2_000),
    ).toBe(false);
    expect(
      setIntervalSpy.mock.calls.some(([, timeout]) => timeout === 30_000),
    ).toBe(true);
  });

  it('keeps a flat channel list when channel metadata is unavailable', async () => {
    active.sessions.push({
      sessionId: 'legacy-channel-session',
      displayName: 'Legacy channel',
      workspaceCwd: '/tmp/project',
      sourceType: 'channel',
      sourceId: 'legacy-bot',
    });
    renderSidebar();
    await ensureWorkspaceExpanded('project');
    await switchSessionSource('Channels');

    expect(useChannels).toHaveBeenLastCalledWith(
      expect.objectContaining({ autoLoad: false, enabled: false }),
    );
    expect(container.textContent).toContain('Legacy channel');
    expect(
      container.querySelector(`section.${sidebarStyles.sessionGroupSection}`),
    ).toBeNull();
  });
});
