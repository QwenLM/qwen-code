/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function bindingWith(fetch: typeof globalThis.fetch) {
  return createJavaManagedAgentProvider({
    baseUrl: 'https://product.example',
    productScope: 'tenant-a:actor-a',
    enableWorkspaceBinding: true,
    fetch,
  }).workspaceBinding!;
}

describe('workspace actions', () => {
  it('keeps removed workspace discovery separate from explicit restoration', async () => {
    const item = { workspaceId: 'ws-a', displayName: 'Before' };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          data: [],
          capabilities: { workspaceBinding: true, workspaceRestore: true },
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ data: [item] }))
      .mockResolvedValueOnce(
        jsonResponse({ ...item, state: 'active', canCreateSession: true }),
      );
    const binding = bindingWith(fetch);
    const options = {
      clientId: 'client',
      signal: new AbortController().signal,
    };
    expect((await binding.list(options)).canRestoreWorkspace).toBe(true);
    const localPath = '/project/a';
    expect(
      await binding.listRemovedWorkspaces!({ localPath }, options),
    ).toEqual({ data: [item] });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(
      await binding.restoreWorkspace!(
        { workspaceId: item.workspaceId, localPath },
        options,
      ),
    ).toMatchObject(item);
    expect(
      fetch.mock.calls
        .slice(1)
        .map(([url, init]) => [
          String(url).split('/workspaces/')[1],
          JSON.parse(String(init?.body)),
          init?.signal,
        ]),
    ).toEqual([
      ['removed/query', { localPath }, options.signal],
      ['restore', { workspaceId: 'ws-a', localPath }, options.signal],
    ]);
  });

  it('targets the explicit workspace and requires mutation confirmation', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ ok: false }));
    const binding = bindingWith(fetch);
    await binding.renameWorkspace!('ws-a', 'M2');
    await expect(binding.removeWorkspace!('ws-a')).rejects.toThrow(
      'not confirmed',
    );
    expect(
      fetch.mock.calls.map(([url, init]) => [
        new URL(String(url)).pathname.split('/').slice(-2).join('/'),
        init?.method,
        JSON.parse(String(init?.body)),
      ]),
    ).toEqual([
      ['workspaces/rename', 'POST', { workspaceId: 'ws-a', displayName: 'M2' }],
      ['workspaces/remove', 'POST', { workspaceId: 'ws-a' }],
    ]);
  });
});
