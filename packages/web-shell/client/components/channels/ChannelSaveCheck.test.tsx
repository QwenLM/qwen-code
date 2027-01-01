/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { ChannelEditorDialog } from './ChannelEditorDialog';
import { ChannelsManagerPage } from './ChannelsManagerPage';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const { channels, events } = vi.hoisted(() => ({
  channels: vi.fn(),
  events: vi.fn(),
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => ({}),
  useWorkspace: () => ({
    token: 'test',
    capabilities: {
      features: ['channel_management'],
      workspaces: ['/a', '/b'].map((cwd) => ({ id: cwd, cwd, trusted: true })),
    },
  }),
  useStatusReport: () => ({}),
  useChannels: channels,
  useChannelEvents: events,
}));
const availability = vi.hoisted(() => vi.fn(() => 'available'));
vi.mock('../../utils/service-availability', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../utils/service-availability')
  >()),
  useServiceAvailability: availability,
}));
let editor: ComponentProps<typeof ChannelEditorDialog>;
vi.mock('./ChannelEditorDialog', () => ({
  ChannelEditorDialog: (props: typeof editor) => {
    editor = props;
    return null;
  },
}));
let root: Root;
let host: HTMLDivElement;
const write = vi.fn();
const selectWorkspace = vi.fn();
const now = Date.parse('2026-10-01T00:00:00Z');
const inbound = {
  channel: 'demo',
  type: 'inbound',
  outcome: 'accepted',
  at: new Date(now + 1).toISOString(),
};
const outbound = {
  ...inbound,
  type: 'outbound',
  outcome: 'posted',
  at: new Date(now + 2).toISOString(),
};

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(now);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  events.mockReturnValue({ data: { events: [] } });
  write.mockReset().mockResolvedValue({});
  selectWorkspace.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

function render(
  state = 'connected',
  cwd: string | null = '/a',
  type = 'github',
  outboundOnly?: boolean,
  error?: Error,
) {
  channels.mockReturnValue({
    error,
    catalog: [{ type, manageable: true, displayName: type, outboundOnly }],
    snapshot: { revision: '1' },
    pairing: {},
    createOrUpdate: write,
    channels: {
      demo: { name: 'demo', config: { type }, runtime: { state } },
      other: {
        name: 'other',
        config: { type },
        runtime: { state: 'connected' },
      },
    },
  });
  renderPage(cwd);
}
function renderPage(cwd: string | null = '/a') {
  act(() =>
    root.render(
      <I18nProvider language="en">
        <ChannelsManagerPage
          workspaceCwd={cwd ?? undefined}
          onWorkspaceCwdChange={selectWorkspace}
        />
      </I18nProvider>,
    ),
  );
}
function open() {
  act(() =>
    host
      .querySelector<HTMLButtonElement>('[data-testid^="channel-platform-"]')!
      .click(),
  );
}
function save(name = 'demo') {
  return editor.onSave(name, {
    config: { type: editor.descriptor.type },
    expectedRevision: '1',
  });
}
async function submit() {
  open();
  await act(async () => {
    await save();
    editor.onOpenChange(false);
  });
}
function check() {
  return host.querySelector('[data-slot="alert"][role="status"]')?.textContent;
}

it('focuses the visible check on save and returns to the platform after dismissal', async () => {
  render();
  const trigger = host.querySelector<HTMLButtonElement>(
    '[data-testid="channel-platform-github"]',
  )!;
  await submit();
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  const close = host.querySelector<HTMLButtonElement>(
    '[role="status"] button',
  )!;
  expect(document.activeElement).toBe(close);
  act(() => close.click());
  expect(document.activeElement).toBe(trigger);
});

it('focuses the check after saving to a different workspace replaces the platform trigger', async () => {
  render('connected', null);
  open();
  act(() => editor.onWorkspaceChange('/b'));
  await act(async () => {
    await save();
    editor.onOpenChange(false);
  });
  expect(selectWorkspace).toHaveBeenCalledWith('/b');
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  const close = host.querySelector<HTMLButtonElement>(
    '[role="status"] button',
  )!;
  expect(document.activeElement).toBe(close);
  act(() => close.click());
  expect(document.activeElement).toBe(
    host.querySelector('#configured-channels'),
  );
});

it('leaves the hub workspace alone when Back unmounts Configuration during a save', async () => {
  render();
  open();
  act(() => editor.onWorkspaceChange('/b'));
  const pending = Promise.withResolvers<void>();
  write.mockReturnValueOnce(pending.promise);
  const request = save();
  act(() => root.render(null));
  await act(async () => {
    pending.resolve();
    await request;
  });
  expect(selectWorkspace).not.toHaveBeenCalled();
});

