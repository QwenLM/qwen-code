/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, useContext, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, expect, it, vi } from 'vitest';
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
const channelsHook = vi.hoisted(() => vi.fn());
const sdk = {
  capabilities: {
    features: ['channel_management'] as string[],
    workspaces: registered as
      | Array<{ id: string; cwd: string; trusted: boolean; kind?: string }>
      | undefined,
    workspaceCwd: undefined as string | undefined,
  },
  connection: {
    status: 'connected',
    sessionId: 'target',
    workspaceCwd: '/b',
    sessionContext: { kind: 'workspace', cwd: '/b' } as
      | { kind: string; cwd?: string }
      | undefined,
    missingSession: false,
    loadingTranscript: false,
  } as {
    status: string;
    sessionId: string;
    workspaceCwd: string;
    sessionContext?: { kind: string; cwd?: string };
    missingSession: boolean;
    loadingTranscript: boolean;
  },
  channels: {
    bot: {
      name: 'bot',
      runtime: { state: 'connected' },
      config: { type: 'github' },
    },
  } as Record<
    string,
    { name: string; runtime: { state: string }; config: { type: string } }
  >,
};
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useChannelEvents: journal,
  useChannels: (options: unknown) => {
    channelsHook(options);
    return { channels: sdk.channels, catalog: [] };
  },
  useStatusReport: () => ({}),
  useWorkspace: () => ({ capabilities: sdk.capabilities }),
  useConnection: () => sdk.connection,
}));

beforeEach(() => {
  registered.splice(0, registered.length, {
    id: 'a',
    cwd: '/a',
    trusted: true,
  });
  sdk.capabilities = {
    features: ['channel_management'],
    workspaces: registered,
    workspaceCwd: undefined,
  };
  sdk.connection = {
    status: 'connected',
    sessionId: 'target',
    workspaceCwd: '/b',
    sessionContext: { kind: 'workspace', cwd: '/b' },
    missingSession: false,
    loadingTranscript: false,
  };
  sdk.channels = {
    bot: {
      name: 'bot',
      runtime: { state: 'connected' },
      config: { type: 'github' },
    },
  };
  journal.mockReset();
  channelsHook.mockReset();
});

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
    state.setChannelsWorkspaceCwd('/a');
    state.setChannelsNavigationRequest(4);
  });
  act(() => root.render(<Probe client={a} />));
  expect(state.channelLink).toBe(link);
  expect(state.channelLogs).toBe(link);
  expect(state.channelsWorkspaceCwd).toBe('/a');
  expect(state.channelsNavigationRequest).toBe(4);
  for (const client of [b, a]) {
    const before = state.hubKey;
    act(() => root.render(<Probe client={client} />));
    expect(state.hubKey).toBe(before + 1);
    expect(state.channelLink).toBeUndefined();
    expect(state.channelLogs).toBeUndefined();
    expect(state.channelsWorkspaceCwd).toBeUndefined();
    expect(state.channelsNavigationRequest).toBeUndefined();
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
    { ...newer, sessionId: ' other ' },
    { ...newer, sessionWorkspaceCwd: '/removed' },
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
  open.mockClear();
  render([
    ...ignored,
    row,
    { ...row, at: '2026-12-09T00:00:00Z', sessionId: 'old' },
  ])!.click();
  expect(open).toHaveBeenLastCalledWith({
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

it('remounts the provider and resets child state on every host change', () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const first = {};
  const second = {};
  let state!: ReturnType<typeof useChannelSessionNavigation>;
  let bump!: (value: number) => void;
  function Child() {
    const [value, setValue] = useState(0);
    bump = setValue;
    return <span>{value}</span>;
  }
  function Host({ client }: { client: object }) {
    state = useChannelSessionNavigation(client);
    return (
      <I18nProvider language="en">
        <ChannelSessionProvider
          key={state.hubKey}
          workspaces={['/b']}
          openSession={vi.fn()}
          remember={vi.fn()}
        >
          <Child />
        </ChannelSessionProvider>
      </I18nProvider>
    );
  }
  act(() => root.render(<Host client={first} />));
  act(() => bump(1));
  expect(host.textContent).toBe('1');
  const initialKey = state.hubKey;
  act(() => root.render(<Host client={second} />));
  expect(state.hubKey).toBe(initialKey + 1);
  expect(host.textContent).toBe('0');
  act(() => root.render(<Host client={first} />));
  expect(state.hubKey).toBe(initialKey + 2);
  act(() => root.unmount());
});

it('limits legacyPrimary to hosts without a workspace list and narrows provider workspaces', () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  function Probe() {
    const navigation = useContext(ChannelSessionNavigation);
    return (
      <>
        <span data-legacy>{navigation?.legacyPrimary ?? ''}</span>
        <span data-workspaces>{navigation?.workspaces.join(',')}</span>
      </>
    );
  }
  const render = () =>
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ChannelSessionProvider
            workspaces={['/a', '/b']}
            openSession={vi.fn()}
            remember={vi.fn()}
          >
            <Probe />
            <ChannelSessionButton
              workspaceCwd="/b"
              event={{ ...row, sessionWorkspaceCwd: '/b' }}
            />
          </ChannelSessionProvider>
        </I18nProvider>,
      ),
    );
  sdk.capabilities = {
    features: ['channel_management'],
    workspaceCwd: '/b',
    workspaces: undefined,
  };
  render();
  expect(host.querySelector('[data-legacy]')?.textContent).toBe('/b');
  expect(host.querySelector('[data-workspaces]')?.textContent).toBe('');
  expect(host.querySelector('button')).toBeNull();

  sdk.capabilities = {
    features: ['channel_management'],
    workspaceCwd: '/b',
    workspaces: [
      { id: 'a', cwd: '/a', trusted: true },
      { id: 'b', cwd: '/b', trusted: true },
    ],
  };
  render();
  expect(host.querySelector('[data-legacy]')?.textContent).toBe('');
  expect(host.querySelector('[data-workspaces]')?.textContent).toBe('/a,/b');
  expect(host.querySelector('button')).not.toBeNull();
  act(() => root.unmount());
});

