/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ChannelsManagerPage } from './ChannelsManagerPage';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const { events, channels, startup } = vi.hoisted(() => ({
  events: vi.fn(),
  channels: vi.fn(),
  startup: vi.fn(),
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => ({}),
  useWorkspace: () => ({
    token: 'test',
    capabilities: {
      features: ['channel_management'],
      workspaces: ['/a', '/b', '/untrusted'].map((cwd) => ({
        id: cwd,
        cwd,
        trusted: cwd !== '/untrusted',
      })),
    },
  }),
  useStatusReport: () => ({}),
  useChannels: channels,
  useChannelEvents: events,
}));

const states = ['connected', 'starting', 'partial', 'error', 'stopped'];
const instances = Object.fromEntries(
  states.map((state, index) => [
    state,
    {
      name: state,
      runtime: { state },
      config: { type: index === 0 ? 'github' : 'dingtalk' },
      startsWithServe: false,
    },
  ]),
);
let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  startup.mockReset();
  channels.mockReturnValue({
    channels: instances,
    catalog: [],
    snapshot: { revision: '1' },
    setStartup: startup,
  });
  events.mockReset().mockReturnValue({ data: { events: [] } });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function render(cwd = '/a') {
  act(() =>
    root.render(
      <I18nProvider language="en">
        <ChannelsManagerPage workspaceCwd={cwd} />
      </I18nProvider>,
    ),
  );
}
function badges() {
  return Array.from(host.querySelectorAll('[data-runtime-state]'), (el) =>
    el.getAttribute('data-runtime-state'),
  );
}

it('filters all five runtime states independently without changing counts or retaining a workspace filter', () => {
  render();
  const filters = () =>
    Array.from(
      host.querySelectorAll<HTMLButtonElement>('button[aria-pressed]'),
    );
  expect(filters().map((el) => el.textContent)).toEqual([
    'All 5',
    'Connected 1',
    'Starting 1',
    'Partially connected 1',
    'Error 1',
    'Stopped 1',
  ]);
  for (const [i, state] of states.entries()) {
    act(() => filters()[i + 1].click());
    expect(badges()).toEqual([state]);
    expect(filters()[i + 1].getAttribute('aria-pressed')).toBe('true');
    expect(filters()[0].textContent).toBe('All 5');
  }
  render('/b');
  expect(badges()).toHaveLength(5);
  expect(events).toHaveBeenLastCalledWith(
    expect.objectContaining({ workspaceCwd: '/b' }),
  );
  act(() => filters()[4].click());
  channels.mockReturnValue({
    channels: { stopped: instances['stopped'] },
    catalog: [],
    snapshot: { revision: '1' },
    setStartup: startup,
  });
  render('/b');
  expect(badges()).toEqual(['stopped']);
  expect(filters()[0].getAttribute('aria-pressed')).toBe('true');
  expect(filters().map((el) => el.textContent)).toEqual(['All 1', 'Stopped 1']);
});

