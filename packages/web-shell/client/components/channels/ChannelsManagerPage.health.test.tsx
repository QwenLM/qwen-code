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
      workspaces: ['/a', '/a/b', '/b', '/untrusted'].map((cwd) => ({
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

function render(cwd = '/a', language: 'en' | 'zh-CN' = 'en') {
  act(() =>
    root.render(
      <I18nProvider language={language}>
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
  expect(badges()).toEqual(['stopped']);
  act(() => filters()[0].click());
  expect(badges()).toHaveLength(5);
  expect(filters()[0].getAttribute('aria-pressed')).toBe('true');
  act(() => filters()[4].click());
  expect(badges()).toEqual(['error']);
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
  channels.mockReturnValue({
    channels: instances,
    catalog: [],
    snapshot: { revision: '1' },
    setStartup: startup,
  });
  render('/b');
  expect(badges()).toHaveLength(5);
  expect(filters()[0].getAttribute('aria-pressed')).toBe('true');
  expect(filters()[1].getAttribute('aria-pressed')).toBe('false');
});

it('returns focus to the active filter when the focused card leaves that filter', async () => {
  const start = vi.fn().mockResolvedValue(undefined);
  const stop = vi.fn().mockResolvedValue(undefined);
  const makeInstances = (aState: 'connected' | 'stopped') => ({
    a: {
      name: 'a',
      runtime: { state: aState },
      config: { type: 'github' },
      startsWithServe: false,
    },
    b: {
      name: 'b',
      runtime: { state: 'connected' },
      config: { type: 'github' },
      startsWithServe: false,
    },
  });
  channels.mockReturnValue({
    channels: makeInstances('connected'),
    catalog: [],
    snapshot: { revision: '1' },
    setStartup: startup,
    start,
    stop,
  });
  render();
  act(() => {
    host
      .querySelectorAll<HTMLButtonElement>('button[aria-pressed]')[1]
      ?.click();
  });
  expect(
    host.querySelectorAll('[data-runtime-state="connected"]'),
  ).toHaveLength(2);
  const firstCard = host
    .querySelectorAll('[data-runtime-state="connected"]')[0]!
    .closest('[data-slot="card"]')!;
  const stopButton = Array.from(
    firstCard.querySelectorAll<HTMLButtonElement>('button'),
  ).find((button) => button.textContent === 'Stop');
  expect(stopButton).toBeDefined();
  stopButton!.focus();
  await act(async () => {
    stopButton!.click();
  });
  expect(stop).toHaveBeenCalledWith('a');
  act(() => {
    stopButton!.disabled = true;
    stopButton!.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  });
  channels.mockReturnValue({
    channels: makeInstances('stopped'),
    catalog: [],
    snapshot: { revision: '1' },
    setStartup: startup,
    start,
    stop,
  });
  render();
  expect(
    host.querySelectorAll('[data-runtime-state="connected"]'),
  ).toHaveLength(1);
  const filterButtons = Array.from(
    host.querySelectorAll<HTMLButtonElement>('button[aria-pressed]'),
  );
  expect(filterButtons.map((button) => button.textContent)).toEqual([
    'All 2',
    'Connected 1',
    'Stopped 1',
  ]);
  expect(document.activeElement).toBe(filterButtons[1]);
  expect(filterButtons[1]?.getAttribute('aria-pressed')).toBe('true');
});

it('does not pull focus to the filter after a disabled-card blur when the card remains visible', async () => {
  const stop = vi.fn().mockResolvedValue(undefined);
  const makeInstances = (extra?: string) => ({
    a: {
      name: 'a',
      runtime: { state: 'connected' },
      config: { type: 'github' },
      startsWithServe: false,
    },
    b: {
      name: 'b',
      runtime: { state: 'connected' },
      config: { type: 'github' },
      startsWithServe: false,
    },
    ...(extra
      ? {
          [extra]: {
            name: extra,
            runtime: { state: 'stopped' },
            config: { type: 'github' },
            startsWithServe: false,
          },
        }
      : {}),
  });
  channels.mockReturnValue({
    channels: makeInstances(),
    catalog: [],
    snapshot: { revision: '1' },
    setStartup: startup,
    stop,
  });
  render();
  const firstCard = host
    .querySelector('[data-runtime-state="connected"]')!
    .closest('[data-slot="card"]')!;
  const stopButton = Array.from(
    firstCard.querySelectorAll<HTMLButtonElement>('button'),
  ).find((button) => button.textContent === 'Stop')!;
  stopButton.focus();
  await act(async () => {
    stopButton.click();
  });
  act(() => {
    stopButton.disabled = true;
    stopButton.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  });
  channels.mockReturnValue({
    channels: makeInstances('c'),
    catalog: [],
    snapshot: { revision: '2' },
    setStartup: startup,
    stop,
  });
  const activeElementSpy = vi
    .spyOn(document, 'activeElement', 'get')
    .mockReturnValue(document.body);
  try {
    render();
  } finally {
    activeElementSpy.mockRestore();
  }
  const filters = Array.from(
    host.querySelectorAll<HTMLButtonElement>('button[aria-pressed]'),
  );
  expect(document.activeElement).not.toBe(filters[0]);
});

it('returns focus to All when the last matching card clears the active filter', async () => {
  const restart = vi.fn().mockResolvedValue(undefined);
  const makeInstances = (state: 'error' | 'connected') => ({
    a: {
      name: 'a',
      runtime: { state },
      config: { type: 'github' },
      startsWithServe: false,
    },
    b: {
      name: 'b',
      runtime: { state: 'stopped' },
      config: { type: 'github' },
      startsWithServe: false,
    },
  });
  channels.mockReturnValue({
    channels: makeInstances('error'),
    catalog: [],
    snapshot: { revision: '1' },
    setStartup: startup,
    restart,
  });
  render();
  act(() => {
    Array.from(host.querySelectorAll<HTMLButtonElement>('button[aria-pressed]'))
      .find((button) => button.textContent?.startsWith('Error'))
      ?.click();
  });
  expect(host.querySelectorAll('[data-runtime-state="error"]')).toHaveLength(1);
  const card = host
    .querySelector('[data-runtime-state="error"]')!
    .closest('[data-slot="card"]')!;
  const retryButton = Array.from(
    card.querySelectorAll<HTMLButtonElement>('button'),
  ).find((button) => button.textContent === 'Retry')!;
  retryButton.focus();
  await act(async () => {
    retryButton.click();
  });
  expect(restart).toHaveBeenCalledWith('a');
  act(() => {
    retryButton.disabled = true;
    retryButton.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  });
  channels.mockReturnValue({
    channels: makeInstances('connected'),
    catalog: [],
    snapshot: { revision: '2' },
    setStartup: startup,
    restart,
  });
  const activeElementSpy = vi
    .spyOn(document, 'activeElement', 'get')
    .mockReturnValue(document.body);
  try {
    render();
  } finally {
    activeElementSpy.mockRestore();
  }
  const filters = Array.from(
    host.querySelectorAll<HTMLButtonElement>('button[aria-pressed]'),
  );
  expect(filters.map((button) => button.textContent)).toEqual([
    'All 2',
    'Connected 1',
    'Stopped 1',
  ]);
  expect(document.activeElement).toBe(filters[0]);
  expect(filters[0]?.getAttribute('aria-pressed')).toBe('true');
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
          at: '2028-02-29T00:00:00.000Z',
        },
        {
          channel: 'starting',
          type: 'inbound',
          outcome: 'skipped',
          at: '2029-01-01T00:00:00.000Z',
        },
        { channel: 'partial', type: 'inbound', outcome: 'accepted', at: 'bad' },
        {
          channel: 'partial',
          type: 'inbound',
          outcome: 'accepted',
          at: '2027-02-30T00:00:00.000Z',
        },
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
    types: ['inbound', 'outbound', 'poll', 'task'],
    limit: 500,
    activityLimit: 200,
  });
  expect(host.textContent).toContain('Older events are not shown.');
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
  expect(card('starting').querySelector('time')?.dateTime).toBe(
    '2028-02-29T00:00:00.000Z',
  );
  expect(card('error').querySelector('time')?.dateTime).toBe(
    '2026-10-01T12:05:00.000Z',
  );
  expect(card('partial').textContent).toContain(
    'No matching send/receive or poll records in recent log window',
  );
  events.mockReturnValue({ data: { truncated: false, events: [] } });
  render();
  expect(card('partial').textContent).toContain(
    'No matching send/receive or poll records',
  );
  expect(card('partial').textContent).not.toContain('in recent log window');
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
  channels.mockReturnValue({
    channels: instances,
    catalog: [
      {
        type: 'github',
        displayName: 'GitHub',
        manageable: true,
        fields: [],
      },
    ],
    snapshot: { revision: '1' },
    setStartup: startup,
  });
  render('/untrusted');
  const editButton = host.querySelector<HTMLButtonElement>(
    '[aria-label="Edit connected"]',
  );
  expect(editButton?.hasAttribute('disabled')).toBe(true);
  await act(async () => {
    editButton?.click();
  });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  const platformButton = host.querySelector<HTMLButtonElement>(
    '[data-testid="channel-platform-github"]',
  );
  expect(platformButton?.hasAttribute('disabled')).toBe(true);
  await act(async () => {
    platformButton?.click();
  });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  const more = host.querySelector('[aria-label="More actions for connected"]');
  expect(more?.hasAttribute('disabled')).toBe(false);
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
  expect(checkbox?.getAttribute('aria-label')).toContain('connected');
  const hintId = checkbox?.getAttribute('aria-describedby');
  expect(hintId).toBeTruthy();
  expect(document.getElementById(hintId!)?.textContent).toContain(
    'Automatically bring this Channel online after Qwen Code starts.',
  );
  await act(async () => {
    checkbox?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  expect(startup).not.toHaveBeenCalled();
});

it('renders enabled startup preference and locale-composed accessible names', async () => {
  channels.mockReturnValue({
    channels: {
      connected: { ...instances.connected, startsWithServe: true },
      stopped: instances.stopped,
    },
    catalog: [],
    snapshot: { revision: '1' },
    setStartup: startup,
  });
  render('/a', 'zh-CN');
  const card = host
    .querySelector('[data-runtime-state="connected"]')!
    .closest('[data-slot="card"]')!;
  const more = card.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]');
  expect(more).not.toBeNull();
  await act(async () => {
    more!.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
  });
  const checkbox = document.querySelector<HTMLElement>(
    '[role="menuitemcheckbox"]',
  );
  expect(checkbox?.getAttribute('aria-checked')).toBe('true');
  expect(checkbox?.getAttribute('aria-label')).toBe(
    'Qwen Code 启动时自动连接：connected',
  );
  const restart = document.querySelector<HTMLElement>('[role="menuitem"]');
  expect(restart?.getAttribute('aria-label')).toBe('重启connected');
  await act(async () => {
    checkbox?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  expect(startup).toHaveBeenCalledWith('connected', {
    expectedRevision: '1',
    enabled: false,
  });
});

it('disables card writes while a refresh is loading while keeping More focusable', async () => {
  const catalog = [
    { type: 'github', displayName: 'GitHub', manageable: true, fields: [] },
    { type: 'dingtalk', displayName: 'DingTalk', manageable: true, fields: [] },
    {
      type: 'dingtalk-webhook',
      displayName: 'DingTalk Webhook',
      manageable: true,
      outboundOnly: true,
      fields: [],
    },
  ];
  const mockLoading = (loading: boolean) =>
    channels.mockReturnValue({
      channels: instances,
      catalog,
      snapshot: { revision: '1' },
      setStartup: startup,
      loading,
    });
  mockLoading(false);
  render();
  const platformButton = () =>
    host.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    );
  const editButton = () =>
    host.querySelector<HTMLButtonElement>('[aria-label="Edit connected"]');
  const methodButtons = () =>
    Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ).filter(
      (button) =>
        button.textContent?.includes('Application bot') ||
        button.textContent?.includes('Webhook (send only)'),
    );
  expect(editButton()?.hasAttribute('disabled')).toBe(false);
  await act(async () => {
    platformButton()?.click();
  });
  expect(methodButtons()).toHaveLength(2);
  for (const button of methodButtons())
    expect(button.hasAttribute('disabled')).toBe(false);

  mockLoading(true);
  render();
  const more = host.querySelector('[aria-label="More actions for connected"]');
  expect(more?.hasAttribute('disabled')).toBe(false);
  const start = Array.from(host.querySelectorAll('button')).find(
    (button) => button.textContent === 'Start',
  );
  expect(start?.hasAttribute('disabled')).toBe(true);
  expect(editButton()?.hasAttribute('disabled')).toBe(true);
  expect(platformButton()?.hasAttribute('disabled')).toBe(true);
  expect(methodButtons()).toHaveLength(2);
  for (const button of methodButtons())
    expect(button.hasAttribute('disabled')).toBe(true);
  await act(async () => {
    more?.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
  });
  const items = document.querySelectorAll('[role^="menuitem"]');
  expect(items).toHaveLength(3);
  for (const item of items)
    expect(item.getAttribute('aria-disabled')).toBe('true');

  mockLoading(false);
  render();
  expect(editButton()?.hasAttribute('disabled')).toBe(false);
  expect(platformButton()?.hasAttribute('disabled')).toBe(false);
  expect(methodButtons()).toHaveLength(2);
  for (const button of methodButtons())
    expect(button.hasAttribute('disabled')).toBe(false);
});

it('disables delete confirmation while loading', async () => {
  const catalog = [
    { type: 'github', displayName: 'GitHub', manageable: true, fields: [] },
  ];
  const remove = vi.fn().mockResolvedValue(undefined);
  const mockLoading = (loading: boolean) =>
    channels.mockReturnValue({
      channels: { connected: instances.connected },
      catalog,
      snapshot: { revision: '1' },
      setStartup: startup,
      loading,
      remove,
    });
  mockLoading(false);
  render();
  const more = host.querySelector('[aria-label="More actions for connected"]');
  await act(async () => {
    more?.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
  });
  const deleteItem = document.querySelector<HTMLElement>(
    '[role="menuitem"][aria-label="Delete connected"]',
  );
  expect(deleteItem).not.toBeNull();
  await act(async () => {
    deleteItem!.click();
  });
  const dialogButton = (text: string) =>
    Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[role="alertdialog"] button',
      ),
    ).find((button) => button.textContent === text);
  expect(dialogButton('Delete')?.hasAttribute('disabled')).toBe(false);
  expect(dialogButton('Cancel')?.hasAttribute('disabled')).toBe(false);
  mockLoading(true);
  render();
  expect(dialogButton('Delete')?.hasAttribute('disabled')).toBe(true);
  expect(dialogButton('Cancel')?.hasAttribute('disabled')).toBe(true);
  mockLoading(false);
  render();
  expect(dialogButton('Delete')?.hasAttribute('disabled')).toBe(false);
  expect(dialogButton('Cancel')?.hasAttribute('disabled')).toBe(false);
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
    catalog: [
      {
        type: 'github',
        displayName: 'GitHub',
        manageable: true,
        fields: [],
      },
    ],
    snapshot: { revision: '1' },
    setStartup: startup,
    start,
  });
  render();
  const editButton = () =>
    host.querySelector<HTMLButtonElement>('[aria-label="Edit connected"]');
  expect(editButton()?.hasAttribute('disabled')).toBe(false);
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
  expect(more?.hasAttribute('disabled')).toBe(false);
  expect(editButton()?.hasAttribute('disabled')).toBe(true);
  const busyItems = document.querySelectorAll('[role^="menuitem"]');
  expect(busyItems).toHaveLength(3);
  for (const item of busyItems)
    expect(item.getAttribute('aria-disabled')).toBe('true');
  await act(async () => {
    resolveStart();
  });
});

