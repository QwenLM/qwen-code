/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EventBus,
  SubscriberLimitExceededError,
  type BridgeEvent,
  type EventBusSubscriberDiagnostic,
} from '@qwen-code/acp-bridge/eventBus';

const telemetrySpies = vi.hoisted(() => ({
  addDaemonRequestAttribute: vi.fn(),
  emitDaemonLog: vi.fn(),
  setDaemonTelemetryWorkspace: vi.fn(),
}));

vi.mock('@qwen-code/qwen-code-core/telemetry/daemon-tracing.js', async () => {
  const actual = await vi.importActual<
    typeof import('@qwen-code/qwen-code-core/telemetry/daemon-tracing.js')
  >('@qwen-code/qwen-code-core/telemetry/daemon-tracing.js');
  return {
    ...actual,
    addDaemonRequestAttribute: telemetrySpies.addDaemonRequestAttribute,
    emitDaemonLog: telemetrySpies.emitDaemonLog,
  };
});

vi.mock('../server/telemetry.js', async () => {
  const actual = await vi.importActual<typeof import('../server/telemetry.js')>(
    '../server/telemetry.js',
  );
  return {
    ...actual,
    setDaemonTelemetryWorkspace: telemetrySpies.setDaemonTelemetryWorkspace,
  };
});

import { SessionNotFoundError } from '../acp-session-bridge.js';
import { bearerAuth } from '../auth.js';
import { AuditActivity } from '../server/audit-activity.js';
import {
  installAccessAuditMiddleware,
  type AccessAuditRecord,
} from '../server/access-audit.js';
import type { DaemonLogger } from '../daemon-logger.js';
import { DaemonDrainingError } from '../server/session-archive.js';
import { MAX_SELECTOR_CHARS } from '../workspace-route-runtime.js';
import { getSseOccupancy } from '../sse-occupancy.js';
import { createSubSessionPrepareCoordinator } from '../sub-session-prepare.js';
import {
  createVirtualSubagentSessionId,
  type VirtualSubagentSessions,
} from '../virtual-subagent-sessions.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerSseEventsRoutes } from './sse-events.js';
import {
  MAX_SUBSCRIPTIONS_PER_MUX_STREAM,
  MUX_STREAM_TOKEN_HEADER,
} from './sse-events-multiplex.js';

type VirtualSubagentSubscribeOptions = Parameters<
  VirtualSubagentSessions['subscribe']
>[2];

interface TestSessionBus {
  readonly sessionId: string;
  readonly bus: EventBus;
  readonly epoch: string;
  activeSubscribers: number;
  subscribeCalls: Array<{
    lastEventId?: number;
    epoch?: string;
    maxQueued?: number;
    clientId?: string;
    snapshot?: boolean;
    hasDiagnostic?: boolean;
  }>;
}

function createFakeRuntime(opts: {
  workspaceCwd: string;
  workspaceId: string;
  primary?: boolean;
  trusted?: boolean;
  sessions?: Map<string, TestSessionBus>;
  customSubscribe?: (
    sessionId: string,
    subOpts: { signal?: AbortSignal },
  ) => AsyncIterable<BridgeEvent>;
}): WorkspaceRuntime {
  const sessions = opts.sessions ?? new Map<string, TestSessionBus>();
  return {
    workspaceCwd: opts.workspaceCwd,
    workspaceId: opts.workspaceId,
    sessionRuntimeBaseDir: opts.workspaceCwd,
    primary: opts.primary === true,
    trusted: opts.trusted !== false,
    bridge: {
      hasSession: (id: string) => sessions.has(id),
      getSessionSummary: (id: string) => {
        if (!sessions.has(id)) throw new SessionNotFoundError(id);
        return { sessionId: id };
      },
      getSessionEventEpoch: (id: string) => {
        const s = sessions.get(id);
        if (!s) throw new SessionNotFoundError(id);
        return s.epoch;
      },
      subscribeEvents: (
        id: string,
        subOpts?: {
          signal?: AbortSignal;
          lastEventId?: number;
          epoch?: string;
          maxQueued?: number;
          clientId?: string;
          snapshot?: boolean;
          onSubscriberDiagnostic?: (d: unknown) => boolean;
        },
      ): AsyncIterable<BridgeEvent> => {
        if (opts.customSubscribe) {
          return opts.customSubscribe(id, subOpts ?? {});
        }
        const entry = sessions.get(id);
        if (!entry) throw new SessionNotFoundError(id);
        entry.subscribeCalls.push({
          lastEventId: subOpts?.lastEventId,
          epoch: subOpts?.epoch,
          maxQueued: subOpts?.maxQueued,
          clientId: subOpts?.clientId,
          snapshot: subOpts?.snapshot,
          hasDiagnostic: subOpts?.onSubscriberDiagnostic !== undefined,
        });
        const upstream = entry.bus.subscribe({
          signal: subOpts?.signal,
          lastEventId: subOpts?.lastEventId,
          epoch: subOpts?.epoch,
          maxQueued: subOpts?.maxQueued,
          ...(subOpts?.snapshot ? { snapshot: true } : {}),
          ...(subOpts?.onSubscriberDiagnostic
            ? {
                onSubscriberDiagnostic: subOpts.onSubscriberDiagnostic as never,
              }
            : {}),
        });
        entry.activeSubscribers += 1;
        return {
          [Symbol.asyncIterator]() {
            const it = upstream[Symbol.asyncIterator]();
            let decremented = false;
            const release = () => {
              if (decremented) return;
              decremented = true;
              entry.activeSubscribers = Math.max(
                0,
                entry.activeSubscribers - 1,
              );
            };
            subOpts?.signal?.addEventListener('abort', release, { once: true });
            return {
              async next() {
                try {
                  const res = await it.next();
                  if (res.done) release();
                  return res;
                } catch (err) {
                  release();
                  throw err;
                }
              },
              async return() {
                release();
                return (
                  (await it.return?.()) ?? { done: true, value: undefined }
                );
              },
            };
          },
        };
      },
    },
  } as unknown as WorkspaceRuntime;
}

function makeSessionBus(sessionId: string): TestSessionBus {
  const bus = new EventBus(64, 16);
  return {
    sessionId,
    bus,
    epoch: bus.epoch,
    activeSubscribers: 0,
    subscribeCalls: [],
  };
}

interface ParsedSseFrame {
  raw: string;
  data?: Record<string, unknown>;
}

async function openMuxStream(baseUrl: string): Promise<{
  res: Response;
  streamId: string;
  streamToken: string;
  controller: AbortController;
  frames: ParsedSseFrame[];
  waitForFrame: (
    predicate: (frame: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
  close: () => Promise<void>;
}> {
  const controller = new AbortController();
  const res = await fetch(`${baseUrl}/events/multiplex`, {
    headers: { Accept: 'text/event-stream' },
    signal: controller.signal,
  });
  expect(res.status).toBe(200);
  const streamId = res.headers.get('x-qwen-sse-stream-id') ?? '';
  const streamToken =
    res.headers.get(MUX_STREAM_TOKEN_HEADER.toLowerCase()) ?? '';
  expect(streamId).toMatch(/^[a-f0-9-]{36}$/i);
  expect(streamToken.length).toBeGreaterThanOrEqual(32);

  const frames: ParsedSseFrame[] = [];
  const waiters: Array<() => void> = [];
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();

  const pump = (async () => {
    let buf = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let idx = buf.indexOf('\n\n');
        while (idx !== -1) {
          const raw = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLines = raw
            .split('\n')
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).trimStart());
          if (dataLines.length === 0) {
            // Record comment/heartbeat frames too, so liveness is observable.
            frames.push({ raw });
            for (const w of waiters.splice(0)) w();
          }
          if (dataLines.length > 0) {
            try {
              const parsed = JSON.parse(dataLines.join('\n')) as Record<
                string,
                unknown
              >;
              frames.push({ raw, data: parsed });
              for (const w of waiters.splice(0)) w();
            } catch {
              frames.push({ raw });
            }
          }
          idx = buf.indexOf('\n\n');
        }
      }
    } catch {
      /* aborted */
    }
  })();

  const waitForFrame = async (
    predicate: (frame: Record<string, unknown>) => boolean,
    timeoutMs = 3_000,
  ): Promise<Record<string, unknown>> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      for (const f of frames) {
        if (f.data && predicate(f.data)) return f.data;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 25);
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    throw new Error(
      `Timed out waiting for mux frame; saw ${frames.length} frames: ${JSON.stringify(frames.map((f) => f.data))}`,
    );
  };

  const close = async () => {
    controller.abort();
    await reader.cancel().catch(() => {});
    await pump.catch(() => {});
  };

  return {
    res,
    streamId,
    streamToken,
    controller,
    frames,
    waitForFrame,
    close,
  };
}

