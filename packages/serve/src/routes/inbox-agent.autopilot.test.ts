/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, {
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tagListener } from '../local-control/listener-identity.js';
import type { InboxEvent } from '../inbox/events.js';
import { computePrEventId } from '../inbox/runtime-adapter.js';
import * as fx from '../inbox/inbox-fixtures.test-helper.js';
import { registerInboxAgentRoutes } from './inbox-agent.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';

const { gh, mkRt, mkSum } = fx;

describe('Inbox Agent Autopilot HTTP routes', () => {
  const closers: Array<() => Promise<void>> = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function start(opts?: {
    enabled?: boolean;
    persistEnabled?: (enabled: boolean) => Promise<void>;
    withAutopilot?: boolean;
    events?: InboxEvent[];
    rt?: WorkspaceRuntime;
    effectiveEnabled?: (userEnabled: boolean) => boolean;
    strictGate?: RequestHandler;
    readSidecarPrs?: () => Promise<undefined>;
    getConfig?: () =>
      | {
          enabled?: boolean;
          intervalMs?: number;
          settleMs?: number;
          maxActionsPerTick?: number;
        }
      | undefined;
  }) {
    const u = gh(901);
    const evId = computePrEventId('ws-1', 's-merged', u);
    const rt =
      opts?.rt ??
      mkRt({
        workspaceId: 'ws-1',
        workspaceCwd: '/ws/1',
        primary: true,
        sessions: [
          mkSum({
            sessionId: 's-merged',
            workspaceCwd: '/ws/1',
            prs: [
              {
                number: 901,
                url: u,
                state: 'merged',
                source: 'create',
                activity: {
                  observedAt: '2026-12-20T00:00:00Z',
                  mergeable: 'mergeable',
                },
              },
            ],
          }),
        ],
      });
    const events: InboxEvent[] = opts?.events ?? [
      {
        id: evId,
        version: 'v1',
        kind: 'pr_merged_cleanup',
        workspaceId: 'ws-1',
        sessionId: 's-merged',
        summary: 'PR #901 merged',
        occurredAt: 100_000,
      },
    ];
    const archiveSession = vi.fn(async () => ({ ok: true as const }));
    const unarchiveSession = vi.fn(async () => ({ ok: true as const }));
    let configEnabled = opts?.enabled ?? false;
    const effectiveEnabled = opts?.effectiveEnabled ?? ((v: boolean) => v);
    const strictGateCalls = vi.fn();
    const strictGate: RequestHandler =
      opts?.strictGate ??
      ((req, res, next) => {
        strictGateCalls(req, res, next);
        next();
      });
    const app = express();
    app.use(express.json());
    const handle = registerInboxAgentRoutes(app, {
      runtimeToken: 'tok',
      strictGate,
      events: () => events,
      config: () => ({
        env: { K: 'sec' },
        modelProviders: {
          openai: [
            {
              id: 'gpt-4o-mini',
              name: 'GPT-4o mini',
              envKey: 'K',
              baseUrl: 'https://api.example/v1',
            },
          ],
        },
      }),
      registry: {
        list: () => [rt],
        getByWorkspaceId: (id) => (id === 'ws-1' ? rt : undefined),
      },
      executorDeps: {
        now: () => 500_000,
        getTrustedRuntime: (id) => (id === 'ws-1' ? rt : undefined),
        isEventVersionCurrent: (id, ver) =>
          events.some((e) => e.id === id && e.version === ver),
        isSessionIdle: async () => true,
        hasActivePrWatch: async () => false,
        archiveSession,
        unarchiveSession,
        dispatchPrompt: async () => ({ ok: true }),
      },
      inspectorOptions: {
        collectPrWatches: async () => new Map(),
        readSidecarPrs: opts?.readSidecarPrs ?? (async () => undefined),
      },
      ...(opts?.withAutopilot === false
        ? {}
        : {
            autopilot: {
              getConfig:
                opts?.getConfig ??
                (() => ({
                  enabled: effectiveEnabled(configEnabled),
                  intervalMs: 60_000,
                  settleMs: 120_000,
                  maxActionsPerTick: 10,
                })),
              ...(opts?.persistEnabled
                ? {
                    persistEnabled: async (next) => {
                      await opts.persistEnabled!(next);
                      configEnabled = next;
                    },
                  }
                : {}),
              now: () => 500_000,
            },
          }),
    });
    const server = app.listen(0, '127.0.0.1');
    tagListener(server, { kind: 'primary' });
    await new Promise<void>((r) => server.once('listening', r));
    closers.push(async () => {
      await handle.stop();
      await new Promise<void>((r) => server.close(() => r()));
    });
    const port = (server.address() as { port: number }).port;
    const req = (
      method: string,
      suffix: string,
      body?: unknown,
      token: string | null = 'tok',
    ) =>
      fetch(`http://127.0.0.1:${port}/daemon/inbox/agent${suffix}`, {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    return { req, handle, archiveSession, unarchiveSession, strictGateCalls };
  }

  it('enforces primary credential, strict body validation, fail-closed 503/500, and end-to-end toggle + auto-archive + undo anti-bounce', async () => {
    // 503 when autopilot is not mounted
    const noAuto = await start({ withAutopilot: false });
    expect(
      (await noAuto.req('PATCH', '/autopilot', { enabled: true })).status,
    ).toBe(503);
    const getNoAuto = await (await noAuto.req('GET', '')).json();
    expect(getNoAuto.autopilot).toBeUndefined();

    // 503 when persistEnabled is unavailable
    const noPersist = await start({ persistEnabled: undefined });
    expect(
      (await noPersist.req('PATCH', '/autopilot', { enabled: true })).status,
    ).toBe(503);

    // Full path with persistence
    const persist = vi
      .fn<(enabled: boolean) => Promise<void>>()
      .mockRejectedValueOnce(new Error('EACCES'))
      .mockResolvedValue(undefined);
    const { req, handle, archiveSession, strictGateCalls } = await start({
      enabled: false,
      persistEnabled: persist,
    });

    // 403 without primary token
    expect(
      (await req('PATCH', '/autopilot', { enabled: true }, null)).status,
    ).toBe(403);
    // 400 on invalid / extra fields
    for (const bad of [{}, { enabled: 'true' }, { enabled: true, extra: 1 }]) {
      expect((await req('PATCH', '/autopilot', bad)).status).toBe(400);
    }

    // 500 on persistence failure keeps enabled=false
    expect((await req('PATCH', '/autopilot', { enabled: true })).status).toBe(
      500,
    );
    expect((await (await req('GET', '')).json()).autopilot.enabled).toBe(false);

    // 200 on toggle true persists and enables autopilot
    const onRes = await req('PATCH', '/autopilot', { enabled: true });
    expect(onRes.status).toBe(200);
    expect((await onRes.json()).autopilot.enabled).toBe(true);
    expect(persist).toHaveBeenLastCalledWith(true);

    // Run one background tick -> archives s-merged with source='autopilot'
    const tickRes = await handle.autopilot!.runTick();
    expect(tickRes).toHaveLength(1);
    expect(tickRes[0]).toMatchObject({
      status: 'succeeded',
      source: 'autopilot',
      sessionId: 's-merged',
    });
    const stateAfter = await (await req('GET', '')).json();
    expect(stateAfter.autopilot.autoArchivedCount).toBe(1);
    expect(stateAfter.audit[0]).toMatchObject({
      source: 'autopilot',
      status: 'succeeded',
      canUndo: true,
    });

    // Undo via HTTP prevents re-archiving on subsequent tick
    const undoRes = await req('POST', '/undo', {
      executionId: tickRes[0]!.executionId,
    });
    expect(undoRes.status).toBe(200);
    expect((await handle.autopilot!.runTick()).length).toBe(0);
    expect(archiveSession).toHaveBeenCalledTimes(1);
    expect(strictGateCalls).toHaveBeenCalled();
  });

  it('runs every inbox route behind strictGate and never persists when the gate rejects', async () => {
    const persist = vi.fn(async () => undefined);
    const gate = vi.fn((_req: Request, res: Response) => {
      res.status(403).json({ error: 'blocked by strict gate' });
    });
    const blocked = await start({
      enabled: false,
      persistEnabled: persist,
      strictGate: gate as unknown as RequestHandler,
    });
    const attempts: Array<[string, string, unknown]> = [
      ['GET', '', undefined],
      ['POST', '', { modelServiceId: 'gpt-4o-mini' }],
      ['POST', '/execute', { actionIds: ['x'], confirmed: true }],
      ['POST', '/undo', { executionId: 'x' }],
      ['PATCH', '/autopilot', { enabled: true }],
    ];
    for (const [method, suffix, body] of attempts) {
      expect((await blocked.req(method, suffix, body)).status).toBe(403);
    }
    expect(gate).toHaveBeenCalledTimes(attempts.length);
    expect(persist).not.toHaveBeenCalled();
  });

  it('returns 409 when higher-priority system settings keep autopilot disabled after PATCH', async () => {
    const persist = vi.fn(async () => undefined);
    const { req, handle } = await start({
      enabled: false,
      persistEnabled: persist,
      effectiveEnabled: () => false,
    });
    const res = await req('PATCH', '/autopilot', { enabled: true });
    expect(res.status).toBe(409);
    expect((await (await req('GET', '')).json()).autopilot.enabled).toBe(false);
    expect(await handle.autopilot!.runTick()).toEqual([]);
    expect(persist).toHaveBeenCalledWith(true);
  });

  it('skips archiving fail-closed through route wiring when external settings disable autopilot during lock-inner revalidation', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'inbox-route-ext-disable-'));
    tempDirs.push(dir);
    const settingsPath = join(dir, 'settings.json');
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        serve: { inboxAutopilot: { enabled: true, settleMs: 120_000 } },
      }),
    );

    const readConfig = vi.fn(() => {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as {
        serve?: {
          inboxAutopilot?: { enabled?: boolean; settleMs?: number };
        };
      };
      return parsed.serve?.inboxAutopilot;
    });

    let sidecarCalls = 0;
    let resolvePaused!: () => void;
    const paused = new Promise<void>((r) => {
      resolvePaused = r;
    });
    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => {
      releaseGate = r;
    });

    const { handle, archiveSession } = await start({
      getConfig: readConfig,
      readSidecarPrs: async () => {
        sidecarCalls += 1;
        // Call #1 is tick initial inspection; call #2 is lock-inner revalidation.
        if (sidecarCalls === 2) {
          resolvePaused();
          await gate;
        }
        return undefined;
      },
    });

    const tick = handle.autopilot!.runTick();
    await paused;
    // External settings edit with no PATCH / no AbortSignal.
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        serve: { inboxAutopilot: { enabled: false, settleMs: 120_000 } },
      }),
    );
    releaseGate();

    const results = await tick;
    expect(archiveSession).not.toHaveBeenCalled();
    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe('skipped_stale');

    // Control: with settings remaining enabled, the same route wiring archives 1
    // and lock-inner revalidation reads live config at most twice (entry + post-inspect).
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        serve: { inboxAutopilot: { enabled: true, settleMs: 120_000 } },
      }),
    );
    readConfig.mockClear();
    const control = await start({ getConfig: readConfig });
    // Ignore start() boot config read, measure runTick() + validator reads only.
    readConfig.mockClear();
    const controlResults = await control.handle.autopilot!.runTick();
    expect(controlResults).toHaveLength(1);
    expect(controlResults[0]?.status).toBe('succeeded');
    expect(control.archiveSession).toHaveBeenCalledTimes(1);
    // 1 tick config read + 2 validator reads (entry enabled+settleMs, post-inspect enabled);
    // start() already armed the timer, so runTick's finally does not reschedule/read again.
    expect(readConfig).toHaveBeenCalledTimes(3);
  });
});