it('disables platform and method entries while busy, leaving another workspace operable', async () => {
  let resolveStart!: () => void;
  const start = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        resolveStart = resolve;
      }),
  );
  const catalog = [
    { type: 'dingtalk', displayName: 'DingTalk', manageable: true, fields: [] },
    {
      type: 'dingtalk-webhook',
      displayName: 'DingTalk Webhook',
      manageable: true,
      outboundOnly: true,
      fields: [],
    },
  ];
  const wsA = {
    'bot-a': {
      name: 'bot-a',
      runtime: { state: 'stopped' },
      config: { type: 'dingtalk' },
      startsWithServe: false,
    },
    'bot-b': {
      name: 'bot-b',
      runtime: { state: 'connected' },
      config: { type: 'github' },
      startsWithServe: false,
    },
  };
  const wsB = {
    'other-bot': {
      name: 'other-bot',
      runtime: { state: 'stopped' },
      config: { type: 'dingtalk' },
      startsWithServe: false,
    },
  };
  channels.mockReturnValue({
    channels: wsA,
    catalog,
    snapshot: { revision: '1' },
    setStartup: startup,
    start,
  });
  render('/a');
  const platformButton = () =>
    host.querySelector<HTMLButtonElement>(
      '[data-testid="channel-platform-dingtalk"]',
    );
  const methodButtons = () =>
    Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ).filter(
      (button) =>
        button.textContent?.includes('Application bot') ||
        button.textContent?.includes('Webhook (send only)'),
    );
  expect(platformButton()?.hasAttribute('disabled')).toBe(false);
  await act(async () => {
    platformButton()?.click();
  });
  expect(methodButtons()).toHaveLength(2);
  for (const button of methodButtons())
    expect(button.hasAttribute('disabled')).toBe(false);
  const startButton = Array.from(host.querySelectorAll('button')).find(
    (button) => button.textContent === 'Start',
  );
  await act(async () => {
    startButton?.click();
  });
  expect(start).toHaveBeenCalledWith('bot-a');
  expect(platformButton()?.hasAttribute('disabled')).toBe(true);
  for (const button of methodButtons())
    expect(button.hasAttribute('disabled')).toBe(true);

  channels.mockReturnValue({
    channels: wsB,
    catalog,
    snapshot: { revision: '1' },
    setStartup: startup,
    start,
  });
  render('/b');
  expect(platformButton()?.hasAttribute('disabled')).toBe(false);
  await act(async () => {
    resolveStart();
  });
});

