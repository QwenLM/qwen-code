/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { JavaManagedAgentClient } from './java-managed-agent-client';
import { activityStatistics } from './managed-activity.test-fixtures';
import { diagnosticStats } from './managed-diagnostics.test-fixtures';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('JavaManagedAgentClient usage rollup options', () => {
  it('passes includeChildren only when true for session-stats and session-activity-stats', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(diagnosticStats))
      .mockResolvedValueOnce(jsonResponse(diagnosticStats))
      .mockResolvedValueOnce(jsonResponse(activityStatistics))
      .mockResolvedValueOnce(jsonResponse(activityStatistics));

    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    const signal = new AbortController().signal;

    await client.getDiagnosticStatistics('s1', signal);
    await client.getDiagnosticStatistics('s1', signal, {
      includeChildren: true,
    });
    await client.getActivityStatistics('s1', signal, {
      includeChildren: false,
    });
    await client.getActivityStatistics('s1', signal, { includeChildren: true });

    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      'https://product.example/api/agent/web-shell/v1/session-stats/query',
      'https://product.example/api/agent/web-shell/v1/session-stats/query',
      'https://product.example/api/agent/web-shell/v1/session-activity-stats/query',
      'https://product.example/api/agent/web-shell/v1/session-activity-stats/query',
    ]);
    expect(
      fetchImpl.mock.calls.map(([, init]) => JSON.parse(String(init?.body))),
    ).toEqual([
      { sessionId: 's1' },
      { sessionId: 's1', includeChildren: true },
      { sessionId: 's1' },
      { sessionId: 's1', includeChildren: true },
    ]);
    expect(
      fetchImpl.mock.calls.every(([, init]) => init?.signal === signal),
    ).toBe(true);
  });

  it('passes includeHistory only when true on session-stats/query', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(diagnosticStats))
      .mockResolvedValueOnce(jsonResponse(diagnosticStats))
      .mockResolvedValueOnce(jsonResponse(diagnosticStats));

    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    const signal = new AbortController().signal;

    await client.getDiagnosticStatistics('s1', signal, {
      includeHistory: false,
    });
    await client.getDiagnosticStatistics('s1', signal, {
      includeHistory: true,
    });
    await client.getDiagnosticStatistics('s1', signal, {
      includeChildren: true,
      includeHistory: true,
    });

    expect(
      fetchImpl.mock.calls.map(([, init]) => JSON.parse(String(init?.body))),
    ).toEqual([
      { sessionId: 's1' },
      { sessionId: 's1', includeHistory: true },
      { sessionId: 's1', includeChildren: true, includeHistory: true },
    ]);
  });
});
