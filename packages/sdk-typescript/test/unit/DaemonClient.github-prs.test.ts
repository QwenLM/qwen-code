/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
const jsonResponse = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json', ...headers },
  });
describe('workspaceGitHubPullRequests query serialization', () => {
  it('omits the query string when called with no arguments', async () => {
    const fetch = vi.fn(async () =>
      jsonResponse({
        v: 1,
        workspaceCwd: '/repo',
        available: true,
        pullRequests: [],
        fetchedAt: 1_800_000_123_456,
        truncated: false,
        limit: 30,
      }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const result = await client
      .workspaceByCwd('/repo')
      .workspaceGitHubPullRequests();
    expect(result.fetchedAt).toBe(1_800_000_123_456);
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
  it('appends ?refresh=1 when only refresh is requested and omits it when false', async () => {
    const urls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      urls.push(String(input));
      return new Response(
        JSON.stringify({
          v: 1,
          workspaceCwd: '/work/repo',
          available: true,
          pullRequests: [],
        }),
        { headers: { 'content-type': 'application/json' } },
      );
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
      return new Response(
        JSON.stringify({
          v: 1,
          workspaceCwd: '/work/repo',
          available: true,
          pullRequests: [],
        }),
        { headers: { 'content-type': 'application/json' } },
      );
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
  it('revalidates PR list and file reads with If-None-Match and reuses the cached body on 304', async () => {
    const listV1 = {
      v: 1,
      workspaceCwd: '/work/repo',
      available: true,
      pullRequests: [],
      fetchedAt: 1_800_000_000_000,
      truncated: false,
      limit: 30,
    };
    const filesV1 = {
      v: 1,
      workspaceCwd: '/work/repo',
      available: true,
      files: [],
      hiddenCount: 0,
      additions: 0,
      deletions: 0,
      headSha: 'a'.repeat(40),
    };
    const seen: Array<{ url: string; inm: string | null }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const inm = new Headers(init?.headers).get('if-none-match');
      seen.push({ url, inm });
      if (url.includes('/github/prs/42/files')) {
        if (inm === 'W/"files-1"') {
          return new Response(null, {
            status: 304,
            headers: { etag: 'W/"files-1"' },
          });
        }
        return new Response(JSON.stringify(filesV1), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            etag: 'W/"files-1"',
          },
        });
      }
      if (inm === 'W/"list-1"') {
        return new Response(null, {
          status: 304,
          headers: { etag: 'W/"list-1"' },
        });
      }
      return new Response(JSON.stringify(listV1), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          etag: 'W/"list-1"',
        },
      });
    };
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: fetchImpl,
    });
    const ws = client.workspaceByCwd('/work/repo');
    const list1 = await ws.workspaceGitHubPullRequests();
    const list2 = await ws.workspaceGitHubPullRequests();
    const files1 = await ws.workspaceGitHubPullRequestFiles(42);
    const files2 = await ws.workspaceGitHubPullRequestFiles(42);
    expect(list2).toEqual(list1);
    expect(list2.fetchedAt).toBe(1_800_000_000_000);
    expect(files2).toEqual(files1);
    expect(seen.map((call) => call.inm)).toEqual([
      null,
      'W/"list-1"',
      null,
      'W/"files-1"',
    ]);
  });
  it('forces a fresh files read with refresh=1 instead of reusing the cached ETag', async () => {
    const seen: Array<{ url: string; inm: string | null }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const inm = new Headers(init?.headers).get('if-none-match');
      seen.push({ url, inm });
      const parsed = new URL(url);
      const headSha =
        parsed.searchParams.get('refresh') === '1'
          ? 'b'.repeat(40)
          : 'a'.repeat(40);
      if (inm === 'W/"files-1"') {
        return new Response(null, {
          status: 304,
          headers: { etag: 'W/"files-1"' },
        });
      }
      return new Response(
        JSON.stringify({
          v: 1,
          workspaceCwd: '/work/repo',
          available: true,
          files: [],
          hiddenCount: 0,
          additions: 0,
          deletions: 0,
          headSha,
        }),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            etag: 'W/"files-1"',
          },
        },
      );
    };
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: fetchImpl,
    });
    const ws = client.workspaceByCwd('/work/repo');
    const cached = await ws.workspaceGitHubPullRequestFiles(42);
    const revalidated = await ws.workspaceGitHubPullRequestFiles(42);
    const forced = await ws.workspaceGitHubPullRequestFiles(
      42,
      undefined,
      undefined,
      undefined,
      true,
    );
    expect(cached.headSha).toBe('a'.repeat(40));
    expect(revalidated.headSha).toBe('a'.repeat(40));
    expect(forced.headSha).toBe('b'.repeat(40));
    expect(seen[0]?.inm).toBeNull();
    expect(seen[1]?.inm).toBe('W/"files-1"');
    expect(seen[2]?.inm).toBeNull();
    expect(new URL(seen[2]!.url).searchParams.get('refresh')).toBe('1');
  });
  it('injects the last files prNodeId into legacy viewed writes', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    let step = 0;
    const fetchImpl: typeof fetch = async (_input, init) => {
      step += 1;
      if (step === 1 || step === 3) {
        return jsonResponse({
          v: 1,
          workspaceCwd: '/repo',
          available: true,
          files: [],
          hiddenCount: 0,
          additions: 0,
          deletions: 0,
          headSha: 'a'.repeat(40),
          ...(step === 1
            ? { prNodeId: 'PR_A' }
            : { viewedStateStatus: 'unavailable' }),
        });
      }
      bodies.push(JSON.parse(String(init?.body ?? '{}')));
      return jsonResponse({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 42,
        prNodeId: 'PR_A',
        path: 'src/a.ts',
        viewed: true,
        viewedState: 'VIEWED',
      });
    };
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: fetchImpl,
    });
    const ws = client.workspaceByCwd('/repo');
    const viewed = { path: 'src/a.ts', viewed: true };
    const submit = async () => {
      await ws.workspaceGitHubPullRequestFiles(42);
      await ws.workspaceGitHubSetPullRequestFileViewed(42, viewed);
    };
    await submit();
    expect(bodies[0]).toMatchObject({
      path: 'src/a.ts',
      viewed: true,
      expectedPrNodeId: 'PR_A',
    });
    await submit();
    expect(bodies[1]).not.toHaveProperty('expectedPrNodeId');
  });
  it('isolates legacy node IDs per workspace handle, directory and repo selection', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    let twelve = 0;
    let thirteen = 0;
    let eightyFour = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/files/viewed')) {
        const body = JSON.parse(String(init?.body ?? '{}'));
        bodies.push(body);
        return jsonResponse({
          v: 1,
          workspaceCwd: '/repo',
          prNumber: Number(
            url.pathname.match(/\/prs\/(\d+)\/files\/viewed$/)?.[1] ?? 12,
          ),
          prNodeId: String(body.expectedPrNodeId ?? 'PR_A'),
          path: 'a.ts',
          viewed: true,
          viewedState: 'VIEWED',
        });
      }
      const prNumber = Number(
        url.pathname.match(/\/prs\/(\d+)\/files$/)?.[1] ?? 0,
      );
      let available = true;
      let prNodeId = 'PR_A';
      if (prNumber === 12) {
        twelve += 1;
        prNodeId = twelve === 1 ? 'PR_A' : 'PR_B';
      } else if (prNumber === 13) {
        thirteen += 1;
        prNodeId = thirteen === 1 ? 'PR_A' : 'PR_B';
      } else if (prNumber === 84) {
        eightyFour += 1;
        if (eightyFour === 2) available = false;
        else prNodeId = eightyFour === 1 ? 'PR_A' : 'PR_B';
      } else if (prNumber === 88) {
        available = false;
        prNodeId = 'PR_C';
      } else if (
        prNumber === 81 &&
        url.searchParams.get('cwd') === '/repo/nested'
      ) {
        prNodeId = 'PR_B';
      } else if (
        (prNumber === 11 || prNumber === 85 || prNumber === 86) &&
        url.searchParams.get('repo') === 'github.com/org/b'
      ) {
        prNodeId = 'PR_B';
      }
      return jsonResponse({
        v: 1,
        workspaceCwd: '/repo',
        available,
        files: [],
        hiddenCount: 0,
        additions: 0,
        deletions: 0,
        headSha: 'a'.repeat(40),
        ...(available || prNumber === 88 ? { prNodeId } : {}),
        ...(available ? { viewedStateStatus: 'available' } : {}),
      });
    };
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: fetchImpl,
    });
    const write = (
      ws: ReturnType<typeof client.workspaceByCwd>,
      pr: number,
      extra: { expectedPrNodeId?: string; repo?: string } = {},
      options?: { repo?: string },
    ) =>
      ws.workspaceGitHubSetPullRequestFileViewed(
        pr,
        { path: 'a.ts', viewed: true, ...extra },
        options,
      );
    const ws1 = client.workspaceByCwd('/repo');
    const ws2 = client.workspaceByCwd('/repo');
    await ws1.workspaceGitHubPullRequestFiles(12);
    await ws2.workspaceGitHubPullRequestFiles(12);
    await write(ws1, 12);
    expect(bodies[0]).toMatchObject({ expectedPrNodeId: 'PR_A' });
    const ws3 = client.workspaceByCwd('/repo');
    await ws3.workspaceGitHubPullRequestFiles(13);
    await ws3.workspaceGitHubPullRequestFiles(13);
    const conflict = await write(ws3, 13).catch((err: unknown) => err);
    expect(conflict).toBeInstanceOf(Error);
    expect((conflict as Error).message).toContain(
      'Multiple pull request targets',
    );
    expect(bodies).toHaveLength(1);
    await write(ws3, 13, { expectedPrNodeId: 'PR_B' });
    expect(bodies[1]).toMatchObject({ expectedPrNodeId: 'PR_B' });
    const ws4 = client.workspaceByCwd('/repo');
    await ws4.workspaceGitHubPullRequestFiles(81);
    await ws4.workspaceGitHubPullRequestFiles(81, '/repo/nested');
    await write(ws4, 81);
    expect(bodies[2]).toMatchObject({ expectedPrNodeId: 'PR_A' });
    const ws5 = client.workspaceByCwd('/repo');
    await ws5.workspaceGitHubPullRequestFiles(11);
    await ws5.workspaceGitHubPullRequestFiles(
      11,
      undefined,
      undefined,
      'github.com/org/b',
    );
    await write(ws5, 11, {}, { repo: 'github.com/org/b' });
    expect(bodies[3]).toMatchObject({ expectedPrNodeId: 'PR_B' });
    const ws6 = client.workspaceByCwd('/repo');
    await ws6.workspaceGitHubPullRequestFiles(84);
    await ws6.workspaceGitHubPullRequestFiles(84);
    await write(ws6, 84);
    expect(bodies[4]).not.toHaveProperty('expectedPrNodeId');
    await ws6.workspaceGitHubPullRequestFiles(84);
    const unavailableConflict = await write(ws6, 84).catch(
      (err: unknown) => err,
    );
    expect(unavailableConflict).toBeInstanceOf(Error);
    expect(bodies).toHaveLength(5);
    await write(ws6, 84, { expectedPrNodeId: 'PR_B' });
    expect(bodies[5]).toMatchObject({ expectedPrNodeId: 'PR_B' });
    const ws7 = client.workspaceByCwd('/repo');
    await ws7.workspaceGitHubPullRequestFiles(85);
    await ws7.workspaceGitHubPullRequestFiles(
      85,
      undefined,
      undefined,
      'github.com/org/b',
    );
    await write(ws7, 85, { repo: '' }, { repo: 'github.com/org/b' });
    expect(bodies[6]).toMatchObject({
      repo: 'github.com/org/b',
      expectedPrNodeId: 'PR_B',
    });
    const ws8 = client.workspaceByCwd('/repo');
    await ws8.workspaceGitHubPullRequestFiles(88);
    await write(ws8, 88);
    expect(bodies[7]).toMatchObject({ expectedPrNodeId: 'PR_C' });
    const ws9 = client.workspaceByCwd('/repo');
    await ws9.workspaceGitHubPullRequestFiles(
      86,
      undefined,
      undefined,
      'github.com/org/b',
    );
    await write(ws9, 86, { repo: 'github.com/org/b' }, { repo: '' });
    expect(bodies[8]).toMatchObject({
      repo: 'github.com/org/b',
      expectedPrNodeId: 'PR_B',
    });
  });
  it('rejects conflicting repo options through the public viewed method without a request', async () => {
    const fetch = vi.fn();
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const error = await client
      .workspaceByCwd('/repo')
      .workspaceGitHubSetPullRequestFileViewed(
        42,
        { path: 'src/a.ts', viewed: true, repo: 'org/a' },
        { repo: 'org/b' },
      )
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      '`repo` in request conflicts with options.repo.',
    );
    expect(fetch).not.toHaveBeenCalled();
  });
});
