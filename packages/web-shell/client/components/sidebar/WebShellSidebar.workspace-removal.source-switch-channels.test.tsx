// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { type DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  createDaemonSdkMock,
  createSessionCatalogHooksMock,
  setupWorkspaceRemovalSidebarSuite,
  active,
  archived,
  capabilities,
  channelState,
  connection,
  useChannels,
  useSessions,
  workspace,
  workspaceActions,
} from '../../test/workspaceRemovalSidebarHarness';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => createDaemonSdkMock());
vi.mock('../../session-catalog/session-catalog-hooks', () =>
  createSessionCatalogHooksMock(),
);

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');
const { COLLAPSED_SESSION_SECTIONS_STORAGE_KEY } = await import(
  './collapsedSessionSections'
);

let container: HTMLDivElement;

const {
  renderSidebar,
  click,
  setInputValue,
  ensureWorkspaceExpanded,
  switchSessionSource,
  enableChannelOrganization,
  setChannelCatalog,
  settleGroupsCatalog,
  openSessionSearch,
} = setupWorkspaceRemovalSidebarSuite(
  { I18nProvider, WebShellSidebar },
  {
    setContainer: (value) => {
      container = value;
    },
  },
);

describe('WebShellSidebar session source switch', () => {
  it('checks the provider cwd, not a trusted primary or sibling', async () => {
    enableChannelOrganization();
    const [primary, sibling, denied] = capabilities.workspaces;
    workspace.capabilities = {
      ...workspace.capabilities!,
      workspaceCwd: denied.cwd,
    };
    renderSidebar();
    await switchSessionSource('Channels');
    expect(useChannels).toHaveBeenLastCalledWith({
      autoLoad: false,
      enabled: false,
    });
    renderSidebar({ workspaces: [primary, sibling] });
    expect(useChannels).toHaveBeenLastCalledWith({
      autoLoad: false,
      enabled: false,
    });
  });

  it('stops polling and hides retained data until a fresh trusted load', async () => {
    enableChannelOrganization();
    setChannelCatalog();
    active.sessions.push({
      sessionId: 'ding-one-session',
      displayName: 'DingTalk one',
      workspaceCwd: '/tmp/project',
      sourceType: 'channel',
      sourceId: 'ding-one',
    });
    const [primary, sibling] = capabilities.workspaces;
    const section = () =>
      container.querySelector('section[aria-label="DingTalk"]');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      renderSidebar();
      await ensureWorkspaceExpanded('project');
      await switchSessionSource('Channels');
      expect(section()).not.toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(2100));
      expect(channelState.reload).toHaveBeenCalledOnce();
      for (const workspaces of [
        [{ ...primary, trusted: false }, sibling],
        [sibling],
        [],
      ]) {
        renderSidebar({ workspaces });
        expect(useChannels).toHaveBeenLastCalledWith({
          autoLoad: false,
          enabled: false,
        });
        expect(section()).toBeNull();
        await act(() => vi.advanceTimersByTimeAsync(6100));
        expect(channelState.reload).toHaveBeenCalledOnce();
      }
      setChannelCatalog();
      renderSidebar({ workspaces: [] });
      const retained = channelState.data;
      const original = workspace.capabilities!;
      workspace.capabilities = { ...original, workspaceCwd: sibling.cwd };
      channelState.data = undefined;
      renderSidebar({ workspaces: [] });
      renderSidebar({ workspaces: [sibling] });
      expect(useChannels).toHaveBeenLastCalledWith({
        autoLoad: true,
        enabled: true,
      });
      workspace.capabilities = original;
      channelState.data = retained;
      renderSidebar({ workspaces: [primary] });
      expect(useChannels).toHaveBeenLastCalledWith({
        autoLoad: true,
        enabled: true,
      });
      expect(section()).toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(2100));
      expect(channelState.reload).toHaveBeenCalledTimes(2);
      setChannelCatalog();
      renderSidebar({ workspaces: [primary] });
      expect(section()).not.toBeNull();

      await switchSessionSource('Tasks');
      renderSidebar({ workspaces: [] });
      renderSidebar({ workspaces: [primary] });
      setChannelCatalog();
      renderSidebar({ workspaces: [primary] });
      await switchSessionSource('Channels');
      expect(section()).toBeNull();
      setChannelCatalog();
      renderSidebar({ workspaces: [primary] });
      expect(section()).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('distinguishes omitted legacy capabilities from an explicitly empty registry', async () => {
    enableChannelOrganization();
    const legacy = { ...workspace.capabilities!, workspaces: undefined };
    workspace.capabilities = connection.capabilities = legacy;
    renderSidebar({ workspaces: [] });
    await switchSessionSource('Channels');
    expect(useChannels).toHaveBeenLastCalledWith({
      autoLoad: true,
      enabled: true,
    });
    workspace.capabilities = connection.capabilities = {
      ...legacy,
      workspaces: [],
    };
    renderSidebar({ workspaces: [] });
    expect(useChannels).toHaveBeenLastCalledWith({
      autoLoad: false,
      enabled: false,
    });
  });

  it('groups channel sessions by platform type and toggles each group', async () => {
    const channelCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'channel_management'],
    };
    connection.capabilities = channelCapabilities;
    workspace.capabilities = channelCapabilities;
    channelState.catalog = [
      {
        type: 'dingtalk',
        displayName: 'DingTalk',
        manageable: true,
        fields: [],
      },
      {
        type: 'feishu',
        displayName: 'Feishu',
        manageable: true,
        fields: [],
      },
    ];
    channelState.channels = {
      'ding-one': {
        name: 'ding-one',
        config: { type: 'dingtalk' },
        secrets: {},
        startsWithServe: false,
        runtime: { state: 'connected' },
      },
      'ding-two': {
        name: 'ding-two',
        config: { type: 'dingtalk' },
        secrets: {},
        startsWithServe: false,
        runtime: { state: 'connected' },
      },
      feishu: {
        name: 'feishu',
        config: { type: 'feishu' },
        secrets: {},
        startsWithServe: false,
        runtime: { state: 'connected' },
      },
    };
    channelState.data = {
      catalog: channelState.catalog,
      snapshot: { revision: '1', instances: channelState.channels },
    };
    active.sessions.push(
      {
        sessionId: 'ding-one-session',
        displayName: 'DingTalk one',
        workspaceCwd: '/tmp/project',
        sourceType: 'channel',
        sourceId: 'ding-one',
      },
      {
        sessionId: 'feishu-session',
        displayName: 'Feishu one',
        workspaceCwd: '/tmp/project',
        sourceType: 'channel',
        sourceId: 'feishu',
      },
      {
        sessionId: 'ding-two-session',
        displayName: 'DingTalk two',
        workspaceCwd: '/tmp/project',
        sourceType: 'channel',
        sourceId: 'ding-two',
        isPinned: true,
      },
      {
        sessionId: 'legacy-channel-session',
        displayName: 'Legacy channel',
        workspaceCwd: '/tmp/project',
        sourceType: 'channel',
      },
    );

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    await switchSessionSource('Channels');

    expect(useChannels).toHaveBeenLastCalledWith({
      autoLoad: true,
      enabled: true,
    });

    const dingTalkGroup = container.querySelector<HTMLElement>(
      'section[aria-label="DingTalk"]',
    );
    expect(dingTalkGroup).not.toBeNull();
    expect(dingTalkGroup!.textContent).toContain('DingTalk one');
    expect(dingTalkGroup?.textContent).toContain('DingTalk two');
    expect(dingTalkGroup?.textContent).not.toContain('Feishu one');
    expect(
      container.querySelector('section[aria-label="Feishu"]')?.textContent,
    ).toContain('Feishu one');
    expect(
      container.querySelector('section[aria-label="Other channels"]')
        ?.textContent,
    ).toContain('Legacy channel');

    const toggle = dingTalkGroup?.querySelector<HTMLButtonElement>(
      'button[aria-expanded="true"]',
    );
    await act(async () => click(toggle!));
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(dingTalkGroup?.textContent).not.toContain('DingTalk one');
    await act(async () => click(toggle!));
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(dingTalkGroup?.textContent).toContain('DingTalk one');
  });

  it('starts channel sections expanded on the first Channels visit with organization enabled', async () => {
    const channelCapabilities = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'channel_management',
        'session_organization',
      ],
    };
    connection.capabilities = channelCapabilities;
    workspace.capabilities = channelCapabilities;
    workspaceActions.listSessionGroups.mockResolvedValue({
      groups: [],
      colorOptions: [],
    });
    channelState.catalog = [
      {
        type: 'dingtalk',
        displayName: 'DingTalk',
        manageable: true,
        fields: [],
      },
    ];
    channelState.channels = {
      'ding-one': {
        name: 'ding-one',
        config: { type: 'dingtalk' },
        secrets: {},
        startsWithServe: false,
        runtime: { state: 'connected' },
      },
    };
    channelState.data = {
      catalog: channelState.catalog,
      snapshot: { revision: '1', instances: channelState.channels },
    };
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
        sessionId: 'ding-one-session',
        displayName: 'DingTalk one',
        workspaceCwd: '/tmp/project',
        sourceType: 'channel',
        sourceId: 'ding-one',
      },
    ];
    // Serve a distinct settled page per source (distinct identities), as the
    // real resource does when the source-switch refetch resolves.
    useSessions.mockImplementation(
      (options?: { archiveState?: string; sourceType?: string }) => {
        if (options?.archiveState === 'archived') {
          return { ...archived, data: archived.sessions };
        }
        if (options?.sourceType === 'channel') {
          return {
            ...active,
            sessions: channelSessions,
            data: channelSessions,
          };
        }
        return { ...active, sessions: taskSessions, data: taskSessions };
      },
    );

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    // Settle the groups catalog so the Tasks source consumes its own
    // first-sync latch before the Channels visit.
    await act(async () => {
      await workspaceActions.listSessionGroups.mock.results.at(-1)?.value;
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Task session');

    await switchSessionSource('Channels');

    const dingTalkGroup = container.querySelector<HTMLElement>(
      'section[aria-label="DingTalk"]',
    );
    expect(dingTalkGroup).not.toBeNull();
    expect(dingTalkGroup!.textContent).toContain('DingTalk one');
    // The first Channels visit consumes the channel-source latch without
    // treating the platform sections as brand-new mid-session additions.
    expect(
      dingTalkGroup!.querySelector('button[aria-expanded="true"]'),
    ).not.toBeNull();
    expect(
      window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ?? '',
    ).not.toContain('channel-type:');
  });

  it('keeps channel sections expanded when the catalog settles before the sessions page', async () => {
    enableChannelOrganization();
    setChannelCatalog();
    const taskSessions: DaemonSessionSummary[] = [
      {
        sessionId: 'task-session',
        displayName: 'Task session',
        workspaceCwd: '/tmp/project',
        sourceType: 'default',
      },
    ];
    let channelPage: DaemonSessionSummary[] | undefined = undefined;
    useSessions.mockImplementation(
      (options?: { archiveState?: string; sourceType?: string }) => {
        if (options?.archiveState === 'archived') {
          return { ...archived, data: archived.sessions };
        }
        if (options?.sourceType === 'channel') {
          // The new source's catalog entry starts unsettled: no page until
          // its fetch resolves, while the channel catalog is already loaded.
          return {
            ...active,
            sessions: channelPage ?? [],
            data: channelPage,
          };
        }
        return { ...active, sessions: taskSessions, data: taskSessions };
      },
    );

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    await settleGroupsCatalog();
    await switchSessionSource('Channels');

    // The channel catalog settled before the channel sessions page; no
    // section may be registered or persisted yet.
    expect(
      container.querySelector('section[aria-label="DingTalk"]'),
    ).toBeNull();
    expect(
      window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ?? '',
    ).not.toContain('channel-type:');

    channelPage = [
      {
        sessionId: 'ding-one-session',
        displayName: 'DingTalk one',
        workspaceCwd: '/tmp/project',
        sourceType: 'channel',
        sourceId: 'ding-one',
      },
    ];
    renderSidebar();
    await act(async () => {
      await Promise.resolve();
    });

    const dingTalkGroup = container.querySelector<HTMLElement>(
      'section[aria-label="DingTalk"]',
    );
    expect(dingTalkGroup).not.toBeNull();
    expect(dingTalkGroup!.textContent).toContain('DingTalk one');
    expect(
      dingTalkGroup!.querySelector('button[aria-expanded="true"]'),
    ).not.toBeNull();
    expect(
      window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ?? '',
    ).not.toContain('channel-type:');
  });

  it('starts the first channel section expanded when it arrives after an empty settle', async () => {
    enableChannelOrganization();
    setChannelCatalog();
    const taskSessions: DaemonSessionSummary[] = [
      {
        sessionId: 'task-session',
        displayName: 'Task session',
        workspaceCwd: '/tmp/project',
        sourceType: 'default',
      },
    ];
    let channelSessions: DaemonSessionSummary[] = [];
    useSessions.mockImplementation(
      (options?: { archiveState?: string; sourceType?: string }) => {
        if (options?.archiveState === 'archived') {
          return { ...archived, data: archived.sessions };
        }
        if (options?.sourceType === 'channel') {
          return {
            ...active,
            sessions: channelSessions,
            data: channelSessions,
          };
        }
        return { ...active, sessions: taskSessions, data: taskSessions };
      },
    );

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    await settleGroupsCatalog();
    await switchSessionSource('Channels');

    // The first Channels visit settles a defined empty catalog; the latch
    // must stay set because channel sessions are externally driven.
    expect(
      container.querySelector('section[aria-label="DingTalk"]'),
    ).toBeNull();

    // The first incoming message creates the first channel session while the
    // tab is open (the 2s poll picks it up).
    channelSessions = [
      {
        sessionId: 'ding-one-session',
        displayName: 'DingTalk one',
        workspaceCwd: '/tmp/project',
        sourceType: 'channel',
        sourceId: 'ding-one',
      },
    ];
    renderSidebar();
    await act(async () => {
      await Promise.resolve();
    });

    const dingTalkGroup = container.querySelector<HTMLElement>(
      'section[aria-label="DingTalk"]',
    );
    expect(dingTalkGroup).not.toBeNull();
    expect(
      dingTalkGroup!.querySelector('button[aria-expanded="true"]'),
    ).not.toBeNull();
    expect(
      window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ?? '',
    ).not.toContain('channel-type:');
  });

  it('keeps the first channel catalog unfiltered after a dialog search', async () => {
    enableChannelOrganization();
    setChannelCatalog();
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
        sessionId: 'ding-one-session',
        displayName: 'DingTalk one',
        workspaceCwd: '/tmp/project',
        sourceType: 'channel',
        sourceId: 'ding-one',
      },
      {
        sessionId: 'feishu-one-session',
        displayName: 'Feishu one',
        workspaceCwd: '/tmp/project',
        sourceType: 'channel',
        sourceId: 'feishu-one',
      },
    ];
    useSessions.mockImplementation(
      (options?: { archiveState?: string; sourceType?: string }) => {
        if (options?.archiveState === 'archived') {
          return { ...archived, data: archived.sessions };
        }
        if (options?.sourceType === 'channel') {
          return {
            ...active,
            sessions: channelSessions,
            data: channelSessions,
          };
        }
        return { ...active, sessions: taskSessions, data: taskSessions };
      },
    );

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    await settleGroupsCatalog();
    expect(container.textContent).toContain('Task session');

    const searchInput = await openSessionSearch();
    await act(async () => {
      setInputValue(searchInput, 'ding');
      await Promise.resolve();
    });
    await act(async () => {
      click(
        document.querySelector<HTMLButtonElement>(
          '[role="dialog"] button[aria-label="close"]',
        )!,
      );
      await Promise.resolve();
    });
    await switchSessionSource('Channels');

    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(container.textContent).toContain('DingTalk');

    const feishuGroup = container.querySelector<HTMLElement>(
      'section[aria-label="Feishu"]',
    );
    expect(feishuGroup).not.toBeNull();
    expect(
      feishuGroup!.querySelector('button[aria-expanded="true"]'),
    ).not.toBeNull();
    expect(
      window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ?? '',
    ).not.toContain('channel-type:');
  });
  it('does not reconcile channel sections against the previous source page', async () => {
    enableChannelOrganization();
    setChannelCatalog();
    const taskSession: DaemonSessionSummary = {
      sessionId: 'task-session',
      displayName: 'Task session',
      workspaceCwd: '/tmp/project',
      sourceType: 'default',
    };
    const dingSession: DaemonSessionSummary = {
      sessionId: 'ding-one-session',
      displayName: 'DingTalk one',
      workspaceCwd: '/tmp/project',
      sourceType: 'channel',
      sourceId: 'ding-one',
    };
    const feishuSession: DaemonSessionSummary = {
      sessionId: 'feishu-one-session',
      displayName: 'Feishu one',
      workspaceCwd: '/tmp/project',
      sourceType: 'channel',
      sourceId: 'feishu-one',
    };
    // The source switch retains the previous page (identity unchanged) until
    // the channel fetch settles, and that page still carries a channel row.
    const retainedPage = [taskSession, dingSession];
    let channelPage: DaemonSessionSummary[] | undefined = undefined;
    useSessions.mockImplementation(
      (options?: { archiveState?: string; sourceType?: string }) => {
        if (options?.archiveState === 'archived') {
          return { ...archived, data: archived.sessions };
        }
        if (options?.sourceType === 'channel') {
          return channelPage
            ? { ...active, sessions: channelPage, data: channelPage }
            : { ...active, sessions: retainedPage, data: retainedPage };
        }
        return { ...active, sessions: retainedPage, data: retainedPage };
      },
    );

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    await settleGroupsCatalog();
    expect(container.textContent).toContain('Task session');

    await switchSessionSource('Channels');

    // The settled page still belongs to the tasks source, so its DingTalk
    // section must not consume the channel initial-catalog latch.
    expect(container.querySelector('section[aria-label="Feishu"]')).toBeNull();
    expect(
      window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ?? '',
    ).not.toContain('channel-type:');

    channelPage = [dingSession, feishuSession];
    renderSidebar();
    await act(async () => {
      await Promise.resolve();
    });

    // Both sections register against the true channel-source page: expanded,
    // and not persisted as mid-session auto-collapses.
    for (const label of ['DingTalk', 'Feishu']) {
      const group = container.querySelector<HTMLElement>(
        `section[aria-label="${label}"]`,
      );
      expect(group).not.toBeNull();
      expect(
        group!.querySelector('button[aria-expanded="true"]'),
      ).not.toBeNull();
    }
    expect(
      window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ?? '',
    ).not.toContain('channel-type:');
  });

  it('registers manual groups as initial when organization lands after a scheduled-task settle', async () => {
    active.sessions.push({
      sessionId: 'scheduled-run',
      displayName: 'Hourly review · 08-31 09:30',
      workspaceCwd: '/tmp/project',
      sourceType: 'default',
      sourceId: 'scheduled_task_run:task-1',
    });

    renderSidebar();
    await ensureWorkspaceExpanded('project');

    // Organization is disabled, so the flat settle carries only the
    // scheduled-task section. Nothing may be persisted as collapsed yet.
    expect(
      container.querySelector('section[aria-label="Hourly review"]'),
    ).not.toBeNull();
    expect(
      window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ?? '',
    ).not.toContain('scheduled-task:');

    // The session_organization capability lands mid-session and the groups
    // catalog settles with a manual group.
    const organized = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    connection.capabilities = organized;
    workspace.capabilities = organized;
    workspaceActions.listSessionGroups.mockResolvedValue({
      groups: [{ id: 'manual-group', name: 'Manual group', color: 'blue' }],
      colorOptions: ['blue'],
    });
    renderSidebar();
    await settleGroupsCatalog();

    const manualGroup = container.querySelector(
      'section[aria-label="Manual group"]',
    );
    expect(manualGroup).not.toBeNull();
    expect(
      manualGroup!.querySelector('button[aria-expanded="true"]'),
    ).not.toBeNull();
    expect(
      window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ?? '',
    ).not.toContain('group:');
    // The organized settle keeps the scheduled-task section too: ungrouped
    // runs still form their task section while organization is enabled.
    expect(
      container.querySelector('section[aria-label="Hourly review"]'),
    ).not.toBeNull();
  });

  it('registers manual groups as initial when organization lands while the channel source is selected', async () => {
    const channelCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'channel_management'],
    };
    connection.capabilities = channelCapabilities;
    workspace.capabilities = channelCapabilities;
    setChannelCatalog();
    active.sessions.push({
      sessionId: 'scheduled-run',
      displayName: 'Hourly review · 08-31 09:30',
      workspaceCwd: '/tmp/project',
      sourceType: 'default',
      sourceId: 'scheduled_task_run:task-1',
    });
    const channelSessions: DaemonSessionSummary[] = [
      {
        sessionId: 'ding-one-session',
        displayName: 'DingTalk one',
        workspaceCwd: '/tmp/project',
        sourceType: 'channel',
        sourceId: 'ding-one',
      },
    ];
    useSessions.mockImplementation(
      (options?: { archiveState?: string; sourceType?: string }) => {
        if (options?.archiveState === 'archived') {
          return { ...archived, data: archived.sessions };
        }
        if (options?.sourceType === 'channel') {
          return {
            ...active,
            sessions: channelSessions,
            data: channelSessions,
          };
        }
        return {
          ...active,
          sessions: active.sessions,
          data: active.sessions,
        };
      },
    );

    renderSidebar();
    await ensureWorkspaceExpanded('project');

    // Organization is disabled, so the Tasks settle carries only the
    // scheduled-task section and consumes the Tasks latch.
    expect(
      container.querySelector('section[aria-label="Hourly review"]'),
    ).not.toBeNull();

    // Consume the Channels latch too while the capability is still out.
    await switchSessionSource('Channels');
    expect(
      container.querySelector('section[aria-label="DingTalk"]'),
    ).not.toBeNull();

    // The session_organization capability lands while the Channels tab is
    // selected; the groups catalog settles only after the switch back.
    const organized = {
      ...channelCapabilities,
      features: [...channelCapabilities.features, 'session_organization'],
    };
    connection.capabilities = organized;
    workspace.capabilities = organized;
    workspaceActions.listSessionGroups.mockResolvedValue({
      groups: [{ id: 'manual-group', name: 'Manual group', color: 'blue' }],
      colorOptions: ['blue'],
    });
    renderSidebar();
    await switchSessionSource('Tasks');
    await settleGroupsCatalog();

    const manualGroup = container.querySelector(
      'section[aria-label="Manual group"]',
    );
    expect(manualGroup).not.toBeNull();
    expect(
      manualGroup!.querySelector('button[aria-expanded="true"]'),
    ).not.toBeNull();
    expect(
      window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ?? '',
    ).not.toContain('group:');
  });
});
