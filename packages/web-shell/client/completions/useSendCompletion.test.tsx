/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import type { ManagedAgentProvider } from '../components/managed/managed-agent-provider';
import {
  listSendTargets,
  managedChoices,
  useSendCompletion,
} from './useSendCompletion';

vi.mock('../session-catalog/session-catalog-hooks', () => ({
  useSessionCatalogQuery: () => ({}),
}));
const row = {
  workspaceId: 'docs',
  displayName: 'Docs',
  state: 'ACTIVE',
  canCreateSession: true,
};
const personal = { ...row, workspaceId: 'pw_0123456789abcdef' };
const page = { supported: true, data: [row, personal] };
const node = {
  nodeId: 'node-42',
  displayName: 'Paris',
  status: 'ACTIVE',
  online: true,
  onlineState: 'ONLINE',
};
const catalog = {
  supported: true,
  error: null,
  nodes: [node],
  workspaces: [{ workspaceId: personal.workspaceId, nodeId: node.nodeId }],
} as unknown as Parameters<typeof managedChoices>[1];

it('keeps ordinary targets without workers, requires explicit permission, active state and a safe ID', () => {
  expect(
    managedChoices(
      [
        row,
        personal,
        { ...row, canCreateSession: false },
        { ...row, capabilities: { blocked: true } },
        { ...row, state: 'inactive' },
        { ...row, workspaceId: 'a b' },
      ],
      { ...catalog, nodes: [], supported: false },
      'Managed',
    ).map((x) => x.value),
  ).toEqual(['managed:docs']);
});
it.each([
  { onlineState: 'OFFLINE' },
  { onlineState: 'UNKNOWN' },
  { status: 'REVOKED' },
  { draining: true },
  { status: 'UNKNOWN' },
])('excludes unavailable worker %o', (override) => {
  expect(
    managedChoices(
      [personal],
      { ...catalog, nodes: [{ ...catalog.nodes[0], ...override }] },
      'Managed',
    ),
  ).toEqual([]);
});
it('deduplicates defaults and later pages, rejects looping cursors', async () => {
  const list = vi
    .fn()
    .mockResolvedValueOnce({ ...page, defaultWorkspace: row, nextCursor: 'b' })
    .mockResolvedValue({
      ...page,
      data: [{ ...row, canCreateSession: false }],
    });
  const binding = { list } as unknown as NonNullable<
    ManagedAgentProvider['workspaceBinding']
  >;
  const rows = await listSendTargets(
    binding,
    'caller',
    new AbortController().signal,
  );
  expect(rows).toEqual([{ ...row, canCreateSession: false }, personal]);
  list.mockResolvedValue({ ...page, nextCursor: 'loop' });
  await expect(
    listSendTargets(binding, 'caller', new AbortController().signal),
  ).rejects.toThrow('pagination');
});

it('ignores obsolete reads and selections across caller and same-key provider changes', async () => {
  const client = {} as DaemonClient;
  const list = vi.fn().mockResolvedValue(page);
  const provider = {
    storageKey: 'same',
    workspaceBinding: { list },
  } as unknown as ManagedAgentProvider;
  const root = createRoot(document.createElement('div'));
  let api!: ReturnType<typeof useSendCompletion>;
  function Probe({
    caller,
    source,
  }: {
    caller: string;
    source: ManagedAgentProvider;
  }) {
    api = useSendCompletion(
      client,
      [],
      '/repo',
      caller,
      'c',
      undefined,
      false,
      source,
      catalog,
      (k) => k,
      (k) => 'R:' + k,
    );
    return null;
  }
  const render = async (caller: string, source = provider) =>
    act(async () => {
      root.render(<Probe caller={caller} source={source} />);
    });
  const prefix = '/send --workspace ';
  const type = async (text: string) =>
    act(async () => api.trackSendCompletionTarget(text));
  const settle = async () => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };
  try {
    await render('a');
    await type('/send --daemon link --workspace ');
    expect(list).not.toHaveBeenCalled();
    let resolve!: (value: typeof page) => void;
    list.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    await type(prefix);
    expect(api.sendArgumentCompleter?.(prefix)?.items).toMatchObject([
      { id: 'managed-status', disabled: true },
    ]);
    expect(api.sendArgumentCompleter?.(prefix + 'zzz')).toBeNull();
    await render('b');
    expect(list.mock.calls[0][0].signal.aborted).toBe(true);
    await act(async () => resolve(page));
    expect(api.sendArgumentCompleter?.(prefix)).toBeNull();
    await type(prefix);
    await settle();
    const item = api.sendArgumentCompleter?.(prefix + 'paris')?.items[0];
    expect(item?.apply).toBe(prefix + 'managed:' + personal.workspaceId + ' ');
    expect(item?.label).toContain('node-42');
    expect(item?.beforeApply?.()).toBe(true);
    await type(item!.apply);
    await type(prefix);
    await settle();
    const second = api.sendArgumentCompleter?.(prefix + 'managed:docs')
      ?.items[0];
    expect(second?.beforeApply?.()).toBe(true);
    await type(second!.apply);
    await type(item!.apply);
    list.mockResolvedValueOnce({ ...page, data: [row] });
    expect(
      await api.checkManagedTarget('managed:' + personal.workspaceId),
    ).toBe(false);
    const check = api.checkManagedTarget;
    await render('b', { ...provider });
    expect(item?.beforeApply?.()).toBe(false);
    expect(await check('managed:' + personal.workspaceId)).toBe(false);
    expect(
      await api.checkManagedTarget('managed:' + personal.workspaceId),
    ).toBe(false);
    await type('');
    expect(
      await api.checkManagedTarget('managed:' + personal.workspaceId),
    ).toBe(true);
    // WebKit can insert a non-breaking space at the end of a contenteditable.
    const webkitPrefix = '/send --workspace\u00a0';
    await type(webkitPrefix);
    expect(api.sendArgumentCompleter?.(webkitPrefix)?.items).toHaveLength(2);
    list.mockResolvedValue({
      ...page,
      data: page.data.map((row) => ({ ...row, canCreateSession: false })),
    });
    await type('/send --workspace managed:docs hello');
    await type(prefix);
    await settle();
    expect(
      api
        .sendArgumentCompleter?.(prefix)
        ?.items.find((entry) => entry.id === 'managed-status')?.label,
    ).toBe('R:managedUnavailable');
  } finally {
    act(() => root.unmount());
  }
});