it('shares one bounded journal and displays only the newest qualifying times per instance', () => {
  const at = '2026-10-01T11:00:00.000Z';
  const later = '2026-10-01T12:00:00.000Z';
  events.mockReturnValue({
    data: {
      truncated: true,
      events: [
        { channel: 'connected', type: 'poll', outcome: 'failed', at: later },
        { channel: 'connected', type: 'poll', outcome: 'ok', at },
        { channel: 'connected', type: 'outbound', outcome: 'posted', at },
        {
          channel: 'connected',
          type: 'outbound',
          outcome: 'posting',
          at: later,
        },
        { channel: 'starting', type: 'inbound', outcome: 'accepted', at },
        {
          channel: 'starting',
          type: 'inbound',
          outcome: 'accepted',
          at: '2027-02-30T00:00:00.000Z',
        },
        { channel: 'starting', type: 'inbound', outcome: 'skipped', at: later },
        { channel: 'partial', type: 'inbound', outcome: 'accepted', at: 'bad' },
        {
          channel: 'error',
          type: 'inbound',
          outcome: 'accepted',
          at: '2026-10-01T14:05:00+02:00',
        },
      ],
    },
  });
  render();
  expect(events).toHaveBeenCalledTimes(1);
  expect(events).toHaveBeenCalledWith({
    enabled: true,
    workspaceCwd: '/a',
    types: ['inbound', 'outbound', 'poll'],
    limit: 200,
  });
  const card = (state: string) =>
    host
      .querySelector(`[data-runtime-state="${state}"]`)!
      .closest('[data-slot="card"]')!;
  expect(
    Array.from(card('connected').querySelectorAll('time'), (el) => el.dateTime),
  ).toEqual([at, later]);
  expect(
    Array.from(card('connected').querySelectorAll('time'), (el) =>
      (el.parentElement?.textContent ?? '')
        .replace(el.textContent ?? '', '')
        .trim(),
    ),
  ).toEqual(['Last sent', 'Last polled']);
  expect(card('starting').textContent).toContain('Last received');
  expect(card('starting').querySelector('time')?.dateTime).toBe(at);
  expect(card('error').querySelector('time')?.dateTime).toBe(
    '2026-10-01T12:05:00.000Z',
  );
  expect(card('partial').textContent).toContain('Not in recent log window');
  events.mockReturnValue({ data: { truncated: false, events: [] } });
  render();
  expect(card('partial').textContent).toContain('No recent records');
  events.mockReturnValue({
    data: {
      truncated: false,
      events: [{ channel: 'connected', type: 'poll', outcome: 'ok', at }],
    },
    error: new Error('refresh failed'),
  });
  render();
  expect(card('connected').querySelector('time')?.dateTime).toBe(at);
  events.mockReturnValue({ error: new Error('journal unavailable') });
  render();
  expect(host.querySelector('time')).toBeNull();
  expect(badges()).toHaveLength(5);
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it('keeps startup preference visible without enabling read-only writes', async () => {
  render('/untrusted');
  const more = host.querySelector('[aria-label="More actions for connected"]');
  await act(async () => {
    more?.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
  });
  const items = document.querySelectorAll('[role^="menuitem"]');
  expect(items).toHaveLength(3);
  for (const item of items)
    expect(item.getAttribute('aria-disabled')).toBe('true');
  const checkbox = document.querySelector<HTMLElement>(
    '[role="menuitemcheckbox"]',
  );
  expect(checkbox?.getAttribute('aria-checked')).toBe('false');
  await act(async () => {
    checkbox?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  expect(startup).not.toHaveBeenCalled();
});

it('disables card writes while a refresh is loading', () => {
  channels.mockReturnValue({
    channels: instances,
    catalog: [],
    snapshot: { revision: '1' },
    setStartup: startup,
    loading: true,
  });
  render();
  expect(
    host
      .querySelector('[aria-label="More actions for connected"]')
      ?.hasAttribute('disabled'),
  ).toBe(true);
  const start = Array.from(host.querySelectorAll('button')).find(
    (button) => button.textContent === 'Start',
  );
  expect(start?.hasAttribute('disabled')).toBe(true);
});

it('disables menu writes while another channel action is in flight', async () => {
  let resolveStart!: () => void;
  const start = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        resolveStart = resolve;
      }),
  );
  channels.mockReturnValue({
    channels: {
      connected: instances['connected'],
      stopped: instances['stopped'],
    },
    catalog: [],
    snapshot: { revision: '1' },
    setStartup: startup,
    start,
  });
  render();
  const more = host.querySelector('[aria-label="More actions for connected"]');
  await act(async () => {
    more?.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
  });
  const openItems = document.querySelectorAll('[role^="menuitem"]');
  expect(openItems).toHaveLength(3);
  for (const item of openItems)
    expect(item.getAttribute('aria-disabled')).not.toBe('true');
  const startButton = Array.from(host.querySelectorAll('button')).find(
    (button) => button.textContent === 'Start',
  );
  await act(async () => {
    startButton?.click();
  });
  expect(start).toHaveBeenCalledWith('stopped');
  const busyItems = document.querySelectorAll('[role^="menuitem"]');
  expect(busyItems).toHaveLength(3);
  for (const item of busyItems)
    expect(item.getAttribute('aria-disabled')).toBe('true');
  await act(async () => {
    resolveStart();
  });
});

it('clears a failed card action after a successful refresh', async () => {
  const setStartup = vi.fn().mockRejectedValue(new Error('revision conflict'));
  const reload = vi.fn().mockResolvedValue({
    catalog: [],
    snapshot: { revision: '2', instances },
  });
  channels.mockReturnValue({
    channels: instances,
    catalog: [],
    snapshot: { revision: '1' },
    setStartup,
    reload,
  });
  render();
  const more = host.querySelector('[aria-label="More actions for connected"]');
  await act(async () => {
    more?.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
  });
  document.querySelector<HTMLElement>('[role="menuitemcheckbox"]')?.click();
  await act(async () => {});
  expect(setStartup).toHaveBeenCalledWith('connected', {
    expectedRevision: '1',
    enabled: true,
  });
  expect(host.textContent).toContain('revision conflict');
  const refresh = Array.from(host.querySelectorAll('button')).find(
    (button) => button.textContent === 'Refresh',
  );
  await act(async () => {
    refresh?.click();
  });
  expect(reload).toHaveBeenCalled();
  expect(host.textContent).not.toContain('revision conflict');
});

it('skips reads for untrusted or empty workspaces', () => {
  render('/untrusted');
  expect(events).toHaveBeenLastCalledWith(
    expect.objectContaining({ enabled: false }),
  );
  channels.mockReturnValue({ channels: {}, catalog: [], setStartup: startup });
  render('/a');
  expect(events).toHaveBeenLastCalledWith(
    expect.objectContaining({ enabled: false }),
  );
});
