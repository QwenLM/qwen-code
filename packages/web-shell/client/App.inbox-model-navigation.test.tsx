// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { flush, mockWorkspace, renderApp, testState } from './test/app-fixture';
import { act } from 'react';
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
    act(() => panel.onOpenModelSettings!());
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
