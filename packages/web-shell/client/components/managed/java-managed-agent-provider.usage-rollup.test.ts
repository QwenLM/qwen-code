/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import { activityStatistics } from './managed-activity.test-fixtures';
import { diagnosticStats } from './managed-diagnostics.test-fixtures';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('JavaManagedAgentProvider usage rollup forwarding', () => {
  it('forwards includeChildren to session-stats and session-activity-stats and guards identity', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(diagnosticStats))
      .mockResolvedValueOnce(jsonResponse(activityStatistics))
      .mockResolvedValueOnce(
        jsonResponse({ ...activityStatistics, sessionId: 'foreign' }),
      );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor',
      fetch: fetchImpl,
    });
    const signal = new AbortController().signal;

    await expect(
      provider.diagnostics!.getStatistics('s1', {
        clientId: 'c1',
        signal,
        includeChildren: true,
      }),
    ).resolves.toEqual(diagnosticStats);
    await expect(
      provider.diagnostics!.getActivityStatistics!('s1', {
        clientId: 'c1',
        signal,
        includeChildren: true,
      }),
    ).resolves.toEqual(activityStatistics);
    await expect(
      provider.diagnostics!.getActivityStatistics!('s1', {
        clientId: 'c1',
        signal,
        includeChildren: true,
      }),
    ).rejects.toThrow('identity mismatch');

    expect(
      fetchImpl.mock.calls.map(([, init]) => JSON.parse(String(init?.body))),
    ).toEqual([
      { sessionId: 's1', includeChildren: true },
      { sessionId: 's1', includeChildren: true },
      { sessionId: 's1', includeChildren: true },
    ]);
    expect(
      fetchImpl.mock.calls.every(([, init]) => init?.signal === signal),
    ).toBe(true);
  });
});
