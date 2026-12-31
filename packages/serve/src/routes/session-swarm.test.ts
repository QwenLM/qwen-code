/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { Server } from 'node:http';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import { ClientMcpSenderRegistry } from '../acp-http/client-mcp-sender-registry.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { SWARM_MCP_SERVER_NAME, getSwarmOrchestrator } from '../swarm/index.js';
import { resolveSseAdmissionCaps } from '../daemon-status.js';
import { getSseOccupancy } from '../sse-occupancy.js';
import {
  readSwarmDreamConsolidationConfig,
  readSwarmDreamStopPolicy,
  readSwarmEnabled,
  readSwarmKvCacheWarmingConfig,
  registerSessionSwarmRoutes,
} from './session-swarm.js';

const execFileAsync = promisify(execFile);

function createRuntime(opts: {
  id: string;
  cwd: string;
  baseDir: string;
  primary: boolean;
  trusted: boolean;
  sessions: string[];
}): WorkspaceRuntime {
  const sessionSet = new Set(opts.sessions);
  const registry = new ClientMcpSenderRegistry();
  return {
    workspaceId: opts.id,
    workspaceCwd: opts.cwd,
    sessionRuntimeBaseDir: opts.baseDir,
    primary: opts.primary,
    trusted: opts.trusted,
    generationGuard: createWorkspaceGenerationGuard(),
    clientMcpSenderRegistry: registry,
    bridge: {
      hasSession: vi.fn((id: string) => sessionSet.has(id)),
      listSessions: vi.fn(() => [...sessionSet]),
      spawnOrAttach: vi.fn(
        async (req: {
          workspaceCwd: string;
          initialCwd?: { path: string };
        }) => {
          if (req.workspaceCwd !== opts.cwd)
            throw new Error('Wrong workspace binding');
          const sid = `worker-${opts.id}-${sessionSet.size}`;
          sessionSet.add(sid);
          return {
            sessionId: sid,
            workspaceCwd: req.workspaceCwd,
            currentCwd: req.initialCwd
              ? await fs.realpath(req.initialCwd.path)
              : opts.cwd,
          };
        },
      ),
      addSessionRuntimeMcpServer: vi.fn(async () => ({
        added: true,
        toolCount: 5,
      })),
      removeSessionRuntimeMcpServer: vi.fn(async () => ({ removed: true })),
      sendPrompt: vi.fn(async () => ({ stopReason: 'end_turn' })),
      subscribeEvents: vi.fn(() => ({
        [Symbol.asyncIterator]: () => ({
          next: async () => ({ value: undefined, done: true }),
        }),
      })),
      cancelSession: vi.fn(async () => {}),
      closeSession: vi.fn(async () => {}),
      getSessionSummary: vi.fn((id: string) => {
        if (!sessionSet.has(id)) {
          throw new SessionNotFoundError(id);
        }
        return { modelId: 'qwen-test' };
      }),
    },
  } as unknown as WorkspaceRuntime;
}

