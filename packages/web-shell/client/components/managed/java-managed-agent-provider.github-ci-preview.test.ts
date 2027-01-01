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

describe('createJavaManagedAgentProvider githubPrCiPreview capability', () => {
  it('maps the githubPrCiPreview page capability to true only for wire value 1', async () => {
    for (const githubPrCiPreview of [1, 0, true]) {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
        jsonResponse({
          data: [],
          defaultWorkspace: null,
          hasMore: false,
          capabilities: {
            workspaceBinding: true,
            workspaceContext: false,
            githubPrCiPreview,
          },
        }),
      );
      const provider = createJavaManagedAgentProvider({
        baseUrl: 'https://product.example',
        productScope: 'tenant-a:actor-a',
        enableWorkspaceBinding: true,
        fetch: fetchImpl,
      });
      const listed = await provider.workspaceBinding!.list({
        clientId: 'client',
      });
      if (githubPrCiPreview === 1) {
        expect(listed.githubPrCiPreview).toBe(true);
      } else {
        expect('githubPrCiPreview' in listed).toBe(false);
      }
    }
  });

  it('omits githubPrCiPreview when the page omits it', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        data: [],
        defaultWorkspace: null,
        hasMore: false,
        capabilities: { workspaceBinding: true, workspaceContext: false },
      }),
    );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant-a:actor-a',
      enableWorkspaceBinding: true,
      fetch: fetchImpl,
    });
    const listed = await provider.workspaceBinding!.list({
      clientId: 'client',
    });
    expect('githubPrCiPreview' in listed).toBe(false);
    expect(listed.githubPrCiPreview).toBeUndefined();
  });
});
