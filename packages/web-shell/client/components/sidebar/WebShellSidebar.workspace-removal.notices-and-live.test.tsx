// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import {
  type DaemonClient,
  type DaemonSessionSummary,
  type DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { setLivePresence } from '../../live/live-presence';
import {
  createDaemonSdkMock,
  createSessionCatalogHooksMock,
  setupWorkspaceRemovalSidebarSuite,
  active,
  archived,
  capabilities,
  connection,
  listWorkspaceSessions,
  useSessions,
  workspace,
} from '../../test/workspaceRemovalSidebarHarness';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => createDaemonSdkMock());
vi.mock('../../session-catalog/session-catalog-hooks', () =>
  createSessionCatalogHooksMock(),
);

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');
const { useSessionCatalogController } = await import(
  '../../session-catalog/session-catalog-hooks'
);

let container: HTMLDivElement;

const {
  renderSidebar,
  click,
  selectSidebarWorkspaceFilter,
  setInputValue,
  ensureWorkspaceExpanded,
  expandWorkspace,
  switchSessionSource,
  enableChannelOrganization,
  setChannelCatalog,
  openSessionSearch,
  inlineSessionAction,
  useWorkspaceSessionCatalog,
} = setupWorkspaceRemovalSidebarSuite(
  { I18nProvider, WebShellSidebar },
  {
    setContainer: (value) => {
      container = value;
    },
  },
);