it('disables editor save on a busy workspace and re-enables it for another workspace', async () => {
  let resolveStart!: () => void;
  const start = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        resolveStart = resolve;
      }),
  );
  const catalog = [
    { type: 'dingtalk', displayName: 'DingTalk', manageable: true, fields: [] },
    {
      type: 'dingtalk-webhook',
      displayName: 'DingTalk Webhook',
      manageable: true,
      outboundOnly: true,
      fields: [],
    },
  ];
  const pairing = {
    list: vi.fn().mockResolvedValue({ requests: [] }),
    approve: vi.fn(),
    approvals: vi.fn().mockResolvedValue({ senderIds: [] }),
    revoke: vi.fn(),
  };
  const qrLogin = {
    start: vi.fn(),
    state: vi.fn(),
    cancel: vi.fn(),
    release: vi.fn(),
  };
  const wsA = {
    'bot-a': {
      name: 'bot-a',
      runtime: { state: 'stopped' },
      config: { type: 'dingtalk' },
      startsWithServe: false,
    },
  };
  const wsB = {
    'other-bot': {
      name: 'other-bot',
      runtime: { state: 'stopped' },
      config: { type: 'dingtalk' },
      startsWithServe: false,
    },
  };
  const createOrUpdate = vi.fn();
  const mockChannels = (channelsValue: typeof wsA | typeof wsB) => ({
    channels: channelsValue,
    catalog,
    snapshot: { revision: '1' },
    setStartup: startup,
    start,
    createOrUpdate,
    pairing,
    qrLogin,
    reload: vi.fn().mockResolvedValue(undefined),
  });
  channels.mockReturnValue(mockChannels(wsA));
  render('/a');
  const startButton = Array.from(host.querySelectorAll('button')).find(
    (button) => button.textContent === 'Start',
  );
  await act(async () => {
    startButton?.click();
  });
  channels.mockReturnValue(mockChannels(wsB));
  render('/b');
  const platformButton = host.querySelector<HTMLButtonElement>(
    '[data-testid="channel-platform-dingtalk"]',
  );
  expect(platformButton?.hasAttribute('disabled')).toBe(false);
  await act(async () => {
    platformButton?.click();
  });
  const methodButton = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
  ).find((button) => button.textContent?.includes('Application bot'));
  expect(methodButton).toBeDefined();
  expect(methodButton?.hasAttribute('disabled')).toBe(false);
  await act(async () => {
    methodButton?.click();
  });
  const saveButton = () =>
    Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent === 'Save',
    );
  expect(saveButton()).toBeDefined();
  expect(saveButton()?.hasAttribute('disabled')).toBe(false);
  const selectEditorWorkspace = async (optionText: string) => {
    const dialog = document.querySelector('[role="dialog"]');
    const label = Array.from(dialog?.querySelectorAll('label') ?? []).find(
      (item) => item.textContent?.includes('Workspace'),
    );
    const trigger = label?.htmlFor
      ? document.getElementById(label.htmlFor)
      : null;
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const option = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((item) => item.textContent?.trim() === optionText);
    expect(option).toBeDefined();
    await act(async () => {
      option!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  };
  await selectEditorWorkspace('a');
  expect(saveButton()?.hasAttribute('disabled')).toBe(true);
  const nameLabel = Array.from(
    document.querySelectorAll('[role="dialog"] label'),
  ).find((item) => item.textContent?.includes('Instance name'));
  const nameInput = nameLabel?.htmlFor
    ? document.querySelector<HTMLInputElement>(`#${nameLabel.htmlFor}`)
    : null;
  expect(nameInput).not.toBeNull();
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    setValue?.call(nameInput, 'newbot');
    nameInput!.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const form = document.querySelector<HTMLFormElement>('[role="dialog"] form');
  expect(form).not.toBeNull();
  await act(async () => {
    form!.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
  });
  expect(createOrUpdate).not.toHaveBeenCalled();
  await selectEditorWorkspace('b');
  expect(saveButton()?.hasAttribute('disabled')).toBe(false);
  await act(async () => {
    saveButton()?.click();
  });
  expect(createOrUpdate).toHaveBeenCalledTimes(1);
  expect(createOrUpdate.mock.calls[0]?.[0]).toBe('newbot');
  await act(async () => {
    resolveStart();
  });
});

