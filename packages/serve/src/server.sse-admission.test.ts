/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createServeApp,
  assertFixtureIntervalsReleased,
  stopCreatedApps,
  fakeDaemonLog,
  fakeBridge,
  baseOpts,
} from './__tests__/server-test-fixture.js';
import { promises as fsp } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import type { Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { WebSocket } from 'ws';
import { runQwenServe } from './run-qwen-serve.js';
import type { RunHandle } from './run-qwen-serve.js';
import type { WorkspaceRuntime } from './workspace-registry.js';
import { createVirtualSubagentSessionId } from './virtual-subagent-sessions.js';
import express from 'express';
import {
  getActiveSseCount,
  registerSseEventsRoutes,
} from './routes/sse-events.js';
import { resolveSseAdmissionCaps } from './daemon-status.js';
import { getSseOccupancy } from './sse-occupancy.js';
import {
  spyOnForcedSseStall,
  readSseUntilMarker,
  expectSseSlotReleased,
} from './__tests__/server-sse-fixture.js';
import https from 'node:https';
import type { ServeOptions } from './types.js';
import { EventBus } from '@qwen-code/acp-bridge/eventBus';
import { TEST_TLS_CERT, TEST_TLS_KEY } from './test-tls-cert.js';

describe('Unified SSE admission/occupancy (issue #17554)', () => {
  let handle: RunHandle | undefined;
  afterEach(async () => {
    if (handle) {
      await handle.close();
      handle = undefined;
    }
  });

  function parkedBridge() {
    const bridge = fakeBridge({
      // eslint-disable-next-line require-yield
      async *subscribeImpl(_sessionId, _opts) {
        await new Promise(() => {});
      },
      async *generateSessionContentImpl() {
        yield {
          type: 'started',
          requestId: 'req-uni',
          model: 'qwen-plus',
          modelSource: 'fast',
        };
        await new Promise(() => {});
      },
    });
    bridge.generateWorkspaceContent = async function* () {
      yield {
        type: 'started',
        requestId: 'req-uni-ws',
        model: 'qwen-plus',
        modelSource: 'fast',
      };
      await new Promise(() => {});
    };
    return bridge;
  }

  async function statusOf(port: number) {
    return (await (
      await fetch(`http://127.0.0.1:${port}/daemon/status?detail=full`)
    ).json()) as {
      limits: {
        maxSseConnections: number | null;
        maxSseConnectionsPerListener: Record<string, number | null>;
      };
      runtime: {
        transport: {
          restSseActive: number;
          streamOccupancy: {
            total: number;
            bySurface: Record<string, number>;
            byListener: Record<string, number>;
          };
        };
      };
    };
  }

  async function openInitializedWs(
    port: number,
    url = `ws://127.0.0.1:${port}/acp`,
    headers?: Record<string, string>,
  ): Promise<WebSocket> {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    await new Promise<void>((resolve, reject) => {
      ws.on('error', reject);
      ws.on('open', () =>
        ws.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: 1 },
          }),
        ),
      );
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as {
          id?: number;
          result?: unknown;
        };
        if (msg.id === 1 && msg.result) resolve();
      });
    });
    return ws;
  }

  /** Raw upgrade probe: resolves the HTTP status the upgrade received. */
  function wsUpgradeProbe(
    port: number,
  ): Promise<{ status: number; retryAfter: string | undefined }> {
    return new Promise((resolve, reject) => {
      const req = httpRequest({
        hostname: '127.0.0.1',
        port,
        path: '/acp',
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version': '13',
        },
      });
      req.on('upgrade', (_res, socket) => {
        socket.destroy();
        resolve({ status: 101, retryAfter: undefined });
      });
      req.on('response', (res) => {
        res.resume();
        resolve({
          status: res.statusCode ?? 0,
          retryAfter: res.headers['retry-after'],
        });
      });
      req.on('error', reject);
      req.end();
    });
  }

  async function acpInitialize(port: number): Promise<string> {
    const res = await fetch(`http://127.0.0.1:${port}/acp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    expect(res.status).toBe(200);
    const connId = res.headers.get('acp-connection-id');
    expect(connId).toBeTruthy();
    await res.json();
    return connId!;
  }

  it('counts every stream surface in the shared occupancy and releases on close', async () => {
    const before = getSseOccupancy();
    const beforeRest = getActiveSseCount();
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge: parkedBridge() },
    );
    const port = (handle.server.address() as { port: number }).port;

    const rest = await fetch(
      `http://127.0.0.1:${port}/session/sess-uni/events`,
    );
    expect(rest.status).toBe(200);
    const generation = await fetch(
      `http://127.0.0.1:${port}/session/sess-uni/generate`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'hello' }),
      },
    );
    expect(generation.status).toBe(200);
    const workspaceGeneration = await fetch(
      `http://127.0.0.1:${port}/workspace/generate`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'hello' }),
      },
    );
    expect(workspaceGeneration.status).toBe(200);
    const connId = await acpInitialize(port);
    const acpSse = await fetch(`http://127.0.0.1:${port}/acp`, {
      headers: {
        accept: 'text/event-stream',
        'acp-connection-id': connId,
      },
    });
    expect(acpSse.status).toBe(200);
    const ws = await openInitializedWs(port);

    const status = await statusOf(port);
    const occupancy = status.runtime.transport.streamOccupancy;
    expect(occupancy.total).toBe(before.total + 5);
    expect(occupancy.bySurface['restEvents']).toBe(
      before.bySurface.restEvents + 1,
    );
    expect(occupancy.bySurface['generation']).toBe(
      before.bySurface.generation + 2,
    );
    expect(occupancy.bySurface['acpSse']).toBe(before.bySurface.acpSse + 1);
    expect(occupancy.bySurface['acpWs']).toBe(before.bySurface.acpWs + 1);
    expect(occupancy.byListener['primary']).toBe(before.byListener.primary + 5);
    // restSseActive keeps its REST-only semantics.
    expect(status.runtime.transport.restSseActive).toBe(beforeRest + 1);
    expect(getActiveSseCount()).toBe(beforeRest + 1);
    // Deep health pairs the aggregate occupancy with the aggregate cap.
    const deep = (await (
      await fetch(`http://127.0.0.1:${port}/health?deep=1`)
    ).json()) as { connectedClients: number; connectedClientsMax: number };
    expect(deep.connectedClients).toBe(occupancy.total);
    expect(deep.connectedClientsMax).toBe(204);

    await rest.body!.cancel();
    await generation.body!.cancel();
    await workspaceGeneration.body!.cancel();
    await acpSse.body!.cancel();
    ws.close();
    await vi.waitFor(
      () => {
        expect(getSseOccupancy().total).toBe(before.total);
      },
      { timeout: 5_000 },
    );
    expect(getActiveSseCount()).toBe(beforeRest);
  }, 20_000);

  it('refuses every surface at the aggregate cap while short requests keep serving', async () => {
    handle = await runQwenServe(
      {
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        maxConnections: 12,
        maxSseConnections: 6,
      },
      { bridge: parkedBridge() },
    );
    const port = (handle.server.address() as { port: number }).port;
    const streams: Response[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await fetch(
        `http://127.0.0.1:${port}/session/sess-uni-cap-${i}/events`,
      );
      expect(res.status).toBe(200);
      streams.push(res);
    }

    const generation = await fetch(
      `http://127.0.0.1:${port}/session/sess-uni-cap-x/generate`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'hello' }),
      },
    );
    expect(generation.status).toBe(503);
    expect(generation.headers.get('retry-after')).toBe('5');
    expect(await generation.json()).toEqual({
      error:
        'Daemon SSE connection limit reached (6/6). ' +
        'Retry after the Retry-After interval.',
      code: 'sse_connection_limit_exceeded',
      limit: 6,
      active: 6,
      scope: 'daemon',
    });

    const workspaceGeneration = await fetch(
      `http://127.0.0.1:${port}/workspace/generate`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'hello' }),
      },
    );
    expect(workspaceGeneration.status).toBe(503);
    expect(((await workspaceGeneration.json()) as { code: string }).code).toBe(
      'sse_connection_limit_exceeded',
    );

    const connId = await acpInitialize(port);
    const acpSse = await fetch(`http://127.0.0.1:${port}/acp`, {
      headers: {
        accept: 'text/event-stream',
        'acp-connection-id': connId,
      },
    });
    expect(acpSse.status).toBe(503);
    expect(((await acpSse.json()) as { code: string }).code).toBe(
      'sse_connection_limit_exceeded',
    );

    // WS: refused BEFORE the upgrade — an HTTP 503, not a 101 then close.
    const wsRefusal = await wsUpgradeProbe(port);
    expect(wsRefusal.status).toBe(503);
    expect(wsRefusal.retryAfter).toBe('5');

    // The whole point of the cap: diagnostics stay alive at saturation.
    expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${port}/capabilities`)).status).toBe(
      200,
    );

    // Freeing one slot readmits the next stream — on ANY surface.
    await streams[0]!.body!.cancel();
    await vi.waitFor(
      async () => {
        const probe = await wsUpgradeProbe(port);
        expect(probe.status).toBe(101);
      },
      { timeout: 5_000 },
    );
    for (const stream of streams.slice(1)) await stream.body!.cancel();
  }, 20_000);

  // Shared Local Control fixture (review R3-4): pin the LAN selection to
  // loopback so the pairing listener is deterministic on hosts without a
  // usable LAN interface, boot the daemon, enable pairing, and hand back
  // the LAN authority + credential plus a restore() for the finally block.
  async function enablePairingListener(
    opts: { maxConnections?: number; maxSseConnections?: number },
    deps?: { daemonLogBaseDir?: string },
  ) {
    const lanInterfaces = await import('./local-control/lan-interfaces.js');
    const candidate = { interfaceName: 'en0', address: '127.0.0.1' };
    const selectSpy = vi
      .spyOn(lanInterfaces, 'selectLanAddress')
      .mockReturnValue(candidate);
    const listSpy = vi
      .spyOn(lanInterfaces, 'listLanCandidates')
      .mockReturnValue([candidate]);
    const { sleepInhibitor } = await import('@qwen-code/qwen-code-core');
    const sleepSpy = vi
      .spyOn(sleepInhibitor, 'acquire')
      .mockReturnValue({ release: vi.fn() } as never);
    const daemonHandle = await runQwenServe(
      { ...baseOpts, port: 0, ...opts },
      { bridge: parkedBridge(), ...deps },
    );
    await daemonHandle.runtimeReady;
    const service = daemonHandle.getLocalControl();
    if (!service) throw new Error('local control service unavailable');
    const lanStatus = await service.enable();
    if (!lanStatus.active) throw new Error('LAN listener did not activate');
    const pairingSecret = decodeURIComponent(
      new URL(lanStatus.url!).hash.match(/token=([^&]+)/)![1]!,
    );
    return {
      handle: daemonHandle,
      lanBase: `http://${lanStatus.address}:${lanStatus.port}`,
      lanAuth: { Authorization: `Bearer ${pairingSecret}` },
      restore: async () => {
        // Restore spies before awaiting disable: a wedged disable() must not
        // keep the module-level mocks installed for the rest of the file.
        selectSpy.mockRestore();
        listSpy.mockRestore();
        sleepSpy.mockRestore();
        await service.disable().catch(() => {});
      },
    };
  }

  // Remote-access twin of the pairing fixture (issue #17712): pin the
  // interface list to loopback, enable through the real management routes,
  // and reveal the remote bearer so the test drives the actual listener.
  async function enableRemoteAccessListener(
    opts: { maxConnections?: number; maxSseConnections?: number },
    deps?: { daemonLogBaseDir?: string },
  ) {
    const interfacesSpy = vi.spyOn(os, 'networkInterfaces').mockReturnValue({
      test: [
        {
          address: '127.0.0.1',
          family: 'IPv4',
          internal: false,
          netmask: '255.0.0.0',
          mac: '00:00:00:00:00:00',
          cidr: '127.0.0.1/8',
        },
      ],
    });
    let daemonHandle: RunHandle | undefined;
    try {
      daemonHandle = await runQwenServe(
        { ...baseOpts, port: 0, ...opts },
        { bridge: parkedBridge(), ...deps },
      );
      await daemonHandle.runtimeReady;
      const primaryPort = (daemonHandle.server.address() as AddressInfo).port;
      const manage = (action: string, body: object = {}) =>
        fetch(`http://127.0.0.1:${primaryPort}/remote-access/${action}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      const enabled = (await (await manage('enable', { port: 0 })).json()) as {
        active?: boolean;
        url?: string;
      };
      if (!enabled.active || !enabled.url) {
        throw new Error('remote access listener did not activate');
      }
      const revealed = (await (await manage('reveal')).json()) as {
        token?: string;
      };
      if (!revealed.token) throw new Error('remote access token not revealed');
      return {
        handle: daemonHandle,
        primaryPort,
        lanBase: enabled.url,
        lanAuth: { Authorization: `Bearer ${revealed.token}` },
        restore: () => {
          interfacesSpy.mockRestore();
        },
      };
    } catch (error) {
      // A failed boot/enable must not leak the interfaces spy into the
      // rest of the file.
      interfacesSpy.mockRestore();
      await daemonHandle?.close().catch(() => {});
      throw error;
    }
  }

  async function expectPairingListenerClamp(
    kind: 'local-control' | 'remote-access',
  ): Promise<void> {
    // runQwenServe always boots its own logger, so access-log attribution is
    // asserted against the real log file for both listener kinds.
    const logDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sse-clamp-log-'));
    const enableListener =
      kind === 'local-control'
        ? enablePairingListener
        : enableRemoteAccessListener;
    const pair = await enableListener(
      { maxConnections: 256 },
      { daemonLogBaseDir: logDir },
    );
    handle = pair.handle;
    const { lanBase, lanAuth } = pair;
    try {
      const primaryPort = (handle.server.address() as AddressInfo).port;
      const before = getSseOccupancy();

      // 51 = floor(64 × 0.8): the pairing listener's own headroom clamp.
      const lanStreams: Response[] = [];
      for (let i = 0; i < 51; i++) {
        const res = await fetch(`${lanBase}/session/sess-${kind}-${i}/events`, {
          headers: lanAuth,
        });
        expect(res.status).toBe(200);
        lanStreams.push(res);
      }
      const overflow = await fetch(
        `${lanBase}/session/sess-${kind}-overflow/events`,
        { headers: lanAuth },
      );
      expect(overflow.status).toBe(503);
      expect(overflow.headers.get('retry-after')).toBe('5');
      expect(await overflow.json()).toEqual({
        error:
          'Daemon SSE connection limit reached (51/51). ' +
          'Retry after the Retry-After interval.',
        code: 'sse_connection_limit_exceeded',
        limit: 51,
        active: 51,
        scope: 'listener',
        listener: kind,
      });
      await vi.waitFor(
        async () => {
          const entries = await fsp.readdir(logDir, { recursive: true });
          const logFile = entries.find((e) => e.endsWith('daemon.log'));
          expect(logFile).toBeDefined();
          const log = await fsp.readFile(path.join(logDir, logFile!), 'utf8');
          expect(log).toMatch(
            /code=sse_connection_limit_exceeded[^\n]*reason=listener[^\n]*status=503/,
          );
        },
        { timeout: 5_000 },
      );

      // The primary listener and LAN short requests retain their headroom.
      const primaryStream = await fetch(
        `http://127.0.0.1:${primaryPort}/session/sess-${kind}-primary/events`,
      );
      expect(primaryStream.status).toBe(200);
      expect(
        (await fetch(`${lanBase}/health`, { headers: lanAuth })).status,
      ).toBe(200);
      const status = await statusOf(primaryPort);
      expect(status.limits.maxSseConnectionsPerListener).toEqual({
        primary: 204,
        'local-control': 51,
        'remote-access': 51,
      });
      expect(status.runtime.transport.streamOccupancy.byListener).toEqual({
        primary: before.byListener.primary + 1,
        'local-control':
          before.byListener['local-control'] +
          (kind === 'local-control' ? 51 : 0),
        'remote-access':
          before.byListener['remote-access'] +
          (kind === 'remote-access' ? 51 : 0),
      });
      const deep = (await (
        await fetch(`${lanBase}/health?deep=1`, { headers: lanAuth })
      ).json()) as {
        listenerConnectedClients: number;
        listenerConnectedClientsMax: number | null;
      };
      expect(deep.listenerConnectedClients).toBe(51);
      expect(deep.listenerConnectedClientsMax).toBe(51);

      for (const stream of lanStreams) await stream.body!.cancel();
      await primaryStream.body!.cancel();
      await vi.waitFor(
        () => {
          expect(getSseOccupancy().total).toBe(before.total);
        },
        { timeout: 5_000 },
      );
    } finally {
      await pair.restore();
      // The logger appends by path, so removing its log dir while the daemon
      // still drains recreates daemon.log and the parent rmdir hits ENOTEMPTY.
      await handle?.close();
      handle = undefined;
      await fsp.rm(logDir, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 100,
      });
    }
  }

  it('clamps the remote-access listener independently of the primary listener (issue #17712)', async () => {
    await expectPairingListenerClamp('remote-access');
  }, 30_000);

  it('shutdown force-closes counted non-REST streams and releases their slots (issue #17712)', async () => {
    // The reaper stays REST-only by decision; the bound for the other
    // surfaces is their lifecycle plus the listener close force-close.
    // Pin that open generation/ACP streams neither hang shutdown nor leak
    // their shared slots.
    const before = getSseOccupancy();
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge: parkedBridge() },
    );
    const port = (handle.server.address() as { port: number }).port;
    const generation = await fetch(
      `http://127.0.0.1:${port}/session/sess-shutdown/generate`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'hello' }),
      },
    );
    expect(generation.status).toBe(200);
    const connId = await acpInitialize(port);
    const acpSse = await fetch(`http://127.0.0.1:${port}/acp`, {
      headers: {
        accept: 'text/event-stream',
        'acp-connection-id': connId,
      },
    });
    expect(acpSse.status).toBe(200);
    const ws = await openInitializedWs(port);
    await vi.waitFor(
      () => {
        expect(getSseOccupancy().total).toBe(before.total + 3);
      },
      { timeout: 5_000 },
    );
    await handle.close();
    handle = undefined;
    ws.close();
    // Releases ride socket 'close' events, which land a tick after the
    // listener close confirms; the pin is that they all land.
    await vi.waitFor(
      () => {
        expect(getSseOccupancy().total).toBe(before.total);
      },
      { timeout: 5_000 },
    );
  }, 20_000);

  it('shutdown reclaims an upgraded ACP socket whose peer never answers close (issue #17712)', async () => {
    // closeAllConnections() does not reach upgraded sockets; without the
    // lifecycle force timer destroying them, a non-reading WS peer makes
    // handle.close() reject with "did not confirm shutdown" (review R1-1).
    const before = getSseOccupancy();
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge: parkedBridge() },
    );
    const port = (handle.server.address() as { port: number }).port;
    const clientSocket = await new Promise<import('node:net').Socket>(
      (resolve, reject) => {
        const req = httpRequest({
          hostname: '127.0.0.1',
          port,
          path: '/acp',
          headers: {
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
            'Sec-WebSocket-Version': '13',
          },
        });
        req.on('upgrade', (_res, socket) => resolve(socket));
        req.on('error', reject);
        req.end();
      },
    );
    await vi.waitFor(
      () => {
        expect(getSseOccupancy().bySurface.acpWs).toBe(
          before.bySurface.acpWs + 1,
        );
      },
      { timeout: 5_000 },
    );
    // The peer never reads and never answers the close frame.
    await handle.close();
    handle = undefined;
    clientSocket.destroy();
    await vi.waitFor(
      () => {
        expect(getSseOccupancy().total).toBe(before.total);
      },
      { timeout: 5_000 },
    );
  }, 20_000);

  it('clamps the pairing listener independently of the primary listener', async () => {
    await expectPairingListenerClamp('local-control');
  }, 30_000);

  it('disable releases pairing-listener slots over a non-answering upgraded peer (issue #17712)', async () => {
    // The local-control service pin asserts disable() settlement only; this
    // pin asserts the counted LAN slot returns to baseline on disable over a
    // non-answering upgraded peer. The ws detach terminates the client here;
    // the tracked-destroy loop is the backstop for upgrades no ws server owns
    // (witnessed by the service-level raw-upgrade pin, not by this one).
    const pair = await enablePairingListener({ maxConnections: 256 });
    handle = pair.handle;
    const { lanBase, lanAuth } = pair;
    const lanPort = Number(new URL(lanBase).port);
    const before = getSseOccupancy();
    let ws: WebSocket | undefined;
    try {
      ws = await openInitializedWs(
        lanPort,
        `${lanBase.replace('http:', 'ws:')}/acp`,
        lanAuth,
      );
      await vi.waitFor(
        () => {
          expect(getSseOccupancy().byListener['local-control']).toBe(
            before.byListener['local-control'] + 1,
          );
        },
        { timeout: 5_000 },
      );
      const service = handle.getLocalControl();
      if (!service) throw new Error('local control service unavailable');
      let timer: NodeJS.Timeout | undefined;
      const bounded = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                'disable() did not resolve over a non-answering upgraded peer',
              ),
            ),
          5_000,
        );
      });
      await Promise.race([service.disable(), bounded]);
      clearTimeout(timer);
      await vi.waitFor(
        () => {
          expect(getSseOccupancy().total).toBe(before.total);
        },
        { timeout: 5_000 },
      );
    } finally {
      ws?.close();
      // Bounded: on a mutant that wedges disable(), an unbounded await here
      // would mask the explicit race rejection with a test timeout.
      await Promise.race([
        pair.restore(),
        new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
      ]).catch(() => undefined);
      await handle?.close();
      handle = undefined;
    }
  }, 20_000);

  it('releases the slot when a client aborts inside the subscription handshake window', async () => {
    // The REST route counts late (after the async subscription handshake).
    // A client abort inside that window fires res 'close' BEFORE the route's
    // finalize listeners register; without the occupancy module's
    // destroyed-guard/close-hook backstop the shared slot leaks permanently
    // and every surface inherits the phantom occupancy (review R1-2).
    // Gate the virtual-subagent runtime resolution — a real await window
    // spanning event-loop iterations, unlike the microtask-only normal path.
    let releaseHandshake!: () => void;
    const handshake = new Promise<void>((resolve) => {
      releaseHandshake = resolve;
    });
    let handshakeStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      handshakeStarted = resolve;
    });
    const bridge = fakeBridge();
    const runtime = { trusted: true, bridge } as unknown as WorkspaceRuntime;
    const app = express();
    registerSseEventsRoutes(app, {
      bridge,
      workspaceRegistry: { list: () => [runtime] } as never,
      admissionCaps: resolveSseAdmissionCaps({
        maxConnections: 10,
        maxSseConnections: 1,
      }),
      sendBridgeError: vi.fn() as never,
      virtualSubagentSessions: {
        subscribe: async () =>
          // eslint-disable-next-line require-yield
          (async function* () {
            await new Promise(() => {});
          })(),
      } as never,
      resolveSubagentSessionRuntime: (async () => {
        handshakeStarted();
        await handshake;
        return runtime;
      }) as never,
    });
    const server = createServer(app);
    let serverSocket: import('node:net').Socket | undefined;
    server.on('connection', (socket) => {
      serverSocket = socket;
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const port = (server.address() as AddressInfo).port;
    const virtualId = createVirtualSubagentSessionId('parent-1', 'agent-1');
    const before = getSseOccupancy();
    const beforeRest = getActiveSseCount();
    const controller = new AbortController();
    const pending = fetch(
      `http://127.0.0.1:${port}/session/${virtualId}/events`,
      { signal: controller.signal },
    );
    await started;
    controller.abort();
    await pending.catch(() => {});
    // Let the SERVER observe the disconnect (res 'close' emitted) while the
    // route is still parked in the gated handshake — before its finalize
    // listeners register. Only then resolve the handshake onto the dead
    // socket; the late count must not leak the slot.
    await vi.waitFor(
      () => {
        expect(serverSocket?.destroyed).toBe(true);
      },
      { timeout: 5_000 },
    );
    await new Promise((resolve) => setImmediate(resolve));
    releaseHandshake();
    await vi.waitFor(
      () => {
        expect(getSseOccupancy().total).toBe(before.total);
      },
      { timeout: 5_000 },
    );
    expect(getActiveSseCount()).toBe(beforeRest);
    // No phantom occupancy: a fresh client is admitted, not permanently 503.
    const next = await fetch(
      `http://127.0.0.1:${port}/session/${createVirtualSubagentSessionId('parent-1', 'agent-2')}/events`,
    );
    expect(next.status).toBe(200);
    await next.body!.cancel();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await vi.waitFor(
      () => {
        expect(getSseOccupancy().total).toBe(before.total);
      },
      { timeout: 5_000 },
    );
  }, 20_000);

  it('counts session-scoped ACP SSE streams and releases them on close', async () => {
    // The session-scoped GET /acp branch (Acp-Session-Id header) is the
    // stream clients use during turns; its count must not be invisible
    // (review R1-5).
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge: parkedBridge() },
    );
    const port = (handle.server.address() as { port: number }).port;
    const connId = await acpInitialize(port);
    // The session/new reply rides the connection SSE stream (POST acks 202).
    const connStream = await fetch(`http://127.0.0.1:${port}/acp`, {
      headers: {
        accept: 'text/event-stream',
        'acp-connection-id': connId,
      },
    });
    expect(connStream.status).toBe(200);
    const created = await fetch(`http://127.0.0.1:${port}/acp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'acp-connection-id': connId,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/new',
        params: {},
      }),
    });
    expect(created.status).toBe(202);
    const reader = connStream.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let sessionId: string | undefined;
    while (!sessionId) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        const dataLine = frame
          .split('\n')
          .find((line) => line.startsWith('data: '));
        if (!dataLine) continue;
        const msg = JSON.parse(dataLine.slice(6)) as {
          id?: number;
          result?: { sessionId?: string };
        };
        if (msg.id === 2 && msg.result?.sessionId) {
          sessionId = msg.result.sessionId;
        }
      }
    }
    expect(sessionId).toBeTruthy();
    // Baseline with the connection stream already open: the delta below
    // isolates the session-scoped branch's count.
    const before = getSseOccupancy();
    const stream = await fetch(`http://127.0.0.1:${port}/acp`, {
      headers: {
        accept: 'text/event-stream',
        'acp-connection-id': connId,
        'acp-session-id': sessionId!,
      },
    });
    expect(stream.status).toBe(200);
    await vi.waitFor(
      () => {
        expect(getSseOccupancy().bySurface.acpSse).toBe(
          before.bySurface.acpSse + 1,
        );
      },
      { timeout: 5_000 },
    );
    await stream.body!.cancel();
    await reader.cancel();
    await vi.waitFor(
      () => {
        expect(getSseOccupancy().total).toBe(before.total - 1);
      },
      { timeout: 5_000 },
    );
  }, 20_000);

  it('reports the explicit override per listener and disables all clamps on the sentinels', async () => {
    handle = await runQwenServe(
      {
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        maxConnections: 10,
        maxSseConnections: 5,
      },
      { bridge: parkedBridge() },
    );
    const port = (handle.server.address() as { port: number }).port;
    const status = await statusOf(port);
    expect(status.limits.maxSseConnections).toBe(5);
    expect(status.limits.maxSseConnectionsPerListener).toEqual({
      primary: 5,
      'local-control': 51,
      'remote-access': 51,
    });
    const deep = (await (
      await fetch(`http://127.0.0.1:${port}/health?deep=1`)
    ).json()) as { connectedClientsMax: number | null };
    expect(deep.connectedClientsMax).toBe(5);
    // Enforcement at the 503 site under the same override, consolidated
    // here from a duplicate pin (review R2-3): saturate, then the exact
    // refusal body and the deep-health aggregate pair at saturation.
    const streams: Response[] = [];
    for (let i = 0; i < 5; i++) {
      const res = await fetch(
        `http://127.0.0.1:${port}/session/sess-ovr-${i}/events`,
      );
      expect(res.status).toBe(200);
      streams.push(res);
    }
    const overflow = await fetch(
      `http://127.0.0.1:${port}/session/sess-ovr-overflow/events`,
    );
    expect(overflow.status).toBe(503);
    expect(overflow.headers.get('retry-after')).toBe('5');
    expect(await overflow.json()).toEqual({
      error:
        'Daemon SSE connection limit reached (5/5). ' +
        'Retry after the Retry-After interval.',
      code: 'sse_connection_limit_exceeded',
      limit: 5,
      active: 5,
      scope: 'daemon',
    });
    const deepAtSat = (await (
      await fetch(`http://127.0.0.1:${port}/health?deep=1`)
    ).json()) as { connectedClients: number; connectedClientsMax: number };
    expect(deepAtSat.connectedClients).toBe(5);
    expect(deepAtSat.connectedClientsMax).toBe(5);
    for (const stream of streams) await stream.body!.cancel();
    await handle.close();
    handle = undefined;

    handle = await runQwenServe(
      {
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        maxConnections: 0,
      },
      { bridge: parkedBridge() },
    );
    const port2 = (handle.server.address() as { port: number }).port;
    const status2 = await statusOf(port2);
    expect(status2.limits.maxSseConnections).toBeNull();
    expect(status2.limits.maxSseConnectionsPerListener).toEqual({
      primary: null,
      'local-control': null,
      'remote-access': null,
    });
    // The unlimited sentinel must reach deep health as null, not a
    // coerced 0: monitors comparing connected >= max would otherwise read
    // an intentionally unlimited daemon as saturated (review R3-8).
    const deep2 = (await (
      await fetch(`http://127.0.0.1:${port2}/health?deep=1`)
    ).json()) as {
      connectedClientsMax: number | null;
      listenerConnectedClientsMax: number | null;
    };
    expect(deep2.connectedClientsMax).toBeNull();
    expect(deep2.listenerConnectedClientsMax).toBeNull();
  }, 20_000);

  it('deep health reports the arriving listener pair on pairing listeners (review R1-6)', async () => {
    // A probe on the pairing listener is governed by that listener's 51
    // clamp, not the aggregate: its pair must read the LAN-only occupancy
    // and the LAN clamp while the aggregate pair stays daemon-wide. The
    // primary listener's bound IS the aggregate, so its pair counts the
    // daemon total (review R1-6 round 3). The fixture keeps the readings
    // apart (2 LAN + 1 primary streams; 51 vs 204).
    const pair = await enablePairingListener({ maxConnections: 256 });
    handle = pair.handle;
    const { lanBase, lanAuth } = pair;
    try {
      const primaryPort = (handle.server.address() as AddressInfo).port;
      const before = getSseOccupancy();

      const lanStreams: Response[] = [];
      for (let i = 0; i < 2; i++) {
        const res = await fetch(`${lanBase}/session/sess-hp-lan-${i}/events`, {
          headers: lanAuth,
        });
        expect(res.status).toBe(200);
        lanStreams.push(res);
      }
      const primaryStream = await fetch(
        `http://127.0.0.1:${primaryPort}/session/sess-hp-primary/events`,
      );
      expect(primaryStream.status).toBe(200);

      type DeepProbe = {
        connectedClients: number;
        connectedClientsMax: number | null;
        listenerConnectedClients: number;
        listenerConnectedClientsMax: number | null;
      };
      const deepOf = async (base: string, headers?: Record<string, string>) =>
        (await (
          await fetch(`${base}/health?deep=1`, { headers })
        ).json()) as DeepProbe;
      const primaryDeep = await deepOf(`http://127.0.0.1:${primaryPort}`);
      const lanDeep = await deepOf(lanBase, lanAuth);
      const total = before.total + 3;
      expect(primaryDeep.connectedClients).toBe(total);
      expect(primaryDeep.connectedClientsMax).toBe(204);
      expect(lanDeep.connectedClients).toBe(total);
      expect(lanDeep.connectedClientsMax).toBe(204);
      // Primary's governing bound is the aggregate, so its pair counts the
      // daemon total, not the primary-local share (review R1-6 round 3).
      expect(primaryDeep.listenerConnectedClients).toBe(total);
      expect(primaryDeep.listenerConnectedClientsMax).toBe(204);
      expect(lanDeep.listenerConnectedClients).toBe(
        before.byListener['local-control'] + 2,
      );
      expect(lanDeep.listenerConnectedClientsMax).toBe(51);

      for (const stream of lanStreams) await stream.body!.cancel();
      await primaryStream.body!.cancel();
      await vi.waitFor(
        () => {
          expect(getSseOccupancy().total).toBe(before.total);
        },
        { timeout: 5_000 },
      );
    } finally {
      await pair.restore();
    }
  }, 30_000);

  it('attributes HTTP saturation refusals in the access log (review R1-7)', async () => {
    // The shared gate must mark the {error, code} branch so the access log
    // records WHY the 503 happened, not just the status. Without the mark
    // the line carries no code and the refusal is unattributable.
    const daemonLog = fakeDaemonLog();
    // The host allowlist reads getPort lazily; it must see the real bound
    // port, not baseOpts.port, or every request 403s at the Host gate.
    let port = 0;
    const app = createServeApp(
      { ...baseOpts, maxConnections: 10, maxSseConnections: 1 },
      () => port,
      { bridge: parkedBridge(), daemonLog },
    );
    const server = createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    port = (server.address() as AddressInfo).port;
    try {
      const first = await fetch(
        `http://127.0.0.1:${port}/session/sess-log/events`,
      );
      expect(first.status).toBe(200);
      const refused = await fetch(
        `http://127.0.0.1:${port}/session/sess-log-overflow/events`,
      );
      expect(refused.status).toBe(503);
      await vi.waitFor(
        () => {
          expect(daemonLog.warn).toHaveBeenCalledWith(
            'request completed',
            expect.objectContaining({
              route: 'GET /session/sess-log-overflow/events',
              status: 503,
              code: 'sse_connection_limit_exceeded',
              reason: 'daemon',
            }),
          );
        },
        { timeout: 5_000 },
      );
      await first.body!.cancel();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 20_000);

  it('deep health reports the governing bound when the aggregate is below the pairing clamp (review R1-6 round 2)', async () => {
    // With --max-sse-connections 5 the aggregate binds on EVERY listener
    // (the gate tests it first), so a pairing-listener probe must read 5 —
    // not the 51 clamp that no request on that listener can ever reach.
    const pair = await enablePairingListener({
      maxConnections: 10,
      maxSseConnections: 5,
    });
    handle = pair.handle;
    const { lanBase, lanAuth } = pair;
    try {
      const primaryPort = (handle.server.address() as AddressInfo).port;
      const deepOf = async (base: string, headers?: Record<string, string>) =>
        (await (await fetch(`${base}/health?deep=1`, { headers })).json()) as {
          connectedClientsMax: number | null;
          listenerConnectedClients: number;
          listenerConnectedClientsMax: number | null;
        };
      const lanDeep = await deepOf(lanBase, lanAuth);
      const primaryDeep = await deepOf(`http://127.0.0.1:${primaryPort}`);
      expect(lanDeep.listenerConnectedClients).toBe(0);
      expect(lanDeep.listenerConnectedClientsMax).toBe(5);
      expect(primaryDeep.listenerConnectedClientsMax).toBe(5);
      expect(lanDeep.connectedClientsMax).toBe(5);
      expect(primaryDeep.connectedClientsMax).toBe(5);

      // Saturate on the PRIMARY listener: the pairing listener's next
      // stream is refused by the aggregate while its own count stays 0,
      // so its reported pair must show that saturation, not free headroom
      // (review R1-6 round 3 acceptance).
      const streams: Response[] = [];
      for (let i = 0; i < 5; i++) {
        const res = await fetch(
          `http://127.0.0.1:${primaryPort}/session/sess-gov-${i}/events`,
        );
        expect(res.status).toBe(200);
        streams.push(res);
      }
      const lanSat = await deepOf(lanBase, lanAuth);
      expect(lanSat.listenerConnectedClients).toBe(5);
      expect(lanSat.listenerConnectedClientsMax).toBe(5);
      const lanRefused = await fetch(`${lanBase}/session/sess-gov-lan/events`, {
        headers: lanAuth,
      });
      expect(lanRefused.status).toBe(503);
      expect(((await lanRefused.json()) as { scope: string }).scope).toBe(
        'daemon',
      );
      for (const stream of streams) await stream.body!.cancel();
    } finally {
      await pair.restore();
    }
  }, 30_000);
});

