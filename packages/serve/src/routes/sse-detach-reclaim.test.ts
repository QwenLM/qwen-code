/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import { createServer, request as httpRequest, type Server } from 'node:http';
import {
  appendFile,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { ChatRecord } from '@qwen-code/qwen-code-core';
import { getSubagentSessionDir } from '@qwen-code/qwen-code-core/agents/agent-transcript.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { createVirtualSubagentSessionId } from '../virtual-subagent-sessions.js';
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

  it('closes a detaching virtual subagent SSE stream over HTTP and frees its global SSE slot under maxSseConnections=1', async () => {
    const agent = new FakeWorkspaceAgent();
    bridge = createAcpSessionBridge({
      boundWorkspace: root,
      channelFactory: async () => makeTrackedChannel(agent).channel,
      channelIdleTimeoutMs: 0,
      sessionIdleTimeoutMs: 30 * 60_000,
    });

    const parentSessionId = '11111111-2222-4333-8444-555555555551';
    const agentId = 'agent-vs-cap';
    const projectDir = Storage.runWithResolvedRuntimeBaseDir(
      Storage.getRuntimeBaseDir(),
      () => new Storage(root).getProjectDir(),
    );
    const chatsDir = path.join(projectDir, 'chats');
    await mkdir(chatsDir, { recursive: true });
    await writeFile(
      path.join(chatsDir, `${parentSessionId}.jsonl`),
      `${JSON.stringify({
        uuid: 'p1',
        parentUuid: null,
        sessionId: parentSessionId,
        timestamp: new Date(500).toISOString(),
        type: 'user',
        cwd: root,
        version: 'test',
        message: { role: 'user', parts: [{ text: 'parent turn' }] },
      })}\n`,
    );
    const subagentDir = getSubagentSessionDir(projectDir, parentSessionId);
    await mkdir(subagentDir, { recursive: true });
    const chatRec: ChatRecord = {
      uuid: 'u1',
      parentUuid: null,
      sessionId: parentSessionId,
      timestamp: new Date(1_000).toISOString(),
      type: 'user',
      cwd: root,
      version: 'test',
      message: { role: 'user', parts: [{ text: 'hello subagent' }] },
    };
    await writeFile(
      path.join(subagentDir, `agent-${agentId}.jsonl`),
      `${JSON.stringify(chatRec)}\n`,
    );
    await writeFile(
      path.join(subagentDir, `agent-${agentId}.meta.json`),
      JSON.stringify({
        agentId,
        toolUseId: 'tool-1',
        description: 'Inspect cap',
        agentType: 'Explore',
        parentSessionId,
        parentAgentId: null,
        isBackgrounded: true,
        status: 'running',
        createdAt: new Date(1_000).toISOString(),
        lastUpdatedAt: new Date(1_500).toISOString(),
      }),
    );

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
        maxSseConnections: 1,
      },
      undefined,
      { bridge },
    );
    server.on('request', app);
    const baseUrl = `http://127.0.0.1:${port}`;
    const virtualId = createVirtualSubagentSessionId(parentSessionId, agentId);

    try {
      const loadRes = await fetch(
        `${baseUrl}/session/${encodeURIComponent(virtualId)}/load`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Qwen-Client-Id': 'subagent-detail:one',
          },
          body: JSON.stringify({}),
        },
      );
      expect(loadRes.status).toBe(200);

      // Client 1 opens the single allowed SSE slot and keeps its TCP socket open
      // (modeling a proxy that keeps ACKing without propagating FIN).
      const sseReq1 = httpRequest(
        `${baseUrl}/session/${encodeURIComponent(virtualId)}/events`,
        {
          method: 'GET',
          headers: {
            Accept: 'text/event-stream',
            'X-Qwen-Client-Id': 'subagent-detail:one',
          },
        },
      );
      sseReq1.end();
      const [sseRes1] = await once(sseReq1, 'response');
      expect(sseRes1.statusCode).toBe(200);
      const sse1Ended = new Promise<void>((resolve) => {
        sseRes1.once('end', () => resolve());
        sseRes1.once('close', () => resolve());
      });
      sseRes1.resume();

      // Confirm the 1-slot SSE cap is saturated while client 1 is connected.
      const rejectedRes = await fetch(
        `${baseUrl}/session/${encodeURIComponent(virtualId)}/events`,
        {
          headers: {
            Accept: 'text/event-stream',
            'X-Qwen-Client-Id': 'subagent-detail:two',
          },
        },
      );
      expect(rejectedRes.status).toBe(503);
      expect((await rejectedRes.json()) as { code?: string }).toMatchObject({
        code: 'sse_connection_limit_exceeded',
      });

      // Client 1 detaches WITHOUT closing its TCP socket.
      const detachRes = await fetch(
        `${baseUrl}/session/${encodeURIComponent(virtualId)}/detach`,
        {
          method: 'POST',
          headers: { 'X-Qwen-Client-Id': 'subagent-detail:one' },
        },
      );
      expect(detachRes.status).toBe(204);

      let timer: NodeJS.Timeout | undefined;
      const closedPromptly = await Promise.race([
        sse1Ended.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), 3_000);
        }),
      ]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      });
      if (!closedPromptly) sseReq1.destroy();
      expect(
        closedPromptly,
        'expected virtual subagent SSE response to end promptly after /detach',
      ).toBe(true);

      // The freed slot must immediately admit client 2 with HTTP 200.
      const sseReq2 = httpRequest(
        `${baseUrl}/session/${encodeURIComponent(virtualId)}/events`,
        {
          method: 'GET',
          headers: {
            Accept: 'text/event-stream',
            'X-Qwen-Client-Id': 'subagent-detail:two',
          },
        },
      );
      sseReq2.end();
      const [sseRes2] = await once(sseReq2, 'response');
      expect(sseRes2.statusCode).toBe(200);
      sseReq2.destroy();
    } finally {
      await rm(projectDir, { recursive: true, force: true });
    }
  });

  it('closes only the detaching virtual subagent SSE client over HTTP while sibling subscribers stay live', async () => {
    const agent = new FakeWorkspaceAgent();
    bridge = createAcpSessionBridge({
      boundWorkspace: root,
      channelFactory: async () => makeTrackedChannel(agent).channel,
      channelIdleTimeoutMs: 0,
      sessionIdleTimeoutMs: 30 * 60_000,
    });

    const parentSessionId = '11111111-2222-4333-8444-555555555552';
    const agentId = 'agent-vs-sibling';
    const projectDir = Storage.runWithResolvedRuntimeBaseDir(
      Storage.getRuntimeBaseDir(),
      () => new Storage(root).getProjectDir(),
    );
    const chatsDir = path.join(projectDir, 'chats');
    await mkdir(chatsDir, { recursive: true });
    await writeFile(
      path.join(chatsDir, `${parentSessionId}.jsonl`),
      `${JSON.stringify({
        uuid: 'p1',
        parentUuid: null,
        sessionId: parentSessionId,
        timestamp: new Date(500).toISOString(),
        type: 'user',
        cwd: root,
        version: 'test',
        message: { role: 'user', parts: [{ text: 'parent turn' }] },
      })}\n`,
    );
    const subagentDir = getSubagentSessionDir(projectDir, parentSessionId);
    await mkdir(subagentDir, { recursive: true });
    const jsonlPath = path.join(subagentDir, `agent-${agentId}.jsonl`);
    const firstRec: ChatRecord = {
      uuid: 'u1',
      parentUuid: null,
      sessionId: parentSessionId,
      timestamp: new Date(1_000).toISOString(),
      type: 'user',
      cwd: root,
      version: 'test',
      message: { role: 'user', parts: [{ text: 'initial prompt' }] },
    };
    await writeFile(jsonlPath, `${JSON.stringify(firstRec)}\n`);
    await writeFile(
      path.join(subagentDir, `agent-${agentId}.meta.json`),
      JSON.stringify({
        agentId,
        toolUseId: 'tool-2',
        description: 'Sibling check',
        agentType: 'Explore',
        parentSessionId,
        parentAgentId: null,
        isBackgrounded: true,
        status: 'running',
        createdAt: new Date(1_000).toISOString(),
        lastUpdatedAt: new Date(1_500).toISOString(),
      }),
    );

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
    const virtualId = createVirtualSubagentSessionId(parentSessionId, agentId);

    try {
      const sseReqA = httpRequest(
        `${baseUrl}/session/${encodeURIComponent(virtualId)}/events`,
        {
          method: 'GET',
          headers: {
            Accept: 'text/event-stream',
            'X-Qwen-Client-Id': 'subagent-detail:A',
          },
        },
      );
      sseReqA.end();
      const [sseResA] = await once(sseReqA, 'response');
      expect(sseResA.statusCode).toBe(200);
      const sseAEnded = new Promise<void>((resolve) => {
        sseResA.once('end', () => resolve());
        sseResA.once('close', () => resolve());
      });
      sseResA.resume();

      const sseReqB = httpRequest(
        `${baseUrl}/session/${encodeURIComponent(virtualId)}/events`,
        {
          method: 'GET',
          headers: {
            Accept: 'text/event-stream',
            'X-Qwen-Client-Id': 'subagent-detail:B',
          },
        },
      );
      sseReqB.end();
      const [sseResB] = await once(sseReqB, 'response');
      expect(sseResB.statusCode).toBe(200);
      let bChunks = '';
      sseResB.setEncoding('utf8');
      sseResB.on('data', (chunk: string) => {
        bChunks += chunk;
      });
      const sseBEnded = new Promise<void>((resolve) => {
        sseResB.once('end', () => resolve());
        sseResB.once('close', () => resolve());
      });

      // Headerless detach must not close either client.
      const anonDetach = await fetch(
        `${baseUrl}/session/${encodeURIComponent(virtualId)}/detach`,
        { method: 'POST' },
      );
      expect(anonDetach.status).toBe(204);

      // Detach client A only.
      const detachA = await fetch(
        `${baseUrl}/session/${encodeURIComponent(virtualId)}/detach`,
        {
          method: 'POST',
          headers: { 'X-Qwen-Client-Id': 'subagent-detail:A' },
        },
      );
      expect(detachA.status).toBe(204);

      let timerA: NodeJS.Timeout | undefined;
      const aClosed = await Promise.race([
        sseAEnded.then(() => true),
        new Promise<boolean>((resolve) => {
          timerA = setTimeout(() => resolve(false), 3_000);
        }),
      ]).finally(() => {
        if (timerA !== undefined) clearTimeout(timerA);
      });
      if (!aClosed) sseReqA.destroy();
      expect(aClosed).toBe(true);

      // Client B must still receive live appended subagent transcript records.
      const secondRec: ChatRecord = {
        uuid: 'a2',
        parentUuid: 'u1',
        sessionId: parentSessionId,
        timestamp: new Date(2_000).toISOString(),
        type: 'assistant',
        cwd: root,
        version: 'test',
        message: {
          role: 'model',
          parts: [{ text: 'sibling-b-still-live-token' }],
        },
      };
      await appendFile(jsonlPath, `${JSON.stringify(secondRec)}\n`);

      const deadline = Date.now() + 4_000;
      while (
        !bChunks.includes('sibling-b-still-live-token') &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(bChunks).toContain('sibling-b-still-live-token');

      // Detach client B and confirm its stream also ends cleanly.
      const detachB = await fetch(
        `${baseUrl}/session/${encodeURIComponent(virtualId)}/detach`,
        {
          method: 'POST',
          headers: { 'X-Qwen-Client-Id': 'subagent-detail:B' },
        },
      );
      expect(detachB.status).toBe(204);

      let timerB: NodeJS.Timeout | undefined;
      const bClosed = await Promise.race([
        sseBEnded.then(() => true),
        new Promise<boolean>((resolve) => {
          timerB = setTimeout(() => resolve(false), 3_000);
        }),
      ]).finally(() => {
        if (timerB !== undefined) clearTimeout(timerB);
      });
      if (!bClosed) sseReqB.destroy();
      expect(bClosed).toBe(true);
    } finally {
      await rm(projectDir, { recursive: true, force: true });
    }
  });
});
