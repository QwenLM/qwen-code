/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ManagedChannelControlPlane,
  ManagedClaimedDelivery,
  ManagedInboundEvent,
  ManagedReceipt,
} from '@qwen-code/channel-base';
import type { GitlabTodo } from './gitlab-protocol.js';
import {
  ManagedGitlabAdapter,
  type ManagedGitlabAdapterDeps,
} from './managed-gitlab-adapter.js';
import { createManagedGitlabClient } from './managed-gitlab-deps.js';

vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

function makeTodo(id: number): GitlabTodo {
  return {
    id,
    action_name: 'mentioned',
    target_type: 'Issue',
    body: `@qwen-bot please check #${id}`,
    target_url: `https://gitlab.example.com/Owner/Repo/-/issues/42#note_${1000 + id}`,
    state: 'pending',
    project: {
      id: 1,
      path_with_namespace: 'Owner/Repo',
      web_url: 'https://gitlab.example.com/Owner/Repo',
    },
    author: { id: 2, username: 'Alice' },
    target: { id: 3, iid: 42, title: `Title ${id}` },
  };
}

class ControlPlane implements ManagedChannelControlPlane {
  destinationKey = 'cp|t1|gl|a1|w1|.';
  registrations: Array<{ platform: string; accountId: string; gen: number }> =
    [];
  admitted: ManagedInboundEvent[] = [];
  outbox: ManagedClaimedDelivery[] = [];
  receipts: Array<{ deliveryId: string; receipt: ManagedReceipt }> = [];
  refuseReceipt = false;
  disconnected = 0;
  private identity?: { platform: string; accountId: string };

  async register(req: {
    platform: string;
    accountId: string;
    accountGeneration: number;
  }): Promise<void> {
    if (this.identity) {
      if (
        this.identity.platform !== req.platform ||
        this.identity.accountId !== req.accountId
      ) {
        throw Object.assign(new Error('channel_identity_conflict'), {
          status: 409,
          code: 'channel_identity_conflict',
        });
      }
    } else {
      this.identity = {
        platform: req.platform,
        accountId: req.accountId,
      };
    }
    this.registrations.push({
      platform: req.platform,
      accountId: req.accountId,
      gen: req.accountGeneration,
    });
  }

  async disconnect(): Promise<void> {
    this.disconnected += 1;
  }

  async submitInbound(
    event: ManagedInboundEvent,
  ): Promise<{ inputId: string; sessionId: string; replayed: boolean }> {
    this.admitted.push(event);
    return {
      inputId: `in-${event.platformEventId}`,
      sessionId: 'sess-1',
      replayed: false,
    };
  }

  async claimDeliveries(limit: number): Promise<ManagedClaimedDelivery[]> {
    return this.outbox.splice(0, limit);
  }

  async receipt(
    deliveryId: string,
    receipt: ManagedReceipt,
  ): Promise<{ state: string }> {
    if (this.refuseReceipt) {
      throw Object.assign(new Error('HTTP 503'), { status: 503 });
    }
    this.receipts.push({ deliveryId, receipt });
    return { state: 'delivered' };
  }
}

