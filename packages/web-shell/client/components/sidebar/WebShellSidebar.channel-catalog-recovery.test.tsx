/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  active,
  capabilities,
  channelState,
  createDaemonSdkMock,
  createSessionCatalogHooksMock,
  setupWorkspaceRemovalSidebarSuite,
  workspace,
} from '../../test/workspaceRemovalSidebarHarness';

const { availability, channelActions } = vi.hoisted(() => ({
  availability: { state: 'available' },
  channelActions: { loadChannels: vi.fn(), channelQrLogin: {} },
}));

vi.mock('../../daemon/availability-context.js', async (original) => ({
  ...(await original<typeof import('../../daemon/availability-context.js')>()),
  useDaemonAvailability: () => availability.state,
}));
vi.mock(
  '../../daemon/workspace/DaemonWorkspaceProvider.js',
  async (original) => ({
    ...(await original<
      typeof import('../../daemon/workspace/DaemonWorkspaceProvider.js')
    >()),
    useDaemonWorkspace: () => ({ ...workspace, actions: channelActions }),
  }),
);
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async () => ({
  ...createDaemonSdkMock(),
  useChannels: (
    await import('../../daemon/workspace/hooks/useDaemonChannels.js')
  ).useDaemonChannels,
}));
vi.mock('../../session-catalog/session-catalog-hooks', () =>
  createSessionCatalogHooksMock(),
);

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

let container: HTMLDivElement;
const sidebar = setupWorkspaceRemovalSidebarSuite(
  { I18nProvider, WebShellSidebar },
  {
    setContainer: (element) => {
      container = element;
    },
  },
);

afterEach(() => {
  availability.state = 'available';
  vi.useRealTimers();
});

it.each([
  {
    change: 'revoking trust',
    switchProvider: false,
    restoreState: 'available',
  },
  {
    change: 'revoking trust',
    switchProvider: false,
    restoreState: 'unavailable',
  },
  {
    change: 'switching providers',
    switchProvider: true,
    restoreState: 'unavailable',
  },
])(
  'waits for a new catalog after $change with the daemon $restoreState on return',
  async ({ switchProvider, restoreState }) => {
    sidebar.enableChannelOrganization();
    sidebar.setChannelCatalog();
    const originalCatalog = channelState.data!;
    const oldPoll = Promise.withResolvers<typeof originalCatalog>();
    const freshLoad = Promise.withResolvers<typeof originalCatalog>();
    const nextPoll = Promise.withResolvers<typeof originalCatalog>();
    channelActions.loadChannels
      .mockReset()
      .mockResolvedValueOnce(originalCatalog)
      .mockReturnValueOnce(oldPoll.promise)
      .mockReturnValueOnce(freshLoad.promise)
      .mockReturnValueOnce(nextPoll.promise);
    const [primary, sibling] = capabilities.workspaces;
    active.sessions.push({
      sessionId: 'channel-session',
      displayName: 'A channel session',
      workspaceCwd: primary.cwd,
      sourceType: 'channel',
      sourceId: 'ding-one',
    });
    const renderProvider = (trusted: boolean, workspaceCwd = primary.cwd) => {
      const workspaces = [{ ...primary, trusted }, sibling];
      workspace.capabilities = {
        ...workspace.capabilities!,
        workspaceCwd,
        workspaces,
      };
      sidebar.renderSidebar({ workspaces });
    };
    const group = (platform: string) =>
      container.querySelector(`section[aria-label="${platform}"]`);
    const releaseOldPoll = () =>
      act(async () =>
        oldPoll.resolve({
          ...originalCatalog,
          snapshot: {
            revision: 'late',
            instances: {
              'ding-one': originalCatalog.snapshot.instances['feishu-one'],
            },
          },
        }),
      );

    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    renderProvider(true);
    await sidebar.ensureWorkspaceExpanded('project');
    await sidebar.switchSessionSource('Channels');
    expect(group('DingTalk')).not.toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(2_100));
    expect(channelActions.loadChannels).toHaveBeenCalledTimes(2);

    if (switchProvider) {
      availability.state = 'unavailable';
      renderProvider(true, sibling.cwd);
    } else {
      renderProvider(false);
    }
    expect(group('DingTalk')).toBeNull();
    await sidebar.switchSessionSource('Tasks');
    availability.state = restoreState;
    renderProvider(true);
    expect(channelActions.loadChannels).toHaveBeenCalledTimes(2);
    await sidebar.switchSessionSource('Channels');
    expect(group('DingTalk')).toBeNull();

    if (restoreState === 'unavailable') {
      await releaseOldPoll();
      expect(group('Feishu')).toBeNull();
    }

    availability.state = 'available';
    renderProvider(true);
    expect(channelActions.loadChannels).toHaveBeenCalledTimes(3);
    expect(group('Feishu')).toBeNull();
    await act(async () => freshLoad.resolve(originalCatalog));
    expect(group('DingTalk')).not.toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(2_100));
    expect(channelActions.loadChannels).toHaveBeenCalledTimes(4);
    if (restoreState === 'available') await releaseOldPoll();
    await act(() => vi.advanceTimersByTimeAsync(2_100));
    expect(channelActions.loadChannels).toHaveBeenCalledTimes(4);
    await act(async () => nextPoll.resolve(originalCatalog));
    expect(group('Feishu')).toBeNull();
    expect(group('DingTalk')).not.toBeNull();
  },
);

it('discards the catalog when the daemon client changes', async () => {
  sidebar.enableChannelOrganization();
  sidebar.setChannelCatalog();
  const originalCatalog = channelState.data!;
  const nextLoad = Promise.withResolvers<typeof originalCatalog>();
  channelActions.loadChannels
    .mockReset()
    .mockResolvedValueOnce(originalCatalog)
    .mockReturnValueOnce(nextLoad.promise);
  active.sessions.push({
    sessionId: 'channel-session',
    displayName: 'A channel session',
    workspaceCwd: '/tmp/project',
    sourceType: 'channel',
    sourceId: 'ding-one',
  });
  const group = () => container.querySelector('section[aria-label="DingTalk"]');
  const originalClient = workspace.client;
  try {
    sidebar.renderSidebar();
    await sidebar.ensureWorkspaceExpanded('project');
    await sidebar.switchSessionSource('Channels');
    expect(group()).not.toBeNull();
    expect(channelActions.loadChannels).toHaveBeenCalledOnce();

    workspace.client = { ...originalClient };
    sidebar.renderSidebar();
    expect(group()).toBeNull();
    expect(channelActions.loadChannels).toHaveBeenCalledTimes(2);

    await act(async () => nextLoad.resolve(originalCatalog));
    expect(group()).not.toBeNull();
  } finally {
    workspace.client = originalClient;
  }
});