it('passes the session owner as the opened workspace in cross-workspace links', () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const openSession = vi.fn();
  const remember = vi.fn();
  registered.push({ id: 'b', cwd: '/b', trusted: true });
  act(() =>
    root.render(
      <I18nProvider language="en">
        <ChannelSessionProvider
          workspaces={['/a', '/b']}
          openSession={openSession}
          remember={remember}
        >
          <ChannelSessionButton workspaceCwd="/a" event={row} />
        </ChannelSessionProvider>
      </I18nProvider>,
    ),
  );
  host.querySelector('button')!.click();
  expect(openSession).toHaveBeenCalledWith('target', '/b', {
    kind: 'workspace',
    cwd: '/b',
  });
  expect(remember).toHaveBeenCalledWith({
    channel: 'bot',
    channelCwd: '/a',
    sessionId: 'target',
    owner: '/b',
  });
  act(() => root.unmount());
});

it('restores focus to the nearby tab or message list when a navigation button unmounts', () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  function View({ show, chat = false }: { show: boolean; chat?: boolean }) {
    return (
      <div
        {...(chat
          ? { 'data-web-shell-chat-pane': 'true' }
          : { 'data-testid': 'channels-hub-page' })}
      >
        {chat ? (
          <div data-web-shell-message-list tabIndex={-1}>
            messages
          </div>
        ) : (
          <button role="tab" aria-selected="true">
            Activity logs
          </button>
        )}
        {show ? (
          <ChannelSessionProvider
            workspaces={['/b']}
            openSession={vi.fn()}
            remember={vi.fn()}
          >
            <ChannelSessionButton workspaceCwd="/b" event={row} />
          </ChannelSessionProvider>
        ) : null}
      </div>
    );
  }
  registered.push({ id: 'b', cwd: '/b', trusted: true });
  document.body.append(host);
  act(() =>
    root.render(
      <I18nProvider language="en">
        <View show />
      </I18nProvider>,
    ),
  );
  const button = host.querySelector('button[aria-label="Open session"]')!;
  act(() => (button as HTMLButtonElement).focus());
  act(() =>
    root.render(
      <I18nProvider language="en">
        <View show={false} />
      </I18nProvider>,
    ),
  );
  expect(document.activeElement).toBe(host.querySelector('[role="tab"]'));

  act(() =>
    root.render(
      <I18nProvider language="en">
        <View show chat />
      </I18nProvider>,
    ),
  );
  const chatButton = host.querySelector('button[aria-label="Open session"]')!;
  act(() => (chatButton as HTMLButtonElement).focus());
  act(() =>
    root.render(
      <I18nProvider language="en">
        <View show={false} chat />
      </I18nProvider>,
    ),
  );
  expect(document.activeElement).toBe(
    host.querySelector('[data-web-shell-message-list]'),
  );
  host.remove();
  act(() => root.unmount());
});

