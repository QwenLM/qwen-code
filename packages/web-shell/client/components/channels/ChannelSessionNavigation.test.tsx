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
import {
  ChannelSessionButton,
  ChannelSessionNavigation,
  useChannelSessionNavigation,
} from './ChannelSessionNavigation';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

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
  function render(events: DaemonChannelEvent[], cwd = '/a', loading = false) {
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ChannelSessionNavigation.Provider
            value={{ workspaces: ['/a', '/b'], open }}
          >
            <ChannelSessionButton
              workspaceCwd={cwd}
              channel="bot"
              events={events}
              loading={loading}
            />
          </ChannelSessionNavigation.Provider>
        </I18nProvider>,
      ),
    );
    return host.querySelector('button');
  }
  const newer = { ...row, sessionId: 'other', at: '2026-12-11T00:00:00Z' };
  const ignored = [
    { ...newer, channel: 'other' },
    { ...newer, outcome: 'denied' },
    { ...newer, sessionWorkspaceCwd: undefined },
    { ...newer, sessionId: undefined },
    { ...newer, at: 'invalid' },
  ];
  document.body.append(host);
  const button = render([row])!;
  button.focus();
  render([row], '/a', true);
  expect(document.activeElement).toBe(button);
  expect(button.disabled).toBe(false);
  button.click();
  expect(open).not.toHaveBeenCalled();
  render([row]);
  expect(document.activeElement).toBe(button);
  host.remove();
  expect(render(ignored)).toBeNull();
  expect(render([row], '/removed')).toBeNull();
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
  render(
    [row, { ...newer, type: 'outbound', outcome: 'posted' }],
    '/b',
  )!.click();
  expect(open).toHaveBeenLastCalledWith({
    channel: 'bot',
    channelCwd: '/b',
    owner: '/b',
    sessionId: 'other',
  });
  act(() => root.unmount());
});
