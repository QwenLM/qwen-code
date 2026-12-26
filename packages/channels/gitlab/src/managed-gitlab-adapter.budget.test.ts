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
} from '@qwen-code/channel-base';
import type { GitlabTodo } from './gitlab-protocol.js';
import {
  ManagedGitlabAdapter,
  type ManagedGitlabAdapterDeps,
} from './managed-gitlab-adapter.js';
import { createManagedGitlabClient } from './managed-gitlab-deps.js';
import {
  SKIPPED_TODOS_LIMIT,
  computeTodoScanSignature,
} from './managed-state.js';

vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

function makeTodo(id: number, projectPath = 'Owner/Repo'): GitlabTodo {
  return {
    id,
    action_name: 'mentioned',
    target_type: 'Issue',
    body: `@qwen-bot please check #${id}`,
    target_url: `https://gitlab.example.com/${projectPath}/-/issues/42#note_${1000 + id}`,
    state: 'pending',
    project: {
      id: 1,
      path_with_namespace: projectPath,
      web_url: `https://gitlab.example.com/${projectPath}`,
    },
    author: { id: 2, username: 'Alice' },
    target: { id: 3, iid: 42, title: `Title ${id}` },
  };
}

class ControlPlane implements ManagedChannelControlPlane {
  destinationKey = 'cp|t1|gl|budget|w1|.';
  admitted: ManagedInboundEvent[] = [];

  async register(): Promise<void> {}
  async disconnect(): Promise<void> {}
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
  async claimDeliveries(): Promise<ManagedClaimedDelivery[]> {
    return [];
  }
  async receipt(): Promise<{ state: string }> {
    return { state: 'delivered' };
  }
}

