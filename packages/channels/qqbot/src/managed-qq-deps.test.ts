/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer, type Server } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createManagedQqSender,
  createManagedQqStreamClient,
} from './managed-qq-deps.js';
import type { ManagedQqStreamEvent } from './managed-qq-adapter.js';
import { QQ_GROUP_AND_C2C_INTENT } from './qq-protocol.js';
import { OpCode } from './types.js';

const ALICE_OPENID = '0123456789ABCDEF0123456789ABCDEF';

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
}

type FakeReply =
  | { status: number; body: Record<string, unknown>; rawBody?: undefined }
  | { status: number; rawBody: string; body?: undefined };

describe('createManagedQqSender against real local HTTP server', () => {
  let server: Server | undefined;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  async function startFakeQqHttp(
    handler: (
      req: RecordedRequest,
      count: { token: number; send: number; gateway: number },
    ) => FakeReply,
  ) {
    const requests: RecordedRequest[] = [];
    const count = { token: 0, send: 0, gateway: 0 };
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        const recorded: RecordedRequest = {
          method: req.method ?? 'GET',
          url: req.url ?? '',
          headers: req.headers,
          body: parsed,
        };
        requests.push(recorded);
        if (recorded.url.includes('/getAppAccessToken')) count.token += 1;
        if (recorded.url.includes('/v2/users/')) count.send += 1;
        if (recorded.url.includes('/gateway')) count.gateway += 1;
        const reply = handler(recorded, count);
        res.writeHead(reply.status, { 'content-type': 'application/json' });
        res.end(
          reply.rawBody !== undefined
            ? reply.rawBody
            : JSON.stringify(reply.body),
        );
      });
    });
    await new Promise<void>((resolve) =>
      server!.listen(0, '127.0.0.1', resolve),
    );
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    return {
      apiBaseUrl: base,
      tokenUrl: `${base}/app/getAppAccessToken`,
      requests,
      count,
    };
  }

  it('caches access token, refreshes 60s before expiry, evicts on 401 and invalid-token code, and returns provider id', async () => {
    let nowMs = 1_000_000;
    let tokenSeq = 0;
    const { apiBaseUrl, tokenUrl, requests, count } = await startFakeQqHttp(
      (req, c) => {
        if (req.url.includes('/getAppAccessToken')) {
          tokenSeq += 1;
          return {
            status: 200,
            body: { access_token: `tok-${tokenSeq}`, expires_in: 120 },
          };
        }
        if (c.send === 2) {
          return {
            status: 401,
            body: { code: 11244, message: 'token expired' },
          };
        }
        if (c.send === 4) {
          return {
            status: 400,
            body: { code: 11244, message: 'token invalid' },
          };
        }
        return { status: 200, body: { id: `qq-msg-${c.send}` } };
      },
    );

    const send = createManagedQqSender({
      appId: '102000001',
      appSecret: 'sec-1',
      apiBaseUrl,
      tokenUrl,
      now: () => nowMs,
    });

    const first = await send(ALICE_OPENID, 'hello', 'm1', 'reply-1', 1);
    expect(first).toEqual({ providerMessageId: 'qq-msg-1' });
    expect(count.token).toBe(1);
    const firstSend = requests.find((r) => r.url.includes('/v2/users/'))!;
    expect(firstSend.headers['authorization']).toBe('QQBot tok-1');
    expect(firstSend.body).toEqual({
      content: 'hello',
      msg_type: 0,
      msg_id: 'reply-1',
      msg_seq: 1,
    });

    // HTTP 401 evicts token and classifies as unknown (definitive: false).
    await expect(send(ALICE_OPENID, 'two', 'm2')).rejects.toMatchObject({
      definitive: false,
    });
    // Next send re-fetches tok-2 and succeeds.
    await send(ALICE_OPENID, 'three', 'm3');
    expect(count.token).toBe(2);
    expect(requests.at(-1)?.headers['authorization']).toBe('QQBot tok-2');

    // HTTP 400 with QQ invalid-token code (11244) also evicts and stays unknown.
    await expect(send(ALICE_OPENID, 'four', 'm4')).rejects.toMatchObject({
      definitive: false,
    });
    await send(ALICE_OPENID, 'five', 'm5');
    expect(count.token).toBe(3);
    expect(requests.at(-1)?.headers['authorization']).toBe('QQBot tok-3');

    // Advance 61s into the 120s token -> enters 60s refresh lead window -> fetches tok-4.
    nowMs += 61_000;
    await send(ALICE_OPENID, 'six', 'm6');
    expect(count.token).toBe(4);
    expect(requests.at(-1)?.headers['authorization']).toBe('QQBot tok-4');
  });

  it('splits multi-chunk sends with incrementing msg_seq and downgrades chunk > 0 permanent errors to unknown', async () => {
    const { apiBaseUrl, tokenUrl, requests } = await startFakeQqHttp(
      (req, c) => {
        if (req.url.includes('/getAppAccessToken')) {
          return {
            status: 200,
            body: { access_token: 'tok-multi', expires_in: 7200 },
          };
        }
        // First multi-chunk send succeeds across both chunks (send 1 & 2).
        if (c.send === 1) return { status: 200, body: { id: 'qq-chunk-0' } };
        if (c.send === 2) return { status: 200, body: { id: 'qq-chunk-1' } };
        // Second multi-chunk send: chunk 0 ok (send 3), chunk 1 permanent 400 (send 4).
        if (c.send === 3) return { status: 200, body: { id: 'qq-p2-0' } };
        return { status: 400, body: { code: 40054001, message: 'bad req' } };
      },
    );

    const send = createManagedQqSender({
      appId: '102000001',
      appSecret: 'sec-1',
      apiBaseUrl,
      tokenUrl,
      chunkLimit: 10,
    });

    const ok = await send(
      ALICE_OPENID,
      '1234567890abcdefgh',
      'm-ok',
      'reply-7',
      5,
    );
    expect(ok).toEqual({ providerMessageId: 'qq-chunk-0' });
    const okPayloads = requests
      .filter((r) => r.url.includes('/v2/users/'))
      .map((r) => r.body);
    expect(okPayloads).toEqual([
      { content: '1234567890', msg_type: 0, msg_id: 'reply-7', msg_seq: 5 },
      { content: 'abcdefgh', msg_type: 0, msg_id: 'reply-7', msg_seq: 6 },
    ]);

    // Chunk 1 fails with a permanent 400 JSON error -> must downgrade to unknown.
    await expect(
      send(ALICE_OPENID, '1234567890abcdefgh', 'm-partial', 'reply-7', 7),
    ).rejects.toMatchObject({ definitive: false });
  });

  it('classifies truncated 200, HTML/truncated 4xx, 407/408/429/5xx, rate-limit 400, permanent JSON 400, and blank text', async () => {
    const { apiBaseUrl, tokenUrl, requests } = await startFakeQqHttp(
      (req, c) => {
        if (req.url.includes('/getAppAccessToken')) {
          return {
            status: 200,
            body: { access_token: 'tok-cls', expires_in: 7200 },
          };
        }
        switch (c.send) {
          case 1:
            return { status: 200, rawBody: '{"id":"trunc' };
          case 2:
            return { status: 200, body: { code: 22009, message: 'limit' } };
          case 3:
            return { status: 400, rawBody: '<html>Bad Gateway</html>' };
          case 4:
            return { status: 400, rawBody: '' };
          case 5:
            return { status: 407, body: { code: 40054001 } };
          case 6:
            return { status: 429, body: { code: 22009 } };
          case 7:
            return {
              status: 400,
              body: { code: 22009, message: 'rate limit' },
            };
          case 8:
            return { status: 503, body: { code: 40054001 } };
          default:
            return {
              status: 400,
              body: { code: 40054001, message: 'invalid target' },
            };
        }
      },
    );

    const send = createManagedQqSender({
      appId: '102000001',
      appSecret: 'sec-1',
      apiBaseUrl,
      tokenUrl,
    });

    // Pre-send permanent rejections (never hit the wire).
    await expect(send('bad-openid', 'hi', 'm0')).rejects.toMatchObject({
      definitive: true,
    });
    await expect(send(ALICE_OPENID, '   \n\t  ', 'm0b')).rejects.toMatchObject({
      definitive: true,
    });
    expect(requests).toHaveLength(0);

    // 1..8 are all non-definitive (unknown).
    for (let i = 1; i <= 8; i++) {
      await expect(
        send(ALICE_OPENID, `case-${i}`, `m${i}`),
      ).rejects.toMatchObject({ definitive: false });
    }

    // 9: chunk 0 permanent JSON 400 -> definitive: true.
    await expect(send(ALICE_OPENID, 'case-9', 'm9')).rejects.toMatchObject({
      definitive: true,
    });
  });

  it('requires a non-empty provider message id on every chunk response and stays unknown otherwise', async () => {
    const { apiBaseUrl, tokenUrl, count, requests } = await startFakeQqHttp(
      (req, c) => {
        if (req.url.includes('/getAppAccessToken')) {
          return {
            status: 200,
            body: { access_token: 'tok-ids', expires_in: 7200 },
          };
        }
        switch (c.send) {
          case 1:
            return {
              status: 200,
              body: { error: 'upstream unavailable' },
            };
          case 2:
            return { status: 200, body: { id: 'ok1' } };
          case 3:
            return { status: 200, body: { success: false } };
          default:
            return { status: 200, body: { id: '   ' } };
        }
      },
    );
    const send = createManagedQqSender({
      appId: '102000001',
      appSecret: 'sec-1',
      apiBaseUrl,
      tokenUrl,
      chunkLimit: 10,
    });

    // Single chunk: HTTP 200 without a message id must stay unknown.
    await expect(send(ALICE_OPENID, 'hello', 'm-single')).rejects.toMatchObject(
      {
        definitive: false,
      },
    );
    // Two chunks: chunk 0 has id 'ok1', final chunk lacks id -> whole segment unknown.
    await expect(
      send(ALICE_OPENID, '1234567890abcdefgh', 'm-multi'),
    ).rejects.toMatchObject({
      definitive: false,
    });
    // Blank id is likewise not success evidence.
    await expect(
      send(ALICE_OPENID, 'hello', 'm-blank-id'),
    ).rejects.toMatchObject({
      definitive: false,
    });
    expect(count.send).toBe(4);
    expect(requests.filter((r) => r.url.includes('/v2/users/'))).toHaveLength(
      4,
    );
  });

  it('evicts the cached token when /gateway rejects it with invalid-token codes on HTTP 400 or HTTP 200', async () => {
    let mode: '400-code' | '200-code' | '401' = '400-code';
    let tokenCalls = 0;
    const gatewayAuths: Array<string | undefined> = [];
    const { apiBaseUrl, tokenUrl } = await startFakeQqHttp((req) => {
      if (req.url.includes('/getAppAccessToken')) {
        tokenCalls += 1;
        return {
          status: 200,
          body: { access_token: `gw-tok-${tokenCalls}`, expires_in: 7200 },
        };
      }
      if (req.url.includes('/gateway')) {
        const auth = req.headers['authorization'];
        gatewayAuths.push(typeof auth === 'string' ? auth : undefined);
        if (mode === '400-code') {
          return {
            status: 400,
            body: { code: 11244, message: 'token invalid' },
          };
        }
        if (mode === '200-code') {
          return { status: 200, body: { code: 11244 } };
        }
        return { status: 401, body: {} };
      }
      return { status: 404, body: {} };
    });

    for (const nextMode of ['400-code', '200-code', '401'] as const) {
      mode = nextMode;
      tokenCalls = 0;
      gatewayAuths.length = 0;
      const client = createManagedQqStreamClient(
        {
          appId: '102000001',
          appSecret: 'sec-1',
          apiBaseUrl,
          tokenUrl,
        },
        () => {},
      );
      for (let attempt = 0; attempt < 3; attempt++) {
        await expect(client.connect()).rejects.toThrow();
      }
      client.disconnect();
      expect(tokenCalls).toBe(3);
      expect(gatewayAuths).toEqual([
        'QQBot gw-tok-1',
        'QQBot gw-tok-2',
        'QQBot gw-tok-3',
      ]);
    }
  });

  it('enforces production validateGatewayUrl when gatewayUrl override is not supplied', async () => {
    const { apiBaseUrl, tokenUrl } = await startFakeQqHttp((req) => {
      if (req.url.includes('/getAppAccessToken')) {
        return {
          status: 200,
          body: { access_token: 'tok-gw', expires_in: 7200 },
        };
      }
      // Malicious / tampered gateway outside *.qq.com must be rejected.
      return {
        status: 200,
        body: { url: 'wss://attacker.tencentcs.com/ws' },
      };
    });

    const client = createManagedQqStreamClient(
      {
        appId: '102000001',
        appSecret: 'sec-1',
        apiBaseUrl,
        tokenUrl,
      },
      () => {},
    );

    await expect(client.connect()).rejects.toThrow(/unexpected hostname/i);
    client.disconnect();
  });
});

