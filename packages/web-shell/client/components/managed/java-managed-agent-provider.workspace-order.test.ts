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

describe('createJavaManagedAgentProvider workspace order', () => {
  it('exposes capabilities.workspaceOrder and calls query/set WebShell routes', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          data: [
            {
              workspaceId: 'ws-a',
              displayName: 'Alpha',
              state: 'active',
              canCreateSession: true,
              sessionCount: 0,
            },
          ],
          hasMore: false,
          capabilities: {
            workspaceBinding: true,
            workspaceContext: false,
            workspaceCreation: false,
            approvalModeSelection: true,
            workspaceDirectorySelection: false,
            localDirectoryImport: false,
            workspaceArtifactLibrary: false,
            workspaceOrder: true,
          },
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ workspaceIds: ['ws-b', 'ws-a'] }))
      .mockResolvedValueOnce(jsonResponse({ workspaceIds: ['ws-a', 'ws-b'] }));

    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant-a:actor-a',
      enableWorkspaceBinding: true,
      fetch: fetchImpl,
    });
    const signal = new AbortController().signal;
    const options = { clientId: 'client-1', signal };

    const page = await provider.workspaceBinding!.list(options);
    expect(page.workspaceOrder).toBe(true);

    const loaded = await provider.workspaceBinding!.getOrder!(options);
    expect(loaded).toEqual(['ws-b', 'ws-a']);

    const saved = await provider.workspaceBinding!.setOrder!(
      ['ws-a', 'ws-b'],
      options,
    );
    expect(saved).toEqual(['ws-a', 'ws-b']);

    expect(fetchImpl.mock.calls[1]?.[0]).toBe(
      'https://product.example/api/agent/web-shell/v1/workspaces/order/query',
    );
    expect(fetchImpl.mock.calls[1]?.[1]?.method).toBe('POST');
    expect(fetchImpl.mock.calls[1]?.[1]?.body).toBe('{}');

    expect(fetchImpl.mock.calls[2]?.[0]).toBe(
      'https://product.example/api/agent/web-shell/v1/workspaces/order/set',
    );
    expect(fetchImpl.mock.calls[2]?.[1]?.method).toBe('POST');
    expect(fetchImpl.mock.calls[2]?.[1]?.body).toBe(
      JSON.stringify({ workspaceIds: ['ws-a', 'ws-b'] }),
    );
  });

  it('defaults workspaceOrder capability to false when omitted by older servers', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        data: [],
        hasMore: false,
        capabilities: {
          workspaceBinding: true,
          workspaceContext: false,
          workspaceCreation: false,
          approvalModeSelection: true,
        },
      }),
    );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant-a:actor-a',
      enableWorkspaceBinding: true,
      fetch: fetchImpl,
    });
    const page = await provider.workspaceBinding!.list({
      clientId: 'client-1',
      signal: new AbortController().signal,
    });
    expect(page.workspaceOrder).toBe(false);
  });
});
