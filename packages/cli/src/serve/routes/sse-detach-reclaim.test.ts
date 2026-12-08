/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  AgentSideConnection,
  type Agent,
  type InitializeResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type NewSessionResponse,
  type PromptResponse,
} from '@agentclientprotocol/sdk';
import { createAcpSessionBridge } from '@qwen-code/acp-bridge/bridge';
import type { AcpSessionBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import type { AcpChannel } from '@qwen-code/acp-bridge/channel';
import { createInMemoryChannel } from '@qwen-code/acp-bridge/inMemoryChannel';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServeApp } from '../server.js';

class FakeWorkspaceAgent {
  private nextId = 1;
  readonly loadedSessionIds: string[] = [];

  async initialize(): Promise<InitializeResponse> {
    return {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true },
    };
  }

  async newSession(): Promise<NewSessionResponse> {
    return { sessionId: `sess-${this.nextId++}` };
  }

  async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
    this.loadedSessionIds.push(params.sessionId);
    return {};
  }

  async authenticate(): Promise<void> {}

  async prompt(): Promise<PromptResponse> {
    return { stopReason: 'end_turn' };
  }

  async cancel(): Promise<void> {}

  async extMethod(method: string): Promise<Record<string, unknown>> {
    if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
      return { closed: true };
    }
    return {};
  }
}

function makeTrackedChannel(agent: FakeWorkspaceAgent): {
  channel: AcpChannel;
  getKilled: () => boolean;
} {
  const { clientStream, agentStream, abort } = createInMemoryChannel();
  new AgentSideConnection(() => agent as unknown as Agent, agentStream);
  let killed = false;
  let exit!: () => void;
  const exited = new Promise<undefined>((resolve) => {
    exit = () => resolve(undefined);
  });
  const stop = () => {
    if (killed) return;
    killed = true;
    abort();
    exit();
  };
  return {
    channel: {
      stream: clientStream,
      exited,
      kill: async () => stop(),
      killSync: stop,
    },
    getKilled: () => killed,
  };
}

