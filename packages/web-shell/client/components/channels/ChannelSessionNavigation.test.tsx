/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { DaemonChannelEvent } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { ChannelsManagerPage } from './ChannelsManagerPage';
import {
  ChannelSessionButton,
  ChannelSessionNavigation,
  ChannelSessionProvider,
  ChannelLogsButton,
  useChannelSessionNavigation,
} from './ChannelSessionNavigation';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const registered = [{ id: 'a', cwd: '/a', trusted: true }];
const journal = vi.hoisted(() => vi.fn());
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useChannelEvents: journal,
  useChannels: () => ({
    channels: {
      bot: {
        name: 'bot',
        runtime: { state: 'connected' },
        config: { type: 'github' },
      },
    },
    catalog: [],
  }),
  useStatusReport: () => ({}),
  useWorkspace: () => ({
    capabilities: { features: ['channel_management'], workspaces: registered },
  }),
  useConnection: () => ({
    status: 'connected',
    sessionId: 'target',
    workspaceCwd: '/b',
    sessionContext: { kind: 'workspace', cwd: '/b' },
  }),
}));

it('requires live registration even when the locked workspace is still cached', () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const link = {
    channel: 'bot',
    channelCwd: '/b',
    owner: '/b',
    sessionId: 'target',
  };
  const openSession = vi.fn();
  const remember = vi.fn();
  const render = () =>
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ChannelSessionProvider
            workspaces={['/b']}
            openSession={openSession}
            remember={remember}
          >
            <ChannelSessionButton workspaceCwd="/b" event={row} recent />
          </ChannelSessionProvider>
          <ChannelLogsButton
            workspaces={['/b']}
            link={link}
            inset={false}
            onOpen={vi.fn()}
          />
        </I18nProvider>,
      ),
    );
  registered.push({ id: 'b', cwd: '/b', trusted: true });
  render();
  expect(host.querySelectorAll('button')).toHaveLength(2);
  host.querySelector('button')!.click();
  expect(openSession).toHaveBeenCalledWith('target', '/b', {
    kind: 'workspace',
    cwd: '/b',
  });
  expect(remember).toHaveBeenCalledWith(link);
  link.channelCwd = '/a';
  render();
  expect(host.querySelectorAll('button')).toHaveLength(1);
  link.channelCwd = '/b';
  registered[1]!.trusted = false;
  render();
  expect(host.querySelectorAll('button')).toHaveLength(0);
  Object.assign(registered[1]!, { trusted: true, kind: 'live' });
  render();
  expect(host.querySelectorAll('button')).toHaveLength(0);
  registered.pop();
  render();
  expect(host.querySelectorAll('button')).toHaveLength(0);
  act(() => root.unmount());
});

it('forgets the chat and mounted journal when the host changes even if paths and IDs match', () => {
  const root = createRoot(document.createElement('div'));
  const a = {};
  const b = {};
  const link = {
    channel: 'bot',
    channelCwd: '/a',
    owner: '/b',
    sessionId: 'same',
  };
  let state!: ReturnType<typeof useChannelSessionNavigation>;
  function Probe({ client }: { client: object }) {
    state = useChannelSessionNavigation(client);
    return null;
  }
  act(() => root.render(<Probe client={a} />));
  act(() => {
    state.setChannelLink(link);
    state.setChannelLogs(link);
  });
  const key = state.hubKey;
  act(() => root.render(<Probe client={a} />));
  expect(state.channelLink).toBe(link);
  expect(state.channelLogs).toBe(link);
  for (const client of [b, a]) {
    act(() => root.render(<Probe client={client} />));
    expect(state.hubKey).not.toBe(key);
    expect(state.channelLink).toBeUndefined();
    expect(state.channelLogs).toBeUndefined();
  }
  act(() => root.unmount());
});

const row: DaemonChannelEvent = {
  channel: 'bot',
  at: '2026-12-10T00:00:00Z',
  type: 'inbound',
  outcome: 'accepted',
  sessionId: 'target',
  sessionWorkspaceCwd: '/b',
};

it('uses the latest explicit association in the selected journal, not the session workspace or array order', () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const open = vi.fn();
  function render(
    events: DaemonChannelEvent[],
    loading = false,
    workspaces = ['/a', '/b'],
  ) {
    journal.mockReturnValue({ data: { events }, loading });
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ChannelSessionNavigation.Provider value={{ workspaces, open }}>
            <ChannelsManagerPage workspaceCwd="/a" />
          </ChannelSessionNavigation.Provider>
        </I18nProvider>,
      ),
    );
    return host.querySelector<HTMLButtonElement>(
      '[aria-label="Recent session: bot"]',
    );
  }
  const newer = { ...row, sessionId: 'other', at: '2026-12-11T00:00:00Z' };
  const ignored: DaemonChannelEvent[] = [
    { ...newer, channel: 'other' },
    { ...newer, outcome: 'denied' },
    { ...newer, sessionWorkspaceCwd: undefined },
    { ...newer, sessionId: undefined },
    { ...newer, at: 'invalid' },
    { ...newer, at: '2027-02-30T00:00:00Z' },
    { ...newer, type: 'poll', outcome: 'ok' },
    { ...newer, type: 'task', outcome: 'accepted' },
    { ...newer, type: 'task', outcome: 'running' },
    { ...newer, type: 'task', outcome: 'retired' },
    {
      ...newer,
      type: 'task',
      outcome: 'delivered',
      sessionWorkspaceCwd: undefined,
    },
  ];
  document.body.append(host);
  const button = render([row])!;
  button.focus();
  render([row], true);
  expect(document.activeElement).toBe(button);
  expect(button.disabled).toBe(false);
  button.click();
  expect(open).toHaveBeenCalledTimes(1);
  render([row]);
  expect(document.activeElement).toBe(button);
  host.remove();
  expect(render(ignored)).toBeNull();
  expect(render([row], false, ['/b'])).toBeNull();
  expect(render([{ ...row, sessionWorkspaceCwd: '/removed' }])).toBeNull();
  expect(render([{ ...row, sessionId: ' ' }])).toBeNull();
  expect(render([{ ...row, channel: 'other' }])).toBeNull();
  render([
    ...ignored,
    row,
    { ...row, at: '2026-12-09T00:00:00Z', sessionId: 'old' },
  ])!.click();
  expect(open).toHaveBeenCalledWith({
    channel: 'bot',
    channelCwd: '/a',
    owner: '/b',
    sessionId: 'target',
  });
  const posted: DaemonChannelEvent = {
    ...newer,
    type: 'outbound',
    outcome: 'posted',
    sessionWorkspaceCwd: '/a',
  };
  render([row, posted])!.click();
  expect(open).toHaveBeenLastCalledWith({
    channel: 'bot',
    channelCwd: '/a',
    owner: '/a',
    sessionId: 'other',
  });
  const delivered: DaemonChannelEvent = {
    ...row,
    type: 'task',
    outcome: 'delivered',
    at: '2026-12-12T00:00:00Z',
  };
  for (const events of [[delivered], [delivered, posted]]) {
    open.mockClear();
    render(events)!.click();
    expect(open).toHaveBeenLastCalledWith({
      channel: 'bot',
      channelCwd: '/a',
      owner: '/b',
      sessionId: 'target',
    });
  }
  act(() => root.unmount());
});