it('withholds ambiguous journal evidence until a new save with a unique name', async () => {
  const name = 'team bot';
  const instance = {
    name,
    config: { type: 'github' },
    runtime: { state: 'connected' },
  };
  const alias = {
    ...instance,
    name: 'team\u200Bbot',
    config: { type: 'custom' },
  };
  const show = (collision: boolean) => {
    channels.mockReturnValue({
      catalog: [{ type: 'github', manageable: true, displayName: 'GitHub' }],
      snapshot: { revision: '1' },
      pairing: {},
      createOrUpdate: write,
      channels: {
        [name]: instance,
        ...(collision && { [alias.name]: alias }),
      },
    });
    renderPage();
  };
  const edit = async () => {
    act(() =>
      host
        .querySelector<HTMLButtonElement>('[aria-label="Edit team bot"]')!
        .click(),
    );
    await act(async () => {
      await save(name);
      editor.onOpenChange(false);
    });
  };
  show(true);
  await edit();
  events.mockReturnValue({ data: { events: [] } });
  show(true);
  vi.mocked(Date.now).mockReturnValue(now + 10);
  const records = [inbound, outbound].map((event) => ({
    ...event,
    channel: name,
  }));
  events.mockReturnValue({ data: { events: records } });
  show(true);
  expect(check()).toContain('Saved · team bot · Connected');
  expect(check()).not.toMatch(/accepted|Successful/);
  expect(host.querySelectorAll('time')).toHaveLength(0);
  show(false);
  expect(check()).toContain('unavailable');

  await edit();
  events.mockReturnValue({ data: { events: records } });
  show(false);
  expect(check()).toContain('Send a new message');
  vi.mocked(Date.now).mockReturnValue(now + 20);
  events.mockReturnValue({
    data: {
      events: records.map((event) => ({
        ...event,
        at: new Date(now + 15).toISOString(),
      })),
    },
  });
  show(false);
  expect(check()).toContain('accepted');
  expect(check()).toContain('Successful send');
  expect(host.querySelectorAll('time')).toHaveLength(2);
  show(true);
  expect(check()).toContain('unavailable');
  expect(check()).not.toMatch(/accepted|Successful/);
  expect(host.querySelectorAll('time')).toHaveLength(0);
});

it('separates runtime, accepted messages and independently posted sends; resets on save and dismissal', async () => {
  render('stopped');
  expect(check()).toBeUndefined();
  await submit();
  expect(check()).toContain('Saved · demo · Stopped');
  events.mockReturnValue({ data: { events: [] } });
  render('starting');
  expect(check()).toContain('Refresh');
  render('partial');
  expect(check()).toContain('settings and logs');
  render('error');
  expect(check()).toContain('Error');
  render();
  expect(check()).toContain('Send a new message');
  vi.mocked(Date.now).mockReturnValue(now + 10);
  events.mockReturnValue({ data: { events: [outbound] } });
  render();
  expect(check()).toContain('Successful send');
  expect(check()).not.toContain('accepted');
  const data = { events: [inbound, outbound] };
  events.mockReturnValue({ data });
  render();
  expect(check()).toContain('accepted');
  expect(check()).toContain('Successful send');
  expect(check()).not.toMatch(/reply/i);
  events.mockReturnValue({ data: { truncated: true, events: [] } });
  render();
  expect(check()).toContain('accepted');
  expect(check()).toContain('Successful send');
  events.mockReturnValue({ data, error: new Error('offline') });
  render();
  expect(check()).toContain('unavailable');
  expect(check()).not.toMatch(/accepted|Successful/);
  events.mockReturnValue({ data });
  await submit();
  expect(check()).not.toMatch(/accepted|Successful/);
  act(() =>
    host.querySelector<HTMLButtonElement>('[role="status"] button')!.click(),
  );
  render();
  expect(check()).toBeUndefined();
});

it('does not count baseline records again after a failed activity backfill', async () => {
  render();
  await submit();
  vi.mocked(Date.now).mockReturnValue(now + 10);
  const data = { truncated: true, events: [] };
  events.mockReturnValue({ data, activity: [inbound, outbound] });
  render();
  expect(check()).not.toMatch(/accepted|Successful/);
  events.mockReturnValue({ data, activity: null });
  render();
  expect(check()).toContain('unavailable');
  events.mockReturnValue({ data, activity: [inbound, outbound] });
  render();
  expect(check()).not.toMatch(/accepted|Successful|unavailable/);
});