async function waitForCondition(
  check: () => boolean,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

describe('multiplexed REST SSE routes (/events/multiplex)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
    telemetrySpies.addDaemonRequestAttribute.mockClear();
    telemetrySpies.emitDaemonLog.mockClear();
    telemetrySpies.setDaemonTelemetryWorkspace.mockClear();
  });

  async function startServer(opts: {
    runtimes: WorkspaceRuntime[];
    subSessionPrepare?: ReturnType<typeof createSubSessionPrepareCoordinator>;
    maxSseConnections?: number;
    writerIdleTimeoutMs?: number;
    muxHeartbeatIntervalMs?: number;
    daemonLog?: DaemonLogger;
    resolveSubagentSessionRuntime?: Parameters<
      typeof registerSseEventsRoutes
    >[1]['resolveSubagentSessionRuntime'];
    virtualSubagentSessions?: Parameters<
      typeof registerSseEventsRoutes
    >[1]['virtualSubagentSessions'];
    conversationRuntimeActivity?: Parameters<
      typeof registerSseEventsRoutes
    >[1]['conversationRuntimeActivity'];
    auditRecords?: AccessAuditRecord[];
  }) {
    const app = express();
    if (opts.auditRecords) {
      installAccessAuditMiddleware(app, {
        activity: new AuditActivity(),
        getPath: () => 'audit.log',
        write: (record) => opts.auditRecords!.push(record),
      });
    }
    app.use(express.json());
    const registry = createWorkspaceRegistry(opts.runtimes);
    registerSseEventsRoutes(app, {
      bridge: registry.primary.bridge,
      subSessionPrepare: opts.subSessionPrepare,
      workspaceRegistry: registry,
      daemonLog: opts.daemonLog,
      writerIdleTimeoutMs: opts.writerIdleTimeoutMs,
      muxHeartbeatIntervalMs: opts.muxHeartbeatIntervalMs,
      virtualSubagentSessions: opts.virtualSubagentSessions,
      conversationRuntimeActivity: opts.conversationRuntimeActivity,
      sendBridgeError: (res, err) => {
        if (err instanceof SessionNotFoundError) {
          res.status(404).json({
            error: err.message,
            code: 'session_not_found',
          });
          return;
        }
        res.status(500).json({ error: String(err) });
      },
      resolveSubagentSessionRuntime:
        opts.resolveSubagentSessionRuntime ?? (async () => undefined),
      ...(opts.maxSseConnections !== undefined
        ? {
            admissionCaps: {
              aggregate: opts.maxSseConnections,
              byListener: {
                'local-control': undefined,
                primary: undefined,
                'remote-access': undefined,
              },
            },
          }
        : {}),
    });

    const server = http.createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    cleanups.push(async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    return { baseUrl, registry, server };
  }

  it('multiplexes 6 concurrent sessions over 1 SSE slot, routes per-subscription frames, and cleans up occupancy on close', async () => {
    const sessions = new Map<string, TestSessionBus>();
    for (let i = 1; i <= 6; i += 1) {
      sessions.set(`sess-${i}`, makeSessionBus(`sess-${i}`));
    }
    const primary = createFakeRuntime({
      workspaceCwd: '/work/primary',
      workspaceId: 'ws-primary',
      primary: true,
      trusted: true,
      sessions,
    });
    const { baseUrl } = await startServer({ runtimes: [primary] });
    const occupancyBefore = getSseOccupancy();

    const mux = await openMuxStream(baseUrl);
    cleanups.push(mux.close);

    const ready = await mux.waitForFrame((f) => f['type'] === 'mux_ready');
    const readyData = ready['data'] as Record<string, unknown>;
    expect(readyData['streamId']).toBe(mux.streamId);
    // R1-22: pin the body copy of streamToken (the cross-origin fallback path).
    expect(readyData['streamToken']).toBe(mux.streamToken);
    expect(readyData['streamToken']).toMatch(/^[a-f0-9]{64}$/);

    // Subscribe all 6 sessions onto the single physical stream.
    for (let i = 1; i <= 6; i += 1) {
      const subRes = await fetch(
        `${baseUrl}/events/multiplex/${mux.streamId}/subscriptions`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            [MUX_STREAM_TOKEN_HEADER]: mux.streamToken,
          },
          body: JSON.stringify({
            subscriptionId: `sub-${i}`,
            sessionId: `sess-${i}`,
            workspace: '/work/primary',
          }),
        },
      );
      expect(subRes.status).toBe(200);
      const body = (await subRes.json()) as Record<string, unknown>;
      expect(body['eventEpoch']).toBe(sessions.get(`sess-${i}`)!.epoch);
    }

    // 6 logical sessions consume exactly 1 SSE occupancy slot.
    expect(getSseOccupancy().bySurface.restEvents).toBe(
      occupancyBefore.bySurface.restEvents + 1,
    );

    // Publish one unique event per session and verify isolated delivery.
    for (let i = 1; i <= 6; i += 1) {
      sessions.get(`sess-${i}`)!.bus.publish({
        type: 'message_chunk',
        data: { pane: i },
      });
    }
    for (let i = 1; i <= 6; i += 1) {
      const frame = await mux.waitForFrame(
        (f) =>
          f['type'] === 'mux_event' &&
          f['subscriptionId'] === `sub-${i}` &&
          (f['event'] as Record<string, unknown>)['type'] === 'message_chunk',
      );
      expect(frame['sessionId']).toBe(`sess-${i}`);
      expect(
        (
          (frame['event'] as Record<string, unknown>)['data'] as Record<
            string,
            unknown
          >
        )['pane'],
      ).toBe(i);
    }

    // R1-20: negative cross-routing assertion — no pane received any other
    // pane's sessionId or payload.
    const messageFrames = mux.frames.filter(
      (f) =>
        f.data?.['type'] === 'mux_event' &&
        (f.data['event'] as Record<string, unknown>)['type'] ===
          'message_chunk',
    );
    expect(messageFrames).toHaveLength(6);
    for (const f of messageFrames) {
      const subId = String(f.data!['subscriptionId']);
      const paneIdx = Number(subId.replace('sub-', ''));
      expect(f.data!['sessionId']).toBe(`sess-${paneIdx}`);
      expect(
        (
          (f.data!['event'] as Record<string, unknown>)['data'] as Record<
            string,
            unknown
          >
        )['pane'],
      ).toBe(paneIdx);
    }

    // Unsubscribe session 3 dynamically; its subscriber drops immediately
    // while sibling sessions keep receiving events.
    const delRes = await fetch(
      `${baseUrl}/events/multiplex/${mux.streamId}/subscriptions/sub-3`,
      {
        method: 'DELETE',
        headers: { [MUX_STREAM_TOKEN_HEADER]: mux.streamToken },
      },
    );
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({
      removed: true,
      subscriptionId: 'sub-3',
    });
    await waitForCondition(
      () => sessions.get('sess-3')!.activeSubscribers === 0,
    );

    // Duplicate DELETE is idempotent.
    const delAgain = await fetch(
      `${baseUrl}/events/multiplex/${mux.streamId}/subscriptions/sub-3`,
      {
        method: 'DELETE',
        headers: { [MUX_STREAM_TOKEN_HEADER]: mux.streamToken },
      },
    );
    expect(delAgain.status).toBe(200);
    expect(await delAgain.json()).toEqual({
      removed: false,
      subscriptionId: 'sub-3',
    });

    // Sibling session 4 remains live on the same stream.
    sessions.get('sess-4')!.bus.publish({
      type: 'message_chunk',
      data: { afterDelete: true },
    });
    await mux.waitForFrame(
      (f) =>
        f['type'] === 'mux_event' &&
        f['subscriptionId'] === 'sub-4' &&
        (
          (f['event'] as Record<string, unknown>)['data'] as Record<
            string,
            unknown
          >
        )['afterDelete'] === true,
    );

    // Closing the physical stream tears down all remaining subscriptions and
    // releases the single occupancy slot cleanly.
    await mux.close();
    await waitForCondition(
      () =>
        getSseOccupancy().bySurface.restEvents ===
          occupancyBefore.bySurface.restEvents &&
        Array.from(sessions.values()).every((s) => s.activeSubscribers === 0),
    );
  });

  it('counts only known clients for prepare and releases them on DELETE and stream close', async () => {
    const runtime = createFakeRuntime({
      workspaceCwd: '/work/parent',
      workspaceId: 'ws-parent',
      primary: true,
      trusted: true,
      sessions: new Map([['parent', makeSessionBus('parent')]]),
    });
    runtime.bridge.isKnownClientId = (_sessionId, id) => id === 'owner';
    const subSessionPrepare = createSubSessionPrepareCoordinator();
    const connect = vi.spyOn(subSessionPrepare, 'activeStreamConnect');
    const disconnect = vi.spyOn(subSessionPrepare, 'activeStreamDisconnect');
    const { baseUrl } = await startServer({
      runtimes: [runtime],
      subSessionPrepare,
    });
    const mux = await openMuxStream(baseUrl);
    cleanups.push(mux.close);
    const url = `${baseUrl}/events/multiplex/${mux.streamId}/subscriptions`;
    const headers = {
      'Content-Type': 'application/json',
      [MUX_STREAM_TOKEN_HEADER]: mux.streamToken,
    };
    for (const subscriptionId of ['one', 'two', 'unknown']) {
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          sessionId: 'parent',
          subscriptionId,
          clientId: subscriptionId === 'unknown' ? 'unknown' : 'owner',
        }),
      });
      expect(res.status).toBe(200);
    }
    expect(connect).toHaveBeenCalledTimes(2);
    expect(connect).toHaveBeenCalledWith('/work/parent', 'parent', 'owner');
    const removed = await fetch(`${url}/one`, { method: 'DELETE', headers });
    expect(removed.status).toBe(200);
    expect(disconnect).toHaveBeenCalledTimes(1);
    await mux.close();
    await waitForCondition(() => disconnect.mock.calls.length === 2);
    expect(disconnect.mock.calls).toEqual(connect.mock.calls);
  });

  it('enforces multi-workspace isolation and never falls back to primary runtime', async () => {
    const primarySessions = new Map([
      ['s-primary', makeSessionBus('s-primary')],
    ]);
    const secondarySessions = new Map([
      ['s-secondary', makeSessionBus('s-secondary')],
    ]);
    const untrustedSessions = new Map([
      ['s-untrusted', makeSessionBus('s-untrusted')],
    ]);

    const primary = createFakeRuntime({
      workspaceCwd: '/work/primary',
      workspaceId: 'ws-primary',
      primary: true,
      trusted: true,
      sessions: primarySessions,
    });
    const secondary = createFakeRuntime({
      workspaceCwd: '/work/secondary',
      workspaceId: 'ws-secondary',
      primary: false,
      trusted: true,
      sessions: secondarySessions,
    });
    const untrusted = createFakeRuntime({
      workspaceCwd: '/work/untrusted',
      workspaceId: 'ws-untrusted',
      primary: false,
      trusted: false,
      sessions: untrustedSessions,
    });

    const { baseUrl, registry } = await startServer({
      runtimes: [primary, secondary, untrusted],
    });
    const baseEntries = registry.listEntries();
    const primaryGeneration = baseEntries[0]?.current;
    if (!primaryGeneration) throw new Error('primary generation missing');
    vi.spyOn(registry, 'listEntries').mockReturnValue([
      ...baseEntries,
      {
        workspaceId: 'ws-transitioning',
        workspaceCwd: '/work/transitioning',
        primary: false,
        removable: true,
        internal: false,
        registrationIds: ['reg-transitioning'],
        lastGenerationId: 1,
        state: 'transitioning',
        configuredRevision: 'rev-1',
        appliedRevision: null,
        // A live runtime IS present: the 503 must come from the state gate,
        // not from a missing runtime.
        current: { ...primaryGeneration, runtime: primary },
      },
      {
        workspaceId: 'ws-draining',
        workspaceCwd: '/work/draining',
        primary: false,
        removable: true,
        internal: false,
        registrationIds: ['reg-draining'],
        lastGenerationId: 1,
        state: 'draining',
        configuredRevision: 'rev-1',
        appliedRevision: 'rev-1',
        current: { ...primaryGeneration, runtime: primary },
      },
      {
        workspaceId: 'ws-removed',
        workspaceCwd: '/work/removed',
        primary: false,
        removable: true,
        internal: false,
        registrationIds: [],
        lastGenerationId: 1,
        state: 'removed',
        configuredRevision: 'rev-1',
        appliedRevision: 'rev-1',
      },
    ]);

    const mux = await openMuxStream(baseUrl);
    cleanups.push(mux.close);
    await mux.waitForFrame((f) => f['type'] === 'mux_ready');

    const postSub = (body: Record<string, unknown>) =>
      fetch(`${baseUrl}/events/multiplex/${mux.streamId}/subscriptions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MUX_STREAM_TOKEN_HEADER]: mux.streamToken,
        },
        body: JSON.stringify(body),
      });

    // Cross-workspace subscription with secondary workspace selector succeeds.
    const okSecondary = await postSub({
      subscriptionId: 'sub-sec',
      sessionId: 's-secondary',
      workspace: '/work/secondary',
    });
    expect(okSecondary.status).toBe(200);

    // Requesting a primary-only session with secondary workspace fails 404
    // rather than falling back to the primary runtime.
    const wrongWorkspace = await postSub({
      subscriptionId: 'sub-wrong-ws',
      sessionId: 's-primary',
      workspace: '/work/secondary',
    });
    expect(wrongWorkspace.status).toBe(404);
    expect(((await wrongWorkspace.json()) as { code: string }).code).toBe(
      'session_not_found',
    );

    // Unknown workspace selector -> 400 workspace_mismatch (never primary).
    const unknownWs = await postSub({
      subscriptionId: 'sub-unknown-ws',
      sessionId: 's-primary',
      workspace: '/work/does-not-exist',
    });
    expect(unknownWs.status).toBe(400);
    expect(((await unknownWs.json()) as { code: string }).code).toBe(
      'workspace_mismatch',
    );

    // Transitioning, draining, and removed workspaces -> 503 workspace_runtime_unavailable.
    for (const [id, cwd] of [
      ['sub-trans', '/work/transitioning'],
      ['sub-drain', '/work/draining'],
      ['sub-removed', '/work/removed'],
    ]) {
      const inactiveWs = await postSub({
        subscriptionId: id,
        sessionId: 's-primary',
        workspace: cwd,
      });
      expect(inactiveWs.status).toBe(503);
      expect(((await inactiveWs.json()) as { code: string }).code).toBe(
        'workspace_runtime_unavailable',
      );
    }

    // Untrusted secondary workspace -> 403 untrusted_workspace.
    const untrustedWs = await postSub({
      subscriptionId: 'sub-untrusted',
      sessionId: 's-untrusted',
      workspace: '/work/untrusted',
    });
    expect(untrustedWs.status).toBe(403);
    expect(((await untrustedWs.json()) as { code: string }).code).toBe(
      'untrusted_workspace',
    );

    // Omitting workspace resolves via live-session-owner (finds secondary).
    const liveOwner = await postSub({
      subscriptionId: 'sub-live-owner',
      sessionId: 's-secondary',
    });
    expect(liveOwner.status).toBe(200);
  });

  it('redacts workflows on untrusted primary workspace while allowing subscription', async () => {
    const primarySessions = new Map([['s-1', makeSessionBus('s-1')]]);
    const untrustedPrimary = createFakeRuntime({
      workspaceCwd: '/work/untrusted-primary',
      workspaceId: 'ws-primary',
      primary: true,
      trusted: false,
      sessions: primarySessions,
    });
    const { baseUrl } = await startServer({ runtimes: [untrustedPrimary] });
    const mux = await openMuxStream(baseUrl);
    cleanups.push(mux.close);
    await mux.waitForFrame((f) => f['type'] === 'mux_ready');

    const res = await fetch(
      `${baseUrl}/events/multiplex/${mux.streamId}/subscriptions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MUX_STREAM_TOKEN_HEADER]: mux.streamToken,
        },
        body: JSON.stringify({
          subscriptionId: 'sub-primary',
          sessionId: 's-1',
          workspace: '/work/untrusted-primary',
        }),
      },
    );
    expect(res.status).toBe(200);

    primarySessions.get('s-1')!.bus.publish({
      type: 'session_update',
      data: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [
          { name: 'help', description: 'Help' },
          { name: 'workflows', description: 'Run workflow' },
        ],
      },
    });

    const frame = await mux.waitForFrame(
      (f) =>
        f['type'] === 'mux_event' &&
        (f['event'] as Record<string, unknown>)['type'] === 'session_update',
    );
    const data = (frame['event'] as Record<string, unknown>)['data'] as Record<
      string,
      unknown
    >;
    expect(data['availableCommands']).toEqual([
      { name: 'help', description: 'Help' },
    ]);
  });

  it('enforces stream tokens, duplicate ids, subscription caps, and admission limits', async () => {
    const sessions = new Map([['s-1', makeSessionBus('s-1')]]);
    const primary = createFakeRuntime({
      workspaceCwd: '/work/primary',
      workspaceId: 'ws-primary',
      primary: true,
      trusted: true,
      sessions,
    });
    const { baseUrl } = await startServer({
      runtimes: [primary],
      maxSseConnections: 1,
    });

    const mux = await openMuxStream(baseUrl);
    cleanups.push(mux.close);
    await mux.waitForFrame((f) => f['type'] === 'mux_ready');

    // Second physical stream is rejected by maxSseConnections: 1.
    const secondStream = await fetch(`${baseUrl}/events/multiplex`, {
      headers: { Accept: 'text/event-stream' },
    });
    expect(secondStream.status).toBe(503);
    expect(((await secondStream.json()) as { code: string }).code).toBe(
      'sse_connection_limit_exceeded',
    );

    // Wrong token -> 403 on both POST and DELETE.
    const badPost = await fetch(
      `${baseUrl}/events/multiplex/${mux.streamId}/subscriptions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MUX_STREAM_TOKEN_HEADER]: 'wrong-token',
        },
        body: JSON.stringify({ subscriptionId: 'sub-1', sessionId: 's-1' }),
      },
    );
    expect(badPost.status).toBe(403);

    const badDel = await fetch(
      `${baseUrl}/events/multiplex/${mux.streamId}/subscriptions/sub-1`,
      {
        method: 'DELETE',
        headers: { [MUX_STREAM_TOKEN_HEADER]: 'wrong-token' },
      },
    );
    expect(badDel.status).toBe(403);

    // Missing stream -> 404 mux_stream_not_found.
    const unknownStream = await fetch(
      `${baseUrl}/events/multiplex/nonexistent/subscriptions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MUX_STREAM_TOKEN_HEADER]: mux.streamToken,
        },
        body: JSON.stringify({ subscriptionId: 'sub-1', sessionId: 's-1' }),
      },
    );
    expect(unknownStream.status).toBe(404);
    expect(((await unknownStream.json()) as { code: string }).code).toBe(
      'mux_stream_not_found',
    );

    // Duplicate subscriptionId -> 409.
    const firstSub = await fetch(
      `${baseUrl}/events/multiplex/${mux.streamId}/subscriptions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MUX_STREAM_TOKEN_HEADER]: mux.streamToken,
        },
        body: JSON.stringify({ subscriptionId: 'dup-sub', sessionId: 's-1' }),
      },
    );
    expect(firstSub.status).toBe(200);

    const dupSub = await fetch(
      `${baseUrl}/events/multiplex/${mux.streamId}/subscriptions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MUX_STREAM_TOKEN_HEADER]: mux.streamToken,
        },
        body: JSON.stringify({ subscriptionId: 'dup-sub', sessionId: 's-1' }),
      },
    );
    expect(dupSub.status).toBe(409);
    expect(((await dupSub.json()) as { code: string }).code).toBe(
      'duplicate_subscription_id',
    );
  });

  it('isolates per-subscription iterator errors and enforces MAX_SUBSCRIPTIONS_PER_MUX_STREAM', async () => {
    const healthyBus = makeSessionBus('s-healthy');
    const failingRuntime = createFakeRuntime({
      workspaceCwd: '/work/primary',
      workspaceId: 'ws-primary',
      primary: true,
      trusted: true,
      sessions: new Map([['s-healthy', healthyBus]]),
      customSubscribe: (sessionId, subOpts) => {
        if (sessionId === 's-failing') {
          return {
            [Symbol.asyncIterator]() {
              let yielded = false;
              return {
                async next() {
                  if (!yielded) {
                    yielded = true;
                    throw new Error('simulated bus crash');
                  }
                  return { done: true, value: undefined };
                },
              };
            },
          };
        }
        if (sessionId === 's-limit') {
          throw new SubscriberLimitExceededError(16);
        }
        return healthyBus.bus.subscribe({ signal: subOpts.signal });
      },
    });
    // Allow getSessionEventEpoch for s-failing and s-healthy.
    vi.spyOn(failingRuntime.bridge, 'getSessionEventEpoch').mockReturnValue(
      'epoch-shared',
    );

    const { baseUrl } = await startServer({ runtimes: [failingRuntime] });
    const mux = await openMuxStream(baseUrl);
    cleanups.push(mux.close);
    await mux.waitForFrame((f) => f['type'] === 'mux_ready');

    const postSub = (subscriptionId: string, sessionId: string) =>
      fetch(`${baseUrl}/events/multiplex/${mux.streamId}/subscriptions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MUX_STREAM_TOKEN_HEADER]: mux.streamToken,
        },
        body: JSON.stringify({ subscriptionId, sessionId }),
      });

    // SubscriberLimitExceededError maps to 429 + Retry-After.
    const limitRes = await postSub('sub-limit', 's-limit');
    expect(limitRes.status).toBe(429);
    expect(limitRes.headers.get('retry-after')).toBe('5');

    // Attach both a healthy subscription and a failing subscription on the same stream.
    expect((await postSub('sub-ok', 's-healthy')).status).toBe(200);
    expect((await postSub('sub-fail', 's-failing')).status).toBe(200);

    // Failing subscription emits stream_error + mux_subscription_closed only for sub-fail.
    await mux.waitForFrame(
      (f) =>
        f['type'] === 'mux_event' &&
        f['subscriptionId'] === 'sub-fail' &&
        (f['event'] as Record<string, unknown>)['type'] === 'stream_error',
    );
    await mux.waitForFrame(
      (f) =>
        f['type'] === 'mux_subscription_closed' &&
        f['subscriptionId'] === 'sub-fail' &&
        f['reason'] === 'iterator_error',
    );

    // Healthy sibling subscription keeps receiving events without interruption
    // and never receives any error or close frame meant for sub-fail (R1-20).
    healthyBus.bus.publish({
      type: 'message_chunk',
      data: { stillAlive: true },
    });
    await mux.waitForFrame(
      (f) =>
        f['type'] === 'mux_event' &&
        f['subscriptionId'] === 'sub-ok' &&
        (
          (f['event'] as Record<string, unknown>)['data'] as Record<
            string,
            unknown
          >
        )['stillAlive'] === true,
    );
    expect(
      mux.frames.some(
        (f) =>
          f.data?.['subscriptionId'] === 'sub-ok' &&
          (f.data['type'] === 'mux_subscription_closed' ||
            (f.data['type'] === 'mux_event' &&
              (f.data['event'] as Record<string, unknown>)['type'] ===
                'stream_error')),
      ),
    ).toBe(false);

    // Fill up to MAX_SUBSCRIPTIONS_PER_MUX_STREAM (sub-ok is already 1) and
    // verify the 65th subscription is rejected with 429.
    const extraBus = new EventBus(64, 128);
    vi.spyOn(failingRuntime.bridge, 'subscribeEvents').mockImplementation(
      (_id, subOpts) => extraBus.subscribe({ signal: subOpts?.signal }),
    );
    for (let i = 2; i <= MAX_SUBSCRIPTIONS_PER_MUX_STREAM; i += 1) {
      const r = await postSub(`cap-${i}`, 's-healthy');
      expect(r.status).toBe(200);
    }
    const overflow = await postSub('cap-overflow', 's-healthy');
    expect(overflow.status).toBe(429);
    expect(((await overflow.json()) as { code: string }).code).toBe(
      'mux_subscription_limit_exceeded',
    );
  });

  it('replays missed events via lastEventId and emits epoch_reset on epoch mismatch', async () => {
    const sess = makeSessionBus('s-replay');
    sess.bus.publish({ type: 'message_chunk', data: { seq: 1 } });
    sess.bus.publish({ type: 'message_chunk', data: { seq: 2 } });
    sess.bus.publish({ type: 'message_chunk', data: { seq: 3 } });

    const primary = createFakeRuntime({
      workspaceCwd: '/work/primary',
      workspaceId: 'ws-primary',
      primary: true,
      trusted: true,
      sessions: new Map([['s-replay', sess]]),
    });
    const { baseUrl } = await startServer({ runtimes: [primary] });
    const mux = await openMuxStream(baseUrl);
    cleanups.push(mux.close);
    await mux.waitForFrame((f) => f['type'] === 'mux_ready');

    // Incremental resume from lastEventId=1 with matching epoch replays id 2 & 3.
    const res1 = await fetch(
      `${baseUrl}/events/multiplex/${mux.streamId}/subscriptions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MUX_STREAM_TOKEN_HEADER]: mux.streamToken,
        },
        body: JSON.stringify({
          subscriptionId: 'sub-resume',
          sessionId: 's-replay',
          lastEventId: 1,
          epoch: sess.epoch,
        }),
      },
    );
    expect(res1.status).toBe(200);
    const frame2 = await mux.waitForFrame(
      (f) =>
        f['type'] === 'mux_event' &&
        f['subscriptionId'] === 'sub-resume' &&
        (f['event'] as Record<string, unknown>)['id'] === 2,
    );
    expect(
      (
        (frame2['event'] as Record<string, unknown>)['data'] as Record<
          string,
          unknown
        >
      )['seq'],
    ).toBe(2);
    const frame3 = await mux.waitForFrame(
      (f) =>
        f['type'] === 'mux_event' &&
        f['subscriptionId'] === 'sub-resume' &&
        (f['event'] as Record<string, unknown>)['id'] === 3,
    );
    expect(
      (
        (frame3['event'] as Record<string, unknown>)['data'] as Record<
          string,
          unknown
        >
      )['seq'],
    ).toBe(3);
    const sawId1 = mux.frames.some(
      (f) =>
        f.data?.['type'] === 'mux_event' &&
        f.data['subscriptionId'] === 'sub-resume' &&
        (f.data['event'] as Record<string, unknown>)['id'] === 1,
    );
    expect(sawId1).toBe(false);

    // Mismatched epoch triggers state_resync_required (reason: epoch_reset).
    const res2 = await fetch(
      `${baseUrl}/events/multiplex/${mux.streamId}/subscriptions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MUX_STREAM_TOKEN_HEADER]: mux.streamToken,
        },
        body: JSON.stringify({
          subscriptionId: 'sub-stale-epoch',
          sessionId: 's-replay',
          lastEventId: 2,
          epoch: 'epoch-old',
        }),
      },
    );
    expect(res2.status).toBe(200);
    await mux.waitForFrame(
      (f) =>
        f['type'] === 'mux_event' &&
        f['subscriptionId'] === 'sub-stale-epoch' &&
        (f['event'] as Record<string, unknown>)['type'] ===
          'state_resync_required' &&
        (
          (f['event'] as Record<string, unknown>)['data'] as Record<
            string,
            unknown
          >
        )['reason'] === 'epoch_reset',
    );
  });

  it('cancels an in-flight POST subscription when DELETE arrives before attach completes (R1-4)', async () => {
    let releaseSubscribe!: () => void;
    const subscribeGate = new Promise<void>((r) => (releaseSubscribe = r));
    const subscribeSignals: Array<AbortSignal | undefined> = [];
    const bus = new EventBus(64, 16);
    const parentId = '11111111-1111-4111-8111-111111111111';
    const virtualId = createVirtualSubagentSessionId(parentId, 'agent-1');

    const primary = createFakeRuntime({
      workspaceCwd: '/work/primary',
      workspaceId: 'ws-primary',
      primary: true,
      trusted: true,
      sessions: new Map([[parentId, makeSessionBus(parentId)]]),
    });

    const { baseUrl } = await startServer({
      runtimes: [primary],
      resolveSubagentSessionRuntime: async () => primary,
      virtualSubagentSessions: {
        subscribe: async (
          _rt: WorkspaceRuntime,
          _sid: string,
          subOpts: VirtualSubagentSubscribeOptions,
        ) => {
          subscribeSignals.push(subOpts.signal);
          await subscribeGate;
          return bus.subscribe({ signal: subOpts.signal });
        },
      } as unknown as Parameters<
        typeof registerSseEventsRoutes
      >[1]['virtualSubagentSessions'],
    });

    const mux = await openMuxStream(baseUrl);
    cleanups.push(mux.close);
    await mux.waitForFrame((f) => f['type'] === 'mux_ready');

    // Start slow POST attach (blocked inside virtualSubagentSessions.subscribe).
    const postPromise = fetch(
      `${baseUrl}/events/multiplex/${mux.streamId}/subscriptions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MUX_STREAM_TOKEN_HEADER]: mux.streamToken,
        },
        body: JSON.stringify({
          subscriptionId: 'sub-race-cancel',
          sessionId: virtualId,
        }),
      },
    );

    await waitForCondition(() => subscribeSignals.length >= 1);

    // Concurrent DELETE arrives while POST is still awaiting attach.
    const delRes = await fetch(
      `${baseUrl}/events/multiplex/${mux.streamId}/subscriptions/sub-race-cancel`,
      {
        method: 'DELETE',
        headers: { [MUX_STREAM_TOKEN_HEADER]: mux.streamToken },
      },
    );
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({
      removed: true,
      subscriptionId: 'sub-race-cancel',
    });
    expect(subscribeSignals[0]?.aborted).toBe(true);

    // Same id is immediately reusable while the cancelled attach still drains.
    const retryPromise = fetch(
      `${baseUrl}/events/multiplex/${mux.streamId}/subscriptions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MUX_STREAM_TOKEN_HEADER]: mux.streamToken,
        },
        body: JSON.stringify({
          subscriptionId: 'sub-race-cancel',
          sessionId: virtualId,
        }),
      },
    );

    await waitForCondition(() => subscribeSignals.length >= 2);
    expect(subscribeSignals[1]?.aborted).toBe(false);

    // Release both blocked subscribes; only the replacement may attach.
    releaseSubscribe();
    const [postRes, retryRes] = await Promise.all([postPromise, retryPromise]);
    expect(postRes.status).toBe(404);
    expect(((await postRes.json()) as { code: string }).code).toBe(
      'mux_subscription_cancelled',
    );
    expect(retryRes.status).toBe(200);

    bus.publish({ type: 'message_chunk', data: { leaked: false } });
    const replacement = await mux.waitForFrame(
      (f) => f['subscriptionId'] === 'sub-race-cancel',
    );
    expect(replacement).toMatchObject({
      type: 'mux_event',
      event: { type: 'message_chunk', data: { leaked: false } },
    });
    expect(
      mux.frames.filter((f) => f.data?.['subscriptionId'] === 'sub-race-cancel')
        .length,
    ).toBe(1);
  });

  it('returns 404 mux_subscription_cancelled instead of 500 when openSubscription throws AbortError after mid-attach DELETE', async () => {
    let subscribeSignal: AbortSignal | undefined;
    const parentId = '11111111-1111-4111-8111-111111111112';
    const virtualId = createVirtualSubagentSessionId(parentId, 'agent-abort');
    const primary = createFakeRuntime({
      workspaceCwd: '/work/primary',
      workspaceId: 'ws-primary',
      primary: true,
      trusted: true,
      sessions: new Map([[parentId, makeSessionBus(parentId)]]),
    });

    const { baseUrl } = await startServer({
      runtimes: [primary],
      resolveSubagentSessionRuntime: async () => primary,
      virtualSubagentSessions: {
        subscribe: async (
          _rt: WorkspaceRuntime,
          _sid: string,
          subOpts: VirtualSubagentSubscribeOptions,
        ) => {
          subscribeSignal = subOpts.signal;
          await new Promise<void>((_resolve, reject) => {
            subOpts.signal?.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true },
            );
          });
          return undefined;
        },
      } as unknown as Parameters<
        typeof registerSseEventsRoutes
      >[1]['virtualSubagentSessions'],
    });

    const mux = await openMuxStream(baseUrl);
    cleanups.push(mux.close);
    await mux.waitForFrame((f) => f['type'] === 'mux_ready');

    const postPromise = fetch(
      `${baseUrl}/events/multiplex/${mux.streamId}/subscriptions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MUX_STREAM_TOKEN_HEADER]: mux.streamToken,
        },
        body: JSON.stringify({
          subscriptionId: 'sub-abort-throw',
          sessionId: virtualId,
        }),
      },
    );

    await waitForCondition(() => subscribeSignal !== undefined);
    const delRes = await fetch(
      `${baseUrl}/events/multiplex/${mux.streamId}/subscriptions/sub-abort-throw`,
      {
        method: 'DELETE',
        headers: { [MUX_STREAM_TOKEN_HEADER]: mux.streamToken },
      },
    );
    expect(delRes.status).toBe(200);

    const postRes = await postPromise;
    expect(postRes.status).toBe(404);
    expect(((await postRes.json()) as { code: string }).code).toBe(
      'mux_subscription_cancelled',
    );
  });

  it('maps runtime resolution rejections to structured JSON errors instead of HTML 500 (R1-12)', async () => {
    const parentId = '22222222-2222-4222-8222-222222222222';
    const virtualId = createVirtualSubagentSessionId(parentId, 'agent-err');
    const primary = createFakeRuntime({
      workspaceCwd: '/work/primary',
      workspaceId: 'ws-primary',
      primary: true,
      trusted: true,
    });

    let mode: 'not_found' | 'draining' = 'not_found';
    const { baseUrl } = await startServer({
      runtimes: [primary],
      resolveSubagentSessionRuntime: async () => {
        if (mode === 'not_found') {
          throw new SessionNotFoundError(parentId);
        }
        throw new DaemonDrainingError();
      },
    });

    const mux = await openMuxStream(baseUrl);
    cleanups.push(mux.close);
    await mux.waitForFrame((f) => f['type'] === 'mux_ready');

    const res404 = await fetch(
      `${baseUrl}/events/multiplex/${mux.streamId}/subscriptions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MUX_STREAM_TOKEN_HEADER]: mux.streamToken,
        },
        body: JSON.stringify({
          subscriptionId: 'sub-err-404',
          sessionId: virtualId,
        }),
      },
    );
    expect(res404.status).toBe(404);
    expect(res404.headers.get('content-type')).toContain('application/json');
    expect(((await res404.json()) as { code: string }).code).toBe(
      'session_not_found',
    );

    mode = 'draining';
    const res503 = await fetch(
      `${baseUrl}/events/multiplex/${mux.streamId}/subscriptions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MUX_STREAM_TOKEN_HEADER]: mux.streamToken,
        },
        body: JSON.stringify({
          subscriptionId: 'sub-err-503',
          sessionId: virtualId,
        }),
      },
    );
    expect(res503.status).toBe(503);
    expect(res503.headers.get('content-type')).toContain('application/json');
  });

  it('forwards clientId & onSubscriberDiagnostic on virtual subagent and regular subscriptions and emits SSE/workspace telemetry (R1-5, R1-13, R1-16, R1-19)', async () => {
    const parentId = '33333333-3333-4333-8333-333333333333';
    const virtualId = createVirtualSubagentSessionId(parentId, 'agent-diag');
    const primarySessions = new Map([[parentId, makeSessionBus(parentId)]]);
    const primary = createFakeRuntime({
      workspaceCwd: '/work/primary-telemetry',
      workspaceId: 'ws-primary',
      primary: true,
      trusted: true,
      sessions: primarySessions,
    });

    const warnLogs: Array<{ msg: string; meta: unknown }> = [];
    const fakeDaemonLog = {
      info: vi.fn(),
      warn: vi.fn((msg: string, meta?: unknown) => {
        warnLogs.push({ msg, meta });
      }),
      error: vi.fn(),
    } as unknown as DaemonLogger;

    let capturedClientId: string | undefined;
    let capturedDiag:
      | ((d: EventBusSubscriberDiagnostic) => boolean)
      | undefined;
    const virtualBus = new EventBus(64, 16);

    const { baseUrl } = await startServer({
      runtimes: [primary],
      daemonLog: fakeDaemonLog,
      resolveSubagentSessionRuntime: async () => primary,
      virtualSubagentSessions: {
        subscribe: async (
          _rt: WorkspaceRuntime,
          _sid: string,
          subOpts: VirtualSubagentSubscribeOptions,
        ) => {
          capturedClientId = subOpts.clientId;
          capturedDiag = subOpts.onSubscriberDiagnostic;
          return virtualBus.subscribe({ signal: subOpts.signal });
        },
      } as unknown as Parameters<
        typeof registerSseEventsRoutes
      >[1]['virtualSubagentSessions'],
    });

    const mux = await openMuxStream(baseUrl);
    cleanups.push(mux.close);
    await mux.waitForFrame((f) => f['type'] === 'mux_ready');

    // R1-19: stream open records stream_id attribute and emits sse.opened.
    expect(telemetrySpies.addDaemonRequestAttribute).toHaveBeenCalledWith(
      'qwen-code.daemon.sse.stream_id',
      mux.streamId,
    );
    expect(telemetrySpies.emitDaemonLog).toHaveBeenCalledWith(
      'Daemon multiplexed SSE stream opened.',
      expect.objectContaining({
        'qwen-code.daemon.sse.stream_id': mux.streamId,
        'qwen-code.daemon.sse.multiplex': true,
      }),
      { eventName: 'qwen-code.daemon.sse.opened' },
    );

    const subRes = await fetch(
      `${baseUrl}/events/multiplex/${mux.streamId}/subscriptions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MUX_STREAM_TOKEN_HEADER]: mux.streamToken,
        },
        body: JSON.stringify({
          subscriptionId: 'sub-virtual-diag',
          sessionId: virtualId,
          workspace: '/work/primary-telemetry',
          clientId: 'client-web-1',
        }),
      },
    );
    expect(subRes.status).toBe(200);

    // R1-16: selected-runtime path sets daemon telemetry workspace attribution.
    expect(telemetrySpies.setDaemonTelemetryWorkspace).toHaveBeenCalledWith(
      expect.anything(),
      '/work/primary-telemetry',
    );
    // R1-13: virtual subagent subscribe receives clientId.
    expect(capturedClientId).toBe('client-web-1');
    // R1-5: diagnostic callback fires structured warn + OTel log events and returns true.
    expect(capturedDiag).toBeTypeOf('function');
    expect(
      capturedDiag!({
        type: 'slow_client_warning',
        data: {
          queueSize: 200,
          maxQueued: 256,
          lastEventId: 205,
          queuedBytes: 40_000,
          maxQueuedBytes: 2_097_152,
          threshold: 'frames',
          triggerEventType: 'message_chunk',
          triggerEventBytes: 200,
        },
      }),
    ).toBe(true);
    expect(
      capturedDiag!({
        type: 'client_evicted',
        data: {
          reason: 'queue_overflow',
          droppedAfter: 5,
          queueSize: 256,
          maxQueued: 256,
          queuedBytes: 50_000,
          maxQueuedBytes: 2_097_152,
          triggerEventType: 'message_chunk',
          triggerEventBytes: 200,
        },
      }),
    ).toBe(true);
    expect(warnLogs.length).toBeGreaterThanOrEqual(2);
    expect(telemetrySpies.emitDaemonLog).toHaveBeenCalledWith(
      'Daemon multiplexed SSE slow client warning.',
      expect.objectContaining({
        'qwen-code.daemon.sse.stream_id': mux.streamId,
        'qwen-code.daemon.sse.subscription_id': 'sub-virtual-diag',
        'qwen-code.daemon.client_id': 'client-web-1',
        'qwen-code.daemon.sse.queue_size': 200,
        'qwen-code.daemon.sse.threshold': 'frames',
      }),
      { eventName: 'qwen-code.daemon.sse.slow_client_warning' },
    );
    expect(telemetrySpies.emitDaemonLog).toHaveBeenCalledWith(
      'Daemon multiplexed SSE client evicted.',
      expect.objectContaining({
        'qwen-code.daemon.sse.stream_id': mux.streamId,
        'qwen-code.daemon.sse.subscription_id': 'sub-virtual-diag',
        'qwen-code.daemon.sse.event_bus_eviction_reason': 'queue_overflow',
        'qwen-code.daemon.sse.dropped_after_event_id': 5,
      }),
      { eventName: 'qwen-code.daemon.sse.client_evicted' },
    );

    await mux.close();
    await waitForCondition(() =>
      telemetrySpies.emitDaemonLog.mock.calls.some(
        (c) =>
          (c[2] as { eventName?: string } | undefined)?.eventName ===
            'qwen-code.daemon.sse.closed' &&
          (c[1] as Record<string, unknown> | undefined)?.[
            'qwen-code.daemon.sse.stream_id'
          ] === mux.streamId,
      ),
    );
    expect(telemetrySpies.emitDaemonLog).toHaveBeenCalledWith(
      'Daemon multiplexed SSE stream closed.',
      expect.objectContaining({
        'qwen-code.daemon.sse.stream_id': mux.streamId,
        'qwen-code.daemon.sse.slow_warning_count': 1,
      }),
      { eventName: 'qwen-code.daemon.sse.closed' },
    );
  });

  it('isolates event_bus_evicted and session_terminal close reasons per subscription (R1-10)', async () => {
    const healthyBus = makeSessionBus('s-ok');
    const customRuntime = createFakeRuntime({
      workspaceCwd: '/work/primary',
      workspaceId: 'ws-primary',
      primary: true,
      trusted: true,
      sessions: new Map([['s-ok', healthyBus]]),
      customSubscribe: (sessionId, subOpts) => {
        if (sessionId === 's-complete') {
          return (async function* () {
            yield* [];
          })();
        }
        if (sessionId === 's-evict') {
          return (async function* () {
            yield {
              v: 1,
              id: 1,
              type: 'client_evicted',
              data: { reason: 'queue_overflow' },
            } as BridgeEvent;
          })();
        }
        if (sessionId === 's-term') {
          return (async function* () {
            yield {
              v: 1,
              id: 1,
              type: 'session_closed',
              data: {},
            } as BridgeEvent;
          })();
        }
        return healthyBus.bus.subscribe({ signal: subOpts.signal });
      },
    });
    vi.spyOn(customRuntime.bridge, 'getSessionEventEpoch').mockReturnValue(
      'epoch-shared',
    );
    vi.spyOn(customRuntime.bridge, 'getSessionSummary').mockImplementation(
      (id) => ({ sessionId: id }) as never,
    );

    const { baseUrl } = await startServer({ runtimes: [customRuntime] });
    const mux = await openMuxStream(baseUrl);
    cleanups.push(mux.close);
    await mux.waitForFrame((f) => f['type'] === 'mux_ready');

    const postSub = (subscriptionId: string, sessionId: string) =>
      fetch(`${baseUrl}/events/multiplex/${mux.streamId}/subscriptions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MUX_STREAM_TOKEN_HEADER]: mux.streamToken,
        },
        body: JSON.stringify({ subscriptionId, sessionId }),
      });

    expect((await postSub('sub-ok', 's-ok')).status).toBe(200);
    expect((await postSub('sub-evict', 's-evict')).status).toBe(200);
    expect((await postSub('sub-term', 's-term')).status).toBe(200);
    expect((await postSub('sub-complete', 's-complete')).status).toBe(200);
    await mux.waitForFrame(
      (f) =>
        f['type'] === 'mux_subscription_closed' &&
        f['subscriptionId'] === 'sub-complete' &&
        f['reason'] === 'source_complete',
    );

    await mux.waitForFrame(
      (f) =>
        f['type'] === 'mux_subscription_closed' &&
        f['subscriptionId'] === 'sub-evict' &&
        f['reason'] === 'event_bus_evicted',
    );
    await mux.waitForFrame(
      (f) =>
        f['type'] === 'mux_subscription_closed' &&
        f['subscriptionId'] === 'sub-term' &&
        f['reason'] === 'session_terminal',
    );

    // Healthy sibling stays live after both sibling terminations.
    healthyBus.bus.publish({
      type: 'message_chunk',
      data: { afterEvictAndTerm: true },
    });
    await mux.waitForFrame(
      (f) =>
        f['type'] === 'mux_event' &&
        f['subscriptionId'] === 'sub-ok' &&
        (
          (f['event'] as Record<string, unknown>)['data'] as Record<
            string,
            unknown
          >
        )['afterEvictAndTerm'] === true,
    );
  });

  it('delivers writer_idle_timeout eviction via graceful res.end() and releases occupancy (R1-6, R1-10)', async () => {
    const primary = createFakeRuntime({
      workspaceCwd: '/work/primary',
      workspaceId: 'ws-primary',
      primary: true,
      trusted: true,
      sessions: new Map([['s-stall', makeSessionBus('s-stall')]]),
      customSubscribe: (_sessionId, subOpts) => {
        // Stream 512 KiB chunks directly into the response until socket
        // backpressure stalls writes (bypassing EventBus's 2 MiB byte cap).
        const chunk = 'x'.repeat(512 * 1024);
        return (async function* () {
          for (let i = 1; i <= 64 && !subOpts.signal?.aborted; i += 1) {
            yield {
              v: 1,
              id: i,
              type: 'message_chunk',
              data: { chunk, i },
            } as BridgeEvent;
          }
        })();
      },
    });
    vi.spyOn(primary.bridge, 'getSessionEventEpoch').mockReturnValue(
      'epoch-stall',
    );
    const auditRecords: AccessAuditRecord[] = [];
    const { baseUrl } = await startServer({
      runtimes: [primary],
      writerIdleTimeoutMs: 400,
      auditRecords,
    });
    const before = getSseOccupancy();

    // Open via raw Node http.get so we can pause the client socket and fill
    // TCP send buffers to trigger backpressure + writer_idle_timeout.
    const target = new URL(`${baseUrl}/events/multiplex`);
    const { req, res, streamId, streamToken } = await new Promise<{
      req: http.ClientRequest;
      res: http.IncomingMessage;
      streamId: string;
      streamToken: string;
    }>((resolve, reject) => {
      const r = http.get(
        {
          hostname: target.hostname,
          port: target.port,
          path: target.pathname,
          headers: { Accept: 'text/event-stream' },
        },
        (incoming) => {
          resolve({
            req: r,
            res: incoming,
            streamId: String(incoming.headers['x-qwen-sse-stream-id'] ?? ''),
            streamToken: String(
              incoming.headers[MUX_STREAM_TOKEN_HEADER.toLowerCase()] ?? '',
            ),
          });
        },
      );
      r.on('error', reject);
    });
    cleanups.push(async () => {
      req.destroy();
    });

    // Pause reading on the client socket BEFORE attaching the flooding stream.
    res.pause();

    const subRes = await fetch(
      `${baseUrl}/events/multiplex/${streamId}/subscriptions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MUX_STREAM_TOKEN_HEADER]: streamToken,
        },
        body: JSON.stringify({
          subscriptionId: 'sub-stall',
          sessionId: 's-stall',
          workspace: '/work/primary',
        }),
      },
    );
    expect(subRes.status).toBe(200);

    // Wait for writer_idle_timeout reaper (400 ms) to fire and release occupancy.
    await waitForCondition(
      () =>
        getSseOccupancy().bySurface.restEvents === before.bySurface.restEvents,
      5_000,
    );

    // Resume reading: graceful res.end() lets the recovering reader receive
    // the queued client_evicted (writer_idle_timeout) frame and clean EOF.
    const chunks: Buffer[] = [];
    const endedCleanly = await new Promise<boolean>((resolve) => {
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve(true));
      res.on('error', () => resolve(false));
      res.resume();
    });
    const text = Buffer.concat(chunks).toString('utf8');
    expect(endedCleanly).toBe(true);
    expect(text).toContain('"type":"client_evicted"');
    expect(text).toContain('"reason":"writer_idle_timeout"');
    expect(getSseOccupancy().bySurface.restEvents).toBe(
      before.bySurface.restEvents,
    );
    await vi.waitFor(() =>
      expect(auditRecords).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            transport: 'sse',
            outcome: 'closed',
            closeReason: 'writer_idle_timeout',
          }),
        ]),
      ),
    );
  });

  it('emits periodic heartbeat comment frames on an idle multiplexed stream (R2-7)', async () => {
    const primary = createFakeRuntime({
      workspaceCwd: '/work/primary',
      workspaceId: 'ws-primary',
      primary: true,
      trusted: true,
    });
    const { baseUrl } = await startServer({
      runtimes: [primary],
      muxHeartbeatIntervalMs: 40,
    });
    const mux = await openMuxStream(baseUrl);
    cleanups.push(mux.close);
    await mux.waitForFrame((f) => f['type'] === 'mux_ready');
    await waitForCondition(
      () => mux.frames.filter((f) => f.raw.includes(': heartbeat')).length >= 2,
    );
  });

  it('routes an internal runtime through conversationRuntimeActivity and fails closed when it is absent (R2-8)', async () => {
    const parentId = '44444444-4444-4444-8444-444444444444';
    const sess = makeSessionBus(parentId);
    const internal = createFakeRuntime({
      workspaceCwd: '/work/internal',
      workspaceId: 'ws-internal',
      primary: true,
      trusted: true,
      sessions: new Map([[parentId, sess]]),
    });
    (internal as { provenance?: string }).provenance = 'live-conversation';

    let gateRuns = 0;
    const activity = {
      run: async <T>(fn: () => Promise<T>) => {
        gateRuns += 1;
        return fn();
      },
    } as unknown as Parameters<
      typeof registerSseEventsRoutes
    >[1]['conversationRuntimeActivity'];

    const { baseUrl, registry } = await startServer({
      runtimes: [internal],
      conversationRuntimeActivity: activity,
    });
    const internalEntry = vi
      .spyOn(registry, 'getManagedEntryByWorkspaceCwd')
      .mockReturnValue({
        internal: true,
        state: 'active',
        current: { runtime: internal },
      } as never);

    const mux = await openMuxStream(baseUrl);
    cleanups.push(mux.close);
    await mux.waitForFrame((f) => f['type'] === 'mux_ready');

    const ok = await fetch(
      `${baseUrl}/events/multiplex/${mux.streamId}/subscriptions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MUX_STREAM_TOKEN_HEADER]: mux.streamToken,
        },
        body: JSON.stringify({
          subscriptionId: 'sub-internal',
          sessionId: parentId,
          workspace: '/work/internal',
        }),
      },
    );
    expect(ok.status).toBe(200);
    expect(gateRuns).toBe(1);

    for (const state of ['draining', 'removed']) {
      internalEntry.mockReturnValue({
        internal: true,
        state,
        current: { runtime: internal },
      } as never);
      const inactive = await fetch(
        `${baseUrl}/events/multiplex/${mux.streamId}/subscriptions`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            [MUX_STREAM_TOKEN_HEADER]: mux.streamToken,
          },
          body: JSON.stringify({
            subscriptionId: `sub-internal-${state}`,
            sessionId: parentId,
            workspace: '/work/internal',
          }),
        },
      );
      expect(inactive.status).toBe(503);
      expect(((await inactive.json()) as { code: string }).code).toBe(
        'conversation_runtime_unavailable',
      );
    }
    expect(gateRuns).toBe(1);

    // Same internal runtime without the activity gate must fail closed.
    const ungated = await startServer({ runtimes: [internal] });
    vi.spyOn(ungated.registry, 'getManagedEntryByWorkspaceCwd').mockReturnValue(
      {
        internal: true,
        state: 'active',
        current: { runtime: internal },
      } as never,
    );
    const mux2 = await openMuxStream(ungated.baseUrl);
    cleanups.push(mux2.close);
    await mux2.waitForFrame((f) => f['type'] === 'mux_ready');
    const blocked = await fetch(
      `${ungated.baseUrl}/events/multiplex/${mux2.streamId}/subscriptions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MUX_STREAM_TOKEN_HEADER]: mux2.streamToken,
        },
        body: JSON.stringify({
          subscriptionId: 'sub-internal-ungated',
          sessionId: parentId,
          workspace: '/work/internal',
        }),
      },
    );
    expect(blocked.status).toBe(503);
    expect(((await blocked.json()) as { code: string }).code).toBe(
      'conversation_runtime_unavailable',
    );
  });

  it('preserves workflows on a trusted runtime while redacting them on an untrusted one (R2-10)', async () => {
    const sess = makeSessionBus('s-trusted');
    const trusted = createFakeRuntime({
      workspaceCwd: '/work/trusted',
      workspaceId: 'ws-trusted',
      primary: true,
      trusted: true,
      sessions: new Map([['s-trusted', sess]]),
    });
    const { baseUrl } = await startServer({ runtimes: [trusted] });
    const mux = await openMuxStream(baseUrl);
    cleanups.push(mux.close);
    await mux.waitForFrame((f) => f['type'] === 'mux_ready');
    const sub = await fetch(
      `${baseUrl}/events/multiplex/${mux.streamId}/subscriptions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MUX_STREAM_TOKEN_HEADER]: mux.streamToken,
        },
        body: JSON.stringify({
          subscriptionId: 'sub-trusted',
          sessionId: 's-trusted',
          workspace: '/work/trusted',
        }),
      },
    );
    expect(sub.status).toBe(200);
    sess.bus.publish({
      type: 'session_update',
      data: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [
          { name: 'help', description: 'Help' },
          { name: 'workflows', description: 'Run workflow' },
        ],
      },
    });
    const frame = await mux.waitForFrame(
      (f) =>
        f['type'] === 'mux_event' &&
        (f['event'] as Record<string, unknown>)['type'] === 'session_update',
    );
    const data = (frame['event'] as Record<string, unknown>)['data'] as Record<
      string,
      unknown
    >;
    expect(data['availableCommands']).toEqual([
      { name: 'help', description: 'Help' },
      { name: 'workflows', description: 'Run workflow' },
    ]);
  });

  it('rejects every malformed POST field with 400 and its specific code (R2-11)', async () => {
    const sess = makeSessionBus('s-valid');
    const primary = createFakeRuntime({
      workspaceCwd: '/work/primary',
      workspaceId: 'ws-primary',
      primary: true,
      trusted: true,
      sessions: new Map([['s-valid', sess]]),
    });
    const { baseUrl } = await startServer({ runtimes: [primary] });
    const mux = await openMuxStream(baseUrl);
    cleanups.push(mux.close);
    await mux.waitForFrame((f) => f['type'] === 'mux_ready');

    const base = { subscriptionId: 'ok-sub', sessionId: 's-valid' };
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ ...base, subscriptionId: 'a/b' }, 'invalid_subscription_id'],
      [{ ...base, subscriptionId: 'x'.repeat(129) }, 'invalid_subscription_id'],
      [{ ...base, subscriptionId: 7 }, 'invalid_subscription_id'],
      [{ ...base, sessionId: '' }, 'invalid_session_id'],
      [{ ...base, sessionId: 7 }, 'invalid_session_id'],
      [{ ...base, workspace: '' }, 'invalid_workspace_selector'],
      [
        { ...base, workspace: 'x'.repeat(MAX_SELECTOR_CHARS + 1) },
        'invalid_workspace_selector',
      ],
      [{ ...base, workspace: 7 }, 'invalid_workspace_selector'],
      [{ ...base, lastEventId: -1 }, 'invalid_last_event_id'],
      [{ ...base, lastEventId: 'abc' }, 'invalid_last_event_id'],
      [{ ...base, epoch: 7 }, 'invalid_event_epoch'],
      [{ ...base, maxQueued: 1 }, 'invalid_max_queued'],
    ];
    for (const [body, code] of cases) {
      const res = await fetch(
        `${baseUrl}/events/multiplex/${mux.streamId}/subscriptions`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            [MUX_STREAM_TOKEN_HEADER]: mux.streamToken,
          },
          body: JSON.stringify(body),
        },
      );
      const payload = (await res.json()) as { code: string };
      expect([JSON.stringify(body), res.status]).toEqual([
        JSON.stringify(body),
        400,
      ]);
      expect([JSON.stringify(body), payload.code]).toEqual([
        JSON.stringify(body),
        code,
      ]);
    }
  });

  it('rejects a stream token presented to a different stream on both POST and DELETE (R2-12)', async () => {
    const primary = createFakeRuntime({
      workspaceCwd: '/work/primary',
      workspaceId: 'ws-primary',
      primary: true,
      trusted: true,
      sessions: new Map([['s-a', makeSessionBus('s-a')]]),
    });
    const { baseUrl } = await startServer({
      runtimes: [primary],
      maxSseConnections: 4,
    });
    const a = await openMuxStream(baseUrl);
    const b = await openMuxStream(baseUrl);
    cleanups.push(a.close, b.close);
    await a.waitForFrame((f) => f['type'] === 'mux_ready');
    await b.waitForFrame((f) => f['type'] === 'mux_ready');
    expect(a.streamToken).not.toBe(b.streamToken);

    const crossPost = await fetch(
      `${baseUrl}/events/multiplex/${b.streamId}/subscriptions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MUX_STREAM_TOKEN_HEADER]: a.streamToken,
        },
        body: JSON.stringify({ subscriptionId: 'x', sessionId: 's-a' }),
      },
    );
    expect(crossPost.status).toBe(403);

    const ownPost = await fetch(
      `${baseUrl}/events/multiplex/${b.streamId}/subscriptions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MUX_STREAM_TOKEN_HEADER]: b.streamToken,
        },
        body: JSON.stringify({ subscriptionId: 'own', sessionId: 's-a' }),
      },
    );
    expect(ownPost.status).toBe(200);

    const crossDelete = await fetch(
      `${baseUrl}/events/multiplex/${b.streamId}/subscriptions/own`,
      {
        method: 'DELETE',
        headers: { [MUX_STREAM_TOKEN_HEADER]: a.streamToken },
      },
    );
    expect(crossDelete.status).toBe(403);
    const ownDelete = await fetch(
      `${baseUrl}/events/multiplex/${b.streamId}/subscriptions/own`,
      {
        method: 'DELETE',
        headers: { [MUX_STREAM_TOKEN_HEADER]: b.streamToken },
      },
    );
    expect(ownDelete.status).toBe(200);
    expect(await ownDelete.json()).toMatchObject({ removed: true });
    const rejected = await fetch(
      `${baseUrl}/events/multiplex/${b.streamId}/subscriptions/x`,
      {
        method: 'DELETE',
        headers: { [MUX_STREAM_TOKEN_HEADER]: b.streamToken },
      },
    );
    expect(await rejected.json()).toMatchObject({ removed: false });
  });

  it('counts in-flight attaches against duplicate-id and capacity limits (R2-13)', async () => {
    const parentId = '55555555-5555-4555-8555-555555555555';
    const virtualId = createVirtualSubagentSessionId(parentId, 'agent-slow');
    const primary = createFakeRuntime({
      workspaceCwd: '/work/primary',
      workspaceId: 'ws-primary',
      primary: true,
      trusted: true,
      sessions: new Map([[parentId, makeSessionBus(parentId)]]),
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered = 0;
    const { baseUrl } = await startServer({
      runtimes: [primary],
      resolveSubagentSessionRuntime: async () => primary,
      virtualSubagentSessions: {
        subscribe: async (
          _rt: WorkspaceRuntime,
          _sid: string,
          subOpts: VirtualSubagentSubscribeOptions,
        ) => {
          entered += 1;
          await gate;
          return new EventBus(64, 16).subscribe({ signal: subOpts.signal });
        },
      } as unknown as Parameters<
        typeof registerSseEventsRoutes
      >[1]['virtualSubagentSessions'],
    });
    const mux = await openMuxStream(baseUrl);
    cleanups.push(mux.close);
    await mux.waitForFrame((f) => f['type'] === 'mux_ready');

    const post = (subscriptionId: string) =>
      fetch(`${baseUrl}/events/multiplex/${mux.streamId}/subscriptions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MUX_STREAM_TOKEN_HEADER]: mux.streamToken,
        },
        body: JSON.stringify({ subscriptionId, sessionId: virtualId }),
      });

    const held = post('held-sub');
    await waitForCondition(() => entered === 1);
    // Same id while the first attach is still pending -> 409, not a second attach.
    const dup = await post('held-sub');
    expect(dup.status).toBe(409);
    expect(((await dup.json()) as { code: string }).code).toBe(
      'duplicate_subscription_id',
    );

    // Fill the remaining capacity with in-flight attaches, then overflow.
    const pending: Array<Promise<Response>> = [];
    for (let i = 1; i < MAX_SUBSCRIPTIONS_PER_MUX_STREAM; i += 1) {
      pending.push(post(`fill-${i}`));
    }
    await waitForCondition(
      () => entered === MAX_SUBSCRIPTIONS_PER_MUX_STREAM,
      8_000,
    );
    const overflow = await post('overflow-sub');
    expect(overflow.status).toBe(429);
    expect(((await overflow.json()) as { code: string }).code).toBe(
      'mux_subscription_limit_exceeded',
    );

    release();
    await Promise.all([held, ...pending]);
  });

  it('forwards resume options to a regular session and allows re-POSTing an evicted subscription id (R2-15, R2-16)', async () => {
    const sess = makeSessionBus('s-opts');
    sess.bus.publish({ type: 'message_chunk', data: { seq: 1 } });
    sess.bus.publish({ type: 'message_chunk', data: { seq: 2 } });
    const primary = createFakeRuntime({
      workspaceCwd: '/work/primary',
      workspaceId: 'ws-primary',
      primary: true,
      trusted: true,
      sessions: new Map([['s-opts', sess]]),
    });
    const { baseUrl } = await startServer({ runtimes: [primary] });
    const mux = await openMuxStream(baseUrl);
    cleanups.push(mux.close);
    await mux.waitForFrame((f) => f['type'] === 'mux_ready');

    const res = await fetch(
      `${baseUrl}/events/multiplex/${mux.streamId}/subscriptions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MUX_STREAM_TOKEN_HEADER]: mux.streamToken,
        },
        body: JSON.stringify({
          subscriptionId: 'sub-opts',
          sessionId: 's-opts',
          workspace: '/work/primary',
          lastEventId: 1,
          epoch: sess.epoch,
          maxQueued: 32,
          clientId: 'client-opts',
        }),
      },
    );
    expect(res.status).toBe(200);
    expect(sess.subscribeCalls.at(-1)).toEqual({
      lastEventId: 1,
      epoch: sess.epoch,
      maxQueued: 32,
      clientId: 'client-opts',
      snapshot: undefined,
      hasDiagnostic: true,
    });
    const withSnapshot = await fetch(
      `${baseUrl}/events/multiplex/${mux.streamId}/subscriptions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MUX_STREAM_TOKEN_HEADER]: mux.streamToken,
        },
        body: JSON.stringify({
          subscriptionId: 'sub-opts-snapshot',
          sessionId: 's-opts',
          workspace: '/work/primary',
          snapshot: true,
        }),
      },
    );
    expect(withSnapshot.status).toBe(200);
    expect(sess.subscribeCalls.at(-1)).toEqual(
      expect.objectContaining({ snapshot: true }),
    );
    // Incremental replay must deliver exactly id 2 (seq 2), never id 1.
    const frame2 = await mux.waitForFrame(
      (f) =>
        f['type'] === 'mux_event' &&
        f['subscriptionId'] === 'sub-opts' &&
        (f['event'] as Record<string, unknown>)['id'] === 2,
    );
    expect(
      (
        (frame2['event'] as Record<string, unknown>)['data'] as Record<
          string,
          unknown
        >
      )['seq'],
    ).toBe(2);

    // Drive an eviction on a second subscription, then re-POST the same id.
    const evicting = createFakeRuntime({
      workspaceCwd: '/work/primary',
      workspaceId: 'ws-primary',
      primary: true,
      trusted: true,
      sessions: new Map([['s-opts', sess]]),
      customSubscribe: (sessionId) => {
        if (sessionId === 's-evict-again') {
          return (async function* () {
            yield {
              v: 1,
              id: 1,
              type: 'client_evicted',
              data: { reason: 'queue_overflow' },
            } as BridgeEvent;
          })();
        }
        return sess.bus.subscribe({});
      },
    });
    vi.spyOn(evicting.bridge, 'getSessionEventEpoch').mockReturnValue(
      sess.epoch,
    );
    vi.spyOn(evicting.bridge, 'getSessionSummary').mockImplementation(
      (id) => ({ sessionId: id }) as never,
    );
    const second = await startServer({ runtimes: [evicting] });
    const mux2 = await openMuxStream(second.baseUrl);
    cleanups.push(mux2.close);
    await mux2.waitForFrame((f) => f['type'] === 'mux_ready');
    const post2 = (sessionId: string) =>
      fetch(
        `${second.baseUrl}/events/multiplex/${mux2.streamId}/subscriptions`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            [MUX_STREAM_TOKEN_HEADER]: mux2.streamToken,
          },
          body: JSON.stringify({ subscriptionId: 'reuse-me', sessionId }),
        },
      );
    expect((await post2('s-evict-again')).status).toBe(200);
    await mux2.waitForFrame(
      (f) =>
        f['type'] === 'mux_subscription_closed' &&
        f['subscriptionId'] === 'reuse-me',
    );
    // The id was released on eviction, so re-subscribing must succeed.
    expect((await post2('s-opts')).status).toBe(200);
  });

  it('requires bearer credentials on the mux GET and subscription POST when auth is enabled (R2-17)', async () => {
    const primary = createFakeRuntime({
      workspaceCwd: '/work/primary',
      workspaceId: 'ws-primary',
      primary: true,
      trusted: true,
    });
    const app = express();
    app.use(express.json());
    app.use(bearerAuth('test-token'));
    const registry = createWorkspaceRegistry([primary]);
    registerSseEventsRoutes(app, {
      bridge: registry.primary.bridge,
      workspaceRegistry: registry,
      sendBridgeError: (res) => {
        res.status(500).json({ error: 'bridge error' });
      },
      resolveSubagentSessionRuntime: async () => undefined,
    });
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    cleanups.push(async () => {
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    });

    const anonGet = await fetch(`http://127.0.0.1:${port}/events/multiplex`);
    expect(anonGet.status).toBe(401);
    const anonPost = await fetch(
      `http://127.0.0.1:${port}/events/multiplex/any/subscriptions`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subscriptionId: 'x', sessionId: 'y' }),
      },
    );
    expect(anonPost.status).toBe(401);
    const authedGet = await fetch(`http://127.0.0.1:${port}/events/multiplex`, {
      headers: { Authorization: 'Bearer test-token' },
    });
    expect(authedGet.status).toBe(200);
    await authedGet.body?.cancel();
  });
});
