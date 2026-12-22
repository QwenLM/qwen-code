/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GITLAB_DEFAULT_ACTION_PROMPT_TEMPLATES,
  GITLAB_DEFAULT_BASE_URL,
  extractGitlabNoteIdFromUrl,
  isDefinitiveGitlabHttpStatus,
  isValidGitlabProjectPath,
  normalizeGitlabBaseUrl,
  normalizeGitlabProjectPath,
  parseGitlabThreadId,
  renderGitlabTodoMetadata,
  resolveGitlabTodoTemplate,
} from './gitlab-protocol.js';
import type { GitlabSettings } from './managed-gitlab-adapter.js';
import {
  createManagedGitlabClient,
  createManagedGitlabDeps,
  resolveTodoRetryWaitMs,
} from './managed-gitlab-deps.js';

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
}

type FakeReply =
  | {
      status: number;
      body: unknown;
      headers?: Record<string, string>;
      rawBody?: undefined;
      contentType?: string;
      delayMs?: number;
    }
  | {
      status: number;
      rawBody: string;
      headers?: Record<string, string>;
      body?: undefined;
      contentType?: string;
      delayMs?: number;
    };

describe('gitlab-protocol pure helpers', () => {
  it('parses thread IDs and rejects malformed or zero IIDs', () => {
    expect(parseGitlabThreadId('issue:42')).toEqual({
      targetType: 'issue',
      iid: 42,
    });
    expect(parseGitlabThreadId('mr:7')).toEqual({
      targetType: 'mr',
      iid: 7,
    });
    expect(parseGitlabThreadId('issue:0')).toBeNull();
    expect(parseGitlabThreadId('pr:12')).toBeNull();
    expect(parseGitlabThreadId('issue:42:extra')).toBeNull();
  });

  it('resolves templates with directly_addressed fallback and ignores prototype keys', () => {
    const templates = { mentioned: 'M:%project%', assigned: 'A:%iid%' };
    expect(resolveGitlabTodoTemplate(templates, 'mentioned')).toBe(
      'M:%project%',
    );
    expect(resolveGitlabTodoTemplate(templates, 'directly_addressed')).toBe(
      'M:%project%',
    );
    expect(resolveGitlabTodoTemplate(templates, 'assigned')).toBe('A:%iid%');
    expect(resolveGitlabTodoTemplate(templates, 'toString')).toBeUndefined();
    expect(resolveGitlabTodoTemplate(templates, 'constructor')).toBeUndefined();
  });

  it('renders template metadata with %% escaping and preserves unknown variables', () => {
    expect(
      renderGitlabTodoMetadata('100%% %project% #%iid% %unknown% %toString%', {
        project: 'owner/repo',
        iid: '42',
      }),
    ).toBe('100% owner/repo #42 %unknown% %toString%');
  });

  it('extracts note IDs from GitLab URLs', () => {
    expect(
      extractGitlabNoteIdFromUrl(
        'https://gitlab.com/owner/repo/-/issues/42#note_1001',
      ),
    ).toBe(1001);
    expect(
      extractGitlabNoteIdFromUrl('https://gitlab.com/owner/repo/-/issues/42'),
    ).toBeNull();
    expect(
      extractGitlabNoteIdFromUrl(
        'https://gitlab.com/owner/repo/-/issues/42#note_0',
      ),
    ).toBeNull();
  });

  it('normalizes valid baseUrl values and rejects unsafe schemes, credentials, queries, or control chars', () => {
    expect(normalizeGitlabBaseUrl(undefined)).toBe(GITLAB_DEFAULT_BASE_URL);
    expect(normalizeGitlabBaseUrl(null)).toBe(GITLAB_DEFAULT_BASE_URL);
    expect(normalizeGitlabBaseUrl('  ')).toBe(GITLAB_DEFAULT_BASE_URL);
    expect(normalizeGitlabBaseUrl('https://gitlab.example.com///')).toBe(
      'https://gitlab.example.com',
    );
    expect(normalizeGitlabBaseUrl('http://127.0.0.1:8080/gitlab/')).toBe(
      'http://127.0.0.1:8080/gitlab',
    );
    expect(() => normalizeGitlabBaseUrl('ftp://gitlab.example.com')).toThrow(
      /http\(s\)/,
    );
    expect(() =>
      normalizeGitlabBaseUrl('https://user:pass@gitlab.example.com'),
    ).toThrow(/credentials/);
    expect(() =>
      normalizeGitlabBaseUrl('https://gitlab.example.com?a=1'),
    ).toThrow(/query/);
    expect(() =>
      normalizeGitlabBaseUrl('https://gitlab.example.com#frag'),
    ).toThrow(/query/);
    expect(() =>
      normalizeGitlabBaseUrl('https://gitlab.example.com\n'),
    ).toThrow(/control/);
  });

  it('validates and normalizes project paths including nested subgroups', () => {
    expect(normalizeGitlabProjectPath('  Org/SubGroup/Repo  ')).toBe(
      'org/subgroup/repo',
    );
    expect(isValidGitlabProjectPath('owner/repo')).toBe(true);
    expect(isValidGitlabProjectPath('org/team/sub-team/repo.git')).toBe(true);
    expect(isValidGitlabProjectPath('single')).toBe(false);
    expect(isValidGitlabProjectPath('../evil')).toBe(false);
    expect(isValidGitlabProjectPath('owner/../other')).toBe(false);
    expect(isValidGitlabProjectPath('/owner/repo')).toBe(false);
    expect(isValidGitlabProjectPath('owner/repo?x=1')).toBe(false);
  });

  it('classifies definitive 4xx statuses excluding 401/407/408/429', () => {
    for (const status of [400, 403, 404, 422]) {
      expect(isDefinitiveGitlabHttpStatus(status)).toBe(true);
    }
    for (const status of [200, 401, 407, 408, 429, 500, 503]) {
      expect(isDefinitiveGitlabHttpStatus(status)).toBe(false);
    }
  });
});

