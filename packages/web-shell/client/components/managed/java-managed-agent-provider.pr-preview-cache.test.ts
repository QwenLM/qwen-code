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
    headers: { 'Content-Type': 'application/json' },
  });
}

async function listCapabilities(capabilities: Record<string, unknown>) {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
    jsonResponse({
      data: [],
      defaultWorkspace: null,
      hasMore: false,
      capabilities: { workspaceBinding: true, ...capabilities },
    }),
  );
  const provider = createJavaManagedAgentProvider({
    baseUrl: 'https://product.example',
    productScope: 'tenant-a:actor-a',
    enableWorkspaceBinding: true,
    fetch: fetchImpl,
  });
  return provider.workspaceBinding!.list({ clientId: 'client' });
}

describe('createJavaManagedAgentProvider githubPrPreviewCache capability', () => {
  it('sets githubPrPreviewCache to true when githubPrCiPreview and githubPrPreviewCache both equal 1', async () => {
    const enabled = await listCapabilities({
      githubPrCiPreview: 1,
      githubPrPreviewCache: 1,
    });
    expect(enabled.githubPrCiPreview).toBe(true);
    expect(enabled.githubPrPreviewCache).toBe(true);
    expect(enabled.githubPrListCache).toBeUndefined();
  });

  it.each([
    { githubPrCiPreview: 1, githubPrPreviewCache: 2 },
    { githubPrCiPreview: 1, githubPrPreviewCache: true },
    { githubPrCiPreview: 1, githubPrPreviewCache: 0 },
    { githubPrCiPreview: 1 },
    { githubPrCiPreview: true, githubPrPreviewCache: 1 },
    { githubPrCiPreview: 2, githubPrPreviewCache: 1 },
    { githubPrPreviewCache: 1 },
  ])('omits githubPrPreviewCache for capabilities %j', async (capabilities) => {
    const listed = await listCapabilities(capabilities);
    expect('githubPrPreviewCache' in listed).toBe(false);
    expect(listed.githubPrPreviewCache).toBeUndefined();
  });

  it('allows githubPrPreviewCache and githubPrListCache to be enabled together', async () => {
    const listed = await listCapabilities({
      githubPrCiPreview: 1,
      githubPrPreviewCache: 1,
      githubPrListCache: 1,
    });
    expect(listed.githubPrPreviewCache).toBe(true);
    expect(listed.githubPrListCache).toBe(true);
  });
});
