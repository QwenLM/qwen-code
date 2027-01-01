// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  flush,
  mockConnection,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';
import { act, type ReactElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import * as panels from './components/panels/InlinePanelHost';
import * as sidebar from './components/sidebar/WebShellSidebar';
import { EventInboxPanel } from './components/event-inbox/EventInboxPanel';

vi.mock('./components/event-inbox/EventInboxPanel', () => ({
  EventInboxPanel: vi.fn(() => null),
}));

afterEach(() => {
  vi.restoreAllMocks();
});

async function openInbox(
  props: Parameters<typeof renderApp>[0] = {},
  standalone = true,
) {
  const view = vi.spyOn(sidebar, 'WebShellSidebar');
  const { container } = renderApp(props, undefined, standalone);
  await flush();
  const actions = () => view.mock.lastCall![0];
  if (props.managedAgentProvider) act(() => actions().onOpenManagedSessions!());
  const inbox = vi.mocked(EventInboxPanel).mockClear();
  act(() => actions().onOpenEventInbox!());
  await flush();
  expect(inbox).toHaveBeenCalled();
  return { container, inbox, actions };
}

it.each([
  'embedded',
  'managed',
  'no project',
  'add disabled',
  'no footer',
  'no settings item',
  'hidden model management',
])('omits Manage models: %s', async (gate) => {
  const props: NonNullable<Parameters<typeof renderApp>[0]> = {};
  if (gate === 'managed')
    props.managedAgentProvider = {
      storageKey: 'inbox-test',
      canCancel: true,
      listSessions: vi.fn(),
      getSession: vi.fn(),
      getTranscript: vi.fn(),
      createSession: vi.fn(),
      submitPrompt: vi.fn(),
      cancel: vi.fn(),
      queryCancelOperation: vi.fn(),
      async *subscribeEvents() {
        yield* [];
      },
    };
  if (gate === 'no project') {
    mockWorkspace.capabilities = { workspaces: [] };
    // Bypass only the host's outer project gate to observe App's own guard.
    const Host = panels.InlinePanelHost;
    vi.spyOn(panels, 'InlinePanelHost').mockImplementation((props) => (
      <Host {...props} projectFeaturesAvailable />
    ));
  }
  if (gate === 'add disabled') props.modelManagement = { allowAdd: false };
  if (gate === 'no footer') props.sidebar = { enabled: true, footer: false };
  if (gate === 'no settings item')
    props.sidebar = { enabled: true, footer: { items: [] } };
  if (gate === 'hidden model management')
    props.settings = { excludeItems: ['builtin:model-management'] };
  const { inbox } = await openInbox(props, gate !== 'embedded');
  for (const [panel] of inbox.mock.calls) {
    expect(panel.onOpenModelSettings).toBeUndefined();
  }
});

function setupWorkspaces() {
  const primary = '/work/primary';
  const secondary = '/work/secondary';
  mockWorkspace.workspaceCwd = primary;
  mockConnection.workspaceCwd = primary;
  mockConnection.sessionContext = { kind: 'workspace', cwd: primary };
  mockWorkspace.capabilities = {
    workspaceCwd: primary,
    features: [
      'workspace_settings',
      'workspace_qualified_rest_core',
      'channel_management',
    ],
    workspaces: [
      { id: 'primary', cwd: primary, primary: true, trusted: true },
      { id: 'secondary', cwd: secondary, primary: false, trusted: true },
    ],
  } as typeof mockWorkspace.capabilities;
  return { primary, secondary };
}

it.each([
  ['settings', false],
  ['settings', true],
  ['picker', false],
] as const)(
  'only switches the settings workspace after confirming Inbox departure via %s (confirm: %s)',
  async (entry, accept) => {
    const { primary, secondary } = setupWorkspaces();
    const loadSecondary = vi.fn().mockResolvedValue({ models: [] });
    const byCwd = mockWorkspace.client.workspaceByCwd;
    const original = byCwd.getMockImplementation();
    byCwd.mockImplementation((cwd: string) => ({
      ...original?.(cwd),
      ...(cwd === secondary ? { modelConfigurations: loadSecondary } : {}),
    }));
    const { container, inbox, actions } = await openInbox();
    const confirm = vi
      .spyOn(window, 'confirm')
      .mockReturnValueOnce(accept)
      .mockReturnValue(true);
    act(() => inbox.mock.lastCall![0].onSettingsDirtyChange!(true));
    act(() => {
      if (entry === 'picker') {
        testState.latestModelPicker!.onManageModels!({
          composerId: 'main',
          language: 'en',
          theme: 'light',
          workspaceCwd: secondary,
        });
      } else {
        actions().onOpenWorkspaceManagement!('settings', secondary);
      }
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    if (!accept) {
      expect(
        container.querySelector('[data-testid="settings-message"]'),
      ).toBeNull();
      act(() => inbox.mock.lastCall![0].onOpenModelSettings!());
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(testState.latestSettingsInitialCategory).toBe('Model');
    }
    await flush();
    const control = testState.latestSettingsWorkspaceControl as ReactElement<{
      value: string;
    }>;
    expect(control.props.value).toBe(accept ? secondary : primary);
    expect(loadSecondary).toHaveBeenCalledTimes(accept ? 1 : 0);
  },
);

it.each(['channels', 'mcp'] as const)(
  'does not carry a cancelled %s workspace into a later sidebar visit',
  async (target) => {
    const { secondary } = setupWorkspaces();
    const { inbox, actions } = await openInbox();
    const confirm = vi
      .spyOn(window, 'confirm')
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    act(() => inbox.mock.lastCall![0].onSettingsDirtyChange!(true));
    act(() => actions().onOpenWorkspaceManagement!(target, secondary));
    expect(confirm).toHaveBeenCalledTimes(1);
    act(() => {
      if (target === 'channels') actions().onOpenChannels!();
      else actions().onOpenPlugins!();
    });
    await flush();
    expect(confirm).toHaveBeenCalledTimes(2);
    const page =
      target === 'channels'
        ? testState.latestChannelsManagerProps
        : testState.latestPluginManagerProps;
    expect(page).toBeTruthy();
    expect(page!.initialWorkspaceCwd).toBeUndefined();
    expect(page!.navigationRequest).toBe(target === 'mcp' ? 1 : undefined);
  },
);

it.each([true, false])(
  'opens the right category without a navigation controller (confirm: %s)',
  async (accept) => {
    const { container, inbox, actions } = await openInbox();
    const confirm = vi
      .spyOn(window, 'confirm')
      .mockReturnValueOnce(accept)
      .mockReturnValue(true);
    const panel = inbox.mock.lastCall![0];
    act(() => panel.onSettingsDirtyChange!(true));
    const onClick: (event: MouseEvent) => void = panel.onOpenModelSettings!;
    act(() => onClick(new MouseEvent('click')));
    expect(confirm).toHaveBeenCalledTimes(1);
    if (!accept) {
      expect(
        container.querySelector('[data-testid="settings-message"]'),
      ).toBeNull();
      act(() => actions().onOpenSettings());
      expect(confirm).toHaveBeenCalledTimes(2);
    }
    expect(
      container.querySelector('[data-testid="settings-message"]'),
    ).not.toBeNull();
    expect(testState.latestSettingsInitialCategory).toBe(
      accept ? 'Model' : undefined,
    );
  },
);

it('keeps the mobile drawer open when sidebar Settings departure is cancelled', async () => {
  const originalWidth = window.innerWidth;
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    value: 390,
  });
  try {
    const { container, inbox, actions } = await openInbox();
    const confirm = vi
      .spyOn(window, 'confirm')
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    act(() => inbox.mock.lastCall![0].onSettingsDirtyChange!(true));
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'b',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(
      container.querySelector('[data-sidebar-shell][role="dialog"]'),
    ).not.toBeNull();
    let deniedResult: unknown;
    act(() => {
      deniedResult = actions().onOpenSettings();
    });
    expect(deniedResult).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[data-sidebar-shell][role="dialog"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="settings-message"]'),
    ).toBeNull();
    act(() => {
      actions().onOpenSettings();
    });
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(
      container.querySelector('[data-sidebar-shell][role="dialog"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="settings-message"]'),
    ).not.toBeNull();
  } finally {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: originalWidth,
    });
  }
});