it('prefers the active card filter over the Hub tab when a focused card action unmounts', () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  registered.push({ id: 'b', cwd: '/b', trusted: true });
  function View({ show }: { show: boolean }) {
    return (
      <div data-testid="channels-hub-page">
        <button aria-pressed="true">Connected</button>
        <button role="tab" aria-selected="true">
          Activity logs
        </button>
        <div data-slot="card">
          {show ? (
            <ChannelSessionProvider
              workspaces={['/b']}
              openSession={vi.fn()}
              remember={vi.fn()}
            >
              <ChannelSessionButton workspaceCwd="/b" event={row} />
            </ChannelSessionProvider>
          ) : null}
        </div>
      </div>
    );
  }
  document.body.append(host);
  act(() =>
    root.render(
      <I18nProvider language="en">
        <View show />
      </I18nProvider>,
    ),
  );
  const button = host.querySelector('button[aria-label="Open session"]')!;
  act(() => (button as HTMLButtonElement).focus());
  act(() =>
    root.render(
      <I18nProvider language="en">
        <View show={false} />
      </I18nProvider>,
    ),
  );
  expect(document.activeElement).toBe(
    host.querySelector('button[aria-pressed="true"]'),
  );
  host.remove();
  act(() => root.unmount());
});

it('hides the chat return link when session, workspace or connection evidence stops matching', () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const link = {
    channel: 'bot',
    channelCwd: '/b',
    owner: '/b',
    sessionId: 'target',
  };
  registered.push({ id: 'b', cwd: '/b', trusted: true });
  const render = (workspaces = ['/b']) =>
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ChannelLogsButton
            workspaces={workspaces}
            link={link}
            inset={false}
            onOpen={vi.fn()}
          />
        </I18nProvider>,
      ),
    );
  const expectHidden = () => expect(host.querySelector('button')).toBeNull();
  render();
  expect(host.querySelector('button')).not.toBeNull();

  for (const mutate of [
    () => (sdk.connection.status = 'reconnecting'),
    () => (sdk.connection.missingSession = true),
    () => (sdk.connection.loadingTranscript = true),
    () => (sdk.connection.sessionContext = { kind: 'live' }),
    () => (sdk.connection.workspaceCwd = '/a'),
    () => (sdk.connection.sessionId = 'other'),
    () => (sdk.capabilities.features = []),
  ]) {
    sdk.connection = {
      status: 'connected',
      sessionId: 'target',
      workspaceCwd: '/b',
      sessionContext: { kind: 'workspace', cwd: '/b' },
      missingSession: false,
      loadingTranscript: false,
    };
    sdk.capabilities = {
      features: ['channel_management'],
      workspaces: registered,
      workspaceCwd: undefined,
    };
    mutate();
    render();
    expectHidden();
  }
  sdk.connection = {
    status: 'connected',
    sessionId: 'target',
    workspaceCwd: '/b',
    sessionContext: { kind: 'workspace', cwd: '/b' },
    missingSession: false,
    loadingTranscript: false,
  };
  sdk.capabilities = {
    features: ['channel_management'],
    workspaces: registered,
    workspaceCwd: undefined,
  };
  registered.splice(0, registered.length, {
    id: 'b',
    cwd: '/b',
    trusted: true,
  });
  render(['/b', '/c']);
  link.channelCwd = '/c';
  render(['/b', '/c']);
  expectHidden();
  link.channelCwd = '/b';
  link.owner = '/c';
  render(['/b', '/c']);
  expectHidden();
  act(() => root.unmount());
});