describe('Deferred #17502 review pins (issue #17554, follow-up 4)', () => {
  let handle: RunHandle | undefined;
  const servers: Server[] = [];
  afterEach(async () => {
    if (handle) {
      await handle.close();
      handle = undefined;
    }
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    vi.restoreAllMocks();
  });

  async function listen(app: ReturnType<typeof createServeApp>) {
    const server = createServer(app);
    servers.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    return (server.address() as AddressInfo).port;
  }

  function parkedBridge() {
    return fakeBridge({
      async *subscribeImpl(_sessionId, _opts) {
        yield { id: 1, v: 1, type: 'session_update', data: { tick: 1 } };
        await new Promise(() => {});
      },
    });
  }

  it('does not arm the reaper when a direct embed passes writerIdleTimeoutMs: 0', async () => {
    // runQwenServe boot rejects 0, so the opt-out is only reachable through
    // a direct createServeApp embed. The resolver direction (0 → 0) is
    // pinned in sse-writer-idle-budget.test.ts; this pins the ARM GATE
    // behaviorally: no idle polling interval is registered, and a stalled
    // writer is never evicted.
    const { isStalled } = spyOnForcedSseStall({
      stallMarker: 'event: session_update',
    });
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    const beforeActive = getActiveSseCount();
    let port = 0;
    const app = createServeApp(
      { ...baseOpts, writerIdleTimeoutMs: 0 },
      () => port,
      { bridge: parkedBridge() },
    );
    port = await listen(app);
    const idxBeforeOpen = intervalSpy.mock.calls.length;
    const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`);
    expect(res.status).toBe(200);
    const stallDeadline = Date.now() + 2000;
    while (!isStalled() && Date.now() < stallDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(isStalled()).toBe(true);
    // Exactly the 15s heartbeat may be armed: an idle polling interval
    // (250ms…5000ms) means the arm gate ignored the zero budget, and an
    // EMPTY list means the heartbeat itself was lost (review R2-1 —
    // `every` on [] is vacuously true).
    const newIntervals = intervalSpy.mock.calls
      .slice(idxBeforeOpen)
      .map((c) => c[1]);
    expect(newIntervals).toEqual([15_000]);
    // Well past where a small positive budget would have evicted.
    await new Promise((r) => setTimeout(r, 700));
    expect(getActiveSseCount()).toBe(beforeActive + 1);
    const { sawMarker, ended } = await readSseUntilMarker(
      res.body!,
      ['event: client_evicted'],
      300,
    );
    expect(sawMarker).toBe(false);
    expect(ended).toBe(false);
    await expectSseSlotReleased(beforeActive);
  }, 15_000);

  it('does not evict while the stall is younger than the budget, then evicts', async () => {
    // Pins the `< budget` comparison branch: at a tick where
    // 0 < idleForMs < budget the reaper must stand down; past the budget it
    // must evict. Deleting the comparison (evict on any unresolved stall)
    // turns the first assertion red.
    const { isStalled } = spyOnForcedSseStall({
      stallMarker: 'event: session_update',
    });
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    const beforeActive = getActiveSseCount();
    handle = await runQwenServe(
      {
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        writerIdleTimeoutMs: 2000,
      },
      { bridge: parkedBridge() },
    );
    const port = (handle.server.address() as { port: number }).port;
    const idxBeforeOpen = intervalSpy.mock.calls.length;
    const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`);
    expect(res.status).toBe(200);
    const stallDeadline = Date.now() + 2000;
    while (!isStalled() && Date.now() < stallDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(isStalled()).toBe(true);
    // The 2000ms budget polls at 500ms; tick it manually at idleForMs≈500.
    const reaper = intervalSpy.mock.calls
      .slice(idxBeforeOpen)
      .find((c) => c[1] === 500);
    expect(reaper).toBeDefined();
    const nowSpy = vi
      .spyOn(performance, 'now')
      .mockReturnValue(performance.now() + 500);
    try {
      (reaper![0] as () => void)();
    } finally {
      nowSpy.mockRestore();
    }
    // Within budget: no eviction, the slot is still held.
    await new Promise((r) => setTimeout(r, 300));
    expect(getActiveSseCount()).toBe(beforeActive + 1);
    // Past budget: the next tick must evict.
    const pastSpy = vi
      .spyOn(performance, 'now')
      .mockReturnValue(performance.now() + 2500);
    try {
      (reaper![0] as () => void)();
    } finally {
      pastSpy.mockRestore();
    }
    const { sawMarker } = await readSseUntilMarker(
      res.body!,
      ['event: client_evicted', 'writer_idle_timeout'],
      2000,
    );
    expect(sawMarker).toBe(true);
    await expectSseSlotReleased(beforeActive);
  }, 15_000);

  it('logs the admission refusal WARN with surface, scope, and session context', async () => {
    const daemonLog = fakeDaemonLog();
    let port = 0;
    const app = createServeApp(
      { ...baseOpts, maxConnections: 10, maxSseConnections: 1 },
      () => port,
      { bridge: parkedBridge(), daemonLog },
    );
    port = await listen(app);
    const first = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`);
    expect(first.status).toBe(200);
    const second = await fetch(
      `http://127.0.0.1:${port}/session/sess-B/events`,
    );
    expect(second.status).toBe(503);
    expect(daemonLog.warn).toHaveBeenCalledWith(
      'SSE connection limit reached',
      expect.objectContaining({
        surface: 'restEvents',
        listener: 'primary',
        scope: 'daemon',
        activeSseCount: 1,
        limit: 1,
        sessionId: 'sess-B',
      }),
    );
    await first.body!.cancel();
  }, 15_000);

  it('clears the idle timer when the stream closes', async () => {
    // A closed stream must not leave its reaper interval armed; deleting
    // clearInterval(idleTimer) from the cleanup turns this red.
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearSpy = vi.spyOn(globalThis, 'clearInterval');
    handle = await runQwenServe(
      {
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        writerIdleTimeoutMs: 200,
      },
      { bridge: parkedBridge() },
    );
    const port = (handle.server.address() as { port: number }).port;
    const idxBeforeOpen = intervalSpy.mock.calls.length;
    const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`);
    expect(res.status).toBe(200);
    const armed = intervalSpy.mock.calls.slice(idxBeforeOpen);
    const idleIdx = armed.findIndex((c) => c[1] === 250);
    const heartbeatIdx = armed.findIndex((c) => c[1] === 15_000);
    expect(idleIdx).toBeGreaterThanOrEqual(0);
    expect(heartbeatIdx).toBeGreaterThanOrEqual(0);
    const idleId = intervalSpy.mock.results[idxBeforeOpen + idleIdx]!.value;
    const heartbeatId =
      intervalSpy.mock.results[idxBeforeOpen + heartbeatIdx]!.value;
    await res.body!.cancel();
    await vi.waitFor(
      () => {
        expect(clearSpy.mock.calls.some((c) => c[0] === idleId)).toBe(true);
        expect(clearSpy.mock.calls.some((c) => c[0] === heartbeatId)).toBe(
          true,
        );
      },
      { timeout: 5_000 },
    );
  }, 15_000);

  it('reports an interval that survives a nested restore hook', async () => {
    createServeApp(baseOpts);
    await stopCreatedApps();
    // Record the surviving interval while the guard's wrappers are installed,
    // then restore mocks to simulate this describe's afterEach running before
    // the module-level guard. The guard must still report the handle from its
    // own records rather than from restored spy history. The interval is real
    // because fake timers would install a mock the guard deliberately skips;
    // it is cleared immediately and never awaited.
    const leaked = setInterval(() => {}, 60_000);
    try {
      vi.restoreAllMocks();
      expect(() => assertFixtureIntervalsReleased()).toThrow('60000ms');
    } finally {
      clearInterval(leaked);
    }
  });
});

describe('SSE listener-slot exhaustion guard (daemon stability)', () => {
  let handle: RunHandle | undefined;
  afterEach(async () => {
    if (handle) {
      await handle.close();
      handle = undefined;
    }
  });

  function parkedBridge() {
    return fakeBridge({
      // eslint-disable-next-line require-yield
      async *subscribeImpl(_sessionId, _opts) {
        // Park forever: the stream stays open until the client cancels,
        // occupying one listener slot exactly like a production SSE client.
        await new Promise(() => {});
      },
    });
  }

  async function openStream(port: number, sessionId: string) {
    const res = await fetch(
      `http://127.0.0.1:${port}/session/${sessionId}/events`,
    );
    expect(res.status).toBe(200);
    return res;
  }

  it('rejects SSE overflow with 503 + Retry-After while /health stays reachable', async () => {
    // Listener cap 10 ⇒ derived SSE cap floor(10 × 0.8) = 8. Eight parked
    // streams saturate the SSE quota; the ninth must get an explicit 503
    // (not a silent accept-time socket close), and short requests must
    // still be served through the reserved listener headroom.
    const beforeActive = getActiveSseCount();
    handle = await runQwenServe(
      {
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        maxConnections: 10,
      },
      { bridge: parkedBridge() },
    );
    const port = (handle.server.address() as { port: number }).port;

    const streams: Response[] = [];
    for (let i = 0; i < 8; i++) {
      streams.push(await openStream(port, `sess-cap-${i}`));
    }
    expect(getActiveSseCount()).toBe(beforeActive + 8);

    const overflow = await fetch(
      `http://127.0.0.1:${port}/session/sess-overflow/events`,
    );
    expect(overflow.status).toBe(503);
    expect(overflow.headers.get('retry-after')).toBe('5');
    const overflowBody = (await overflow.json()) as {
      code: string;
      limit: number;
      active: number;
    };
    expect(overflowBody.code).toBe('sse_connection_limit_exceeded');
    expect(overflowBody.limit).toBe(8);
    expect(overflowBody.active).toBe(8);

    // The whole point of the cap: the diagnostic surface stays alive
    // while the SSE fleet is saturated.
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    expect(health.status).toBe(200);
    const caps = await fetch(`http://127.0.0.1:${port}/capabilities`);
    expect(caps.status).toBe(200);

    // Freeing one slot readmits the next stream.
    await streams[0]!.body!.cancel();
    await new Promise((r) => setTimeout(r, 150));
    expect(getActiveSseCount()).toBe(beforeActive + 7);
    const readmitted = await openStream(port, 'sess-readmitted');
    await readmitted.body!.cancel();
    for (const stream of streams.slice(1)) {
      await stream.body!.cancel();
    }
  });

  it('reports the derived SSE cap and live occupancy in daemon status', async () => {
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge: parkedBridge() },
    );
    const port = (handle.server.address() as { port: number }).port;

    const statusRes = await fetch(
      `http://127.0.0.1:${port}/daemon/status?detail=full`,
    );
    expect(statusRes.status).toBe(200);
    const status = (await statusRes.json()) as {
      limits: { listenerMaxConnections: number; maxSseConnections: number };
      runtime: { transport: { restSseActive: number } };
    };
    expect(status.limits.listenerMaxConnections).toBe(256);
    expect(status.limits.maxSseConnections).toBe(204);
    const beforeActive = status.runtime.transport.restSseActive;

    const stream = await openStream(port, 'sess-status');
    const afterRes = await fetch(
      `http://127.0.0.1:${port}/daemon/status?detail=full`,
    );
    const after = (await afterRes.json()) as {
      runtime: { transport: { restSseActive: number } };
    };
    expect(after.runtime.transport.restSseActive).toBe(beforeActive + 1);
    await stream.body!.cancel();
  });

  it('honors an explicit maxSseConnections override and the disabled sentinels', async () => {
    handle = await runQwenServe(
      {
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        maxConnections: 10,
        maxSseConnections: 5,
      },
      { bridge: parkedBridge() },
    );
    const port = (handle.server.address() as { port: number }).port;
    const status = (await (
      await fetch(`http://127.0.0.1:${port}/daemon/status?detail=full`)
    ).json()) as { limits: { maxSseConnections: number | null } };
    expect(status.limits.maxSseConnections).toBe(5);
    await handle.close();
    handle = undefined;

    // Listener cap disabled ⇒ SSE cap disabled too (operator opted out of
    // connection bounding entirely).
    handle = await runQwenServe(
      {
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        maxConnections: 0,
      },
      { bridge: parkedBridge() },
    );
    const port2 = (handle.server.address() as { port: number }).port;
    const status2 = (await (
      await fetch(`http://127.0.0.1:${port2}/daemon/status?detail=full`)
    ).json()) as { limits: { maxSseConnections: number | null } };
    expect(status2.limits.maxSseConnections).toBeNull();
  });

  it('reports SSE occupancy and cap on the deep health probe', async () => {
    const beforeActive = getActiveSseCount();
    handle = await runQwenServe(
      {
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        maxConnections: 10,
      },
      { bridge: parkedBridge() },
    );
    const port = (handle.server.address() as { port: number }).port;
    const stream = await openStream(port, 'sess-health');
    const deep = (await (
      await fetch(`http://127.0.0.1:${port}/health?deep=1`)
    ).json()) as {
      connectedClients: number;
      connectedClientsMax: number | null;
    };
    expect(deep.connectedClients).toBe(beforeActive + 1);
    expect(deep.connectedClientsMax).toBe(8);
    await stream.body!.cancel();
  });

  it.each([-1, Number.NaN])(
    'rejects invalid maxSseConnections (%s) at boot',
    async (value) => {
      await expect(
        runQwenServe(
          {
            hostname: '127.0.0.1',
            port: 0,
            mode: 'http-bridge',
            maxSseConnections: value,
          },
          { bridge: parkedBridge() },
        ),
      ).rejects.toThrow(/maxSseConnections/);
    },
  );

  it('enables TCP keepalive on accepted sockets', async () => {
    const net = await import('node:net');
    const spy = vi.spyOn(net.Socket.prototype, 'setKeepAlive');
    try {
      handle = await runQwenServe(
        { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
        { bridge: fakeBridge() },
      );
      const port = (handle.server.address() as { port: number }).port;
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      expect(res.status).toBe(200);
      expect(spy).toHaveBeenCalledWith(true, 30_000);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('HTTPS SSE eviction force-close (TLS regression)', () => {
  // TLSSocket inherits net.Socket.resetAndDestroy, but its TLSWrap handle
  // rejects the call with ERR_INVALID_HANDLE_TYPE WITHOUT closing anything.
  // A force-close helper that only tries resetAndDestroy() therefore leaks
  // the TLS connection (and its listener/SSE slot) on every eviction path.
  // These regressions drive REAL HTTPS servers with paused clients and
  // assert the socket closes and both connection counts return to baseline.
  let handle: RunHandle | undefined;
  let tlsDir: string | undefined;
  afterEach(async () => {
    if (handle) {
      await handle.close();
      handle = undefined;
    }
    if (tlsDir) {
      await fsp.rm(tlsDir, { recursive: true, force: true });
      tlsDir = undefined;
    }
  });

  async function startTlsServe(
    opts: Partial<ServeOptions>,
    bridge: ReturnType<typeof fakeBridge>,
  ) {
    tlsDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'qws-tls-sse-'));
    const tlsCert = path.join(tlsDir, 'cert.pem');
    const tlsKey = path.join(tlsDir, 'key.pem');
    await fsp.writeFile(tlsCert, TEST_TLS_CERT);
    await fsp.writeFile(tlsKey, TEST_TLS_KEY);
    handle = await runQwenServe(
      {
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        tlsCert,
        tlsKey,
        ...opts,
      },
      { bridge },
    );
    return (handle.server.address() as { port: number }).port;
  }

  function openPausedHttpsStream(
    port: number,
    path_: string,
    deadlineMs = 2500,
  ) {
    // Resolves with the first close/abort/error signal the client sees;
    // 'timeout' means the server never closed the connection. The client
    // stays paused for the whole call (it never resumes), so it holds a
    // zero receive window; callers that must outlast the 5s force-close
    // fallback pass a larger deadlineMs.
    return new Promise<string>((resolve) => {
      const req = https.request(
        {
          hostname: '127.0.0.1',
          port,
          path: path_,
          rejectUnauthorized: false,
          agent: false,
        },
        (res) => {
          if (res.statusCode !== 200) {
            resolve(`status:${res.statusCode}`);
            res.resume();
            return;
          }
          res.pause();
          res.on('close', () => resolve('res-close'));
          res.on('aborted', () => resolve('res-aborted'));
          res.on('error', (e) => resolve(`res-error:${e.code}`));
        },
      );
      req.on('error', (e) => resolve(`req-error:${e.code}`));
      req.end();
      setTimeout(() => resolve('timeout'), deadlineMs).unref();
    });
  }

  it('writer-timeout eviction closes the TLS socket and frees the slot', async () => {
    // Write-throw simulation: after the first stalled write, the reaper's
    // terminal-frame write THROWS (socket already errored), so eviction
    // takes the immediate force-close branch — the exact path that threw
    // ERR_INVALID_HANDLE_TYPE on TLSSocket. The buffered-frame case (write
    // returning false) takes the graceful branch and is covered by the
    // paused-resume regression below.
    // Terminal frame write throws → immediate-RST branch on TLS.
    const { writeSpy, isStalled } = spyOnForcedSseStall({
      stallMarker: 'event: session_update',
      evicted: 'throw',
    });
    try {
      const beforeActive = getActiveSseCount();
      const bridge = fakeBridge({
        async *subscribeImpl(_sessionId, _opts) {
          yield { id: 1, v: 1, type: 'session_update', data: { tick: 1 } };
          await new Promise(() => {});
        },
      });
      const port = await startTlsServe({ writerIdleTimeoutMs: 200 }, bridge);
      const outcome = await openPausedHttpsStream(
        port,
        '/session/sess-A/events',
      );
      expect(isStalled()).toBe(true);
      expect(outcome).not.toBe('timeout');
      expect(outcome).not.toMatch(/^status:/);
      await expectSseSlotReleased(beforeActive, handle!.server);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('EventBus overflow eviction closes the TLS socket and frees the slot', async () => {
    // Real EventBus, real queue overflow: a paused HTTPS client with
    // maxQueued=16 while 1MiB frames are published. The overflow
    // diagnostic drives the route's client_evicted + force-close path.
    const bus = new EventBus();
    const bridge = fakeBridge();
    (bridge as unknown as { subscribeEvents: unknown }).subscribeEvents = (
      _sessionId: string,
      opts: Parameters<EventBus['subscribe']>[0],
    ) => bus.subscribe(opts);
    try {
      const beforeActive = getActiveSseCount();
      const port = await startTlsServe({}, bridge);
      const outcomePromise = openPausedHttpsStream(
        port,
        '/session/sess-A/events?maxQueued=16',
      );
      // Wait for the subscription to attach before publishing.
      const attachDeadline = Date.now() + 2000;
      while (bus.subscriberCount === 0 && Date.now() < attachDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(bus.subscriberCount).toBe(1);
      const payload = 'x'.repeat(1024 * 1024);
      for (let i = 0; i < 40; i++) {
        bus.publish({ type: 'session_update', data: { i, payload } });
      }
      const outcome = await outcomePromise;
      expect(outcome).not.toBe('timeout');
      expect(outcome).not.toMatch(/^status:/);
      await expectSseSlotReleased(beforeActive, handle!.server);
    } finally {
      bus.close();
    }
  });

  it('RSTs the underlying TCP socket (_parent) on TLS eviction via the fallback', async () => {
    // Pins the TLS _parent RST fallback specifically (verify-pr F1 / M7).
    // Real kernel backpressure (8MiB replay) + a client that stays paused
    // (never resumes), so eviction takes the graceful branch and the 5s
    // forceCloseSseResponse fallback is the only thing that can close the
    // zero-window peer. On TLS the helper's own resetAndDestroy() throws
    // (ERR_INVALID_HANDLE_TYPE); the RST must land on the underlying TCP
    // socket (_parent.resetAndDestroy). Deleting the _parent fallback (M7)
    // leaves only TLSSocket.destroy(), so no plain net.Socket is reset —
    // this assertion turns red. (The client-side error code does NOT
    // discriminate: TLSSocket.destroy() also surfaces ECONNRESET; the
    // property pinned here is the server-side parent RST.)
    //
    // The peer is kept paused and we POLL the spy for the parent reset
    // instead of resuming on a fixed timer (review R4-1): a fixed resume
    // races the 5s fallback — if a loaded runner delays the reaper tick, the
    // resume drains the replay first and the graceful close cancels the
    // fallback, failing correct code. Polling observes the actual RST.
    const net = await import('node:net');
    const tls = await import('node:tls');
    const resetSpy = vi.spyOn(net.Socket.prototype, 'resetAndDestroy');
    try {
      const beforeActive = getActiveSseCount();
      const blob = 'x'.repeat(8 * 1024 * 1024);
      const bridge = fakeBridge({
        async *subscribeImpl(_sessionId, _opts) {
          yield { id: 1, v: 1, type: 'session_update', data: { blob } };
          await new Promise(() => {});
        },
      });
      const port = await startTlsServe({ writerIdleTimeoutMs: 200 }, bridge);
      // Shared paused-client handshake (review R4-2); it stays paused, and
      // the deadline sits comfortably past the 5s fallback even if the
      // reaper tick is delayed on a loaded runner. The client is kept paused
      // for the whole test (backpressure); afterEach handle.close() reaps it.
      const outcomePromise = openPausedHttpsStream(
        port,
        '/session/sess-A/events',
        13_000,
      );
      const parentReset = () =>
        resetSpy.mock.instances.some((s) => !(s instanceof tls.TLSSocket));
      const deadline = Date.now() + 12_000;
      while (!parentReset() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      // The fallback must have RST'd the underlying TCP socket: at least one
      // resetAndDestroy call whose receiver is a plain net.Socket (the
      // _parent), not the TLSSocket whose own call throws. This server-side
      // spy is the authoritative signal — a truly paused zero-window client
      // does not process the RST until it resumes, so its close/error is not
      // asserted here.
      expect(parentReset()).toBe(true);
      await expectSseSlotReleased(beforeActive, handle!.server);
      // Let the paused client settle so it does not leak into the next test.
      await outcomePromise;
    } finally {
      resetSpy.mockRestore();
    }
  }, 25_000);
});

describe('SSE reaper arming and eviction frame delivery (review R1-6/R1-7)', () => {
  let handle: RunHandle | undefined;
  afterEach(async () => {
    if (handle) {
      await handle.close();
      handle = undefined;
    }
    vi.restoreAllMocks();
  });

  it('delivers the terminal eviction frame to a client that pauses then resumes', async () => {
    // Real kernel backpressure: an 8MiB event fills the send buffer while
    // the client pauses. res.write() returning false means the chunk WAS
    // buffered — the reaper must end gracefully (bounded RST fallback) so
    // a consumer that resumes reads event: client_evicted before EOF,
    // not ECONNRESET (review R1-7).
    const beforeActive = getActiveSseCount();
    const blob = 'x'.repeat(8 * 1024 * 1024);
    const bridge = fakeBridge({
      async *subscribeImpl(_sessionId, _opts) {
        yield { id: 1, v: 1, type: 'session_update', data: { blob } };
        await new Promise(() => {});
      },
    });
    handle = await runQwenServe(
      {
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        writerIdleTimeoutMs: 200,
      },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;
    const http = await import('node:http');
    const writes = vi.spyOn(http.ServerResponse.prototype, 'write');
    const watchdog = AbortSignal.timeout(12_000);
    const outcome = await new Promise<{
      sawEvicted: boolean;
      done: boolean;
      error?: string;
    }>((resolve) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/session/sess-A/events',
          agent: false,
          signal: watchdog,
        },
        (res) => {
          if (res.statusCode !== 200) {
            resolve({
              sawEvicted: false,
              done: false,
              error: `status:${res.statusCode}`,
            });
            res.resume();
            return;
          }
          let tail = '';
          let sawEvicted = false;
          res.pause();
          // Resume after the real reaper queues the terminal frame. A fixed
          // delay can resume the peer before the reaper runs on a loaded host.
          void vi
            .waitFor(
              () => {
                expect(
                  writes.mock.calls.some(
                    ([chunk]) =>
                      typeof chunk === 'string' &&
                      chunk.startsWith('event: client_evicted\n'),
                  ),
                ).toBe(true);
              },
              { timeout: 10_000 },
            )
            .then(
              () => res.resume(),
              () => req.destroy(new Error('terminal eviction was not queued')),
            );
          res.on('data', (chunk: Buffer) => {
            const text = tail + chunk.toString();
            sawEvicted ||=
              text.includes('event: client_evicted') &&
              text.includes('writer_idle_timeout');
            tail = text.slice(-1024);
          });
          res.on('end', () => resolve({ sawEvicted, done: true }));
          res.on('error', (e) =>
            resolve({ sawEvicted, done: false, error: e.code ?? e.message }),
          );
        },
      );
      req.on('error', (e) =>
        resolve({ sawEvicted: false, done: false, error: e.code ?? e.message }),
      );
      req.end();
    });
    expect(outcome.error).toBeUndefined();
    expect(outcome.done).toBe(true);
    expect(outcome.sawEvicted).toBe(true);
    await expectSseSlotReleased(beforeActive);
  }, 15_000);

  it('frees the slot via the 5s RST fallback when a buffered-frame eviction peer never resumes', async () => {
    // Graceful branch (review R2-1), driven by REAL kernel backpressure: an
    // 8MiB replay fills the send buffer while the client pauses and NEVER
    // resumes. The terminal frame write returns false naturally (buffered,
    // not thrown), so the route ends gracefully and arms the 5s
    // forceCloseSseResponse fallback. The zero-window peer never ACKs the
    // FIN queued behind the unsent replay, 'close' never fires on its own,
    // and that timer is the only path that RSTs the socket so
    // 'close' -> finalize -> activeSseCount-- releases the listener slot.
    // Deleting the setTimeout(..., 5_000) fallback must turn this red (the
    // FIN-WAIT-1 leak this PR exists to fix would otherwise ship green).
    const http = await import('node:http');
    type WriteCallback = (error?: Error | null) => void;
    const originalWrite = http.ServerResponse.prototype.write as unknown as (
      this: ServerResponse,
      chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | WriteCallback,
      cb?: WriteCallback,
    ) => boolean;
    // Observing spy only (calls through to the real write): pins that the
    // terminal frame was BUFFERED (write returned false), i.e. the graceful
    // branch was taken — not the write-throw immediate-RST branch.
    const writeSpy = vi.spyOn(http.ServerResponse.prototype, 'write');
    let evictionFrameBuffered = false;
    writeSpy.mockImplementation(function (
      this: ServerResponse,
      chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | WriteCallback,
      cb?: WriteCallback,
    ): boolean {
      const wrote =
        typeof encodingOrCb === 'function'
          ? originalWrite.call(this, chunk, encodingOrCb)
          : originalWrite.call(this, chunk, encodingOrCb, cb);
      const text = typeof chunk === 'string' ? chunk : chunk.toString();
      if (text.includes('event: client_evicted') && wrote === false) {
        evictionFrameBuffered = true;
      }
      return wrote;
    });
    try {
      const beforeActive = getActiveSseCount();
      const blob = 'x'.repeat(8 * 1024 * 1024);
      const bridge = fakeBridge({
        async *subscribeImpl(_sessionId, _opts) {
          yield { id: 1, v: 1, type: 'session_update', data: { blob } };
          await new Promise(() => {});
        },
      });
      handle = await runQwenServe(
        {
          hostname: '127.0.0.1',
          port: 0,
          mode: 'http-bridge',
          writerIdleTimeoutMs: 200,
        },
        { bridge },
      );
      const port = (handle.server.address() as { port: number }).port;
      // Paused client that NEVER resumes; the fallback RST (~5s after the
      // ~250ms eviction) is what closes it. 8s ceiling > 5s fallback.
      const outcome = await new Promise<string>((resolve) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/session/sess-A/events',
            agent: false,
          },
          (res) => {
            if (res.statusCode !== 200) {
              resolve(`status:${res.statusCode}`);
              res.resume();
              return;
            }
            res.pause();
            res.on('close', () => resolve('res-close'));
            res.on('error', (e) => resolve(`res-error:${e.code}`));
          },
        );
        req.on('error', (e) => resolve(`req-error:${e.code}`));
        req.end();
        setTimeout(() => resolve('timeout'), 8000).unref();
      });
      expect(evictionFrameBuffered).toBe(true);
      // The paused client never resumes, so it does not process the RST
      // until resume (known measurement artifact) — its outcome may be
      // 'timeout'. The SERVER-side counters are authoritative: the 8s wait
      // above outlasts the 5s fallback, which must have RST'd and freed the
      // slot. Removing the fallback leaves the socket in FIN-WAIT-1 and
      // these counts held (red).
      expect(outcome).not.toMatch(/^status:/);
      await expectSseSlotReleased(beforeActive, handle!.server);
    } finally {
      writeSpy.mockRestore();
    }
  }, 15_000);

  it('arms the reaper at the default budget when no flag is set', async () => {
    // Pins default-on ARMING behaviorally: opening a stream with no
    // explicit budget must register the reaper's polling interval
    // (60000/4 = 5000ms), and ticking it under a permanent stall must
    // evict. Reverting the arm gate to explicit-flag-only ships green
    // without this test (review R1-6 revert 1).
    const { isStalled } = spyOnForcedSseStall({
      stallMarker: 'event: session_update',
    });
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    const beforeActive = getActiveSseCount();
    const bridge = fakeBridge({
      async *subscribeImpl(_sessionId, _opts) {
        yield { id: 1, v: 1, type: 'session_update', data: { tick: 1 } };
        await new Promise(() => {});
      },
    });
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;
    const baseline5k = intervalSpy.mock.calls.filter(
      (c) => c[1] === 5000,
    ).length;
    const idxBeforeOpen = intervalSpy.mock.calls.length;

    const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`);
    expect(res.status).toBe(200);
    const stallDeadline = Date.now() + 2000;
    while (!isStalled() && Date.now() < stallDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(isStalled()).toBe(true);

    const new5k = intervalSpy.mock.calls
      .slice(idxBeforeOpen)
      .filter((c) => c[1] === 5000);
    // The default 60s budget polls at 5000ms; arming must add exactly
    // one such interval for this stream.
    expect(new5k.length).toBe(1);
    expect(intervalSpy.mock.calls.filter((c) => c[1] === 5000).length).toBe(
      baseline5k + 1,
    );

    // Advance the reaper's clock past the default budget and tick the
    // newly armed callback manually (no 60s real-time wait).
    const nowSpy = vi
      .spyOn(performance, 'now')
      .mockReturnValue(performance.now() + 70_000);
    try {
      (new5k[0][0] as () => void)();
    } finally {
      nowSpy.mockRestore();
    }

    const { sawMarker } = await readSseUntilMarker(
      res.body!,
      ['event: client_evicted'],
      2000,
    );
    expect(sawMarker).toBe(true);
    await expectSseSlotReleased(beforeActive);
  });

  it('evicts a heartbeat-only stall when no events are ever yielded', async () => {
    // For a phantom client that yields no events, the 15s heartbeat is
    // the only write that can ever observe the stall. Routing the
    // heartbeat through a plain write that bypasses backpressure would
    // ship green without this test (review R1-6 revert 2). The heartbeat
    // interval callback is captured and ticked manually so the test does
    // not burn the real 15s wait (issue #17554 follow-up 4); the property
    // is unchanged — the heartbeat write itself must set the stall stamp
    // via the backpressure path, or no eviction follows and this is red.
    const { isStalled } = spyOnForcedSseStall({ stallMarker: ': heartbeat' });
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    const beforeActive = getActiveSseCount();
    const bridge = fakeBridge({
      // eslint-disable-next-line require-yield
      async *subscribeImpl(_sessionId, _opts) {
        await new Promise(() => {});
      },
    });
    handle = await runQwenServe(
      {
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        writerIdleTimeoutMs: 200,
      },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;
    const idxBeforeOpen = intervalSpy.mock.calls.length;
    const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`);
    expect(res.status).toBe(200);
    // Tick this stream's own 15s heartbeat callback once (no real wait).
    const heartbeat = intervalSpy.mock.calls
      .slice(idxBeforeOpen)
      .find((c) => c[1] === 15_000);
    expect(heartbeat).toBeDefined();
    (heartbeat![0] as () => void)();
    const stallDeadline = Date.now() + 2000;
    while (!isStalled() && Date.now() < stallDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(isStalled()).toBe(true);
    // The 200ms budget polls at 250ms; eviction lands within a few ticks.
    const { sawMarker, ended } = await readSseUntilMarker(
      res.body!,
      ['event: client_evicted', 'writer_idle_timeout'],
      3000,
    );
    expect(sawMarker || ended).toBe(true);
    await expectSseSlotReleased(beforeActive);
  }, 10_000);

  it('honors maxSseConnections: 0 as unlimited', async () => {
    // The documented opt-out must not start enforcing a cap of 1
    // (review R1-6 revert 3).
    const beforeActive = getActiveSseCount();
    const bridge = fakeBridge({
      // eslint-disable-next-line require-yield
      async *subscribeImpl(_sessionId, _opts) {
        await new Promise(() => {});
      },
    });
    handle = await runQwenServe(
      {
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        maxSseConnections: 0,
      },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;
    const status = (await (
      await fetch(`http://127.0.0.1:${port}/daemon/status?detail=full`)
    ).json()) as { limits: { maxSseConnections: number | null } };
    expect(status.limits.maxSseConnections).toBeNull();
    const first = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`);
    expect(first.status).toBe(200);
    const second = await fetch(
      `http://127.0.0.1:${port}/session/sess-B/events`,
    );
    expect(second.status).toBe(200);
    expect(getActiveSseCount()).toBe(beforeActive + 2);
    await first.body!.cancel();
    await second.body!.cancel();
  });
});