describe('session-swarm routes', () => {
  let tmpDir: string;
  let server: Server;
  let baseUrl: string;
  let secondaryRuntime: WorkspaceRuntime;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-swarm-routes-'));
    const primaryCwd = path.join(tmpDir, 'primary');
    const secondaryCwd = path.join(tmpDir, 'secondary');
    const untrustedCwd = path.join(tmpDir, 'untrusted');
    await fs.mkdir(primaryCwd, { recursive: true });
    await fs.mkdir(secondaryCwd, { recursive: true });
    await fs.mkdir(untrustedCwd, { recursive: true });

    const primary = createRuntime({
      id: 'ws-primary',
      cwd: primaryCwd,
      baseDir: path.join(tmpDir, 'state-primary'),
      primary: true,
      trusted: true,
      sessions: ['sess-primary'],
    });
    const secondary = createRuntime({
      id: 'ws-secondary',
      cwd: secondaryCwd,
      baseDir: path.join(tmpDir, 'state-secondary'),
      primary: false,
      trusted: true,
      sessions: ['sess-secondary'],
    });
    secondaryRuntime = secondary;
    const untrusted = createRuntime({
      id: 'ws-untrusted',
      cwd: untrustedCwd,
      baseDir: path.join(tmpDir, 'state-untrusted'),
      primary: false,
      trusted: false,
      sessions: ['sess-untrusted'],
    });

    const workspaceRegistry = createWorkspaceRegistry([
      primary,
      secondary,
      untrusted,
    ]);

    const app = express();
    app.use(express.json());
    registerSessionSwarmRoutes(app, {
      workspaceRegistry,
      mutate: () => (_req, _res, next) => next(),
      isSwarmEnabledFor: () => true,
    });

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('serves activate, snapshot, post, and stop scoped strictly to the session owner', async () => {
    // Unknown session fails closed (404), never falls back to primary
    const unknownRes = await fetch(`${baseUrl}/session/sess-unknown/swarm`);
    expect(unknownRes.status).toBe(404);

    // Untrusted workspace fails closed (403)
    const untrustedRes = await fetch(`${baseUrl}/session/sess-untrusted/swarm`);
    expect(untrustedRes.status).toBe(403);

    // Before activation -> not_found
    const beforeRes = await fetch(`${baseUrl}/session/sess-secondary/swarm`);
    expect(beforeRes.status).toBe(200);
    expect(await beforeRes.json()).toMatchObject({
      state: 'not_found',
      unchanged: false,
      swarm: null,
    });

    // Activate on secondary workspace session
    const activateRes = await fetch(
      `${baseUrl}/session/sess-secondary/swarm/activate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Secondary Swarm' }),
      },
    );
    expect(activateRes.status).toBe(200);
    const activated = (await activateRes.json()) as {
      state: string;
      etag: string;
      swarm: { title: string };
    };
    expect(activated.state).toBe('live');
    expect(activated.swarm.title).toBe('Secondary Swarm');

    // Primary session remains isolated (not_found)
    const primaryRes = await fetch(`${baseUrl}/session/sess-primary/swarm`);
    expect(await primaryRes.json()).toMatchObject({ state: 'not_found' });

    // ETag unchanged short-circuit works
    const unchangedRes = await fetch(
      `${baseUrl}/session/sess-secondary/swarm?etag=${encodeURIComponent(activated.etag)}`,
    );
    expect(await unchangedRes.json()).toMatchObject({
      state: 'live',
      unchanged: true,
    });

    // Post to public board
    const postRes = await fetch(
      `${baseUrl}/session/sess-secondary/swarm/post`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Kickoff note' }),
      },
    );
    expect(postRes.status).toBe(200);
    expect(await postRes.json()).toMatchObject({ seq: 1, head: 1 });

    // Stop swarm
    const stopRes = await fetch(
      `${baseUrl}/session/sess-secondary/swarm/stop`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    expect(stopRes.status).toBe(200);
    expect(await stopRes.json()).toEqual({ stopped: true });
  });

  it('validates and forwards optional budget on POST /session/:id/swarm/activate', async () => {
    const badRes = await fetch(
      `${baseUrl}/session/sess-secondary/swarm/activate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Bad Budget',
          budget: { maxTokens: -10 },
        }),
      },
    );
    expect(badRes.status).toBe(400);
    expect(await badRes.json()).toMatchObject({
      code: 'invalid_swarm_budget',
    });

    const unknownKeyRes = await fetch(
      `${baseUrl}/session/sess-secondary/swarm/activate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Unknown Budget Key',
          budget: { max_tokens: 50_000 },
        }),
      },
    );
    expect(unknownKeyRes.status).toBe(400);
    expect(await unknownKeyRes.json()).toMatchObject({
      code: 'invalid_swarm_budget',
    });

    const okRes = await fetch(
      `${baseUrl}/session/sess-secondary/swarm/activate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Budgeted Swarm',
          budget: { maxTokens: 50_000, maxCostUsd: 2.5 },
        }),
      },
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toMatchObject({
      state: 'live',
      swarm: { title: 'Budgeted Swarm' },
    });

    await fetch(`${baseUrl}/session/sess-secondary/swarm/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
  });

  it('rejects stale panel mutations after the coordinator switches Swarms', async () => {
    const url = `${baseUrl}/session/sess-secondary/swarm`;
    const send = (op: string, swarmId: string) =>
      fetch(`${url}/${op}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          swarmId,
          memberName: 'reviewer',
          text: 'private',
        }),
      });
    expect((await send('activate', 'first')).status).toBe(200);
    expect((await send('stop', 'first')).status).toBe(200);
    expect((await send('activate', 'second')).status).toBe(200);
    for (const action of ['post', 'direct', 'stop']) {
      const result = await send(action, 'first');
      expect(result.status).toBe(409);
      expect(await result.json()).toMatchObject({ code: 'swarm_changed' });
    }
    expect(await (await fetch(url)).json()).toMatchObject({
      state: 'live',
      swarm: { swarmId: 'second' },
      head: 0,
    });
    expect((await send('stop', 'second')).status).toBe(200);
  });

  it('runs full live HTTP + SSE + real git worktree + first-party MCP lifecycle', async () => {
    const repoDir = path.join(tmpDir, 'git-repo');
    const stateDir = path.join(tmpDir, 'git-state');
    await fs.mkdir(repoDir, { recursive: true });
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: repoDir,
    });
    await execFileAsync('git', ['config', 'user.name', 'Test'], {
      cwd: repoDir,
    });
    await fs.writeFile(path.join(repoDir, 'README.md'), '# demo\n');
    await execFileAsync('git', ['add', '.'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    const gitRuntime = createRuntime({
      id: 'ws-git',
      cwd: repoDir,
      baseDir: stateDir,
      primary: true,
      trusted: true,
      sessions: ['coord-git'],
    });
    const app = express();
    app.use(express.json());
    registerSessionSwarmRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([gitRuntime]),
      sseAdmissionCaps: resolveSseAdmissionCaps({ maxSseConnections: 1 }),
      mutate: () => (_req, _res, next) => next(),
      isSwarmEnabledFor: () => true,
    });
    const liveServer = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = liveServer.address() as { port: number };
    const url = `http://127.0.0.1:${addr.port}`;
    const sseAbort = new AbortController();

    try {
      expect(
        (
          await fetch(`${url}/session/unknown/swarm/activate`, {
            method: 'POST',
          })
        ).status,
      ).toBe(404);
      expect((await fetch(`${url}/session/unknown/swarm/events`)).status).toBe(
        404,
      );
      await expect(
        fs.stat(path.join(stateDir, 'swarms', 'unknown')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      // Zero MCP attached before explicit activation
      expect(
        gitRuntime.clientMcpSenderRegistry.hasSession(
          SWARM_MCP_SERVER_NAME,
          'coord-git',
        ),
      ).toBe(false);

      // Connect SSE stream
      const sseEvents: Array<{ v?: number; reason?: string }> = [];
      const res = await fetch(`${url}/session/coord-git/swarm/events`, {
        signal: sseAbort.signal,
      });
      expect(res.status).toBe(200);
      const sseTask = (async () => {
        const reader = res.body!.getReader();
        const dec = new TextDecoder();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          for (const line of dec.decode(value).split('\n')) {
            if (line.startsWith('data: ')) {
              sseEvents.push(
                JSON.parse(line.slice(6)) as { v?: number; reason?: string },
              );
            }
          }
        }
      })().catch(() => {});
      const extra = await fetch(`${url}/session/coord-git/swarm/events`, {
        signal: sseAbort.signal,
      });
      expect(extra.status).toBe(503);
      expect(extra.headers.get('retry-after')).toBe('5');

      // Activate Swarm -> attaches first-party MCP on-demand
      const act = await fetch(`${url}/session/coord-git/swarm/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Live Git Swarm' }),
      });
      expect(act.status).toBe(200);
      expect(
        gitRuntime.clientMcpSenderRegistry.hasFirstPartySession(
          SWARM_MCP_SERVER_NAME,
          'coord-git',
        ),
      ).toBe(true);

      // Spawn worker with workspace: "share" -> creates REAL git worktree
      const mcp = gitRuntime.clientMcpSenderRegistry.lookup(
        SWARM_MCP_SERVER_NAME,
      )!;
      const addRes = (await mcp(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'swarm',
            arguments: {
              action: 'add',
              name: 'coder',
              brief: 'Update README',
              workspace: 'share',
            },
          },
        },
        { sessionId: 'coord-git' },
      )) as { result: { isError?: boolean; content: Array<{ text: string }> } };
      expect(addRes.result.isError).toBeUndefined();

      const { stdout: wtAfterAdd } = await execFileAsync(
        'git',
        ['worktree', 'list'],
        { cwd: repoDir },
      );
      expect(wtAfterAdd.trim().split('\n')).toHaveLength(2);

      const readPublicBoard = async () => {
        const res = await fetch(`${url}/session/coord-git/swarm`);
        expect(res.status).toBe(200);
        const { head, posts } = (await res.json()) as {
          head: number;
          posts: unknown[];
        };
        return { head, posts };
      };
      const before = await readPublicBoard();
      expect(before.posts).toHaveLength(1);
      const dmRes = await fetch(`${url}/session/coord-git/swarm/direct`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ memberName: 'coder', text: 'Private ping' }),
      });
      expect(dmRes.status).toBe(200);
      expect(await readPublicBoard()).toEqual(before);

      // Kill worker -> removes REAL git worktree
      const killRes = (await mcp(
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'swarm',
            arguments: { action: 'kill', name: 'coder' },
          },
        },
        { sessionId: 'coord-git' },
      )) as { result: { content: Array<{ text: string }> } };
      expect(killRes.result.content[0]?.text).toContain(
        'isolated worktree removed',
      );
      const { stdout: wtAfterKill } = await execFileAsync(
        'git',
        ['worktree', 'list'],
        { cwd: repoDir },
      );
      expect(wtAfterKill.trim().split('\n')).toHaveLength(1);

      // Stop Swarm -> detaches MCP cleanly
      const stopRes = await fetch(`${url}/session/coord-git/swarm/stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(stopRes.status).toBe(200);
      expect(
        gitRuntime.clientMcpSenderRegistry.hasSession(
          SWARM_MCP_SERVER_NAME,
          'coord-git',
        ),
      ).toBe(false);

      expect(getSseOccupancy().bySurface.restEvents).toBe(1);
      gitRuntime.generationGuard!.close();
      await sseTask;
      expect(getSseOccupancy().bySurface.restEvents).toBe(0);
      expect(sseEvents.every((e) => e.v === 1)).toBe(true);
      expect(sseEvents.map((e) => e.reason)).toEqual(
        expect.arrayContaining([
          'activated',
          'workers_added',
          'direct_message_sent',
          'worker_killed',
          'stopped',
        ]),
      );
    } finally {
      sseAbort.abort();
      await new Promise<void>((r) => liveServer.close(() => r()));
    }
  });

  it('fails closed with 403 swarm_disabled when experimental.swarm is off, while still allowing an active Swarm to stop', async () => {
    const cwd = path.join(tmpDir, 'gated-ws');
    await fs.mkdir(cwd, { recursive: true });
    const gatedRuntime = createRuntime({
      id: 'ws-gated',
      cwd,
      baseDir: path.join(tmpDir, 'state-gated'),
      primary: true,
      trusted: true,
      sessions: ['sess-gated'],
    });
    let enabled = false;
    const app = express();
    app.use(express.json());
    registerSessionSwarmRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([gatedRuntime]),
      mutate: () => (_req, _res, next) => next(),
      isSwarmEnabledFor: () => enabled,
    });
    const gatedServer = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = gatedServer.address() as { port: number };
    const url = `http://127.0.0.1:${addr.port}`;

    try {
      // Disabled by default -> every endpoint fails closed with 403 swarm_disabled
      const snapOff = await fetch(`${url}/session/sess-gated/swarm`);
      expect(snapOff.status).toBe(403);
      expect(await snapOff.json()).toMatchObject({ code: 'swarm_disabled' });

      const actOff = await fetch(`${url}/session/sess-gated/swarm/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Blocked Swarm' }),
      });
      expect(actOff.status).toBe(403);
      expect(await actOff.json()).toMatchObject({ code: 'swarm_disabled' });
      expect(
        gatedRuntime.clientMcpSenderRegistry.hasSession(
          SWARM_MCP_SERVER_NAME,
          'sess-gated',
        ),
      ).toBe(false);

      const eventsOff = await fetch(`${url}/session/sess-gated/swarm/events`);
      expect(eventsOff.status).toBe(403);

      const stopIdleOff = await fetch(`${url}/session/sess-gated/swarm/stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(stopIdleOff.status).toBe(403);

      // Turn on immediately (no restart) -> activate works
      enabled = true;
      const actOn = await fetch(`${url}/session/sess-gated/swarm/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Opted-In Swarm' }),
      });
      expect(actOn.status).toBe(200);

      // Turn back off while active -> stop still tears down the live Swarm cleanly
      enabled = false;
      const stopActiveOff = await fetch(
        `${url}/session/sess-gated/swarm/stop`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        },
      );
      expect(stopActiveOff.status).toBe(200);
      expect(await stopActiveOff.json()).toEqual({ stopped: true });
      expect(
        gatedRuntime.clientMcpSenderRegistry.hasSession(
          SWARM_MCP_SERVER_NAME,
          'sess-gated',
        ),
      ).toBe(false);
    } finally {
      await new Promise<void>((r) => gatedServer.close(() => r()));
    }
  });

  it('validates and persists budgetTokens on POST /session/:id/swarm/activate', async () => {
    const invalidRes = await fetch(
      `${baseUrl}/session/sess-secondary/swarm/activate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Bad Budget', budgetTokens: 0 }),
      },
    );
    expect(invalidRes.status).toBe(400);
    expect(await invalidRes.json()).toMatchObject({
      code: 'invalid_budget_tokens',
    });

    const okRes = await fetch(
      `${baseUrl}/session/sess-secondary/swarm/activate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Budgeted Swarm', budgetTokens: 25_000 }),
      },
    );
    expect(okRes.status).toBe(200);
    const activated = (await okRes.json()) as {
      usage?: { budgetTokens: number | null; totalOutputTokens: number };
    };
    expect(activated.usage?.budgetTokens).toBe(25_000);
    expect(activated.usage?.totalOutputTokens).toBe(0);

    await fetch(`${baseUrl}/session/sess-secondary/swarm/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
  });

  it('validates and applies opt-in kvCacheWarming on POST /session/:id/swarm/activate', async () => {
    const unknownKeyRes = await fetch(
      `${baseUrl}/session/sess-secondary/swarm/activate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Bad KV Field',
          kvCacheWarming: { enabled: true, bogus: 1 },
        }),
      },
    );
    expect(unknownKeyRes.status).toBe(400);
    expect(await unknownKeyRes.json()).toMatchObject({
      code: 'invalid_kv_cache_warming',
    });

    const badIntervalRes = await fetch(
      `${baseUrl}/session/sess-secondary/swarm/activate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Too Fast KV',
          kvCacheWarming: { enabled: true, intervalMs: 500 },
        }),
      },
    );
    expect(badIntervalRes.status).toBe(400);
    expect(await badIntervalRes.json()).toMatchObject({
      code: 'invalid_kv_cache_warming',
    });

    const okRes = await fetch(
      `${baseUrl}/session/sess-secondary/swarm/activate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Warmed Swarm',
          kvCacheWarming: {
            enabled: true,
            intervalMs: 120_000,
            minContextTokens: 40_000,
          },
        }),
      },
    );
    expect(okRes.status).toBe(200);
    const snap = (await okRes.json()) as { swarmId: string };
    const status = await getSwarmOrchestrator(secondaryRuntime).getStatus(
      snap.swarmId,
      'coordinator',
    );
    expect(status.kvCacheWarming).toMatchObject({
      enabled: true,
      intervalMs: 120_000,
      minContextTokens: 40_000,
    });

    await fetch(`${baseUrl}/session/sess-secondary/swarm/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
  });

  it('validates optional dreamConsolidation overrides on activate', async () => {
    const unknownKeyRes = await fetch(
      `${baseUrl}/session/sess-secondary/swarm/activate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Bad Dream Key',
          dreamConsolidation: { enabled: true, bogus: 1 },
        }),
      },
    );
    expect(unknownKeyRes.status).toBe(400);
    expect(await unknownKeyRes.json()).toMatchObject({
      code: 'invalid_dream_consolidation',
    });

    const badMaxRes = await fetch(
      `${baseUrl}/session/sess-secondary/swarm/activate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Bad Dream Max',
          dreamConsolidation: { enabled: true, maxEntries: 999 },
        }),
      },
    );
    expect(badMaxRes.status).toBe(400);
    expect(await badMaxRes.json()).toMatchObject({
      code: 'invalid_dream_consolidation',
    });

    const okRes = await fetch(
      `${baseUrl}/session/sess-secondary/swarm/activate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Dream Opt-In Swarm',
          dreamConsolidation: { enabled: true, maxEntries: 12 },
        }),
      },
    );
    expect(okRes.status).toBe(200);

    await fetch(`${baseUrl}/session/sess-secondary/swarm/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
  });
});

