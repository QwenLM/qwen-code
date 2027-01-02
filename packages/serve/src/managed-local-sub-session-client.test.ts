/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  buildManagedIdempotencyKey,
  createManagedLocalSubSessionClient,
  deriveManagedWorkspaceGeneration,
  extractAssistantTextForTurn,
  findTerminalTurnOutcomeInTranscript,
  ManagedLocalSubSessionClientError,
} from './managed-local-sub-session-client.js';

function expectedHmac(
  method: string,
  path: string,
  body: Buffer,
  key: string,
  headers: Headers,
) {
  const canonical = [
    'qwen-broker-auth-v1',
    method,
    path,
    '',
    headers.get('x-qwen-tenant-id') ?? '',
    headers.get('x-qwen-actor-id') ?? '',
    headers.get('x-qwen-signature-timestamp') ?? '',
    createHash('sha256').update(body).digest('hex'),
    headers.get('idempotency-key') ?? '',
  ].join('\n');
  return `v1=${createHmac('sha256', key).update(canonical).digest('hex')}`;
}

const SIGNING_KEY = 'test-signing-key-secret-value';
const MANAGEMENT_TOKEN = 'test-worker-management-token-secret';
const OPERATOR_TOKEN = 'test-operator-token-secret';

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

function sseResponse(chunks: string[]) {
  const enc = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const chunk of chunks) c.enqueue(enc.encode(chunk));
        c.close();
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  );
}

const baseOpts = (fetch: typeof globalThis.fetch) => ({
  javaUrl: 'http://127.0.0.1:18080',
  signingKey: SIGNING_KEY,
  tenantId: 'tenant-local',
  actorId: 'actor-local',
  agentId: 'default-qwen',
  productScope: 'managed-local-default',
  redactedSecrets: [OPERATOR_TOKEN],
  mutationRetryDelayMs: 0,
  fetch,
});