describe('HTTP SSE + /detach idle ACP child reclamation', () => {
  let root: string;
  let server: Server | undefined;
  let bridge: AcpSessionBridge | undefined;

  beforeEach(async () => {
    root = await realpath(
      await mkdtemp(path.join(os.tmpdir(), 'qwen-sse-detach-reclaim-')),
    );
  });

  afterEach(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    await bridge?.shutdown();
    bridge = undefined;
    await rm(root, { recursive: true, force: true });
  });

  it('closes the detaching client SSE response over HTTP, reclaims the idle ACP child, and restores transparently', async () => {
    const agent = new FakeWorkspaceAgent();
    const spawned: Array<{ getKilled: () => boolean }> = [];
    bridge = createAcpSessionBridge({
      boundWorkspace: root,
      channelFactory: async () => {
        const handle = makeTrackedChannel(agent);
        spawned.push({ getKilled: handle.getKilled });
        return handle.channel;
      },
      channelIdleTimeoutMs: 0,
      sessionIdleTimeoutMs: 30 * 60_000,
    });

    server = createServer();
    await new Promise<void>((resolve) =>
      server!.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    const app = createServeApp(
      {
        hostname: '127.0.0.1',
        port,
        workspace: root,
        requireAuth: false,
        mode: 'http-bridge',
      },
      undefined,
      { bridge },
    );
    server.on('request', app);
    const baseUrl = `http://127.0.0.1:${port}`;

    const spawnRes = await fetch(`${baseUrl}/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceCwd: root }),
    });
    expect(spawnRes.status).toBe(200);
    const { sessionId, clientId } = (await spawnRes.json()) as {
      sessionId: string;
      clientId: string;
    };
    expect(spawned).toHaveLength(1);
    expect(bridge.isChannelLive()).toBe(true);

    // Open a real HTTP SSE stream tagged with X-Qwen-Client-Id and leave it open.
    const sseReq = httpRequest(
      `${baseUrl}/session/${encodeURIComponent(sessionId)}/events`,
      {
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
          'X-Qwen-Client-Id': clientId,
        },
      },
    );
    sseReq.end();
    const [sseRes] = await once(sseReq, 'response');
    expect(sseRes.statusCode).toBe(200);
    // Drain incoming SSE bytes (such as the initial comment/headers) while the
    // socket stays open, simulating a client that fails to abort its SSE fetch.
    sseRes.resume();
    const sseEnded = once(sseRes, 'end');

    // Client detaches without closing the SSE socket first.
    const detachRes = await fetch(
      `${baseUrl}/session/${encodeURIComponent(sessionId)}/detach`,
      {
        method: 'POST',
        headers: { 'X-Qwen-Client-Id': clientId },
      },
    );
    expect(detachRes.status).toBe(204);

    // The server must terminate that client's SSE stream promptly and reclaim
    // the idle ACP child. Race against a bounded deadline so a missing clientId
    // wire fails with a behavioural assertion instead of a 15s test timeout.
    let sseDeadlineTimer: NodeJS.Timeout | undefined;
    const sseClosedPromptly = await Promise.race([
      sseEnded.then(() => true),
      new Promise<boolean>((resolve) => {
        sseDeadlineTimer = setTimeout(() => resolve(false), 3_000);
      }),
    ]).finally(() => {
      if (sseDeadlineTimer !== undefined) clearTimeout(sseDeadlineTimer);
    });
    if (!sseClosedPromptly) sseReq.destroy();
    expect(
      sseClosedPromptly,
      'expected detached client SSE stream to end promptly after /detach',
    ).toBe(true);
    expect(bridge.sessionCount).toBe(0);
    expect(bridge.isChannelLive()).toBe(false);
    expect(spawned[0]!.getKilled()).toBe(true);

    // A subsequent load transparently respawns a fresh ACP child and restores the session.
    const loadRes = await fetch(
      `${baseUrl}/session/${encodeURIComponent(sessionId)}/load`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceCwd: root }),
      },
    );
    expect(loadRes.status).toBe(200);
    expect(spawned).toHaveLength(2);
    expect(agent.loadedSessionIds).toEqual([sessionId]);
    expect(bridge.isChannelLive()).toBe(true);
    expect(spawned[1]!.getKilled()).toBe(false);
  });

  it('reclaims the idle ACP child when a trailing anonymous HTTP SSE socket closes after /detach', async () => {
    const agent = new FakeWorkspaceAgent();
    const spawned: Array<{ getKilled: () => boolean }> = [];
    bridge = createAcpSessionBridge({
      boundWorkspace: root,
      channelFactory: async () => {
        const handle = makeTrackedChannel(agent);
        spawned.push({ getKilled: handle.getKilled });
        return handle.channel;
      },
      channelIdleTimeoutMs: 0,
      sessionIdleTimeoutMs: 30 * 60_000,
    });

    server = createServer();
    await new Promise<void>((resolve) =>
      server!.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    const app = createServeApp(
      {
        hostname: '127.0.0.1',
        port,
        workspace: root,
        requireAuth: false,
        mode: 'http-bridge',
      },
      undefined,
      { bridge },
    );
    server.on('request', app);
    const baseUrl = `http://127.0.0.1:${port}`;

    const spawnRes = await fetch(`${baseUrl}/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceCwd: root }),
    });
    expect(spawnRes.status).toBe(200);
    const { sessionId, clientId } = (await spawnRes.json()) as {
      sessionId: string;
      clientId: string;
    };

    // Open an anonymous SSE stream (no X-Qwen-Client-Id header).
    const sseReq = httpRequest(
      `${baseUrl}/session/${encodeURIComponent(sessionId)}/events`,
      {
        method: 'GET',
        headers: { Accept: 'text/event-stream' },
      },
    );
    sseReq.end();
    const [sseRes] = await once(sseReq, 'response');
    expect(sseRes.statusCode).toBe(200);
    sseRes.resume();

    // Detach arrives while the anonymous SSE stream is still open.
    const detachRes = await fetch(
      `${baseUrl}/session/${encodeURIComponent(sessionId)}/detach`,
      {
        method: 'POST',
        headers: { 'X-Qwen-Client-Id': clientId },
      },
    );
    expect(detachRes.status).toBe(204);
    expect(bridge.sessionCount).toBe(1);
    expect(spawned[0]!.getKilled()).toBe(false);

    // Once the client closes the trailing anonymous SSE socket, the idle ACP child is reclaimed.
    sseReq.destroy();
    const deadline = Date.now() + 5_000;
    while (
      (bridge.sessionCount !== 0 || !spawned[0]!.getKilled()) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(bridge.sessionCount).toBe(0);
    expect(bridge.isChannelLive()).toBe(false);
    expect(spawned[0]!.getKilled()).toBe(true);
  });
});