it('keeps the expanded sidebar preference when leaving the split fold band in the same event', async () => {
  const observers = new Map<Element, ResizeObserverCallback>();
  const originalResizeObserver = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe(element: Element) {
      observers.set(element, this.callback);
    }
    unobserve(element: Element) {
      observers.delete(element);
    }
    disconnect() {}
  } as typeof ResizeObserver;
  try {
    window.localStorage.setItem(
      'qwen-code-web-shell-sidebar-collapsed',
      'true',
    );
    const view = vi.spyOn(sidebar, 'WebShellSidebar');
    const { container } = renderApp();
    await flush();
    const actions = () => view.mock.lastCall![0];
    const layout = container.querySelector(
      '[data-sidebar-shell]',
    )!.parentElement!;
    Object.defineProperty(layout, 'clientWidth', {
      configurable: true,
      value: 1100,
    });
    const resize = observers.get(layout);
    expect(resize).toBeDefined();
    await act(async () => {
      resize!([], {} as ResizeObserver);
    });
    await act(async () => {
      actions().onOpenSplitView!();
      await Promise.resolve();
    });
    expect(actions().containerWidth).toBe(1100);
    expect(
      container.querySelector('[data-testid="split-view-page"]'),
    ).not.toBeNull();
    expect(actions().collapsed).toBe(true);
    // Real WebShellSidebar.openNavigation(onOpenHome, true) calls onOpenHome
    // (exitFoldBand: true) and then onCollapsedChange(false) in the same event.
    await act(async () => {
      expect(actions().onOpenHome!()).not.toBe(false);
      actions().onCollapsedChange(false);
    });
    expect(actions().collapsed).toBe(false);
    expect(
      window.localStorage.getItem('qwen-code-web-shell-sidebar-collapsed'),
    ).toBe('false');
  } finally {
    window.localStorage.removeItem('qwen-code-web-shell-sidebar-collapsed');
    globalThis.ResizeObserver = originalResizeObserver;
  }
});
