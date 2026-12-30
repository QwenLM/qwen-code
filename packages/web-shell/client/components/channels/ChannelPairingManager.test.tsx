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

const { useChannels, workspace } = vi.hoisted(() => ({
  useChannels: vi.fn(),
  workspace: {
    token: 'test',
    capabilities: {
      features: ['channel_management'],
      workspaces: ['/a', '/b'].map((cwd) => ({ id: cwd, cwd, trusted: true })),
    },
  },
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useChannels,
  useChannelEvents: () => ({ data: { events: [] } }),
  useConnection: () => ({}),
  useStatusReport: () => ({}),
  useWorkspace: () => workspace,
}));

const request = {
  senderId: 'user-42',
  senderName: 'Ada',
  code: 'GROUP123',
  createdAt: Date.now(),
  subject: { type: 'group', id: 'team-1', name: 'Release Team' },
};

function host() {
  const pairing = {
    list: vi.fn().mockResolvedValue({ requests: [request] }),
    approvals: vi.fn().mockResolvedValue({ senderIds: ['paired'] }),
    approve: vi.fn().mockResolvedValue({ approved: request, requests: [] }),
    revoke: vi.fn().mockResolvedValue({ senderIds: [] }),
  };
  const policy = (key: string, value: string) => ({
    key,
    kind: 'enum',
    options: [{ value }],
  });
  const catalog = [
    { type: 'dingtalk', fields: [policy('groupPolicy', 'pairing')] },
    { type: 'github', fields: [] },
    { type: 'email', fields: [policy('privatePolicy', 'allowlist')] },
    { type: 'weixin', fields: [policy('groupPolicy', 'disabled')] },
    { type: 'generic-webhook', fields: [], outboundOnly: true },
  ].map((item) => ({ ...item, displayName: item.type, manageable: true }));
  const channels = [
    {
      name: 'bot',
      config: {
        type: 'dingtalk',
        groupPolicy: 'pairing',
        allowedUsers: ['static-user'],
      },
    },
    { name: 'direct', config: { type: 'dingtalk', privatePolicy: 'pairing' } },
    { name: 'off', config: { type: 'dingtalk', privatePolicy: 'allowlist' } },
    { name: 'repo', config: { type: 'github', privatePolicy: 'pairing' } },
    {
      name: 'mail',
      config: {
        type: 'email',
        groupPolicy: 'pairing',
        privatePolicy: 'pairing',
      },
    },
    { name: 'wechat', config: { type: 'weixin', groupPolicy: 'pairing' } },
    {
      name: 'hook',
      config: { type: 'generic-webhook', groupPolicy: 'pairing' },
    },
  ].map((item) => ({
    ...item,
    runtime: { state: 'stopped' },
    startsWithServe: false,
  }));
  return { pairing, catalog, channels, snapshot: { revision: '1' } };
}

let root: Root;
beforeEach(() => {
  root = createRoot(document.body.appendChild(document.createElement('div')));
  workspace.token = 'test';
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
});

async function render(cwd: string) {
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <ChannelsManagerPage workspaceCwd={cwd} />
      </I18nProvider>,
    );
  });
}

async function openBot() {
  await act(async () => {
    document
      .querySelector<HTMLButtonElement>(
        '[aria-label="Manage pairing for bot"]',
      )!
      .click();
  });
}

it('offers direct access only for manageable, applicable policies without fetching any lists', async () => {
  const state = host();
  useChannels.mockReturnValue(state);
  await render('/a');
  const labels = () =>
    Array.from(
      document.querySelectorAll('[aria-label^="Manage pairing"]'),
      (el) => el.getAttribute('aria-label'),
    );
  expect(labels()).toEqual([
    'Manage pairing for bot',
    'Manage pairing for direct',
  ]);
  workspace.token = '';
  await render('/a');
  expect(labels()).toEqual([]);
  expect(state.pairing.list).not.toHaveBeenCalled();
  expect(state.pairing.approvals).not.toHaveBeenCalled();
});

it('identifies the group and requester, approves by code and keeps static users separate', async () => {
  const state = host();
  useChannels.mockReturnValue(state);
  await render('/a');
  await openBot();
  const dialog = document.querySelector('[role="dialog"]')!;
  for (const text of [
    'Manage pairing for bot',
    '/a',
    'Release Team',
    'team-1',
    'Ada',
    'static-user',
  ]) {
    expect(dialog.textContent).toContain(text);
  }
  expect(state.pairing.list.mock.calls).toEqual([['bot']]);
  expect(state.pairing.approvals.mock.calls).toEqual([['bot']]);
  expect(dialog.querySelector('[aria-label="Revoke static-user"]')).toBeNull();
  await act(async () =>
    dialog
      .querySelector<HTMLButtonElement>('[aria-label*="GROUP123"]')!
      .click(),
  );
  expect(state.pairing.approve).toHaveBeenCalledWith('bot', 'GROUP123');
  await act(async () =>
    dialog
      .querySelector<HTMLButtonElement>('[aria-label="Revoke paired"]')!
      .click(),
  );
  expect(state.pairing.revoke).not.toHaveBeenCalled();
  const confirm = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
  ).find((button) => button.textContent === 'Revoke approval');
  await act(async () => confirm!.click());
  expect(state.pairing.revoke).toHaveBeenCalledWith('bot', {
    senderId: 'paired',
  });
  expect(dialog.textContent).toContain('static-user');
});

it('unmounts a same-name dialog on workspace switch and discards late results', async () => {
  const a = host();
  const b = host();
  let finish!: (value: unknown) => void;
  a.pairing.list.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  b.pairing.list.mockResolvedValue({ requests: [] });
  b.pairing.approvals.mockResolvedValue({ senderIds: ['only-b'] });
  useChannels.mockImplementation(({ workspaceCwd }) =>
    workspaceCwd === '/a' ? a : b,
  );
  await render('/a');
  await openBot();
  await render('/b');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(b.pairing.list).not.toHaveBeenCalled();
  await openBot();
  await act(async () => finish({ requests: [request] }));
  const text = document.querySelector('[role="dialog"]')!.textContent;
  expect(text).toContain('/b');
  expect(text).toContain('only-b');
  expect(text).not.toContain('Release Team');
  expect(text).not.toContain('paired');
});