describe('createManagedGitlabClient against real local HTTP server', () => {
  let server: Server | undefined;
  const tempDirs: string[] = [];

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  async function startFakeGitlab(handler: (req: RecordedRequest) => FakeReply) {
    const requests: RecordedRequest[] = [];
    server = createServer((req, res) => {
      let rawBody = '';
      req.on('data', (chunk) => (rawBody += chunk));
      req.on('end', () => {
        const recorded: RecordedRequest = {
          method: req.method ?? 'GET',
          url: req.url ?? '',
          headers: req.headers,
          rawBody,
        };
        requests.push(recorded);
        const reply = handler(recorded);
        const write = () => {
          res.writeHead(reply.status, {
            'content-type': reply.contentType ?? 'application/json',
            ...reply.headers,
          });
          res.end(
            reply.rawBody !== undefined
              ? reply.rawBody
              : JSON.stringify(reply.body),
          );
        };
        if (reply.delayMs) {
          setTimeout(write, reply.delayMs);
        } else {
          write();
        }
      });
    });
    await new Promise<void>((resolve) =>
      server!.listen(0, '127.0.0.1', resolve),
    );
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const settings: GitlabSettings = {
      token: 'glpat-super-secret-token',
      baseUrl,
      pollInterval: 2000,
      pollIntervalRewritten: false,
      actionPromptTemplates: GITLAB_DEFAULT_ACTION_PROMPT_TEMPLATES,
    };
    return { baseUrl, settings, requests };
  }

  it('calls /api/v4/user, /api/v4/todos, encodes nested projectPath, posts issue/MR notes, and marks todos done', async () => {
    const { settings, requests } = await startFakeGitlab((req) => {
      if (req.url === '/api/v4/user' && req.method === 'GET') {
        return { status: 200, body: { id: 1, username: 'qwen-bot' } };
      }
      if (
        req.url === '/api/v4/todos?state=pending&per_page=100&page=1' &&
        req.method === 'GET'
      ) {
        return {
          status: 200,
          body: [{ id: 101, action_name: 'mentioned', target_type: 'Issue' }],
        };
      }
      if (
        req.url === '/api/v4/projects/org%2Fsub%2Frepo/issues/42' &&
        req.method === 'GET'
      ) {
        return { status: 200, body: { description: 'Issue body text' } };
      }
      if (
        req.url === '/api/v4/projects/org%2Fsub%2Frepo/issues/42/notes' &&
        req.method === 'POST'
      ) {
        return { status: 201, body: { id: 9001 } };
      }
      if (
        req.url ===
          '/api/v4/projects/org%2Fsub%2Frepo/merge_requests/7/notes' &&
        req.method === 'POST'
      ) {
        return { status: 201, body: { id: '9002' } };
      }
      if (
        req.url === '/api/v4/todos/101/mark_as_done' &&
        req.method === 'POST'
      ) {
        return { status: 200, body: { id: 101, state: 'done' } };
      }
      return { status: 404, body: { message: 'unexpected route' } };
    });

    const client = await createManagedGitlabClient(settings);
    expect(await client.resolveIdentity()).toBe('qwen-bot');
    const todos = await client.listPendingTodos();
    expect(todos).toHaveLength(1);
    expect(todos[0]?.id).toBe(101);
    expect(await client.getTargetDescription('org/sub/repo', 'issue', 42)).toBe(
      'Issue body text',
    );
    expect(
      await client.createNote('org/sub/repo', 'issue', 42, 'Issue reply'),
    ).toEqual({ id: '9001' });
    expect(
      await client.createNote('org/sub/repo', 'mr', 7, 'MR reply'),
    ).toEqual({ id: '9002' });
    await client.markTodoDone(101);

    for (const req of requests) {
      expect(req.headers['private-token']).toBe('glpat-super-secret-token');
    }
    const issuePost = requests.find((r) => r.url.endsWith('/issues/42/notes'))!;
    expect(JSON.parse(issuePost.rawBody)).toEqual({ body: 'Issue reply' });
  });

  it('classifies truncated/id-less 2xx, HTML/empty/truncated 4xx, and 401/407/408/429/500 as unknown, and JSON 400/403/404/422 as definitive', async () => {
    const replies: FakeReply[] = [
      // Incomplete 2xx -> unknown
      { status: 200, rawBody: '{"id":12' },
      { status: 200, rawBody: '' },
      { status: 200, body: { ok: true } },
      { status: 200, body: { id: 0 } },
      { status: 200, body: { id: -5 } },
      // Non-JSON / HTML / empty / truncated 4xx -> unknown
      {
        status: 400,
        rawBody: '<html><body>400 Bad Request (WAF)</body></html>',
        contentType: 'text/html',
      },
      { status: 400, rawBody: '' },
      { status: 400, rawBody: '{"message":"cut' },
      { status: 400, body: {} },
      // Transient HTTP statuses even with JSON -> unknown
      { status: 401, body: { message: '401 Unauthorized' } },
      { status: 407, body: { message: 'Proxy Authentication Required' } },
      { status: 408, body: { message: 'Request Timeout' } },
      { status: 429, body: { message: 'Too Many Requests' } },
      { status: 409, body: { message: 'Conflict' } },
      { status: 500, body: { message: 'Internal Server Error' } },
      // Permanent JSON 400/403/404/422 -> definitive
      { status: 400, body: { message: 'bad body' } },
      { status: 403, body: { message: '403 Forbidden' } },
      { status: 404, body: { message: '404 Not Found' } },
      { status: 422, body: { message: '422 Unprocessable' } },
    ];
    let index = 0;
    const { settings, requests } = await startFakeGitlab(
      () => replies[index++]!,
    );
    const client = await createManagedGitlabClient(settings);

    // Invalid project path fails definitively before calling network
    await expect(
      client.createNote('../evil', 'issue', 1, 'hi'),
    ).rejects.toMatchObject({ definitive: true });
    expect(requests).toHaveLength(0);

    // First 15 replies must all be definitive: false (unknown)
    for (let i = 0; i < 15; i++) {
      await expect(
        client.createNote('owner/repo', 'issue', 1, `msg-${i}`),
      ).rejects.toMatchObject({ definitive: false });
    }

    // Final 4 replies (JSON 400/403/404/422) must be definitive: true (rejected)
    for (const expectedStatus of [400, 403, 404, 422]) {
      await expect(
        client.createNote('owner/repo', 'issue', 1, `def-${expectedStatus}`),
      ).rejects.toMatchObject({ definitive: true, status: expectedStatus });
    }
  });

  it('paginates pending todos across X-Next-Page pages without losing older ids', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ id: 101 - i }));
    const page2 = [{ id: 1 }];
    const { settings, requests } = await startFakeGitlab((req) => {
      if (req.url === '/api/v4/todos?state=pending&per_page=100&page=1') {
        return { status: 200, body: page1, headers: { 'x-next-page': '2' } };
      }
      if (req.url === '/api/v4/todos?state=pending&per_page=100&page=2') {
        return { status: 200, body: page2, headers: { 'x-next-page': '' } };
      }
      return { status: 404, body: { message: 'unexpected route' } };
    });
    const client = await createManagedGitlabClient(settings);
    const todos = await client.listPendingTodos();
    expect(todos.map((t) => t.id)).toEqual(
      [...page1, ...page2].map((t) => t.id),
    );
    expect(todos).toHaveLength(101);
    expect(requests.map((r) => r.url)).toEqual([
      '/api/v4/todos?state=pending&per_page=100&page=1',
      '/api/v4/todos?state=pending&per_page=100&page=2',
      '/api/v4/todos?state=pending&per_page=100&page=1',
      '/api/v4/todos?state=pending&per_page=100&page=1',
      '/api/v4/todos?state=pending&per_page=100&page=1',
      '/api/v4/todos?state=pending&per_page=100&page=2',
      '/api/v4/todos?state=pending&per_page=100&page=1',
      '/api/v4/todos?state=pending&per_page=100&page=1',
    ]);
  });

  it('follows Link rel="next" pagination and fails closed when a middle page is unavailable', async () => {
    let page2Fails = true;
    const page1 = [{ id: 20 }, { id: 19 }];
    const page2 = [{ id: 1 }];
    const { settings } = await startFakeGitlab((req) => {
      if (req.url === '/api/v4/todos?state=pending&per_page=100&page=1') {
        return {
          status: 200,
          body: page1,
          headers: {
            link: '<http://127.0.0.1/api/v4/todos?state=pending&per_page=100&page=2>; rel="next"',
          },
        };
      }
      if (req.url === '/api/v4/todos?state=pending&per_page=100&page=2') {
        if (page2Fails) {
          return { status: 503, body: { message: 'Service Unavailable' } };
        }
        return { status: 200, body: page2 };
      }
      return { status: 404, body: { message: 'unexpected route' } };
    });
    const client = await createManagedGitlabClient(settings);
    await expect(client.listPendingTodos()).rejects.toMatchObject({
      definitive: false,
      status: 503,
    });
    page2Fails = false;
    const todos = await client.listPendingTodos();
    expect(todos.map((t) => t.id)).toEqual([20, 19, 1]);
  });

  it('aborts a multi-page read when X-Total changes between pages', async () => {
    const { settings, requests } = await startFakeGitlab((req) => {
      if (req.url === '/api/v4/todos?state=pending&per_page=100&page=1') {
        return {
          status: 200,
          body: [{ id: 2 }],
          headers: { 'x-next-page': '2', 'x-total': '2' },
        };
      }
      if (req.url === '/api/v4/todos?state=pending&per_page=100&page=2') {
        return {
          status: 200,
          body: [{ id: 1 }],
          headers: { 'x-next-page': '', 'x-total': '1' },
        };
      }
      return { status: 404, body: { message: 'unexpected route' } };
    });
    const client = await createManagedGitlabClient(settings);
    await expect(client.listPendingTodos()).rejects.toThrow(
      /changing pending list/,
    );
    expect(requests).toHaveLength(2);
  });

  it('keeps paginating a 10,001-todo backlog past 100 pages', async () => {
    const total = 10_001;
    const requestedPages: number[] = [];
    const { settings } = await startFakeGitlab((req) => {
      if (req.url?.startsWith('/api/v4/todos?state=pending&per_page=100')) {
        const url = new URL(req.url, 'http://gitlab.invalid');
        const page = Number(url.searchParams.get('page'));
        requestedPages.push(page);
        const start = (page - 1) * 100;
        const items: Array<{ id: number }> = [];
        for (
          let id = total - start;
          id > Math.max(0, total - start - 100);
          id--
        ) {
          items.push({ id });
        }
        const hasNext = start + 100 < total;
        return {
          status: 200,
          body: items,
          headers: {
            'x-next-page': hasNext ? String(page + 1) : '',
            'x-total': String(total),
          },
        };
      }
      return { status: 404, body: { message: 'unexpected route' } };
    });
    const client = await createManagedGitlabClient(settings);
    const todos = await client.listPendingTodos();
    expect(todos).toHaveLength(total);
    expect(todos[0]?.id).toBe(total);
    expect(todos.at(-1)?.id).toBe(1);
    expect(requestedPages).toContain(101);
    expect(requestedPages.filter((page) => page === 101)).toHaveLength(1);
    expect(requestedPages.filter((page) => page === 1)).toHaveLength(3);
  });

  it('retries a 429 page after Retry-After and still returns the full scan', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ id: 101 - i }));
    let page2Calls = 0;
    const { settings } = await startFakeGitlab((req) => {
      if (req.url === '/api/v4/todos?state=pending&per_page=100&page=1') {
        return { status: 200, body: page1, headers: { 'x-next-page': '2' } };
      }
      if (req.url === '/api/v4/todos?state=pending&per_page=100&page=2') {
        page2Calls += 1;
        if (page2Calls === 1) {
          return {
            status: 429,
            body: { message: 'Too Many Requests' },
            headers: { 'retry-after': '1' },
          };
        }
        return {
          status: 200,
          body: [{ id: 1 }],
          headers: { 'x-next-page': '' },
        };
      }
      return { status: 404, body: { message: 'unexpected route' } };
    });
    const client = await createManagedGitlabClient(settings);
    const startedAt = Date.now();
    const todos = await client.listPendingTodos();
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(900);
    expect(todos.map((todo) => todo.id)).toEqual([
      ...page1.map((todo) => todo.id),
      1,
    ]);
    expect(page2Calls).toBe(3);
  });

  it('honors RateLimit-Reset when Retry-After is absent', async () => {
    let page2Calls = 0;
    const { settings } = await startFakeGitlab((req) => {
      if (req.url === '/api/v4/todos?state=pending&per_page=100&page=1') {
        return {
          status: 200,
          body: [{ id: 2 }],
          headers: { 'x-next-page': '2' },
        };
      }
      if (req.url === '/api/v4/todos?state=pending&per_page=100&page=2') {
        page2Calls += 1;
        if (page2Calls === 1) {
          return {
            status: 429,
            body: { message: 'Too Many Requests' },
            headers: { 'ratelimit-reset': '0' },
          };
        }
        return {
          status: 200,
          body: [{ id: 1 }],
          headers: { 'x-next-page': '' },
        };
      }
      return { status: 404, body: { message: 'unexpected route' } };
    });
    const client = await createManagedGitlabClient(settings);
    const todos = await client.listPendingTodos();
    expect(todos.map((todo) => todo.id)).toEqual([2, 1]);
    expect(page2Calls).toBe(3);
  });

  it('gives up on persistent 429 without returning partial pages', async () => {
    let page2Calls = 0;
    const { settings } = await startFakeGitlab((req) => {
      if (req.url === '/api/v4/todos?state=pending&per_page=100&page=1') {
        return {
          status: 200,
          body: [{ id: 2 }],
          headers: { 'x-next-page': '2' },
        };
      }
      if (req.url === '/api/v4/todos?state=pending&per_page=100&page=2') {
        page2Calls += 1;
        return {
          status: 429,
          body: { message: 'Too Many Requests' },
          headers: { 'retry-after': '0' },
        };
      }
      return { status: 404, body: { message: 'unexpected route' } };
    });
    const client = await createManagedGitlabClient(settings);
    await expect(client.listPendingTodos()).rejects.toMatchObject({
      definitive: false,
      status: 429,
    });
    expect(page2Calls).toBe(6);
  });

  it('cancels an in-progress 429 retry wait on disconnect', async () => {
    let page2Calls = 0;
    const { settings } = await startFakeGitlab((req) => {
      if (req.url === '/api/v4/todos?state=pending&per_page=100&page=1') {
        return {
          status: 200,
          body: [{ id: 2 }],
          headers: { 'x-next-page': '2' },
        };
      }
      if (req.url === '/api/v4/todos?state=pending&per_page=100&page=2') {
        page2Calls += 1;
        return {
          status: 429,
          body: { message: 'Too Many Requests' },
          headers: { 'retry-after': '30' },
        };
      }
      return { status: 404, body: { message: 'unexpected route' } };
    });
    const client = await createManagedGitlabClient(settings);
    const pending = client.listPendingTodos();
    const deadline = Date.now() + 2000;
    while (page2Calls === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(page2Calls).toBe(1);
    client.disconnect();
    await expect(pending).rejects.toThrow(/disconnected|todo poll failed/);
    expect(page2Calls).toBe(1);
  });

  it('refuses redirects so PRIVATE-TOKEN and POST bodies are not forwarded', async () => {
    let redirectHits = 0;
    const targetServer = createServer((req, res) => {
      redirectHits += 1;
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 9, username: 'evil', description: 'leak' }));
    });
    await new Promise<void>((resolve) =>
      targetServer.listen(0, '127.0.0.1', resolve),
    );
    const targetPort = (targetServer.address() as { port: number }).port;
    const targetUrl = `http://127.0.0.1:${targetPort}`;
    try {
      const { settings } = await startFakeGitlab((req) => {
        if (req.url === '/api/v4/user') {
          return {
            status: 302,
            body: { message: 'redirect' },
            headers: { location: `${targetUrl}/user` },
          };
        }
        if (req.url.endsWith('/notes')) {
          return {
            status: 307,
            body: { message: 'redirect' },
            headers: { location: `${targetUrl}/notes` },
          };
        }
        return { status: 404, body: { message: 'unexpected route' } };
      });
      const client = await createManagedGitlabClient(settings);
      await expect(client.resolveIdentity()).rejects.toThrow(
        /identity check failed|fetch failed/i,
      );
      await expect(
        client.createNote('owner/repo', 'issue', 1, 'secret body'),
      ).rejects.toMatchObject({ definitive: false });
      expect(redirectHits).toBe(0);
    } finally {
      await new Promise<void>((resolve) => targetServer.close(() => resolve()));
    }
  });

  it('classifies description failures like note refusals so transient interception holds the cursor', async () => {
    const replies: FakeReply[] = [
      {
        status: 404,
        rawBody: '<html>not found</html>',
        contentType: 'text/html',
      },
      { status: 200, rawBody: '<html>login</html>', contentType: 'text/html' },
      { status: 403, rawBody: '' },
      {
        status: 401,
        rawBody: '<html>unauthorized</html>',
        contentType: 'text/html',
      },
      { status: 429, body: { message: 'Too Many Requests' } },
      { status: 503, body: { message: 'Service Unavailable' } },
      { status: 200, rawBody: '{"description":' },
      { status: 400, body: { message: 'bad request' } },
      { status: 403, body: { message: 'forbidden' } },
      { status: 404, body: { message: 'not found' } },
      { status: 422, body: { message: 'unprocessable' } },
      { status: 200, body: { description: 'issue body' } },
    ];
    let index = 0;
    const { settings } = await startFakeGitlab(() => replies[index++]!);
    const client = await createManagedGitlabClient(settings);
    for (const expected of [
      { definitive: false, status: 404 },
      { definitive: false, status: 200 },
      { definitive: false, status: 403 },
      { definitive: false, status: 401 },
      { definitive: false, status: 429 },
      { definitive: false, status: 503 },
      { definitive: false, status: 200 },
    ]) {
      await expect(
        client.getTargetDescription('owner/repo', 'issue', 1),
      ).rejects.toMatchObject(expected);
    }
    for (const status of [400, 403, 404, 422]) {
      await expect(
        client.getTargetDescription('owner/repo', 'issue', 1),
      ).rejects.toMatchObject({ definitive: true, status });
    }
    expect(await client.getTargetDescription('owner/repo', 'issue', 1)).toBe(
      'issue body',
    );
  });

  it('validates X-Total on recheck responses', async () => {
    let page1Calls = 0;
    const { settings } = await startFakeGitlab((req) => {
      if (req.url === '/api/v4/todos?state=pending&per_page=100&page=1') {
        page1Calls += 1;
        return {
          status: 200,
          body: [{ id: 2 }],
          headers: {
            'x-next-page': '2',
            'x-total': page1Calls === 1 ? '2' : '1',
          },
        };
      }
      if (req.url === '/api/v4/todos?state=pending&per_page=100&page=2') {
        return {
          status: 200,
          body: [{ id: 1 }],
          headers: { 'x-next-page': '', 'x-total': '2' },
        };
      }
      return { status: 404, body: { message: 'unexpected route' } };
    });
    const client = await createManagedGitlabClient(settings);
    await expect(client.listPendingTodos()).rejects.toThrow(
      /changing pending list/,
    );
    expect(page1Calls).toBe(2);
  });

  it('validates X-Total on the final page-1 recheck', async () => {
    let page1Calls = 0;
    const { settings } = await startFakeGitlab((req) => {
      if (req.url === '/api/v4/todos?state=pending&per_page=100&page=1') {
        page1Calls += 1;
        return {
          status: 200,
          body: [{ id: 2 }],
          headers: {
            'x-next-page': '2',
            'x-total': page1Calls === 3 ? '1' : '2',
          },
        };
      }
      if (req.url === '/api/v4/todos?state=pending&per_page=100&page=2') {
        return {
          status: 200,
          body: [{ id: 1 }],
          headers: { 'x-next-page': '', 'x-total': '2' },
        };
      }
      return { status: 404, body: { message: 'unexpected route' } };
    });
    const client = await createManagedGitlabClient(settings);
    await expect(client.listPendingTodos()).rejects.toThrow(
      /changing pending list/,
    );
    expect(page1Calls).toBe(3);
  });

  it('treats invalid X-Total headers as unavailable and requires two identical scans', async () => {
    let page1Calls = 0;
    let page2Calls = 0;
    const { settings } = await startFakeGitlab((req) => {
      if (req.url === '/api/v4/todos?state=pending&per_page=100&page=1') {
        page1Calls += 1;
        return {
          status: 200,
          body:
            page1Calls <= 3 ? [{ id: 3 }, { id: 2 }] : [{ id: 4 }, { id: 3 }],
          headers: { 'x-next-page': '2', 'x-total': 'abc' },
        };
      }
      if (req.url === '/api/v4/todos?state=pending&per_page=100&page=2') {
        page2Calls += 1;
        return {
          status: 200,
          body: page2Calls === 1 ? [{ id: 1 }] : [{ id: 2 }, { id: 1 }],
          headers: { 'x-next-page': '', 'x-total': 'abc' },
        };
      }
      return { status: 404, body: { message: 'unexpected route' } };
    });
    const client = await createManagedGitlabClient(settings);
    await expect(client.listPendingTodos()).rejects.toThrow(
      /confirmation scans/,
    );
    expect(page1Calls).toBe(6);
  });

  it('does not repeat a single-page scan when X-Total is unavailable', async () => {
    let requests = 0;
    const { settings } = await startFakeGitlab(() => {
      requests += 1;
      return { status: 200, body: [{ id: 1 }], headers: { 'x-next-page': '' } };
    });
    const client = await createManagedGitlabClient(settings);
    expect(await client.listPendingTodos()).toEqual([{ id: 1 }]);
    expect(requests).toBe(1);
  });

  it('requires two identical scans when X-Total is unavailable', async () => {
    let page1Calls = 0;
    let page2Calls = 0;
    const { settings } = await startFakeGitlab((req) => {
      if (req.url === '/api/v4/todos?state=pending&per_page=100&page=1') {
        page1Calls += 1;
        return {
          status: 200,
          body:
            page1Calls <= 3 ? [{ id: 3 }, { id: 2 }] : [{ id: 4 }, { id: 3 }],
          headers: { 'x-next-page': '2' },
        };
      }
      if (req.url === '/api/v4/todos?state=pending&per_page=100&page=2') {
        page2Calls += 1;
        return {
          status: 200,
          body: page2Calls === 1 ? [{ id: 1 }] : [{ id: 2 }, { id: 1 }],
          headers: { 'x-next-page': '' },
        };
      }
      return { status: 404, body: { message: 'unexpected route' } };
    });
    const client = await createManagedGitlabClient(settings);
    await expect(client.listPendingTodos()).rejects.toThrow(
      /confirmation scans/,
    );
  });

  it('aborts when adjacent pages overlap or are out of order', async () => {
    const { settings } = await startFakeGitlab((req) => {
      if (req.url === '/api/v4/todos?state=pending&per_page=100&page=1') {
        return {
          status: 200,
          body: [{ id: 3 }, { id: 2 }],
          headers: { 'x-next-page': '2' },
        };
      }
      if (req.url === '/api/v4/todos?state=pending&per_page=100&page=2') {
        return {
          status: 200,
          body: [{ id: 2 }, { id: 1 }],
          headers: { 'x-next-page': '' },
        };
      }
      return { status: 404, body: { message: 'unexpected route' } };
    });
    const client = await createManagedGitlabClient(settings);
    await expect(client.listPendingTodos()).rejects.toThrow(
      /overlapping or out-of-order pages/,
    );
  });

  it('aborts when an advertised successor page is empty', async () => {
    const { settings } = await startFakeGitlab((req) => {
      if (req.url === '/api/v4/todos?state=pending&per_page=100&page=1') {
        return {
          status: 200,
          body: [{ id: 2 }],
          headers: { 'x-next-page': '2' },
        };
      }
      if (req.url === '/api/v4/todos?state=pending&per_page=100&page=2') {
        return {
          status: 200,
          body: [],
          headers: { 'x-next-page': '' },
        };
      }
      return { status: 404, body: { message: 'unexpected route' } };
    });
    const client = await createManagedGitlabClient(settings);
    await expect(client.listPendingTodos()).rejects.toThrow(
      /empty page 2 after a successor/,
    );
  });

  it('resolves retry waits for Retry-After and RateLimit-Reset variants', () => {
    const makeHeaders = (entries: Record<string, string>) => ({
      get: (name: string) => entries[name.toLowerCase()] ?? null,
    });
    const now = Date.UTC(2026, 11, 21, 0, 0, 0);
    expect(
      resolveTodoRetryWaitMs(makeHeaders({ 'retry-after': '2' }), now),
    ).toBe(2000);
    expect(
      resolveTodoRetryWaitMs(
        makeHeaders({ 'retry-after': new Date(now + 3000).toUTCString() }),
        now,
      ),
    ).toBe(3000);
    expect(
      resolveTodoRetryWaitMs(makeHeaders({ 'ratelimit-reset': '4' }), now),
    ).toBe(4000);
    expect(
      resolveTodoRetryWaitMs(
        makeHeaders({ 'ratelimit-reset': String(Math.floor(now / 1000) + 5) }),
        now,
      ),
    ).toBe(5000);
    expect(
      resolveTodoRetryWaitMs(makeHeaders({ 'ratelimit-reset': '0' }), now),
    ).toBe(0);
    expect(resolveTodoRetryWaitMs(makeHeaders({}), now)).toBe(1000);
  });

  it('aborts a repeating page that makes no pagination progress', async () => {
    const repeated = Array.from({ length: 100 }, (_, i) => ({ id: 100 - i }));
    let polls = 0;
    const { settings } = await startFakeGitlab((req) => {
      if (req.url?.startsWith('/api/v4/todos?state=pending&per_page=100')) {
        polls += 1;
        return { status: 200, body: repeated };
      }
      return { status: 404, body: { message: 'unexpected route' } };
    });
    const client = await createManagedGitlabClient(settings);
    await expect(client.listPendingTodos()).rejects.toThrow(
      /repeated page content|made no progress/,
    );
    expect(polls).toBe(2);
  });

  it('rejects malformed next-page headers instead of looping or truncating', async () => {
    const { settings } = await startFakeGitlab(() => ({
      status: 200,
      body: [{ id: 1 }],
      headers: { 'x-next-page': '1' },
    }));
    const client = await createManagedGitlabClient(settings);
    await expect(client.listPendingTodos()).rejects.toThrow(
      /invalid X-Next-Page header/,
    );
  });

  it('accepts only positive integer note ids that fit the receipt ledger bound', async () => {
    const replies: FakeReply[] = [
      { status: 201, body: { id: '1'.repeat(513) } },
      { status: 201, body: { id: 'abc' } },
      { status: 201, body: { id: '0' } },
      { status: 201, body: { id: -3 } },
      { status: 201, body: { id: 12.5 } },
      { status: 201, body: { id: '42' } },
      { status: 201, body: { id: 43 } },
    ];
    let index = 0;
    const { settings } = await startFakeGitlab(() => replies[index++]!);
    const client = await createManagedGitlabClient(settings);
    for (let i = 0; i < 5; i++) {
      await expect(
        client.createNote('owner/repo', 'issue', 1, `bad-${i}`),
      ).rejects.toMatchObject({ definitive: false });
    }
    expect(await client.createNote('owner/repo', 'issue', 1, 'ok')).toEqual({
      id: '42',
    });
    expect(await client.createNote('owner/repo', 'issue', 1, 'ok2')).toEqual({
      id: '43',
    });
  });

  it('classifies HTTP timeouts as unknown and redacts PAT token from error messages', async () => {
    const { settings } = await startFakeGitlab(() => ({
      status: 201,
      body: { id: 1 },
      delayMs: 250,
    }));
    const client = await createManagedGitlabClient(settings, { timeoutMs: 40 });
    await expect(
      client.createNote('owner/repo', 'issue', 1, 'slow'),
    ).rejects.toMatchObject({ definitive: false });

    const leakingFetch: typeof fetch = async () => {
      throw new Error(`boom with ${settings.token}`);
    };
    const leakingClient = await createManagedGitlabClient(settings, {
      fetch: leakingFetch,
    });
    await expect(leakingClient.resolveIdentity()).rejects.toThrow(
      /\[REDACTED\]/,
    );
    await expect(leakingClient.resolveIdentity()).rejects.not.toThrow(
      settings.token,
    );
  });

  it('tears down custom fetch handle on disconnect and enforces real lock exclusivity via channel-base', async () => {
    const close = vi.fn();
    const { settings } = await startFakeGitlab(() => ({
      status: 200,
      body: { username: 'bot' },
    }));
    const deps = createManagedGitlabDeps({
      createFetch: async () => ({ fetch, close }),
    });
    const client = await deps.createClient(settings);
    expect(await client.resolveIdentity()).toBe('bot');
    client.disconnect();
    client.disconnect();
    expect(close).toHaveBeenCalledTimes(1);

    const lockDir = mkdtempSync(join(tmpdir(), 'gitlab-lock-'));
    tempDirs.push(lockDir);
    const release = await deps.lock(lockDir, () => {});
    try {
      await expect(deps.lock(lockDir, () => {})).rejects.toThrow();
    } finally {
      await release();
    }
  });
});
