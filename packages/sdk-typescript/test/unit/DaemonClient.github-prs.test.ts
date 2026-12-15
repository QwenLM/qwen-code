/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  DaemonClient,
  type DaemonGitHubPullRequestList,
} from '../../src/daemon/index.js';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('DaemonClient.workspaceGitHubPullRequests', () => {
  it('requests /github/prs by default and returns fetchedAt', async () => {
    const calls: Array<{ url: string; method: string; signal?: AbortSignal }> =
      [];
    const payload: DaemonGitHubPullRequestList = {
      v: 1,
      workspaceCwd: '/work/repo',
      available: true,
      pullRequests: [],
      fetchedAt: 1_800_000_123_456,
    };
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        signal: init?.signal ?? undefined,
      });
      return jsonResponse(200, payload);
    };

    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: fetchImpl,
    });
    const res = await client
      .workspaceByCwd('/work/repo')
      .workspaceGitHubPullRequests();

    expect(res).toEqual(payload);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: 'GET',
      url: 'http://daemon/workspaces/%2Fwork%2Frepo/github/prs',
    });
  });

  it('appends ?refresh=1 when refresh is true and omits it when refresh is false', async () => {
    const urls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      urls.push(String(input));
      return jsonResponse(200, {
        v: 1,
        workspaceCwd: '/work/repo',
        available: true,
        pullRequests: [],
        fetchedAt: 1_800_000_200_000,
      });
    };

    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: fetchImpl,
    });
    const ws = client.workspaceByCwd('/work/repo');

    await ws.workspaceGitHubPullRequests({ refresh: true });
    await ws.workspaceGitHubPullRequests({ refresh: false });

    expect(urls).toEqual([
      'http://daemon/workspaces/%2Fwork%2Frepo/github/prs?refresh=1',
      'http://daemon/workspaces/%2Fwork%2Frepo/github/prs',
    ]);
  });

  it('forwards an AbortSignal to the underlying fetch call', async () => {
    let observedSignal: AbortSignal | undefined;
    const controller = new AbortController();
    const fetchImpl: typeof fetch = async (_input, init) => {
      observedSignal = init?.signal ?? undefined;
      return jsonResponse(200, {
        v: 1,
        workspaceCwd: '/work/repo',
        available: true,
        pullRequests: [],
      });
    };

    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: fetchImpl,
    });
    await client.workspaceByCwd('/work/repo').workspaceGitHubPullRequests({
      refresh: true,
      signal: controller.signal,
    });

    expect(observedSignal).toBeDefined();
    expect(observedSignal?.aborted).toBe(false);
    controller.abort();
    expect(observedSignal?.aborted).toBe(true);
  });
});