describe('managed-local-sub-session client & helpers', () => {
  it('derives deterministic 36-char UUID generations and distinct scoped idempotency keys', () => {
    const gen1 = deriveManagedWorkspaceGeneration(
      'scope-a',
      'tenant-1',
      'ws_alpha',
    );
    const gen2 = deriveManagedWorkspaceGeneration(
      'scope-a',
      'tenant-1',
      'ws_alpha',
    );
    const genOther = deriveManagedWorkspaceGeneration(
      'scope-a',
      'tenant-1',
      'ws_beta',
    );
    expect(gen1).toBe(gen2);
    expect(gen1).not.toBe(genOther);
    expect(gen1).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/,
    );

    const kCreate = buildManagedIdempotencyKey('c', 'ws-caller', 's1', 'tok-1');
    const kTurn = buildManagedIdempotencyKey('t', 'ws-caller', 's1', 'tok-1');
    const kCancel = buildManagedIdempotencyKey('x', 'ms_1', 'mt_1');
    expect(kCreate).toMatch(/^dw1:c:[0-9a-f]{32}$/);
    expect(kTurn).toMatch(/^dw1:t:[0-9a-f]{32}$/);
    expect(kCancel).toMatch(/^dw1:x:[0-9a-f]{32}$/);
    expect(kCreate).not.toBe(kTurn);
  });

  it('fails fast without fetching when workerManagement reports the gateway dead', async () => {
    const fetchMock = vi.fn();
    const client = createManagedLocalSubSessionClient({
      ...baseOpts(fetchMock as unknown as typeof globalThis.fetch),
      workerManagement: {
        publicUrl: 'http://127.0.0.1:18780',
        managementToken: MANAGEMENT_TOKEN,
        tenantId: 'tenant-local',
        actorId: 'actor-local',
        isAlive: () => false,
      },
    });

    await expect(
      client.checkPersonalWorkerAvailability('pw_aaaaaaaaaaaaaaaa'),
    ).rejects.toMatchObject({
      code: 'worker_gateway_unavailable',
      status: 503,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects non-loopback Java URLs and invalid worker gateway URLs', () => {
    expect(() =>
      createManagedLocalSubSessionClient({
        ...baseOpts(vi.fn()),
        javaUrl: 'http://10.0.0.5:18080',
      }),
    ).toThrow(/loopback/i);

    expect(() =>
      createManagedLocalSubSessionClient({
        ...baseOpts(vi.fn()),
        workerManagement: {
          publicUrl: 'http://user:pass@127.0.0.1:4190',
          tenantId: 't1',
          actorId: 'a1',
        },
      }),
    ).toThrow(/worker gateway URL/i);
  });

  it('signs POST requests with HMAC, retries 503 once with identical Idempotency-Key and requestId, and never retries 4xx', async () => {
    const calls: Array<{
      headers: Headers;
      body: string;
      redirect?: RequestRedirect;
    }> = [];
    let attempt = 0;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        const bodyBuf = Buffer.from(init?.body as Uint8Array);
        const url = input instanceof URL ? input : new URL(String(input));
        expect(headers.get('x-qwen-tenant-id')).toBe('tenant-local');
        expect(headers.get('x-qwen-actor-id')).toBe('actor-local');
        expect(headers.get('x-qwen-signature')).toBe(
          expectedHmac(
            init?.method ?? 'POST',
            url.pathname,
            bodyBuf,
            SIGNING_KEY,
            headers,
          ),
        );
        calls.push({
          headers,
          body: bodyBuf.toString('utf8'),
          redirect: init?.redirect,
        });
        attempt += 1;
        if (attempt === 1) {
          return jsonResponse(
            { error: { code: 'unavailable', message: 'busy' } },
            503,
          );
        }
        if (attempt === 2) {
          return jsonResponse({ sessionId: 'ms_1', turnId: 'mt_1' });
        }
        return jsonResponse(
          { error: { code: 'bad_request', message: 'invalid' } },
          400,
        );
      },
    );

    const client = createManagedLocalSubSessionClient(baseOpts(fetchMock));
    const idem = buildManagedIdempotencyKey('c', 'ws-caller', 's1', 'tok-1');
    const created = await client.post(
      '/sessions/create',
      {
        requestId: 'req-1',
        idempotencyKey: idem,
        workspace: { workspaceId: 'ws_1' },
      },
      undefined,
      idem,
    );
    expect(created).toEqual({ sessionId: 'ms_1', turnId: 'mt_1' });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.redirect).toBe('error');
    expect(calls[0]!.headers.get('idempotency-key')).toBe(idem);
    expect(calls[1]!.headers.get('idempotency-key')).toBe(idem);
    expect(calls[0]!.body).toBe(calls[1]!.body);

    await expect(
      client.post(
        '/turns/submit',
        { requestId: 'req-2' },
        undefined,
        'dw1:t:1234',
      ),
    ).rejects.toMatchObject({
      code: 'bad_request',
      status: 400,
      retryable: false,
    });
    expect(calls).toHaveLength(3);
  });

  it('retries a dropped admission response body with the same key', async () => {
    const keys: string[] = [];
    const client = createManagedLocalSubSessionClient(
      baseOpts(async (_url, init) => {
        keys.push(new Headers(init?.headers).get('idempotency-key')!);
        if (keys.length === 1)
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new TypeError('connection closed'));
              },
            }),
            { status: 202 },
          );
        return Response.json({
          sessionId: 'ms_1',
          turnId: 'mt_1',
          replayed: true,
        });
      }),
    );
    const key = buildManagedIdempotencyKey(
      'c',
      'ws',
      'parent',
      'tool',
      'call-1',
    );
    await expect(
      client.post('/sessions/create', { idempotencyKey: key }, undefined, key),
    ).resolves.toMatchObject({ replayed: true });
    expect(keys).toEqual([key, key]);
  });

  it('redacts signingKey, managementToken, and operatorToken from HTTP and network errors', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(
        {
          error: {
            code: 'auth_error',
            message: `leaked ${SIGNING_KEY} ${MANAGEMENT_TOKEN} ${OPERATOR_TOKEN}`,
          },
        },
        401,
      ),
    );
    const client = createManagedLocalSubSessionClient({
      ...baseOpts(fetchMock),
      workerManagement: {
        publicUrl: 'http://127.0.0.1:4190',
        managementToken: MANAGEMENT_TOKEN,
        tenantId: 'tenant-local',
        actorId: 'actor-local',
      },
    });

    try {
      await client.post('/workspaces/get', { workspaceId: 'ws_1' });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ManagedLocalSubSessionClientError);
      const msg = (err as Error).message;
      expect(msg).not.toContain(SIGNING_KEY);
      expect(msg).not.toContain(MANAGEMENT_TOKEN);
      expect(msg).not.toContain(OPERATOR_TOKEN);
      expect(msg).toContain('[redacted]');
    }
  });

  it('checks Personal Worker availability for pw_* only and fails closed when offline, draining, or unreachable', async () => {
    let nodesPayload: unknown = {
      nodes: [
        {
          nodeId: 'node_1',
          displayName: 'MacBook',
          status: 'ACTIVE',
          online: true,
          draining: false,
        },
      ],
    };
    let failGateway = false;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof URL ? input : new URL(String(input));
        expect(init?.redirect).toBe('error');
        const headers = new Headers(init?.headers);
        expect(headers.get('x-qwen-management-token')).toBe(MANAGEMENT_TOKEN);
        if (failGateway) {
          return new Response(`gateway exploded ${MANAGEMENT_TOKEN}`, {
            status: 500,
          });
        }
        if (url.pathname === '/v1/personal-workers/workspaces') {
          return jsonResponse({
            workspaces: [{ workspaceId: 'pw_demo', nodeId: 'node_1' }],
          });
        }
        return jsonResponse(nodesPayload);
      },
    );

    const client = createManagedLocalSubSessionClient({
      ...baseOpts(fetchMock),
      workerManagement: {
        publicUrl: 'http://127.0.0.1:4190',
        managementToken: MANAGEMENT_TOKEN,
        tenantId: 'tenant-local',
        actorId: 'actor-local',
      },
    });

    expect(
      await client.checkPersonalWorkerAvailability('ws_standard'),
    ).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();

    expect(await client.checkPersonalWorkerAvailability('pw_demo')).toEqual({
      nodeId: 'node_1',
      nodeDisplayName: 'MacBook',
    });

    nodesPayload = {
      nodes: [
        {
          nodeId: 'node_1',
          displayName: 'MacBook',
          status: 'ACTIVE',
          online: false,
          draining: false,
        },
      ],
    };
    await expect(
      client.checkPersonalWorkerAvailability('pw_demo'),
    ).rejects.toThrow(/offline/i);

    nodesPayload = {
      nodes: [
        {
          nodeId: 'node_1',
          displayName: 'MacBook',
          status: 'ACTIVE',
          online: true,
          draining: true,
        },
      ],
    };
    await expect(
      client.checkPersonalWorkerAvailability('pw_demo'),
    ).rejects.toThrow(/draining/i);

    failGateway = true;
    try {
      await client.checkPersonalWorkerAvailability('pw_demo');
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ManagedLocalSubSessionClientError);
      expect((err as ManagedLocalSubSessionClientError).code).toBe(
        'worker_gateway_unavailable',
      );
      expect((err as Error).message).not.toContain(MANAGEMENT_TOKEN);
    }
  });

  it('parses chunked SSE streams (including resync_required) and extracts transcript text/outcomes', async () => {
    const fetchMock = vi.fn(async () =>
      sseResponse([
        ': keepalive\n\n',
        'data: {"sequence":1,"turnId":"mt_1","type":"item.output_text.delta",',
        '"data":{"text":"Hel"}}\r\n\r\n',
        'event:agent.session.resync_required\ndata:{"type":"agent.session.resync_required","sessionId":"ms_1","action":"reload_snapshot"}\n\n',
        'data: {"sequenceId":2,"turnId":"mt_1","type":"turn.completed","data":{}}\n\n',
      ]),
    );
    const client = createManagedLocalSubSessionClient(baseOpts(fetchMock));
    const events = [];
    for await (const ev of client.streamEvents('ms_1', 0)) events.push(ev);
    expect(events).toEqual([
      {
        sequenceId: 1,
        turnId: 'mt_1',
        type: 'item.output_text.delta',
        data: { text: 'Hel' },
      },
      { type: 'resync_required', data: {} },
      { sequenceId: 2, turnId: 'mt_1', type: 'turn.completed', data: {} },
    ]);

    const tx = {
      items: [
        {
          turnId: 'mt_1',
          role: 'assistant',
          lastSequence: 2,
          content: [{ type: 'output_text', text: 'earlier draft' }],
        },
        {
          turnId: 'mt_1',
          role: 'assistant',
          lastSequence: 5,
          content: [
            { type: 'output_text', text: 'world', lastSequence: 5 },
            { type: 'output_text', text: 'Hello', lastSequence: 4 },
          ],
        },
        {
          turnId: 'mt_2',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'other' }],
        },
      ],
      events: [
        { sequenceId: 1, turnId: 'mt_1', type: 'turn.started', data: {} },
        {
          sequenceId: 2,
          turnId: 'mt_1',
          type: 'turn.failed',
          data: { message: 'boom' },
        },
      ],
    };
    expect(extractAssistantTextForTurn(tx, 'mt_1')).toBe('Hello\nworld');
    expect(findTerminalTurnOutcomeInTranscript(tx, 'mt_1')).toEqual({
      status: 'failed',
      error: 'boom',
    });
  });
});