it('rejects cached, equal, earlier, future, invalid, unrelated and non-success records', async () => {
  events.mockReturnValue({ data: { events: [inbound] } });
  render();
  await submit();
  vi.mocked(Date.now).mockReturnValue(now + 10);
  events.mockReturnValue({ data: { events: [inbound] } });
  render();
  events.mockReturnValue({
    data: {
      events: [
        inbound,
        ...[now - 1, now, now + 11].map((time) => ({
          ...outbound,
          at: new Date(time).toISOString(),
        })),
        { ...outbound, at: 'bad' },
        { ...outbound, channel: 'other' },
        { ...outbound, outcome: 'posting' },
        { ...outbound, type: 'task', outcome: 'accepted' },
        { ...outbound, type: 'poll', outcome: 'ok' },
      ],
    },
  });
  render();
  expect(check()).toContain('Send a new message');
  expect(check()).not.toMatch(/accepted|Successful/);
  const future = { ...outbound, at: new Date(now + 11).toISOString() };
  events.mockReturnValue({
    data: {
      events: [future, { ...inbound, at: new Date(now + 5).toISOString() }],
    },
  });
  render();
  expect(check()).toContain('accepted');
  vi.mocked(Date.now).mockReturnValue(now + 20);
  events.mockReturnValue({
    data: { events: [{ ...outbound, at: new Date(now + 11).toISOString() }] },
  });
  render();
  expect(check()).not.toContain('Successful');
});

it.each([
  ['generic-webhook', undefined],
  ['github', true],
] as const)('never prompts for inbound on send-only %s', async (type, only) => {
  render('connected', '/a', type, only);
  await submit();
  expect(check()).toContain('Loading');
  expect(check()).not.toContain('destination');
  events.mockReturnValue({ data: { events: [] } });
  render('connected', '/a', type, only);
  expect(check()).toContain('destination');
  expect(check()).not.toMatch(/message|Successful/i);
  vi.mocked(Date.now).mockReturnValue(now + 10);
  events.mockReturnValue({ data: { events: [inbound, outbound] } });
  render('connected', '/a', type, only);
  expect(check()).toContain('Ready to send');
  expect(check()).toContain('Successful send');
  expect(check()).not.toMatch(/message/i);
});

it('ignores rejected and dismissed saves even when another editor opens in the same workspace', async () => {
  render();
  open();
  write.mockRejectedValueOnce(new Error('failed'));
  await expect(save()).rejects.toThrow('failed');
  expect(check()).toBeUndefined();
  const pending = Promise.withResolvers<void>();
  write.mockReturnValueOnce(pending.promise);
  const old = save();
  act(() => editor.onOpenChange(false));
  open();
  await act(async () => {
    pending.resolve();
    await old;
  });
  expect(check()).toBeUndefined();
});

it('fences an outstanding read and drops cached evidence on disconnect', async () => {
  events.mockReturnValue({ loading: true });
  render();
  await submit();
  vi.mocked(Date.now).mockReturnValue(now + 10);
  expect(check()).toContain('Loading');
  expect(check()).not.toMatch(/unavailable|destination/);
  events.mockReturnValue({ loading: false, data: { events: [inbound] } });
  render();
  expect(check()).toContain('Loading');
  events.mockReturnValue({ data: { events: [inbound] } });
  render();
  expect(check()).toContain('Send a new message');
  events.mockReturnValue({ data: { events: [inbound, outbound] } });
  render();
  expect(check()).not.toContain('accepted');
  expect(check()).toContain('Successful send');
  host.querySelector<HTMLButtonElement>('[role="status"] button')!.focus();
  availability.mockReturnValueOnce('unavailable');
  render();
  expect(check()).toBeUndefined();
  expect(document.activeElement).toBe(
    host.querySelector('#configured-channels'),
  );
});

it('does not promote records first seen during a snapshot error on recovery', async () => {
  render();
  await submit();
  events.mockReturnValue({ data: { events: [] } });
  render();
  vi.mocked(Date.now).mockReturnValue(now + 1);
  events.mockReturnValue({ data: { events: [inbound] } });
  render('connected', '/a', 'github', false, new Error('snapshot failed'));
  expect(check()).toContain('unavailable');
  vi.mocked(Date.now).mockReturnValue(now + 10);
  events.mockReturnValue({
    data: { events: [inbound, { ...outbound, at: inbound.at }] },
  });
  render();
  expect(check()).not.toContain('accepted');
  expect(check()).toContain('Successful send');
});

it('removes guidance when a filter hides the target card', async () => {
  render('stopped');
  await submit();
  expect(check()).toContain('Start this channel');
  const connected = Array.from(
    host.querySelectorAll<HTMLButtonElement>('button[aria-pressed]'),
  ).find((b) => b.textContent === 'Connected 1');
  act(() => connected!.click());
  expect(check()).toBeUndefined();
});

it('forgets a check across workspaces with identically named instances', async () => {
  render();
  await submit();
  expect(check()).toContain('Saved');
  render('connected', '/b');
  expect(check()).toBeUndefined();
  render();
  expect(check()).toBeUndefined();
});
