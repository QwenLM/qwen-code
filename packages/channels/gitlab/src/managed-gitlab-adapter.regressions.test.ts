/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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

  function createAdapter(
    baseUrl: string,
    plane: ControlPlane,
    logs: string[],
  ): ManagedGitlabAdapter {
    const deps: ManagedGitlabAdapterDeps = {
      createClient: (settings) => createManagedGitlabClient(settings),
      lock: async () => async () => {},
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
      pollLoop: false,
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
      lastTodoId: 0,
      dispatchedTodos: [],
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
    expect(pageRequests.filter((url) => url.includes('page=2')).length).toBe(2);
    await adapter.disconnect();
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
