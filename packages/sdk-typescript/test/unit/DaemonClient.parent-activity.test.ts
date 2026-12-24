/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { DaemonCapabilityMissingError } from '../../src/daemon/types.js';

interface CapturedRequest {
  url: string;
  body: string | null;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function recordingFetch(features: string[] = []): {
  fetch: typeof globalThis.fetch;
  calls: CapturedRequest[];
} {
  const calls: CapturedRequest[] = [];
  const fetchImpl = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      calls.push({
        url,
        body: typeof init?.body === 'string' ? init.body : null,
      });
      return url.endsWith('/capabilities')
        ? jsonResponse(200, { features })
        : jsonResponse(200, { sessions: [], workspaces: [] });
    },
  ) as unknown as typeof globalThis.fetch;
  return { fetch: fetchImpl, calls };
}

describe('DaemonClient parent activity ordering', () => {
  it('opts into parent activity ordering on workspace lists and batches', async () => {
    const { fetch, calls } = recordingFetch(['session_parent_activity_sort']);
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const options = { groupByParent: true };
    await client.listWorkspaceSessionsPage('/a', options);
    await client.listWorkspaceSessions('/a', options);
    await client.workspaceByCwd('/a').listWorkspaceSessionsPage(options);
    await client.listSessionsCatalog({ workspaces: 'all', options });
    expect(
      calls.filter(({ url }) => url.includes('groupByParent=true')),
    ).toHaveLength(3);
    expect(JSON.parse(String(calls.at(-1)?.body)).options).toEqual(options);
  });

  it('rejects groupByParent on all routes before sending a list request when unsupported', async () => {
    const { fetch, calls } = recordingFetch();
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const options = { groupByParent: true };
    await expect(
      client.listWorkspaceSessionsPage('/a', options),
    ).rejects.toBeInstanceOf(DaemonCapabilityMissingError);
    await expect(
      client.listWorkspaceSessions('/a', options),
    ).rejects.toBeInstanceOf(DaemonCapabilityMissingError);
    await expect(
      client.workspaceByCwd('/a').listWorkspaceSessionsPage(options),
    ).rejects.toBeInstanceOf(DaemonCapabilityMissingError);
    await expect(
      client.listSessionsCatalog({ workspaces: 'all', options }),
    ).rejects.toBeInstanceOf(DaemonCapabilityMissingError);
    expect(calls.map(({ url }) => url)).toEqual(['http://daemon/capabilities']);
  });
});
