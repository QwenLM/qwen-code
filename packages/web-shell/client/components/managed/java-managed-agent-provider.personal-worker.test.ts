/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('createJavaManagedAgentProvider workspaceBinding.personalWorker', () => {
  it('normalizes baseUrl query/hash and defaults credentials to include', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      const target = String(url);
      if (target.endsWith('/v1/personal-workers/nodes')) {
        return jsonResponse({ nodes: [] });
      }
      if (target.endsWith('/v1/personal-workers/list-directory')) {
        return jsonResponse({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: '/Users/alice/Work',
          directories: [],
          truncated: false,
        });
      }
      if (target.endsWith('/v1/personal-workers/probe-directory')) {
        return jsonResponse({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: '/Users/alice/Work',
        });
      }
      if (target.endsWith('/v1/personal-workers/workspaces')) {
        expect(JSON.parse(String(init?.body))).toEqual({
          nodeId: 'pwn_1',
          path: '/Users/alice/Work',
          displayName: 'Work',
          isolationClass: 'session',
          idempotencyKey: 'idem-1',
        });
        return jsonResponse({
          workspaceId: 'pw_1',
          nodeId: 'pwn_1',
          canonicalRoot: '/Users/alice/Work',
          virtualMountRoot: '/personal/pw_1',
          aliasPath: '/personal/pw_1',
          displayName: 'Work',
          isolationClass: 'session',
        });
      }
      return jsonResponse({}, 404);
    });

    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example/managed?token=not-stored#frag',
      enableWorkspaceBinding: true,
      productScope: 'scope-1',
      fetch: fetchImpl,
    });

    const personalWorker = provider.workspaceBinding!.personalWorker!;
    await personalWorker.listNodes({ clientId: 'client-1' });
    await personalWorker.listDirectory('pwn_1', '/Users/alice/Work', {
      clientId: 'client-1',
    });
    await personalWorker.probeDirectory('pwn_1', '/Users/alice/Work', {
      clientId: 'client-1',
    });
    const created = await personalWorker.createWorkspace(
      {
        nodeId: 'pwn_1',
        path: '/Users/alice/Work',
        displayName: 'Work',
        isolationClass: 'session',
      },
      { clientId: 'client-1', idempotencyKey: 'idem-1' },
    );
    expect(created.workspaceId).toBe('pw_1');
    expect(created.canonicalRoot).toBe('/Users/alice/Work');

    expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([
      'https://product.example/managed/v1/personal-workers/nodes',
      'https://product.example/managed/v1/personal-workers/list-directory',
      'https://product.example/managed/v1/personal-workers/probe-directory',
      'https://product.example/managed/v1/personal-workers/workspaces',
    ]);
    for (const [, init] of fetchImpl.mock.calls) {
      expect(init?.credentials).toBe('include');
    }
  });

  it('respects explicit credentials: omit on personalWorker calls', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      jsonResponse({ nodes: [] }),
    );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      enableWorkspaceBinding: true,
      productScope: 'scope-1',
      credentials: 'omit',
      fetch: fetchImpl,
    });

    await provider.workspaceBinding!.personalWorker!.listNodes({
      clientId: 'client-1',
    });
    expect(fetchImpl.mock.calls[0]?.[1]?.credentials).toBe('omit');
  });
});
