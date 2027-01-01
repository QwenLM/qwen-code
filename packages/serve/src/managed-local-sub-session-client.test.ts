/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  buildManagedCancelIdempotencyKey,
  buildManagedCreateIdempotencyKey,
  buildManagedTurnIdempotencyKey,
  createManagedLocalSubSessionClient,
  deriveManagedWorkspaceGeneration,
  extractAssistantTextForTurn,
  findTerminalTurnOutcomeInTranscript,
  ManagedLocalSubSessionClientError,
} from './managed-local-sub-session-client.js';

const SIGNING_KEY = 'super-secret-signing-key-dw1';
const MGMT_TOKEN = 'super-secret-worker-mgmt-token-dw1';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function sseResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describe('managed-local-sub-session-client', () => {
  it('derives deterministic idempotency keys and 36-char workspace generation', () => {
    const c1 = buildManagedCreateIdempotencyKey('ws-a', 'sess-1', 'tok-1');
    const c2 = buildManagedCreateIdempotencyKey('ws-a', 'sess-1', 'tok-1');
    const c3 = buildManagedCreateIdempotencyKey('ws-a', 'sess-1', 'tok-2');
    expect(c1).toBe(c2);
    expect(c1).not.toBe(c3);
    expect(c1).toMatch(/^dw1:c:[0-9a-f]{32}$/);

    const t1 = buildManagedTurnIdempotencyKey('ws-a', 'sess-1', 'tok-1');
    expect(t1).toMatch(/^dw1:t:[0-9a-f]{32}$/);
    expect(t1).not.toBe(c1);

    const x1 = buildManagedCancelIdempotencyKey('ms-1', 'mt-1');
    const x2 = buildManagedCancelIdempotencyKey('ms-1', 'mt-1');
    expect(x1).toBe(x2);
    expect(x1).toMatch(/^dw1:x:[0-9a-f]{32}$/);

    const gen1 = deriveManagedWorkspaceGeneration(
      'scope-1',
      'tenant-1',
      'ws_1',
    );
    const gen2 = deriveManagedWorkspaceGeneration(
      'scope-1',
      'tenant-1',
      'ws_1',
    );
    const gen3 = deriveManagedWorkspaceGeneration(
      'scope-1',
      'tenant-1',
      'ws_2',
    );
    expect(gen1).toBe(gen2);
    expect(gen1).not.toBe(gen3);
    expect(gen1).toHaveLength(36);
  });

  it('rejects non-loopback Java URLs and invalid worker gateway URLs', () => {
    expect(() =>
      createManagedLocalSubSessionClient({
        javaUrl: 'https://example.com',
        signingKey: SIGNING_KEY,
        tenantId: 'tenant_1',
        actorId: 'actor_1',
        agentId: 'qwen-code',
        productScope: 'local',
      }),
    ).toThrow();

    expect(() =>
      createManagedLocalSubSessionClient({
        javaUrl: 'http://127.0.0.1:8080',
        signingKey: SIGNING_KEY,
        tenantId: 'tenant_1',
        actorId: 'actor_1',
        agentId: 'qwen-code',
        productScope: 'local',
        workerManagement: {
          publicUrl: 'http://user:pass@127.0.0.1:4170',
          tenantId: 'tenant_1',
          actorId: 'actor_1',
        },
      }),
    ).toThrow(/worker gateway URL/i);
  });

  it('signs requests with HMAC headers, enforces redirect: error, and retries transient 503 with the same Idempotency-Key', async () => {
    const seenHeaders: Array<Record<string, string>> = [];
    const seenRedirects: Array<RequestRedirect | undefined> = [];
    let attempt = 0;

    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        attempt += 1;
        seenRedirects.push(init?.redirect);
        seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
        if (attempt === 1) {
          return jsonResponse(
            { error: { code: 'busy', message: 'try again' } },
            503,
          );
        }
        return jsonResponse({ sessionId: 'ms_1', turnId: 'mt_1' });
      },
    ) as unknown as typeof globalThis.fetch;

    const client = createManagedLocalSubSessionClient({
      javaUrl: 'http://127.0.0.1:8080',
      signingKey: SIGNING_KEY,
      tenantId: 'tenant_local',
      actorId: 'actor_local',
      agentId: 'qwen-code',
      productScope: 'scope_local',
      fetch: fetchMock,
      mutationRetryDelayMs: 1,
    });

    const idempotencyKey = buildManagedCreateIdempotencyKey(
      'ws',
      'caller',
      't1',
    );
    const admission = await client.createSession({
      workspaceId: 'ws_alpha',
      prompt: 'run tests',
      idempotencyKey,
      approvalMode: 'default',
    });

    expect(admission).toEqual({
      sessionId: 'ms_1',
      turnId: 'mt_1',
      operationId: undefined,
    });
    expect(attempt).toBe(2);
    expect(seenRedirects).toEqual(['error', 'error']);
    expect(seenHeaders[0]?.['Idempotency-Key']).toBe(idempotencyKey);
    expect(seenHeaders[1]?.['Idempotency-Key']).toBe(idempotencyKey);
    expect(seenHeaders[0]?.['X-Qwen-Tenant-Id']).toBe('tenant_local');
    expect(seenHeaders[0]?.['X-Qwen-Actor-Id']).toBe('actor_local');
    expect(seenHeaders[0]?.['X-Qwen-Signature-Timestamp']).toMatch(/^\d+$/);
    expect(seenHeaders[0]?.['X-Qwen-Signature']).toMatch(/^v1=[0-9a-f]{64}$/);
  });

  it('does not retry 4xx failures and redacts signingKey / managementToken from upstream errors', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(
        {
          error: {
            code: 'bad_request',
            message: `leaked ${SIGNING_KEY} and ${MGMT_TOKEN}`,
          },
        },
        400,
      ),
    ) as unknown as typeof globalThis.fetch;

    const client = createManagedLocalSubSessionClient({
      javaUrl: 'http://127.0.0.1:8080',
      signingKey: SIGNING_KEY,
      tenantId: 'tenant_local',
      actorId: 'actor_local',
      agentId: 'qwen-code',
      productScope: 'scope_local',
      workerManagement: {
        publicUrl: 'http://127.0.0.1:4170',
        managementToken: MGMT_TOKEN,
        tenantId: 'tenant_local',
        actorId: 'actor_local',
      },
      fetch: fetchMock,
      mutationRetryDelayMs: 1,
    });

    await expect(
      client.createSession({
        workspaceId: 'ws_alpha',
        prompt: 'hello',
        idempotencyKey: 'dw1:c:00000000000000000000000000000000',
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(ManagedLocalSubSessionClientError);
      const msg = (err as Error).message;
      expect(msg).not.toContain(SIGNING_KEY);
      expect(msg).not.toContain(MGMT_TOKEN);
      expect(msg).toContain('[redacted]');
      return true;
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('preflights pw_* Personal Worker availability and fails closed when node is offline, draining, or gateway fails', async () => {
    let nodePayload: Record<string, unknown> = {
      nodeId: 'node_1',
      displayName: 'OrangePi',
      status: 'ACTIVE',
      online: true,
      onlineState: 'ONLINE',
      draining: false,
    };

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        expect(init?.redirect).toBe('error');
        const headers = (init?.headers ?? {}) as Record<string, string>;
        expect(headers['X-Qwen-Management-Token']).toBe(MGMT_TOKEN);
        if (url.endsWith('/v1/personal-workers/workspaces')) {
          return jsonResponse({
            workspaces: [{ workspaceId: 'pw_repo1', nodeId: 'node_1' }],
          });
        }
        if (url.endsWith('/v1/personal-workers/nodes')) {
          return jsonResponse({ nodes: [nodePayload] });
        }
        return jsonResponse({}, 404);
      },
    ) as unknown as typeof globalThis.fetch;

    const client = createManagedLocalSubSessionClient({
      javaUrl: 'http://127.0.0.1:8080',
      signingKey: SIGNING_KEY,
      tenantId: 'tenant_local',
      actorId: 'actor_local',
      agentId: 'qwen-code',
      productScope: 'scope_local',
      workerManagement: {
        publicUrl: 'http://127.0.0.1:4170',
        managementToken: MGMT_TOKEN,
        tenantId: 'tenant_local',
        actorId: 'actor_local',
      },
      fetch: fetchMock,
    });

    // Non-pw_* workspace skips gateway completely.
    expect(
      await client.checkPersonalWorkerAvailability('ws_local'),
    ).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();

    // Online pw_* node passes.
    expect(await client.checkPersonalWorkerAvailability('pw_repo1')).toEqual({
      nodeId: 'node_1',
      nodeDisplayName: 'OrangePi',
    });

    // Offline node fails closed.
    nodePayload = {
      ...nodePayload,
      online: false,
      onlineState: 'OFFLINE',
    };
    await expect(
      client.checkPersonalWorkerAvailability('pw_repo1'),
    ).rejects.toThrow(/offline/i);

    // Draining node fails closed.
    nodePayload = {
      ...nodePayload,
      online: true,
      onlineState: 'ONLINE',
      draining: true,
    };
    await expect(
      client.checkPersonalWorkerAvailability('pw_repo1'),
    ).rejects.toThrow(/draining/i);
  });

  it('parses chunked SSE frames, comments, resync_required, and extracts transcript text/terminal outcomes', async () => {
    const fetchMock = vi.fn(async () =>
      sseResponse([
        ': keepalive\n\n',
        'data: {"sequenceId":1,"turnId":"mt_1","type":"item.output_text.delta","data":{"text":"Hel',
        'lo "}}\r\n\r\n',
        'event: resync_required\ndata: {"code":"resync_required"}\n\n',
        'data: {"sequenceId":2,"turnId":"mt_1","type":"turn.completed","data":{}}\n\n',
      ]),
    ) as unknown as typeof globalThis.fetch;

    const client = createManagedLocalSubSessionClient({
      javaUrl: 'http://127.0.0.1:8080',
      signingKey: SIGNING_KEY,
      tenantId: 'tenant_local',
      actorId: 'actor_local',
      agentId: 'qwen-code',
      productScope: 'scope_local',
      fetch: fetchMock,
    });

    const frames = [];
    for await (const frame of client.streamEvents('ms_1', 0)) {
      frames.push(frame);
    }
    expect(frames).toEqual([
      {
        kind: 'event',
        event: {
          sequenceId: 1,
          eventId: undefined,
          sessionId: undefined,
          turnId: 'mt_1',
          type: 'item.output_text.delta',
          data: { text: 'Hello ' },
        },
      },
      { kind: 'resync_required' },
      {
        kind: 'event',
        event: {
          sequenceId: 2,
          eventId: undefined,
          sessionId: undefined,
          turnId: 'mt_1',
          type: 'turn.completed',
          data: {},
        },
      },
    ]);

    const transcript = {
      items: [
        {
          turnId: 'mt_1',
          role: 'assistant',
          content: [
            { type: 'output_text', text: 'Part 1 ' },
            { type: 'reasoning', text: 'internal' },
            { type: 'output_text', text: 'Part 2' },
          ],
        },
        {
          turnId: 'mt_other',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Ignored' }],
        },
      ],
      events: [
        {
          sequenceId: 9,
          turnId: 'mt_1',
          type: 'turn.completed',
          data: {},
        },
      ],
      coveredSequence: 9,
      lastSequence: 9,
    };
    expect(extractAssistantTextForTurn(transcript, 'mt_1')).toBe(
      'Part 1 Part 2',
    );
    expect(findTerminalTurnOutcomeInTranscript(transcript, 'mt_1')).toEqual({
      status: 'completed',
    });
  });
});