describe('ManagedGitlabAdapter skippedTodos bounds and >10k scan budget', () => {
  let prevHome: string | undefined;
  let qwenHome: string;
  let cwd: string;
  let server: Server | undefined;

  beforeEach(() => {
    prevHome = process.env['QWEN_HOME'];
    qwenHome = mkdtempSync(join(tmpdir(), 'gitlab-budget-home-'));
    cwd = mkdtempSync(join(tmpdir(), 'gitlab-budget-ws-'));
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
        handler({ method: req.method ?? 'GET', url: req.url ?? '', body }, res);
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
      log: (line) => logs.push(line),
    };
    return new ManagedGitlabAdapter({
      name: 'gl-budget',
      cwd,
      config: {
        token: 'glpat-budget-token',
        baseUrl,
        allowedProjects: ['owner/repo'],
        allowedUsers: ['alice'],
        groupPolicy: 'allowlist',
        action_prompt_template: { mentioned: 'Todo %todo_id%' },
      },
      controlPlane: plane,
      deps,
      pollLoop: false,
    });
  }

  it('prunes skippedTodos absent from the pending listing and caps length to newest SKIPPED_TODOS_LIMIT', async () => {
    let todos: GitlabTodo[] = [];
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
          'x-total': String(sorted.length),
        });
        res.end(JSON.stringify(slice));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: `unexpected ${req.url}` }));
    });

    const plane = new ControlPlane();
    const logs: string[] = [];
    const adapter = createAdapter(baseUrl, plane, logs);
    await adapter.connect();
    await adapter.tick(); // initialize cursor at 0

    // Seed SKIPPED_TODOS_LIMIT + 5 policy-skipped todos (disallowed project).
    const totalSkipped = SKIPPED_TODOS_LIMIT + 5;
    todos = Array.from({ length: totalSkipped }, (_, i) =>
      makeTodo(i + 1, 'Other/Project'),
    );
    const skipLogCount = () =>
      logs.filter((line) => line.includes('is not allowed')).length;

    await adapter.tick();
    expect(plane.admitted).toEqual([]);
    expect(skipLogCount()).toBe(totalSkipped);
    const afterFirst = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(afterFirst.cursor.skippedTodos).toHaveLength(SKIPPED_TODOS_LIMIT);
    expect(afterFirst.cursor.skippedTodos[0]).toBe(6);
    expect(afterFirst.cursor.skippedTodos.at(-1)).toBe(totalSkipped);

    // Next poll re-classifies only the 5 oldest overflow entries (no thrashing
    // of the 2,000 newest cached IDs).
    await adapter.tick();
    expect(skipLogCount()).toBe(totalSkipped + 5);
    const afterSecond = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(afterSecond.cursor.skippedTodos).toHaveLength(SKIPPED_TODOS_LIMIT);
    expect(afterSecond.cursor.skippedTodos[0]).toBe(6);

    // Remove all but 3 todos from GitLab pending list: absent IDs are pruned
    // and the remaining overflow IDs now fit in the bounded ledger.
    todos = [
      makeTodo(2, 'Other/Project'),
      makeTodo(10, 'Other/Project'),
      makeTodo(totalSkipped, 'Other/Project'),
    ];
    await adapter.tick();
    const afterPrune = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(afterPrune.cursor.skippedTodos).toEqual([2, 10, totalSkipped]);

    // All remaining pending todos are now cached and not re-logged.
    const countBeforeSteady = skipLogCount();
    await adapter.tick();
    expect(skipLogCount()).toBe(countBeforeSteady);

    // Clearing pending todos completely empties skippedTodos.
    todos = [];
    await adapter.tick();
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).cursor.skippedTodos,
    ).toEqual([]);
    await adapter.disconnect();
  });

  it('rolls back pruned skippedTodos and lastScanSignature in memory when persist fails', async () => {
    const first = new ManagedGitlabAdapter({
      name: 'gl-rollback',
      cwd,
      config: {
        token: 'glpat-rollback-token',
        baseUrl: 'https://gitlab.example.com',
        allowedProjects: ['owner/repo'],
        allowedUsers: ['alice'],
        groupPolicy: 'allowlist',
        action_prompt_template: { mentioned: 'Todo %todo_id%' },
      },
      controlPlane: new ControlPlane(),
      deps: {
        createClient: async () => ({
          resolveIdentity: async () => 'qwen-bot',
          listPendingTodos: async (opts) => {
            const items = pendingList;
            opts?.onScanSignature?.(reportedSig);
            return items;
          },
          getTargetDescription: async () => '',
          createNote: async () => ({ id: '1' }),
          markTodoDone: async () => {},
          disconnect: () => {},
        }),
        lock: async () => async () => {},
        log: (line) => logs.push(line),
      },
      pollLoop: false,
    });
    const logs: string[] = [];
    let pendingList: GitlabTodo[] = [];
    let reportedSig: string | undefined = undefined;

    await first.connect();
    await first.tick(); // init

    // Record one skipped todo and a scan signature.
    pendingList = [makeTodo(10, 'Other/Project')];
    reportedSig = computeTodoScanSignature(pendingList);
    await first.tick();
    expect(JSON.parse(readFileSync(first.stateFile, 'utf8')).cursor).toEqual({
      initialized: true,
      initialTodoId: 0,
      lastTodoId: 10,
      dispatchedTodos: [],
      skippedTodos: [10],
      lastScanSignature: reportedSig,
    });

    // Fail persist on the next tick when todo 10 disappears and signature clears.
    const store = (first as unknown as { store: { save: () => void } }).store;
    const origSave = store.save.bind(store);
    store.save = () => {
      throw new Error('ENOSPC');
    };
    pendingList = [];
    reportedSig = undefined;
    await first.tick();
    expect(
      logs.some((line) => line.includes('could not persist skipped todo')),
    ).toBe(true);

    // Restore persist: next tick still sees in-memory [10] and prunes + saves cleanly.
    store.save = origSave;
    await first.tick();
    expect(JSON.parse(readFileSync(first.stateFile, 'utf8')).cursor).toEqual({
      initialized: true,
      initialTodoId: 0,
      lastTodoId: 10,
      dispatchedTodos: [],
      skippedTodos: [],
    });
    await first.disconnect();
  });

  it('skips steady-state confirmation scans without X-Total using persisted lastScanSignature and still aborts bracketed completions', async () => {
    let todos: GitlabTodo[] = Array.from({ length: 420 }, (_, i) =>
      makeTodo(i + 1, 'Other/Project'),
    );
    let includeTotal = false;
    let totalGets = 0;
    let bracketedMutationStage = -1;
    const pageCounts: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    const markedDone: number[] = [];

    const baseUrl = await startGitlab((req, res) => {
      if (req.method === 'GET' && req.url === '/api/v4/user') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 1, username: 'qwen-bot' }));
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/api/v4/todos?')) {
        totalGets += 1;
        const page = Number(
          new URL(req.url, 'https://gitlab.invalid').searchParams.get('page'),
        );
        pageCounts[page] = (pageCounts[page] ?? 0) + 1;
        if (bracketedMutationStage === 0 && page === 5 && pageCounts[5] === 1) {
          // Real completion on page 2 shifts todo 20 up from page 5 to page 4.
          todos = todos.filter((todo) => todo.id !== 300);
          bracketedMutationStage = 1;
        } else if (
          bracketedMutationStage === 1 &&
          page === 4 &&
          pageCounts[4] === 2
        ) {
          // Transient head insertion shifts page 4 back to its original slice.
          todos = [...todos, makeTodo(422, 'Owner/Repo')];
          bracketedMutationStage = 2;
        } else if (
          bracketedMutationStage === 2 &&
          page === 1 &&
          pageCounts[1] === 3
        ) {
          // Transient head completion restores page 1 before final recheck.
          todos = todos.filter((todo) => todo.id !== 422);
          bracketedMutationStage = 3;
        }
        const sorted = [...todos].sort((a, b) => b.id - a.id);
        const slice = sorted.slice((page - 1) * 100, page * 100);
        const hasNext = sorted.length > page * 100;
        const headers: Record<string, string> = {
          'content-type': 'application/json',
          'x-next-page': hasNext ? String(page + 1) : '',
        };
        if (includeTotal) headers['x-total'] = String(sorted.length);
        res.writeHead(200, headers);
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

    // Tick 1 (init, 5 pages, no X-Total): no saved signature yet -> 2 scans (4N = 20 GETs).
    await adapter.tick();
    expect(totalGets).toBe(20);
    const expectedSteadySig = computeTodoScanSignature(
      [...todos].sort((a, b) => b.id - a.id),
    );
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).cursor
        .lastScanSignature,
    ).toBe(expectedSteadySig);

    // Tick 2 (steady state): first scan matches lastScanSignature -> skips confirmation (2N = 10 GETs).
    totalGets = 0;
    await adapter.tick();
    expect(totalGets).toBe(10);

    // Restart preserves persisted lastScanSignature -> still 2N = 10 GETs.
    await adapter.disconnect();
    const restarted = createAdapter(baseUrl, plane, logs);
    await restarted.connect();
    totalGets = 0;
    await restarted.tick();
    expect(totalGets).toBe(10);

    // New allowed todo 421 changes signature -> confirmation scan runs (4N = 20 GETs),
    // admits and marks 421 done, and persists the post-mark-done signature so the
    // following steady-state tick immediately drops back to 2N = 10 GETs.
    todos = [...todos, makeTodo(421, 'Owner/Repo')];
    totalGets = 0;
    await restarted.tick();
    expect(totalGets).toBe(20);
    expect(plane.admitted.map((event) => event.platformEventId)).toEqual([
      'gitlab:todo:421',
    ]);
    expect(markedDone).toEqual([421]);
    expect(
      JSON.parse(readFileSync(restarted.stateFile, 'utf8')).cursor
        .lastScanSignature,
    ).toBe(expectedSteadySig);

    totalGets = 0;
    await restarted.tick();
    expect(totalGets).toBe(10);

    // Even with a persisted steady-state signature, a bracketed completion produces
    // a truncated first scan (missing todo 20) that mismatches lastScanSignature,
    // triggers confirmation, and aborts fail-safe.
    for (const key of Object.keys(pageCounts)) pageCounts[Number(key)] = 0;
    totalGets = 0;
    bracketedMutationStage = 0;
    await restarted.tick();
    expect(totalGets).toBe(20);
    expect(
      logs.some((line) => line.includes('across confirmation scans')),
    ).toBe(true);
    expect(
      JSON.parse(readFileSync(restarted.stateFile, 'utf8')).cursor
        .lastScanSignature,
    ).toBe(expectedSteadySig);

    // When X-Total returns, stale lastScanSignature is cleared.
    bracketedMutationStage = -1;
    includeTotal = true;
    totalGets = 0;
    await restarted.tick();
    expect(totalGets).toBe(10);
    expect(
      JSON.parse(readFileSync(restarted.stateFile, 'utf8')).cursor
        .lastScanSignature,
    ).toBeUndefined();
    await restarted.disconnect();
  });

  it('skips confirmation in createManagedGitlabClient only on exact lastScanSignature match', async () => {
    let requests = 0;
    const baseUrl = await startGitlab((req, res) => {
      if (req.url === '/api/v4/todos?state=pending&per_page=100&page=1') {
        requests += 1;
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-next-page': '2',
        });
        res.end(JSON.stringify([{ id: 3 }, { id: 2 }]));
        return;
      }
      if (req.url === '/api/v4/todos?state=pending&per_page=100&page=2') {
        requests += 1;
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-next-page': '',
        });
        res.end(JSON.stringify([{ id: 1 }]));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{}');
    });

    const client = await createManagedGitlabClient({
      token: 'glpat-client-test',
      baseUrl,
      pollInterval: 60_000,
      pollIntervalRewritten: false,
      actionPromptTemplates: { mentioned: 'Todo %todo_id%' },
    });

    let reportedSig: string | undefined;
    const first = await client.listPendingTodos({
      onScanSignature: (sig) => {
        reportedSig = sig;
      },
    });
    expect(first).toEqual([{ id: 3 }, { id: 2 }, { id: 1 }]);
    expect(reportedSig).toBe(
      computeTodoScanSignature([{ id: 3 }, { id: 2 }, { id: 1 }]),
    );
    // 2 pages * 2 (boundary rechecks) * 2 scans = 8 GETs
    expect(requests).toBe(8);

    // Matching lastScanSignature skips the second scan (4 GETs).
    requests = 0;
    let secondSig: string | undefined;
    const second = await client.listPendingTodos({
      lastScanSignature: reportedSig,
      onScanSignature: (sig) => {
        secondSig = sig;
      },
    });
    expect(second).toEqual([{ id: 3 }, { id: 2 }, { id: 1 }]);
    expect(secondSig).toBe(reportedSig);
    expect(requests).toBe(4);

    // Non-matching lastScanSignature still runs confirmation (8 GETs).
    requests = 0;
    await client.listPendingTodos({
      lastScanSignature: '0'.repeat(64),
    });
    expect(requests).toBe(8);
    client.disconnect();
  });
});