describe('WebShellSidebar session list notices', () => {
  it('limits the flat session preview to five until it is expanded', async () => {
    active.sessions = Array.from({ length: 6 }, (_, index) => ({
      sessionId: `session-${index + 1}`,
      displayName: `Preview session ${index + 1}`,
      workspaceCwd: '/tmp/project',
    }));

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    expect(container.textContent).toContain('Preview session 5');
    expect(container.textContent).not.toContain('Preview session 6');

    const showMore = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Show 1 more');
    expect(showMore).toBeDefined();
    act(() => click(showMore!));
    expect(container.textContent).toContain('Preview session 6');
  });

  it('expands the flat session preview ten sessions at a time', async () => {
    active.sessions = Array.from({ length: 16 }, (_, index) => ({
      sessionId: `session-${index + 1}`,
      displayName: `Preview session ${index + 1}`,
      workspaceCwd: '/tmp/project',
    }));

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    const expandButton = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => /^Show \d+ more$/.test(button.textContent ?? ''),
      );
    expect(container.textContent).toContain('Preview session 5');
    expect(container.textContent).not.toContain('Preview session 6');
    expect(expandButton()?.textContent).toBe('Show 10 more');
    act(() => click(expandButton()!));
    expect(container.textContent).toContain('Preview session 15');
    expect(container.textContent).not.toContain('Preview session 16');
    expect(expandButton()?.textContent).toBe('Show 1 more');
    act(() => click(expandButton()!));
    expect(container.textContent).toContain('Preview session 16');
    expect(expandButton()).toBeUndefined();
  });

  it('keeps the expanded bound when renaming an already-visible row', async () => {
    active.sessions = Array.from({ length: 30 }, (_, index) => ({
      sessionId: `session-${index + 1}`,
      displayName: `Preview session ${index + 1}`,
      workspaceCwd: '/tmp/project',
    }));
    vi.spyOn(HTMLInputElement.prototype, 'focus').mockImplementation(() => {});

    renderSidebar({
      sessionActions: { items: ['rename'], inlineItems: ['rename'] },
    });
    await ensureWorkspaceExpanded('project');
    const sessionRows = () =>
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]');
    const expandButton = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => /^Show \d+ more$/.test(button.textContent ?? ''),
      );
    act(() => click(expandButton()!));
    expect(sessionRows()).toHaveLength(15);

    await act(async () => {
      click(inlineSessionAction('Preview session 8', 'Rename')!);
      await Promise.resolve();
    });

    expect(container.querySelector('input')).not.toBeNull();
    // Row 8 is already visible within the 15-row bound; renaming it must not
    // mount the whole 30-session catalog.
    expect(sessionRows()).toHaveLength(15);
    expect(expandButton()).toBeDefined();
    expect(container.textContent).not.toContain('Preview session 16');
  });

  it('keeps the expanded bound when renaming a visible tree row', async () => {
    // A collapsed parent carrying 100 children sits ahead of 100 roots: 201
    // raw sessions render as 101 rows. The 15th rendered row (Root 13) has raw
    // index 114, so a raw-catalog bound would mount the whole tree on rename.
    active.sessions = [
      {
        sessionId: 'p',
        displayName: 'Collapsed parent',
        workspaceCwd: '/tmp/project',
        sourceType: 'default',
        updatedAt: '2026-02-01T00:00:00.000Z',
      },
      ...Array.from({ length: 100 }, (_, index) => ({
        sessionId: `c-${index}`,
        displayName: `Child ${index}`,
        parentSessionId: 'p',
        workspaceCwd: '/tmp/project',
        sourceType: 'default',
        updatedAt: '2026-01-15T00:00:00.000Z',
      })),
      ...Array.from({ length: 100 }, (_, index) => ({
        sessionId: `s-${index}`,
        displayName: `Root ${index}`,
        workspaceCwd: '/tmp/project',
        sourceType: 'default',
        updatedAt: '2026-01-10T00:00:00.000Z',
      })),
    ];
    active.data = active.sessions;
    vi.spyOn(HTMLInputElement.prototype, 'focus').mockImplementation(() => {});

    renderSidebar({
      sessionActions: { items: ['rename'], inlineItems: ['rename'] },
    });
    await ensureWorkspaceExpanded('project');
    const sessionRows = () =>
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]');
    const expandButton = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => /^Show \d+ more$/.test(button.textContent ?? ''),
      );
    expect(sessionRows()).toHaveLength(5);
    act(() => click(expandButton()!));
    expect(sessionRows()).toHaveLength(15);

    await act(async () => {
      click(inlineSessionAction('Root 13', 'Rename')!);
      await Promise.resolve();
    });

    expect(container.querySelector('input')).not.toBeNull();
    // Root 13 is the 15th rendered row; renaming it must keep the 15-row bound
    // instead of mounting all 101 tree rows.
    expect(sessionRows()).toHaveLength(15);
    expect(expandButton()).toBeDefined();
  });

  it('resets the flat preview when the workspace collapses and re-expands', async () => {
    active.sessions = Array.from({ length: 16 }, (_, index) => ({
      sessionId: `session-${index + 1}`,
      displayName: `Preview session ${index + 1}`,
      workspaceCwd: '/tmp/project',
    }));

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    const expandButton = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => /^Show \d+ more$/.test(button.textContent ?? ''),
      );
    act(() => click(expandButton()!));
    expect(container.textContent).toContain('Preview session 15');

    const header = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('project'))!;
    await act(async () => {
      click(header);
      await Promise.resolve();
    });
    await act(async () => {
      click(header);
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Preview session 5');
    expect(container.textContent).not.toContain('Preview session 6');
    expect(expandButton()?.textContent).toBe('Show 10 more');
  });

  it('resets the flat preview when the session source switches', async () => {
    const channelCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'channel_management'],
    };
    connection.capabilities = channelCapabilities;
    workspace.capabilities = channelCapabilities;
    setChannelCatalog();
    active.sessions = Array.from({ length: 16 }, (_, index) => ({
      sessionId: `session-${index + 1}`,
      displayName: `Preview session ${index + 1}`,
      workspaceCwd: '/tmp/project',
      sourceType: 'default',
    }));
    active.data = active.sessions;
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
        return { ...active, sessions: active.sessions, data: active.sessions };
      },
    );

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    const expandButton = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => /^Show \d+ more$/.test(button.textContent ?? ''),
      );
    expect(container.textContent).toContain('Preview session 5');
    act(() => click(expandButton()!));
    expect(container.textContent).toContain('Preview session 15');

    await switchSessionSource('Channels');
    await switchSessionSource('Tasks');

    expect(container.textContent).toContain('Preview session 5');
    expect(container.textContent).not.toContain('Preview session 6');
    expect(expandButton()?.textContent).toBe('Show 10 more');
  });

  it('keeps an edited session visible when the preview order changes', async () => {
    active.sessions = Array.from({ length: 6 }, (_, index) => ({
      sessionId: `session-${index + 1}`,
      displayName: `Preview session ${index + 1}`,
      workspaceCwd: '/tmp/project',
    }));

    renderSidebar({
      sessionActions: { items: ['rename'], inlineItems: ['rename'] },
    });
    await ensureWorkspaceExpanded('project');
    await act(async () => {
      click(inlineSessionAction('Preview session 5', 'Rename')!);
      await Promise.resolve();
    });
    const input = container.querySelector<HTMLInputElement>('input');
    expect(input).not.toBeNull();
    await act(async () => {
      setInputValue(input!, 'Renaming five');
      active.sessions = [
        {
          sessionId: 'session-fresh',
          displayName: 'A fresh session',
          workspaceCwd: '/tmp/project',
        },
        ...active.sessions,
      ];
      renderSidebar({
        sessionActions: { items: ['rename'], inlineItems: ['rename'] },
      });
      await Promise.resolve();
    });

    expect(container.querySelector<HTMLInputElement>('input')?.value).toBe(
      'Renaming five',
    );
  });

  it('keeps settled sidebar sessions while searching during a refresh', async () => {
    active.sessions = [
      {
        sessionId: 'task-session',
        displayName: 'Task session',
        workspaceCwd: '/tmp/project',
        sourceType: 'default',
      },
    ];
    active.loading = true;

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    const searchInput = await openSessionSearch();
    await act(async () => {
      setInputValue(searchInput, 'no-match');
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Task session');
    expect(searchInput.value).toBe('no-match');
    expect(container.textContent).not.toContain('Loading sessions...');
  });

  it('keeps settled sidebar sessions while searching after a refresh failed', async () => {
    active.sessions = [
      {
        sessionId: 'task-session',
        displayName: 'Task session',
        workspaceCwd: '/tmp/project',
        sourceType: 'default',
      },
    ];
    active.error = new Error('daemon restarted');

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    const searchInput = await openSessionSearch();
    await act(async () => {
      setInputValue(searchInput, 'no-match');
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Task session');
    expect(searchInput.value).toBe('no-match');
    expect(container.textContent).not.toContain('Failed to load sessions');
  });

  it('loads the first page silently', async () => {
    active.sessions = [];
    active.loading = true;
    useSessions.mockImplementation((options?: { archiveState?: string }) => {
      const state = options?.archiveState === 'archived' ? archived : active;
      return { ...state, data: undefined };
    });

    renderSidebar();
    await ensureWorkspaceExpanded('project');

    expect(container.textContent).not.toContain('Loading sessions...');
  });

  it('keeps the settled empty notice while a background refresh is in flight', async () => {
    active.sessions = [];
    active.loading = true;

    renderSidebar();
    await ensureWorkspaceExpanded('project');

    expect(container.textContent).toContain('No sessions.');
    expect(container.textContent).not.toContain('Loading sessions...');
  });

  it('keeps the settled empty notice when a background refresh failed', async () => {
    active.sessions = [];
    active.error = new Error('daemon restarted');

    renderSidebar();
    await ensureWorkspaceExpanded('project');

    expect(container.textContent).toContain('No sessions.');
    expect(container.textContent).not.toContain('Failed to load sessions');
  });

  it('offers a retry when the first page load failed', async () => {
    active.sessions = [];
    active.error = new Error('daemon restarted');
    useSessions.mockImplementation((options?: { archiveState?: string }) => {
      const state = options?.archiveState === 'archived' ? archived : active;
      return { ...state, data: undefined };
    });

    renderSidebar();
    await ensureWorkspaceExpanded('project');

    expect(container.textContent).toContain('Failed to load sessions');
    const retry = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('Failed to load sessions'));
    expect(retry).toBeDefined();
    await act(async () => {
      click(retry!);
      await Promise.resolve();
    });
    expect(active.reload).toHaveBeenCalled();
  });
});

describe('WebShellSidebar Live group', () => {
  it('uses the real Voice chat row for loading and removes it on catalog refresh', async () => {
    const liveWorkspace: DaemonWorkspaceCapability = {
      id: 'live',
      cwd: '/tmp/live',
      primary: false,
      trusted: true,
      kind: 'live',
    };
    let sessions: DaemonSessionSummary[] = [
      {
        sessionId: 'voice-session',
        workspaceCwd: liveWorkspace.cwd,
        displayName: 'Voice chat',
        sourceType: 'qwen-live',
        sourceId: 'realtime_voice:voice-call',
      },
    ];
    useWorkspaceSessionCatalog(async (cwd) =>
      cwd === liveWorkspace.cwd ? sessions : [],
    );
    const onLoadSession = vi.fn();
    act(() => {
      setLivePresence(workspace.client as unknown as DaemonClient, {
        state: 'starting',
        callId: 'voice-call',
      });
    });
    renderSidebar({
      showLive: true,
      workspaces: [...capabilities.workspaces, liveWorkspace],
      onLoadSession,
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('[data-live-pending-session]')).toBeNull();
    expect(
      container.querySelector('[data-live-starting-session]'),
    ).not.toBeNull();
    const voiceRow = Array.from(
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    ).find((row) => row.textContent?.includes('Voice chat'));
    expect(voiceRow).toBeDefined();
    await act(async () => click(voiceRow!));
    expect(onLoadSession).toHaveBeenCalledWith('voice-session', '/tmp/live');

    sessions = [];
    await act(async () => {
      useSessionCatalogController(
        workspace.client as unknown as DaemonClient,
      ).refreshWorkspace('/tmp/live');
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain('Voice chat');
    expect(container.querySelector('[data-live-pending-session]')).toBeNull();
  });

  it('hides the pending Voice row when another workspace is selected', async () => {
    renderSidebar({ showLive: true });
    act(() => {
      setLivePresence(workspace.client as unknown as DaemonClient, {
        state: 'connecting',
      });
    });
    expect(
      container.querySelector('[data-live-pending-workspace]'),
    ).not.toBeNull();
    await selectSidebarWorkspaceFilter('other');
    expect(container.querySelector('[data-live-pending-workspace]')).toBeNull();
  });

  it('shows a loading Voice row immediately, then the created session without refresh', async () => {
    renderSidebar({ showLive: true });
    act(() => {
      setLivePresence(workspace.client as unknown as DaemonClient, {
        state: 'connecting',
      });
    });
    expect(
      container.querySelector('[data-live-pending-workspace]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-live-pending-session]'),
    ).not.toBeNull();

    const liveWorkspace: DaemonWorkspaceCapability = {
      id: 'live',
      cwd: '/tmp/live',
      primary: false,
      trusted: true,
      kind: 'live',
    };
    useWorkspaceSessionCatalog(async (cwd) =>
      cwd === liveWorkspace.cwd
        ? [{ sessionId: 'voice-session', displayName: 'Voice chat' }]
        : [],
    );
    act(() => {
      setLivePresence(workspace.client as unknown as DaemonClient, {
        state: 'starting',
        callId: 'voice-call',
        coordinator: {
          workspaceCwd: liveWorkspace.cwd,
          sessionId: 'voice-session',
        },
      });
    });
    renderSidebar({
      showLive: true,
      workspaces: [...capabilities.workspaces, liveWorkspace],
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Voice chat');
    expect(container.querySelector('[data-live-pending-workspace]')).toBeNull();
    expect(container.querySelector('[data-live-pending-session]')).toBeNull();
    expect(
      container.querySelector('[data-live-starting-session]'),
    ).not.toBeNull();
  });
  it('shows the starting cue in the hover details until presence clears', async () => {
    const liveWorkspace: DaemonWorkspaceCapability = {
      id: 'live',
      cwd: '/tmp/live',
      primary: false,
      trusted: true,
      kind: 'live',
    };
    useWorkspaceSessionCatalog(async (cwd) =>
      cwd === liveWorkspace.cwd
        ? [
            {
              sessionId: 'voice-session',
              workspaceCwd: liveWorkspace.cwd,
              displayName: 'Voice chat',
              sourceType: 'qwen-live',
              sourceId: 'realtime_voice:voice-call',
            },
          ]
        : [],
    );
    act(() => {
      setLivePresence(workspace.client as unknown as DaemonClient, {
        state: 'starting',
        callId: 'voice-call',
        coordinator: {
          workspaceCwd: liveWorkspace.cwd,
          sessionId: 'voice-session',
        },
      });
    });
    renderSidebar({
      showLive: true,
      workspaces: [...capabilities.workspaces, liveWorkspace],
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const voiceRow = Array.from(
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    ).find((row) => row.textContent?.includes('Voice chat'));
    expect(voiceRow).toBeDefined();
    await act(async () => {
      voiceRow!.dispatchEvent(new Event('pointerover', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'Preparing voice chat',
    );
    act(() => {
      setLivePresence(workspace.client as unknown as DaemonClient, undefined);
    });
    const settled = document.querySelector('[role="dialog"]')?.textContent;
    expect(settled).toContain('Idle');
    expect(settled).not.toContain('Preparing voice chat');
  });
  it('names hidden background work while the voice row is starting', async () => {
    const liveWorkspace: DaemonWorkspaceCapability = {
      id: 'live',
      cwd: '/tmp/live',
      primary: false,
      trusted: true,
      kind: 'live',
    };
    useWorkspaceSessionCatalog(async (cwd) =>
      cwd === liveWorkspace.cwd
        ? [
            {
              sessionId: 'voice-session',
              workspaceCwd: liveWorkspace.cwd,
              displayName: 'Voice chat',
              sourceType: 'qwen-live',
              sourceId: 'realtime_voice:voice-call',
              hasRunningBackgroundTasks: true,
            },
          ]
        : [],
    );
    act(() => {
      setLivePresence(workspace.client as unknown as DaemonClient, {
        state: 'starting',
        callId: 'voice-call',
        coordinator: {
          workspaceCwd: liveWorkspace.cwd,
          sessionId: 'voice-session',
        },
      });
    });
    renderSidebar({
      showLive: true,
      workspaces: [...capabilities.workspaces, liveWorkspace],
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const voiceRow = Array.from(
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    ).find((row) => row.textContent?.includes('Voice chat'));
    expect(voiceRow).toBeDefined();
    expect(
      container.querySelector('[data-web-shell-session-background-running]'),
    ).toBeNull();
    await act(async () => {
      voiceRow!.dispatchEvent(new Event('pointerover', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    const details = document.querySelector('[role="dialog"]')?.textContent;
    expect(details).toContain('Preparing voice chat');
    expect(details).toContain('Background tasks running');
  });
  it.each([
    ['isWaitingForPermission', 'Needs approval'],
    ['isWaitingForUserQuestion', 'User input needed'],
  ] as const)(
    'keeps %s ahead of the starting cue in the hover details',
    async (flag, expected) => {
      const liveWorkspace: DaemonWorkspaceCapability = {
        id: 'live',
        cwd: '/tmp/live',
        primary: false,
        trusted: true,
        kind: 'live',
      };
      const voiceSession: DaemonSessionSummary = {
        sessionId: 'voice-session',
        workspaceCwd: liveWorkspace.cwd,
        displayName: 'Voice chat',
        sourceType: 'qwen-live',
        sourceId: 'realtime_voice:voice-call',
        ...(flag === 'isWaitingForPermission'
          ? { isWaitingForPermission: true }
          : { isWaitingForUserQuestion: true }),
      };
      useWorkspaceSessionCatalog(async (cwd) =>
        cwd === liveWorkspace.cwd ? [voiceSession] : [],
      );
      act(() => {
        setLivePresence(workspace.client as unknown as DaemonClient, {
          state: 'starting',
          callId: 'voice-call',
          coordinator: {
            workspaceCwd: liveWorkspace.cwd,
            sessionId: 'voice-session',
          },
        });
      });
      renderSidebar({
        showLive: true,
        workspaces: [...capabilities.workspaces, liveWorkspace],
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const voiceRow = Array.from(
        container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
      ).find((row) => row.textContent?.includes('Voice chat'));
      expect(voiceRow).toBeDefined();
      await act(async () => {
        voiceRow!.dispatchEvent(new Event('pointerover', { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 350));
      });
      const details = document.querySelector('[role="dialog"]')?.textContent;
      expect(details).toContain(expected);
      expect(details).not.toContain('Preparing voice chat');
    },
  );
  it('hides Live sessions by default', async () => {
    const liveWorkspace: DaemonWorkspaceCapability = {
      id: 'live',
      cwd: '/tmp/live',
      primary: false,
      trusted: true,
      kind: 'live',
    };
    renderSidebar({
      workspaces: [...capabilities.workspaces, liveWorkspace],
    });

    expect(container.textContent).not.toContain('Live');
    expect(listWorkspaceSessions).not.toHaveBeenCalledWith(
      liveWorkspace.cwd,
      expect.anything(),
    );
  });

  it('shows Live sessions without exposing the backing Conversations workspace', async () => {
    enableChannelOrganization();
    const liveWorkspace: DaemonWorkspaceCapability = {
      id: 'live',
      cwd: '/Users/test/Documents/Qwen Code/Conversations',
      displayName: 'Conversations',
      primary: false,
      trusted: true,
      kind: 'live',
    };
    const channelCatalog = useWorkspaceSessionCatalog(async (cwd) =>
      cwd === liveWorkspace.cwd
        ? [{ sessionId: 'live-session', displayName: 'Voice check' }]
        : [],
    );
    renderSidebar({
      showLive: true,
      workspaces: [...capabilities.workspaces, liveWorkspace],
    });

    expect(container.textContent).toContain('Live');
    expect(container.textContent).not.toContain('Conversations');
    const liveToggle = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('Live'));
    expect(liveToggle).toBeDefined();
    expect(
      liveToggle?.parentElement?.querySelector('[aria-label^="New session"]'),
    ).toBeNull();

    await expandWorkspace('Live');

    expect(container.textContent).toContain('Voice check');
    expect(listWorkspaceSessions).toHaveBeenCalledWith(
      liveWorkspace.cwd,
      expect.objectContaining({
        archiveState: 'active',
        sourceType: 'default',
      }),
    );

    await switchSessionSource('Channels');
    expect(
      listWorkspaceSessions.mock.calls.findLast(
        ([cwd]) => cwd === liveWorkspace.cwd,
      )?.[1],
    ).toEqual(
      expect.objectContaining({
        archiveState: 'active',
        sourceType: 'default',
      }),
    );
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    // Sections start expanded, so non-live workspaces legitimately load
    // their own channel catalog; the live section must never join in.
    expect(channelCatalog.channelCatalogCwds).not.toContain(liveWorkspace.cwd);
    expect(container.textContent).not.toContain('Other channels');
    expect(container.textContent).toContain('Voice check');
  });
});