it('shows backfilled timestamps without reviving old session links and keeps truncation visible on errors', () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const taskAccepted: DaemonChannelEvent = {
    ...row,
    type: 'task',
    outcome: 'accepted',
    sessionWorkspaceCwd: '/b',
  };
  const oldPosted: DaemonChannelEvent = {
    ...row,
    at: '2026-12-09T00:00:00Z',
    type: 'outbound',
    outcome: 'posted',
  };
  journal.mockReturnValue({
    data: { events: [taskAccepted], truncated: true },
    activity: [oldPosted],
    loading: false,
    error: new Error('offline'),
  });
  act(() =>
    root.render(
      <I18nProvider language="en">
        <ChannelSessionNavigation.Provider
          value={{ workspaces: ['/a', '/b'], open: vi.fn() }}
        >
          <ChannelsManagerPage workspaceCwd="/a" />
        </ChannelSessionNavigation.Provider>
      </I18nProvider>,
    ),
  );
  expect(host.querySelectorAll('time')).toHaveLength(1);
  expect(host.textContent).toContain('Older events are not shown.');
  expect(host.querySelector('[aria-label="Recent session: bot"]')).toBeNull();
  act(() => root.unmount());
});

it('blocks the settings tab without reading a fallback workspace when none is allowed', () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  journal.mockReturnValue({ data: { events: [] }, loading: false });
  registered.push({ id: 'b', cwd: '/b', trusted: true });
  sdk.capabilities = {
    features: ['channel_management'],
    workspaceCwd: '/a',
    workspaces: registered,
  };
  const onWorkspaceCwdChange = vi.fn();
  const render = (workspaces: string[]) =>
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ChannelSessionNavigation.Provider
            value={{ workspaces, open: vi.fn() }}
          >
            <ChannelsManagerPage
              workspaceCwd="/a"
              onWorkspaceCwdChange={onWorkspaceCwdChange}
            />
          </ChannelSessionNavigation.Provider>
        </I18nProvider>,
      ),
    );
  render([]);
  expect(host.textContent).toContain('Workspace unavailable or untrusted');
  expect(host.textContent).toContain('No trusted workspace is available.');
  expect(channelsHook).toHaveBeenLastCalledWith(
    expect.objectContaining({ enabled: false, autoLoad: false }),
  );
  render(['/b']);
  expect(channelsHook).toHaveBeenLastCalledWith(
    expect.objectContaining({ enabled: false, autoLoad: false }),
  );
  const button = Array.from(host.querySelectorAll('button')).find(
    (candidate) => candidate.textContent === '/b',
  );
  act(() => button!.click());
  expect(onWorkspaceCwdChange).toHaveBeenCalledWith('/b');
  act(() => root.unmount());
});

it('keeps exact-name channel links while hiding names that need sanitizing', () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  sdk.channels = {
    'team bot': {
      name: 'team bot',
      runtime: { state: 'connected' },
      config: { type: 'github' },
    },
    'team\u200Bbot': {
      name: 'team\u200Bbot',
      runtime: { state: 'connected' },
      config: { type: 'custom' },
    },
  };
  journal.mockReturnValue({
    data: {
      events: [
        {
          ...row,
          channel: 'team bot',
          type: 'task',
          outcome: 'delivered',
        },
      ],
    },
    loading: false,
  });
  act(() =>
    root.render(
      <I18nProvider language="en">
        <ChannelSessionNavigation.Provider
          value={{ workspaces: ['/a', '/b'], open: vi.fn() }}
        >
          <ChannelsManagerPage workspaceCwd="/a" />
        </ChannelSessionNavigation.Provider>
      </I18nProvider>,
    ),
  );
  expect(
    host.querySelector('[aria-label="Recent session: team bot"]'),
  ).not.toBeNull();
  expect(
    host.querySelector('[aria-label="Recent session: team\u200Bbot"]'),
  ).toBeNull();
  act(() => root.unmount());
});