it('clears a failed card action only after success and without crossing workspaces', async () => {
  const setStartup = vi
    .fn()
    .mockRejectedValueOnce(new Error('nested workspace conflict'))
    .mockRejectedValueOnce(new Error('root workspace conflict'));
  const reload = vi
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockResolvedValue({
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
  const triggerStartupFailure = async (cwd: string, message: string) => {
    render(cwd);
    const more = host.querySelector(
      '[aria-label="More actions for connected"]',
    );
    await act(async () => {
      more?.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    await act(async () => {
      document.querySelector<HTMLElement>('[role="menuitemcheckbox"]')?.click();
    });
    expect(host.textContent).toContain(message);
  };
  await triggerStartupFailure('/a/b', 'nested workspace conflict');
  await triggerStartupFailure('/a', 'root workspace conflict');
  expect(setStartup).toHaveBeenCalledTimes(2);
  expect(host.textContent).not.toContain('nested workspace conflict');
  const refresh = () =>
    Array.from(host.querySelectorAll('button')).find(
      (button) => button.textContent === 'Refresh',
    );
  await act(async () => {
    refresh()?.click();
  });
  expect(reload).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain('root workspace conflict');
  await act(async () => {
    refresh()?.click();
  });
  expect(reload).toHaveBeenCalledTimes(2);
  expect(host.textContent).not.toContain('root workspace conflict');
  render('/a/b');
  expect(host.textContent).toContain('nested workspace conflict');
  expect(host.textContent).not.toContain('root workspace conflict');
});

it('clears card action errors after a successful Retry reload', async () => {
  const setStartup = vi.fn().mockRejectedValue(new Error('retry conflict'));
  const reload = vi.fn().mockResolvedValue({
    catalog: [],
    snapshot: { revision: '2', instances },
  });
  const baseMock = {
    channels: instances,
    catalog: [],
    snapshot: { revision: '1' },
    setStartup,
    reload,
  };
  channels.mockReturnValue(baseMock);
  render('/a');
  const more = host.querySelector('[aria-label="More actions for connected"]');
  await act(async () => {
    more?.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
  });
  await act(async () => {
    document.querySelector<HTMLElement>('[role="menuitemcheckbox"]')?.click();
  });
  expect(host.textContent).toContain('retry conflict');
  channels.mockReturnValue({
    ...baseMock,
    error: new Error('load unavailable'),
  });
  render('/a');
  const loadAlert = Array.from(host.querySelectorAll('[role="alert"]')).find(
    (alert) => alert.textContent?.includes('load unavailable'),
  );
  const retry = loadAlert?.querySelector<HTMLButtonElement>('button');
  expect(retry).toBeDefined();
  await act(async () => {
    retry?.click();
  });
  expect(reload).toHaveBeenCalledTimes(1);
  expect(host.textContent).not.toContain('retry conflict');
});

it('skips journal reads for untrusted or empty workspaces', () => {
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

it('keeps the truncation notice visible when a poll error retains the cached window', () => {
  events.mockReturnValue({
    data: {
      truncated: true,
      events: [
        {
          channel: 'connected',
          type: 'poll',
          outcome: 'ok',
          at: '2026-10-01T11:00:00.000Z',
        },
      ],
    },
    error: new Error('offline'),
  });
  render();
  expect(host.textContent).toContain('Older events are not shown.');
  expect(
    host
      .querySelector('[data-runtime-state="connected"]')!
      .closest('[data-slot="card"]')
      ?.querySelectorAll('time'),
  ).toHaveLength(1);
});