describe('ManagedGitlabAdapter real HTTP regressions', () => {
  let prevHome: string | undefined;
  let qwenHome: string;
  let cwd: string;
  let server: Server | undefined;

  beforeEach(() => {
    prevHome = process.env['QWEN_HOME'];
    qwenHome = mkdtempSync(join(tmpdir(), 'gitlab-regression-home-'));
    cwd = mkdtempSync(join(tmpdir(), 'gitlab-regression-ws-'));
    process.env['QWEN_HOME'] = qwenHome;
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    if (prevHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = prevHome;
    rmSync(qwenHome, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  async function startGitlab(
    handler: (
      req: { method: string; url: string; body: string },
      res: ServerResponse,
    ) => void,
  ): Promise<string> {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        handler(
          {
            method: req.method ?? 'GET',
            url: req.url ?? '',
            body,
          },
          res,
        );
      });
    });
    await new Promise<void>((resolve) =>
      server!.listen(0, '127.0.0.1', resolve),
    );
    const port = (server.address() as { port: number }).port;
    return `http://127.0.0.1:${port}`;
  }

  async function waitUntil(
    predicate: () => boolean,
    timeoutMs: number,
    label: string,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`TIMEOUT waiting for: ${label}`);
  }

  function createAdapter(
    baseUrl: string,
    plane: ControlPlane,
    logs: string[],
    options: { pollLoop?: boolean; onRelease?: () => void } = {},
  ): ManagedGitlabAdapter {
    const deps: ManagedGitlabAdapterDeps = {
      createClient: (settings) => createManagedGitlabClient(settings),
      lock: async () => async () => {
        options.onRelease?.();
      },
      now: () => 1700000000000,
      log: (line) => logs.push(line),
    };
    return new ManagedGitlabAdapter({
      name: 'gl',
      cwd,
      config: {
        type: 'gitlab',
        token: 'glpat-secret-regression',
        baseUrl,
        allowedUsers: ['alice'],
        allowedProjects: ['owner/repo'],
      },
      controlPlane: plane,
      deps,
      pollLoop: options.pollLoop ?? false,
    });
  }

  it('admits 101 todos across pages in ascending order and holds the cursor when page 2 fails', async () => {
    let todos: GitlabTodo[] = [];
    let failPage2 = false;
    const markedDone: number[] = [];
    const pageRequests: string[] = [];
    const baseUrl = await startGitlab((req, res) => {
      if (req.method === 'GET' && req.url === '/api/v4/user') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 1, username: 'qwen-bot' }));
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/api/v4/todos?')) {
        const url = new URL(req.url, 'https://gitlab.invalid');
        const page = Number(url.searchParams.get('page'));
        pageRequests.push(req.url);
        if (page === 2 && failPage2) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ message: 'Service Unavailable' }));
          return;
        }
        const sorted = [...todos].sort((a, b) => b.id - a.id);
        const slice = sorted.slice((page - 1) * 100, page * 100);
        const hasNext = sorted.length > page * 100;
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-next-page': hasNext ? String(page + 1) : '',
        });
        res.end(JSON.stringify(slice));
        return;
      }
      const doneMatch = /^\/api\/v4\/todos\/(\d+)\/mark_as_done$/.exec(req.url);
      if (req.method === 'POST' && doneMatch) {
        const id = Number(doneMatch[1]);
        markedDone.push(id);
        todos = todos.filter((todo) => todo.id !== id);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id, state: 'done' }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ message: `unexpected ${req.method} ${req.url}` }),
      );
    });

    const plane = new ControlPlane();
    const logs: string[] = [];
    const adapter = createAdapter(baseUrl, plane, logs);
    await adapter.connect();
    await adapter.tick(); // initialize cursor on empty list
    expect(JSON.parse(readFileSync(adapter.stateFile, 'utf8')).cursor).toEqual({
      initialized: true,
      initialTodoId: 0,
      lastTodoId: 0,
      dispatchedTodos: [],
      skippedTodos: [],
    });

    todos = Array.from({ length: 101 }, (_, i) => makeTodo(i + 1));
    failPage2 = true;
    await adapter.tick();
    expect(plane.admitted).toHaveLength(0);
    expect(markedDone).toEqual([]);
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).cursor.lastTodoId,
    ).toBe(0);
    expect(
      logs.some(
        (line) => line.includes('todo poll failed') && line.includes('page 2'),
      ),
    ).toBe(true);

    failPage2 = false;
    for (let i = 0; i < 6 && plane.admitted.length < 101; i++) {
      await adapter.tick();
    }
    expect(plane.admitted.map((event) => event.platformEventId)).toEqual(
      Array.from({ length: 101 }, (_, i) => `gitlab:todo:${i + 1}`),
    );
    expect(markedDone).toEqual(Array.from({ length: 101 }, (_, i) => i + 1));
    expect(todos).toEqual([]);
    expect(pageRequests.filter((url) => url.includes('page=2')).length).toBe(3);
    await adapter.disconnect();
  });

  it('aborts a shifting pending page and still admits every todo exactly once', async () => {
    let todos: GitlabTodo[] = [];
    let shiftArmed = false;
    const markedDone: number[] = [];
    const baseUrl = await startGitlab((req, res) => {
      if (req.method === 'GET' && req.url === '/api/v4/user') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 1, username: 'qwen-bot' }));
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/api/v4/todos?')) {
        const url = new URL(req.url, 'https://gitlab.invalid');
        const page = Number(url.searchParams.get('page'));
        const sorted = [...todos].sort((a, b) => b.id - a.id);
        const slice = sorted.slice((page - 1) * 100, page * 100);
        const hasNext = sorted.length > page * 100;
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-next-page': hasNext ? String(page + 1) : '',
        });
        res.end(JSON.stringify(slice));
        if (shiftArmed && page === 1) {
          shiftArmed = false;
          // Another client completes todo 102 after page 1 was served: the
          // pending list shrinks and todo 2 moves to the end of page 1.
          todos = todos.filter((todo) => todo.id !== 102);
        }
        return;
      }
      const doneMatch = /^\/api\/v4\/todos\/(\d+)\/mark_as_done$/.exec(req.url);
      if (req.method === 'POST' && doneMatch) {
        const id = Number(doneMatch[1]);
        markedDone.push(id);
        todos = todos.filter((todo) => todo.id !== id);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id, state: 'done' }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ message: `unexpected ${req.method} ${req.url}` }),
      );
    });

    const plane = new ControlPlane();
    const logs: string[] = [];
    const adapter = createAdapter(baseUrl, plane, logs);
    await adapter.connect();
    await adapter.tick(); // initialize cursor on empty list

    todos = Array.from({ length: 102 }, (_, i) => makeTodo(102 - i));
    shiftArmed = true;
    await adapter.tick();
    expect(plane.admitted).toHaveLength(0);
    expect(markedDone).toEqual([]);
    expect(logs.some((line) => line.includes('changing pending list'))).toBe(
      true,
    );

    for (let i = 0; i < 6 && plane.admitted.length < 101; i++) {
      await adapter.tick();
    }
    const admittedIds = plane.admitted.map((event) => event.platformEventId);
    expect(admittedIds).toEqual(
      Array.from({ length: 101 }, (_, i) => `gitlab:todo:${i + 1}`),
    );
    expect(admittedIds.filter((id) => id === 'gitlab:todo:2')).toHaveLength(1);
    expect(markedDone.filter((id) => id === 2)).toHaveLength(1);
    expect(markedDone).not.toContain(102);
    await adapter.disconnect();
  });

  it('rechecks every page boundary without X-Total and retains todo 2 after page 2 shrinks', async () => {
    let todos: GitlabTodo[] = [];
    let removeAfterPage2 = false;
    const markedDone: number[] = [];
    const baseUrl = await startGitlab((req, res) => {
      if (req.method === 'GET' && req.url === '/api/v4/user') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 1, username: 'qwen-bot' }));
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/api/v4/todos?')) {
        const url = new URL(req.url, 'https://gitlab.invalid');
        const page = Number(url.searchParams.get('page'));
        const sorted = [...todos].sort((a, b) => b.id - a.id);
        const slice = sorted.slice((page - 1) * 100, page * 100);
        const hasNext = sorted.length > page * 100;
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-next-page': hasNext ? String(page + 1) : '',
        });
        res.end(JSON.stringify(slice));
        if (removeAfterPage2 && page === 2) {
          removeAfterPage2 = false;
          todos = todos.filter((todo) => todo.id !== 102);
        }
        return;
      }
      const doneMatch = /^\/api\/v4\/todos\/(\d+)\/mark_as_done$/.exec(req.url);
      if (req.method === 'POST' && doneMatch) {
        const id = Number(doneMatch[1]);
        markedDone.push(id);
        todos = todos.filter((todo) => todo.id !== id);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id, state: 'done' }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ message: `unexpected ${req.method} ${req.url}` }),
      );
    });

    const plane = new ControlPlane();
    const logs: string[] = [];
    const adapter = createAdapter(baseUrl, plane, logs);
    await adapter.connect();
    await adapter.tick(); // initialize cursor on empty list

    todos = Array.from({ length: 202 }, (_, i) => makeTodo(i + 1));
    removeAfterPage2 = true;
    await adapter.tick();
    expect(plane.admitted).toHaveLength(0);
    expect(markedDone).toEqual([]);
    expect(
      logs.some(
        (line) =>
          line.includes('changing pending list') && line.includes('page 2'),
      ),
    ).toBe(true);

    for (let i = 0; i < 10 && plane.admitted.length < 201; i++) {
      await adapter.tick();
    }
    const admittedIds = plane.admitted.map((event) => event.platformEventId);
    const expectedIds = Array.from({ length: 202 }, (_, i) => i + 1)
      .filter((id) => id !== 102)
      .map((id) => `gitlab:todo:${id}`);
    expect(admittedIds).toEqual(expectedIds);
    expect(admittedIds.filter((id) => id === 'gitlab:todo:2')).toHaveLength(1);
    expect(markedDone.filter((id) => id === 2)).toHaveLength(1);
    expect(markedDone).not.toContain(102);
    await adapter.disconnect();
  });

  it('rechecks the first page at the end when a remove and an add cancel at page boundaries', async () => {
    let todos: GitlabTodo[] = [];
    let mutationStage = 0;
    const pageRequestCounts: Record<number, number> = { 1: 0, 2: 0, 3: 0 };
    const markedDone: number[] = [];
    const baseUrl = await startGitlab((req, res) => {
      if (req.method === 'GET' && req.url === '/api/v4/user') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 1, username: 'qwen-bot' }));
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/api/v4/todos?')) {
        const url = new URL(req.url, 'https://gitlab.invalid');
        const page = Number(url.searchParams.get('page'));
        pageRequestCounts[page] = (pageRequestCounts[page] ?? 0) + 1;
        const isRemovePoint =
          page === 1 && pageRequestCounts[1] === 2 && mutationStage === 0;
        const isAddPoint =
          page === 2 && pageRequestCounts[2] === 2 && mutationStage === 0;
        if (isAddPoint) {
          todos = [...todos, makeTodo(203)];
          mutationStage = 1;
        }
        const sorted = [...todos].sort((a, b) => b.id - a.id);
        const slice = sorted.slice((page - 1) * 100, page * 100);
        const hasNext = sorted.length > page * 100;
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-next-page': hasNext ? String(page + 1) : '',
        });
        res.end(JSON.stringify(slice));
        if (isRemovePoint) {
          todos = todos.filter((todo) => todo.id !== 202);
        }
        return;
      }
      const doneMatch = /^\/api\/v4\/todos\/(\d+)\/mark_as_done$/.exec(req.url);
      if (req.method === 'POST' && doneMatch) {
        const id = Number(doneMatch[1]);
        markedDone.push(id);
        todos = todos.filter((todo) => todo.id !== id);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id, state: 'done' }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ message: `unexpected ${req.method} ${req.url}` }),
      );
    });

    const plane = new ControlPlane();
    const logs: string[] = [];
    const adapter = createAdapter(baseUrl, plane, logs);
    await adapter.connect();
    await adapter.tick();
    pageRequestCounts[1] = 0;
    pageRequestCounts[2] = 0;
    pageRequestCounts[3] = 0;

    todos = Array.from({ length: 202 }, (_, i) => makeTodo(i + 1));
    await adapter.tick();
    expect(plane.admitted).toHaveLength(0);
    expect(markedDone).toEqual([]);
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).cursor.lastTodoId,
    ).toBe(0);
    expect(
      logs.some(
        (line) =>
          line.includes('changing pending list') && line.includes('page 1'),
      ),
    ).toBe(true);

    for (let i = 0; i < 10 && plane.admitted.length < 202; i++) {
      await adapter.tick();
    }
    const admittedIds = plane.admitted.map((event) => event.platformEventId);
    expect(admittedIds).toEqual([
      ...Array.from({ length: 201 }, (_, i) => `gitlab:todo:${i + 1}`),
      'gitlab:todo:203',
    ]);
    expect(admittedIds.filter((id) => id === 'gitlab:todo:2')).toHaveLength(1);
    expect(admittedIds.filter((id) => id === 'gitlab:todo:203')).toHaveLength(
      1,
    );
    expect(markedDone).not.toContain(202);
    await adapter.disconnect();
  });

  it('aborts transient create/complete pairs that shift a middle page boundary', async () => {
    let todos: GitlabTodo[] = [];
    let mutationStage = 0;
    const pageCounts: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0 };
    const markedDone: number[] = [];
    const baseUrl = await startGitlab((req, res) => {
      if (req.method === 'GET' && req.url === '/api/v4/user') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 1, username: 'qwen-bot' }));
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/api/v4/todos?')) {
        const url = new URL(req.url, 'https://gitlab.invalid');
        const page = Number(url.searchParams.get('page'));
        pageCounts[page] = (pageCounts[page] ?? 0) + 1;
        if (mutationStage === 0 && page === 3 && pageCounts[3] === 1) {
          todos = [...todos, makeTodo(301)];
          mutationStage = 1;
        } else if (mutationStage === 1 && page === 2 && pageCounts[2] === 2) {
          todos = todos.filter((todo) => todo.id !== 301);
          mutationStage = 2;
        } else if (mutationStage === 2 && page === 3 && pageCounts[3] === 2) {
          todos = [...todos, makeTodo(302)];
          mutationStage = 3;
        } else if (mutationStage === 3 && page === 1 && pageCounts[1] === 3) {
          todos = todos.filter((todo) => todo.id !== 302);
          mutationStage = 4;
        }
        const sorted = [...todos].sort((a, b) => b.id - a.id);
        const slice = sorted.slice((page - 1) * 100, page * 100);
        const hasNext = sorted.length > page * 100;
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-next-page': hasNext ? String(page + 1) : '',
        });
        res.end(JSON.stringify(slice));
        return;
      }
      const doneMatch = /^\/api\/v4\/todos\/(\d+)\/mark_as_done$/.exec(req.url);
      if (req.method === 'POST' && doneMatch) {
        const id = Number(doneMatch[1]);
        markedDone.push(id);
        todos = todos.filter((todo) => todo.id !== id);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id, state: 'done' }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ message: `unexpected ${req.method} ${req.url}` }),
      );
    });

    const plane = new ControlPlane();
    const logs: string[] = [];
    const adapter = createAdapter(baseUrl, plane, logs);
    await adapter.connect();
    await adapter.tick(); // initialize cursor on empty list
    pageCounts[1] = 0;
    pageCounts[2] = 0;
    pageCounts[3] = 0;
    pageCounts[4] = 0;

    todos = Array.from({ length: 300 }, (_, i) => makeTodo(i + 1));
    await adapter.tick();
    expect(plane.admitted).toHaveLength(0);
    expect(markedDone).toEqual([]);
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).cursor.lastTodoId,
    ).toBe(0);
    expect(
      logs.some((line) => line.includes('overlapping or out-of-order')),
    ).toBe(true);

    mutationStage = 5;
    todos = Array.from({ length: 300 }, (_, i) => makeTodo(i + 1));
    pageCounts[1] = 0;
    pageCounts[2] = 0;
    pageCounts[3] = 0;
    pageCounts[4] = 0;
    await adapter.tick();
    const admittedIds = plane.admitted.map((event) => event.platformEventId);
    expect(admittedIds).toHaveLength(32);
    expect(admittedIds[0]).toBe('gitlab:todo:1');
    expect(admittedIds.filter((id) => id === 'gitlab:todo:1')).toHaveLength(1);
    await adapter.disconnect();
  });

  it('aborts a transient create/complete pair bracketing a real completion without losing the shifted todo', async () => {
    let todos: GitlabTodo[] = [];
    let mutationStage = 0;
    const pageCounts: Record<number, number> = {
      1: 0,
      2: 0,
      3: 0,
      4: 0,
      5: 0,
    };
    const markedDone: number[] = [];
    const baseUrl = await startGitlab((req, res) => {
      if (req.method === 'GET' && req.url === '/api/v4/user') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 1, username: 'qwen-bot' }));
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/api/v4/todos?')) {
        const url = new URL(req.url, 'https://gitlab.invalid');
        const page = Number(url.searchParams.get('page'));
        pageCounts[page] = (pageCounts[page] ?? 0) + 1;
        if (mutationStage === 0 && page === 5 && pageCounts[5] === 1) {
          todos = todos.filter((todo) => todo.id !== 300);
          mutationStage = 1;
        } else if (mutationStage === 1 && page === 4 && pageCounts[4] === 2) {
          todos = [...todos, makeTodo(421)];
          mutationStage = 2;
        } else if (mutationStage === 2 && page === 1 && pageCounts[1] === 3) {
          todos = todos.filter((todo) => todo.id !== 421);
          mutationStage = 3;
        }
        const sorted = [...todos].sort((a, b) => b.id - a.id);
        const slice = sorted.slice((page - 1) * 100, page * 100);
        const hasNext = sorted.length > page * 100;
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-next-page': hasNext ? String(page + 1) : '',
        });
        res.end(JSON.stringify(slice));
        return;
      }
      const doneMatch = /^\/api\/v4\/todos\/(\d+)\/mark_as_done$/.exec(req.url);
      if (req.method === 'POST' && doneMatch) {
        const id = Number(doneMatch[1]);
        markedDone.push(id);
        todos = todos.filter((todo) => todo.id !== id);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id, state: 'done' }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ message: `unexpected ${req.method} ${req.url}` }),
      );
    });

    const plane = new ControlPlane();
    const logs: string[] = [];
    const adapter = createAdapter(baseUrl, plane, logs);
    await adapter.connect();
    await adapter.tick();
    for (const page of Object.keys(pageCounts)) pageCounts[Number(page)] = 0;

    todos = Array.from({ length: 420 }, (_, i) => makeTodo(i + 1));
    await adapter.tick();
    expect(plane.admitted).toHaveLength(0);
    expect(markedDone).toEqual([]);
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).cursor.lastTodoId,
    ).toBe(0);
    expect(pageCounts[1]).toBe(6);
    expect(pageCounts[5]).toBe(2);
    expect(
      logs.some((line) => line.includes('across confirmation scans')),
    ).toBe(true);

    await adapter.tick();
    const admittedIds = plane.admitted.map((event) => event.platformEventId);
    expect(admittedIds).toEqual(
      Array.from({ length: 32 }, (_, i) => `gitlab:todo:${i + 1}`),
    );
    expect(admittedIds.filter((id) => id === 'gitlab:todo:20')).toHaveLength(1);
    expect(admittedIds).not.toContain('gitlab:todo:300');
    expect(markedDone).toEqual(Array.from({ length: 32 }, (_, i) => i + 1));
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).cursor.lastTodoId,
    ).toBe(32);
    expect(todos).toHaveLength(419 - 32);
    await adapter.disconnect();
  });

  it('recovers a todo omitted by a recurring tail-page skew instead of filtering it permanently', async () => {
    let todos: GitlabTodo[] = [];
    let triggerEnabled = true;
    let restorePending = false;
    const pageCounts: Record<number, number> = {
      1: 0,
      2: 0,
      3: 0,
      4: 0,
      5: 0,
    };
    const markedDone: number[] = [];
    const baseUrl = await startGitlab((req, res) => {
      if (req.method === 'GET' && req.url === '/api/v4/user') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 1, username: 'qwen-bot' }));
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/api/v4/todos?')) {
        const url = new URL(req.url, 'https://gitlab.invalid');
        const page = Number(url.searchParams.get('page'));
        pageCounts[page] = (pageCounts[page] ?? 0) + 1;
        if (triggerEnabled && page === 5) {
          todos = todos.filter((todo) => todo.id !== 420);
          restorePending = true;
        }
        if (page === 4 && restorePending && pageCounts[4] % 2 === 0) {
          restorePending = false;
          todos = [...todos, makeTodo(420)];
        }
        const sorted = [...todos].sort((a, b) => b.id - a.id);
        const slice = sorted.slice((page - 1) * 100, page * 100);
        const hasNext = sorted.length > page * 100;
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-next-page': hasNext ? String(page + 1) : '',
        });
        res.end(JSON.stringify(slice));
        return;
      }
      const doneMatch = /^\/api\/v4\/todos\/(\d+)\/mark_as_done$/.exec(req.url);
      if (req.method === 'POST' && doneMatch) {
        const id = Number(doneMatch[1]);
        markedDone.push(id);
        todos = todos.filter((todo) => todo.id !== id);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id, state: 'done' }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: `unexpected ${req.url}` }));
    });

    const plane = new ControlPlane();
    const logs: string[] = [];
    const adapter = createAdapter(baseUrl, plane, logs);
    await adapter.connect();
    await adapter.tick();
    for (const page of Object.keys(pageCounts)) pageCounts[Number(page)] = 0;

    todos = Array.from({ length: 420 }, (_, i) => makeTodo(i + 1));
    await adapter.tick();
    const firstBatch = plane.admitted.map((event) => event.platformEventId);
    expect(firstBatch).toHaveLength(32);
    expect(firstBatch).not.toContain('gitlab:todo:20');
    expect(logs.some((line) => line.includes('todo poll failed'))).toBe(false);

    triggerEnabled = false;
    restorePending = false;
    await adapter.tick();
    const admittedIds = plane.admitted.map((event) => event.platformEventId);
    expect(admittedIds.filter((id) => id === 'gitlab:todo:20')).toHaveLength(1);
    expect(markedDone.filter((id) => id === 20)).toEqual([20]);
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).cursor,
    ).toMatchObject({
      initialized: true,
      initialTodoId: 0,
      lastTodoId: 64,
    });
    await adapter.disconnect();
  });

  it('keeps more than 500 skipped pending todos out of repeated per-poll logging and processing', async () => {
    let todos: GitlabTodo[] = [];
    const markedDone: number[] = [];
    const baseUrl = await startGitlab((req, res) => {
      if (req.method === 'GET' && req.url === '/api/v4/user') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 1, username: 'qwen-bot' }));
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/api/v4/todos?')) {
        const page = Number(
          new URL(req.url, 'https://gitlab.invalid').searchParams.get('page'),
        );
        const sorted = [...todos].sort((a, b) => b.id - a.id);
        const slice = sorted.slice((page - 1) * 100, page * 100);
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-next-page': sorted.length > page * 100 ? String(page + 1) : '',
        });
        res.end(JSON.stringify(slice));
        return;
      }
      const done = /^\/api\/v4\/todos\/(\d+)\/mark_as_done$/.exec(req.url);
      if (req.method === 'POST' && done) {
        const id = Number(done[1]);
        markedDone.push(id);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id, state: 'done' }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: `unexpected ${req.url}` }));
    });
    const plane = new ControlPlane();
    const logs: string[] = [];
    const adapter = createAdapter(baseUrl, plane, logs);
    await adapter.connect();
    await adapter.tick();

    todos = Array.from({ length: 501 }, (_, i) => {
      const todo = makeTodo(i + 1);
      return {
        ...todo,
        project: {
          ...todo.project!,
          path_with_namespace: 'Other/Project',
          web_url: 'https://gitlab.example.com/Other/Project',
        },
      };
    });
    const loggedSkips = () =>
      logs.filter((line) => line.includes('is not allowed')).length;
    await adapter.tick();
    expect(loggedSkips()).toBe(501);
    await adapter.tick();
    expect(loggedSkips()).toBe(501);
    await adapter.tick();
    expect(loggedSkips()).toBe(501);
    expect(plane.admitted).toEqual([]);
    expect(markedDone).toEqual([]);
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).cursor,
    ).toMatchObject({
      initialized: true,
      initialTodoId: 0,
      lastTodoId: 501,
      dispatchedTodos: [],
    });
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).cursor.skippedTodos,
    ).toHaveLength(501);
    await adapter.disconnect();
  }, 20_000);

  it('retries a rate-limited page within the scan and holds the cursor when 429 persists', async () => {
    let todos: GitlabTodo[] = [];
    let rateLimitPage2 = false;
    let page2Attempts = 0;
    const markedDone: number[] = [];
    const baseUrl = await startGitlab((req, res) => {
      if (req.method === 'GET' && req.url === '/api/v4/user') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 1, username: 'qwen-bot' }));
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/api/v4/todos?')) {
        const url = new URL(req.url, 'https://gitlab.invalid');
        const page = Number(url.searchParams.get('page'));
        if (page === 2) {
          page2Attempts += 1;
          if (rateLimitPage2) {
            res.writeHead(429, {
              'content-type': 'application/json',
              'retry-after': '0',
            });
            res.end(JSON.stringify({ message: 'Too Many Requests' }));
            return;
          }
        }
        const sorted = [...todos].sort((a, b) => b.id - a.id);
        const slice = sorted.slice((page - 1) * 100, page * 100);
        const hasNext = sorted.length > page * 100;
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-next-page': hasNext ? String(page + 1) : '',
        });
        res.end(JSON.stringify(slice));
        return;
      }
      const doneMatch = /^\/api\/v4\/todos\/(\d+)\/mark_as_done$/.exec(req.url);
      if (req.method === 'POST' && doneMatch) {
        const id = Number(doneMatch[1]);
        markedDone.push(id);
        todos = todos.filter((todo) => todo.id !== id);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id, state: 'done' }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ message: `unexpected ${req.method} ${req.url}` }),
      );
    });

    const plane = new ControlPlane();
    const logs: string[] = [];
    const adapter = createAdapter(baseUrl, plane, logs);
    await adapter.connect();
    await adapter.tick(); // initialize cursor on empty list

    todos = Array.from({ length: 101 }, (_, i) => makeTodo(i + 1));
    rateLimitPage2 = true;
    await adapter.tick();
    expect(plane.admitted).toHaveLength(0);
    expect(markedDone).toEqual([]);
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).cursor.lastTodoId,
    ).toBe(0);
    expect(page2Attempts).toBe(6);
    expect(
      logs.some(
        (line) => line.includes('todo poll failed') && line.includes('429'),
      ),
    ).toBe(true);

    rateLimitPage2 = false;
    await adapter.tick();
    expect(plane.admitted.map((event) => event.platformEventId)).toEqual(
      Array.from({ length: 32 }, (_, i) => `gitlab:todo:${i + 1}`),
    );
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).cursor.lastTodoId,
    ).toBe(32);
    expect(page2Attempts).toBe(8);
    await adapter.disconnect();
  });

  it('continues past 100 pages for a 10,000-todo backlog and admits one new mention', async () => {
    let todos: GitlabTodo[] = Array.from({ length: 10_000 }, (_, i) =>
      makeTodo(i + 1),
    );
    const markedDone: number[] = [];
    const requestedPages: number[] = [];
    const baseUrl = await startGitlab((req, res) => {
      if (req.method === 'GET' && req.url === '/api/v4/user') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 1, username: 'qwen-bot' }));
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/api/v4/todos?')) {
        const url = new URL(req.url, 'https://gitlab.invalid');
        const page = Number(url.searchParams.get('page'));
        requestedPages.push(page);
        const sorted = [...todos].sort((a, b) => b.id - a.id);
        const slice = sorted.slice((page - 1) * 100, page * 100);
        const hasNext = sorted.length > page * 100;
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-next-page': hasNext ? String(page + 1) : '',
        });
        res.end(JSON.stringify(slice));
        return;
      }
      const doneMatch = /^\/api\/v4\/todos\/(\d+)\/mark_as_done$/.exec(req.url);
      if (req.method === 'POST' && doneMatch) {
        const id = Number(doneMatch[1]);
        markedDone.push(id);
        todos = todos.filter((todo) => todo.id !== id);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id, state: 'done' }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ message: `unexpected ${req.method} ${req.url}` }),
      );
    });

    const plane = new ControlPlane();
    const logs: string[] = [];
    const adapter = createAdapter(baseUrl, plane, logs);
    await adapter.connect();
    await adapter.tick();
    expect(plane.admitted).toHaveLength(0);
    expect(markedDone).toEqual([]);
    expect(JSON.parse(readFileSync(adapter.stateFile, 'utf8')).cursor).toEqual({
      initialized: true,
      initialTodoId: 10_000,
      lastTodoId: 10_000,
      dispatchedTodos: [],
      skippedTodos: [],
      lastScanSignature: expect.stringMatching(/^[0-9a-f]{64}$/),
    });

    todos = [...todos, makeTodo(10_001)];
    await adapter.tick();
    expect(plane.admitted.map((event) => event.platformEventId)).toEqual([
      'gitlab:todo:10001',
    ]);
    expect(markedDone).toEqual([10_001]);
    expect(requestedPages).toContain(101);
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).cursor.lastTodoId,
    ).toBe(10_001);
    expect(todos).toHaveLength(10_000);
    await adapter.disconnect();
  });

  it('cancels in-flight pagination on disconnect, sends no later page, and releases the lock', async () => {
    let page1Requests = 0;
    let page2Requests = 0;
    let heldPage1: ServerResponse | undefined;
    const baseUrl = await startGitlab((req, res) => {
      if (req.method === 'GET' && req.url === '/api/v4/user') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 1, username: 'qwen-bot' }));
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/api/v4/todos?')) {
        const url = new URL(req.url, 'https://gitlab.invalid');
        const page = Number(url.searchParams.get('page'));
        if (page === 1) {
          page1Requests += 1;
          heldPage1 = res;
          return;
        }
        page2Requests += 1;
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-next-page': '',
        });
        res.end('[]');
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'unexpected' }));
    });

    const plane = new ControlPlane();
    const logs: string[] = [];
    let releases = 0;
    const adapter = createAdapter(baseUrl, plane, logs, {
      pollLoop: true,
      onRelease: () => {
        releases += 1;
      },
    });
    await adapter.connect();
    await waitUntil(() => page1Requests === 1, 5000, 'first todo page request');
    const disconnectPromise = adapter.disconnect();
    try {
      heldPage1!.writeHead(200, {
        'content-type': 'application/json',
        'x-next-page': '2',
      });
      heldPage1!.end(
        JSON.stringify(
          Array.from({ length: 100 }, (_, i) => ({ id: 100 - i })),
        ),
      );
    } catch {
      // The aborted request may already have closed the socket.
    }
    await disconnectPromise;
    expect(page2Requests).toBe(0);
    expect(releases).toBe(1);
    expect(logs.some((line) => line.includes('todo poll failed'))).toBe(true);
    heldPage1?.destroy();
  });

  it('records an unpersistable 2xx note id as unknown and reloads the ledger cleanly on restart', async () => {
    const longId = '1'.repeat(513);
    let noteRequests = 0;
    const baseUrl = await startGitlab((req, res) => {
      if (req.method === 'GET' && req.url === '/api/v4/user') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 1, username: 'qwen-bot' }));
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/api/v4/todos?')) {
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-next-page': '',
        });
        res.end('[]');
        return;
      }
      if (req.method === 'POST' && req.url.endsWith('/notes')) {
        noteRequests += 1;
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: longId }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ message: `unexpected ${req.method} ${req.url}` }),
      );
    });

    const plane = new ControlPlane();
    plane.refuseReceipt = true;
    const logs: string[] = [];
    const first = createAdapter(baseUrl, plane, logs);
    await first.connect();
    await first.tick(); // initialize cursor
    plane.outbox.push({
      deliveryId: 'd-513',
      replyContext: {
        projectPath: 'Owner/Repo',
        targetType: 'issue',
        iid: 1,
        senderId: 'alice',
      },
      segments: [{ ordinal: 0, segmentId: 's0', text: 'reply' }],
    });
    await first.tick();
    expect(noteRequests).toBe(1);
    expect(plane.receipts).toEqual([]);
    const saved = JSON.parse(readFileSync(first.stateFile, 'utf8'));
    expect(saved.outbound).toHaveLength(1);
    expect(saved.outbound[0].receipt).toEqual({ outcome: 'unknown' });
    await first.disconnect();

    plane.refuseReceipt = false;
    const second = createAdapter(baseUrl, plane, logs);
    await expect(second.connect()).resolves.toBeUndefined();
    expect(plane.receipts).toEqual([
      { deliveryId: 'd-513', receipt: { outcome: 'unknown' } },
    ]);
    await second.disconnect();
    expect(logs.some((line) => line.includes('could not be reported'))).toBe(
      true,
    );
  });
});