describe('createManagedQqStreamClient against real local WebSocketServer', () => {
  let httpServer: Server | undefined;
  let wss: WebSocketServer | undefined;

  afterEach(async () => {
    if (wss) {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss!.close(() => resolve()));
      wss = undefined;
    }
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
      httpServer = undefined;
    }
  });

  it('performs Hello -> Identify -> Ready, heartbeats, dispatches C2C events, reconnects with Resume, and cleans up on disconnect', async () => {
    httpServer = createServer((req, res) => {
      if (req.url?.includes('/getAppAccessToken')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'ws-tok-1', expires_in: 7200 }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) =>
      httpServer!.listen(0, '127.0.0.1', resolve),
    );
    const httpPort = (httpServer.address() as { port: number }).port;

    wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => wss!.once('listening', resolve));
    const wsPort = (wss.address() as { port: number }).port;

    const handshakes: Array<Record<string, unknown>> = [];
    const heartbeats: Array<Record<string, unknown>> = [];
    let connectionCount = 0;
    const sockets: WebSocket[] = [];
    let resolveResumed!: () => void;
    const resumedPromise = new Promise<void>((r) => (resolveResumed = r));

    wss.on('connection', (socket) => {
      connectionCount += 1;
      sockets.push(socket);
      socket.send(
        JSON.stringify({ op: OpCode.HELLO, d: { heartbeat_interval: 120 } }),
      );
      socket.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (msg['op'] === OpCode.IDENTIFY) {
          handshakes.push(msg);
          socket.send(
            JSON.stringify({
              op: OpCode.DISPATCH,
              t: 'READY',
              s: 1,
              d: { session_id: 'sess-qq-1' },
            }),
          );
        } else if (msg['op'] === OpCode.RESUME) {
          handshakes.push(msg);
          socket.send(
            JSON.stringify({
              op: OpCode.DISPATCH,
              t: 'RESUMED',
              s: 3,
              d: {},
            }),
          );
          resolveResumed();
        } else if (msg['op'] === OpCode.HEARTBEAT) {
          heartbeats.push(msg);
          socket.send(JSON.stringify({ op: OpCode.HEARTBEAT_ACK }));
        }
      });
    });

    const received: ManagedQqStreamEvent[] = [];
    const client = createManagedQqStreamClient(
      {
        appId: '102000001',
        appSecret: 'sec-ws',
        tokenUrl: `http://127.0.0.1:${httpPort}/app/getAppAccessToken`,
        gatewayUrl: `ws://127.0.0.1:${wsPort}`,
        reconnectBaseDelayMs: 50,
      },
      (ev) => received.push(ev),
    );

    await client.connect();
    expect(handshakes).toHaveLength(1);
    expect(handshakes[0]).toEqual({
      op: OpCode.IDENTIFY,
      d: {
        token: 'QQBot ws-tok-1',
        intents: QQ_GROUP_AND_C2C_INTENT,
        shard: [0, 1],
        properties: {},
      },
    });

    // Push a C2C message over the real WebSocket.
    sockets[0]!.send(
      JSON.stringify({
        op: OpCode.DISPATCH,
        t: 'C2C_MESSAGE_CREATE',
        s: 2,
        d: {
          id: 'c2c-1',
          author: { user_openid: ALICE_OPENID },
          content: 'ping from qq',
        },
      }),
    );

    // Wait briefly for message + at least one heartbeat.
    await new Promise((resolve) => setTimeout(resolve, 220));
    expect(received).toEqual([
      {
        eventType: 'C2C_MESSAGE_CREATE',
        payload: {
          id: 'c2c-1',
          author: { user_openid: ALICE_OPENID },
          content: 'ping from qq',
        },
      },
    ]);
    expect(heartbeats.length).toBeGreaterThanOrEqual(1);
    expect(heartbeats.at(-1)).toEqual({ op: OpCode.HEARTBEAT, d: 2 });

    // Server sends OpCode.RECONNECT -> client reconnects and sends OpCode.RESUME.
    sockets[0]!.send(JSON.stringify({ op: OpCode.RECONNECT }));
    await resumedPromise;
    expect(connectionCount).toBe(2);
    expect(handshakes[1]).toEqual({
      op: OpCode.RESUME,
      d: {
        token: 'QQBot ws-tok-1',
        session_id: 'sess-qq-1',
        seq: 2,
      },
    });

    client.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 60));
    // No further connections spawned after disconnect.
    expect(connectionCount).toBe(2);
  });

  it('does not schedule background reconnects when initial connect fails before READY', async () => {
    let tokenCalls = 0;
    httpServer = createServer((req, res) => {
      if (req.url?.includes('/getAppAccessToken')) {
        tokenCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ access_token: 'ws-tok-fail', expires_in: 7200 }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) =>
      httpServer!.listen(0, '127.0.0.1', resolve),
    );
    const httpPort = (httpServer.address() as { port: number }).port;

    wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => wss!.once('listening', resolve));
    const wsPort = (wss.address() as { port: number }).port;
    let connections = 0;
    wss.on('connection', () => {
      connections += 1;
      // Intentionally never send READY so readyTimeout settles the initial
      // connect() before the socket's close event fires.
    });

    const client = createManagedQqStreamClient(
      {
        appId: '102000001',
        appSecret: 'sec-ws',
        tokenUrl: `http://127.0.0.1:${httpPort}/app/getAppAccessToken`,
        gatewayUrl: `ws://127.0.0.1:${wsPort}`,
        readyTimeoutMs: 40,
        reconnectBaseDelayMs: 20,
      },
      () => {},
    );

    await expect(client.connect()).rejects.toThrow(/READY timeout/i);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(connections).toBe(1);
    expect(tokenCalls).toBe(1);
    client.disconnect();
  });
});