describe('readSwarmEnabled, readSwarmKvCacheWarmingConfig & readSwarmDreamStopPolicy', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-swarm-settings-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const writeWorkspace = async (
    experimental: Record<string, unknown>,
    memory?: Record<string, unknown>,
  ): Promise<WorkspaceRuntime> => {
    const cwd = path.join(tmpDir, 'ws');
    await fs.mkdir(path.join(cwd, '.qwen'), { recursive: true });
    await fs.writeFile(
      path.join(cwd, '.qwen', 'settings.json'),
      JSON.stringify({
        experimental,
        ...(memory ? { memory } : {}),
      }),
    );
    await fs.writeFile(path.join(cwd, '.qwen', '.env'), 'SWARM_PROBE=blue\n');
    return {
      workspaceCwd: cwd,
      trusted: true,
      env: {
        mode: 'runtime-overlay',
        overlayKeys: [],
        effectiveEnv: { ...process.env, HOME: path.join(tmpDir, 'home') },
      },
    } as unknown as WorkspaceRuntime;
  };

  it('reads the switch without exporting the workspace env to the daemon', async () => {
    expect(readSwarmEnabled(await writeWorkspace({ swarm: false }))).toBe(
      false,
    );
    expect(process.env['SWARM_PROBE']).toBeUndefined();

    expect(readSwarmEnabled(await writeWorkspace({ swarm: true }))).toBe(true);
    expect(process.env['SWARM_PROBE']).toBeUndefined();
  });

  it('reads experimental.swarmKvCacheWarming opt-in settings without exporting .env and fails closed on invalid bounds', async () => {
    expect(
      readSwarmKvCacheWarmingConfig(await writeWorkspace({ swarm: true })),
    ).toBeUndefined();

    expect(
      readSwarmKvCacheWarmingConfig(
        await writeWorkspace({
          swarm: true,
          swarmKvCacheWarming: {
            enabled: true,
            intervalMs: 180_000,
            minContextTokens: 48_000,
          },
        }),
      ),
    ).toEqual({
      enabled: true,
      intervalMs: 180_000,
      minContextTokens: 48_000,
    });
    expect(process.env['SWARM_PROBE']).toBeUndefined();

    expect(
      readSwarmKvCacheWarmingConfig(
        await writeWorkspace({
          swarm: true,
          swarmKvCacheWarming: { enabled: true, intervalMs: 10 },
        }),
      ),
    ).toEqual({ enabled: false });
  });

  it('reads experimental.swarmDreamConsolidation and memory.enableTeamMemory stop policy without exporting .env and fails closed on invalid bounds', async () => {
    const defaultRuntime = await writeWorkspace({ swarm: true });
    expect(readSwarmDreamConsolidationConfig(defaultRuntime)).toBeUndefined();
    expect(readSwarmDreamStopPolicy(defaultRuntime)).toEqual({
      swarmEnabled: true,
      teamMemoryEnabled: false,
    });

    const enabledRuntime = await writeWorkspace(
      {
        swarm: true,
        swarmDreamConsolidation: { enabled: true, maxEntries: 15 },
      },
      { enableTeamMemory: true },
    );
    expect(readSwarmDreamConsolidationConfig(enabledRuntime)).toEqual({
      enabled: true,
      maxEntries: 15,
    });
    expect(readSwarmDreamStopPolicy(enabledRuntime)).toEqual({
      swarmEnabled: true,
      teamMemoryEnabled: true,
      dreamConfig: { enabled: true, maxEntries: 15 },
    });
    expect(process.env['SWARM_PROBE']).toBeUndefined();

    const invalidRuntime = await writeWorkspace(
      {
        swarm: true,
        swarmDreamConsolidation: { enabled: true, maxEntries: 0 },
      },
      { enableTeamMemory: true },
    );
    expect(readSwarmDreamConsolidationConfig(invalidRuntime)).toEqual({
      enabled: false,
    });
    expect(readSwarmDreamStopPolicy(invalidRuntime)).toEqual({
      swarmEnabled: true,
      teamMemoryEnabled: true,
      dreamConfig: { enabled: false },
    });
  });
});
