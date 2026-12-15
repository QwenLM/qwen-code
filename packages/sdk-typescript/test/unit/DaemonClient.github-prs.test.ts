/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';

describe('workspaceGitHubPullRequests query serialization', () => {
  it('omits the query string when called with no arguments', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            v: 1,
            workspaceCwd: '/repo',
            available: true,
            pullRequests: [],
            truncated: false,
            limit: 30,
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const result = await client
      .workspaceByCwd('/repo')
      .workspaceGitHubPullRequests();

    expect(result.truncated).toBe(false);
    expect(result.limit).toBe(30);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://daemon/workspaces/%2Frepo/github/prs');
    expect(init?.method ?? 'GET').toBe('GET');
  });

  it('serializes state, author, search, limit, and refresh query parameters', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            v: 1,
            workspaceCwd: '/repo',
            available: true,
            pullRequests: [],
            truncated: true,
            limit: 60,
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const result = await client
      .workspaceByCwd('/repo')
      .workspaceGitHubPullRequests({
        state: 'merged',
        author: '@me',
        search: 'fix auth',
        limit: 60,
        refresh: true,
      });

    expect(result.truncated).toBe(true);
    expect(result.limit).toBe(60);
    const [url] = fetch.mock.calls[0] as unknown as [string];
    const parsed = new URL(url);
    expect(parsed.pathname).toBe('/workspaces/%2Frepo/github/prs');
    expect(parsed.searchParams.get('state')).toBe('merged');
    expect(parsed.searchParams.get('author')).toBe('@me');
    expect(parsed.searchParams.get('search')).toBe('fix auth');
    expect(parsed.searchParams.get('limit')).toBe('60');
    expect(parsed.searchParams.get('refresh')).toBe('1');
  });
});
