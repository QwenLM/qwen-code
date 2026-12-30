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
describe('managed model preference snapshots', () => {
  it('rejects malformed model preference snapshots', async () => {
    const valid = {
      models: [{ modelId: 'a', label: 'A', reasoningEfforts: ['high'] }],
      user: { modelId: 'a', reasoningEffort: 'high' },
    };
    const invalid = [
      { ...valid, user: { modelId: 'a', reasoningEffort: 'impossible' } },
      { ...valid, workspace: { modelId: '' } },
      {
        models: [
          { modelId: 'a', label: 'A', reasoningEfforts: ['high', 'high'] },
        ],
      },
      {
        models: [
          { modelId: 'a', label: 'A' },
          { modelId: 'a', label: 'Duplicate' },
        ],
      },
    ];
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(valid));
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    await expect(provider.modelPreferences!.query({}, {})).resolves.toEqual(
      valid,
    );
    for (const payload of invalid) {
      fetchImpl.mockResolvedValueOnce(jsonResponse(payload));
      await expect(provider.modelPreferences!.query({}, {})).rejects.toThrow(
        'Invalid Managed model preferences',
      );
    }
  });
});
