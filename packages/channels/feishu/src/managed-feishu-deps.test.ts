/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { FEISHU_CHUNK_LIMIT } from './markdown.js';
import { createManagedFeishuSender } from './managed-feishu-deps.js';
import type { FeishuSendFailure } from './managed-feishu-adapter.js';

interface RecordedRequest {
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
}

type FakeReply =
  | { status: number; body: Record<string, unknown>; rawBody?: undefined }
  | { status: number; rawBody: string; body?: undefined };

describe('createManagedFeishuSender against real local HTTP server', () => {
  let server: Server | undefined;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  async function startFakeFeishu(
    handler: (
      req: RecordedRequest,
      count: { token: number; send: number },
    ) => FakeReply,
  ) {
    const requests: RecordedRequest[] = [];
    const count = { token: 0, send: 0 };
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        const recorded: RecordedRequest = {
          url: req.url ?? '',
          headers: req.headers,
          body: parsed,
        };
        requests.push(recorded);
        if (recorded.url.includes('/tenant_access_token')) count.token += 1;
        if (recorded.url.includes('/im/v1/messages')) count.send += 1;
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
    return { apiBaseUrl: `http://127.0.0.1:${port}`, requests, count };
  }

  it('caches tenant_access_token, sends interactive card with uuid, and refreshes on 401', async () => {
    let tokenSeq = 0;
    let firstSend401 = true;
    const { apiBaseUrl, requests, count } = await startFakeFeishu((req) => {
      if (req.url.includes('/tenant_access_token')) {
        tokenSeq += 1;
        return {
          status: 200,
          body: {
            code: 0,
            tenant_access_token: `tok-${tokenSeq}`,
            expire: 7200,
          },
        };
      }
      if (firstSend401 && count.send === 2) {
        firstSend401 = false;
        return { status: 401, body: { code: 99991663 } };
      }
      return { status: 200, body: { code: 0, data: { message_id: 'om_1' } } };
    });

    const send = createManagedFeishuSender({
      appId: 'cli_a',
      appSecret: 'sec_a',
      apiBaseUrl,
    });

    await send('oc_chat1', 'hello world', 'msg-uuid-1');
    expect(count.token).toBe(1);
    const firstMsg = requests.find((r) => r.url.includes('/im/v1/messages'))!;
    expect(firstMsg.body['receive_id']).toBe('oc_chat1');
    expect(firstMsg.body['msg_type']).toBe('interactive');
    expect(firstMsg.body['uuid']).toBe('msg-uuid-1');

    // Second send hits 401 -> evicts cached token and stays unknown (not
    // permanently rejected); third send fetches a fresh token and succeeds.
    await expect(
      send('oc_chat1', 'second', 'msg-uuid-2'),
    ).rejects.toMatchObject({ definitive: false });
    await send('oc_chat1', 'third', 'msg-uuid-3');
    expect(count.token).toBe(2);
    expect(requests.at(-1)?.headers['authorization']).toBe('Bearer tok-2');
  });

  it('keeps code-less or truncated 4xx and truncated 200 bodies unknown, requiring a parsed permanent code for rejection', async () => {
    const { apiBaseUrl } = await startFakeFeishu((req, count) => {
      if (req.url.includes('/tenant_access_token')) {
        if (count.token === 1) return { status: 401, rawBody: '' };
        if (count.token === 2)
          return { status: 400, body: { code: 10014, msg: 'invalid secret' } };
        return {
          status: 200,
          body: { code: 0, tenant_access_token: 'tok-ok', expire: 7200 },
        };
      }
      if (count.send === 1) {
        // Truncated 400 body (e.g. cut-off rate-limit payload) -> unknown.
        return { status: 400, rawBody: '{"code":9999' };
      }
      if (count.send === 2) {
        // Truncated 200 body -> must reject as unknown, never resolve accepted.
        return { status: 200, rawBody: '{"code":0,"data":{"message_id":"om' };
      }
      // Valid 200 with missing `code` field -> unknown.
      return { status: 200, body: { ok: true } };
    });

    const send = createManagedFeishuSender({
      appId: 'cli_a',
      appSecret: 'sec_a',
      apiBaseUrl,
    });

    await expect(send('oc_chat1', 'tok 401 empty', 'm1')).rejects.toMatchObject(
      { definitive: false },
    );
    await expect(send('oc_chat1', 'tok 400 10014', 'm2')).rejects.toMatchObject(
      { definitive: true },
    );
    await expect(
      send('oc_chat1', 'send 400 trunc', 'm3'),
    ).rejects.toMatchObject({ definitive: false });
    await expect(
      send('oc_chat1', 'send 200 trunc', 'm4'),
    ).rejects.toMatchObject({ definitive: false });
    await expect(
      send('oc_chat1', 'send 200 no code', 'm5'),
    ).rejects.toMatchObject({ definitive: false });
  });

  it('classifies HTTP 200 nonzero business codes as unknown and evicts token on 99991663', async () => {
    let tokenSeq = 0;
    const { apiBaseUrl, count, requests } = await startFakeFeishu((req) => {
      if (req.url.includes('/tenant_access_token')) {
        tokenSeq += 1;
        return {
          status: 200,
          body: {
            code: 0,
            tenant_access_token: `tok-${tokenSeq}`,
            expire: 7200,
          },
        };
      }
      if (count.send === 1) return { status: 200, body: { code: 99991663 } };
      if (count.send === 2) return { status: 200, body: { code: 230001 } };
      return { status: 200, body: { code: 0 } };
    });

    const send = createManagedFeishuSender({
      appId: 'cli_a',
      appSecret: 'sec_a',
      apiBaseUrl,
    });

    // HTTP 200 + 99991663 -> unknown + evicts cached token.
    await expect(send('oc_chat1', 'one', 'm1')).rejects.toMatchObject({
      definitive: false,
    });
    // Next send re-fetches token, then hits HTTP 200 + ambiguous nonzero code -> unknown.
    await expect(send('oc_chat1', 'two', 'm2')).rejects.toMatchObject({
      definitive: false,
    });
    expect(count.token).toBe(2);
    expect(requests.at(-1)?.headers['authorization']).toBe('Bearer tok-2');
  });

  it('omits uuid on multi-chunk sends and downgrades chunk > 0 permanent/token errors to unknown', async () => {
    let nowMs = 1_000_000;
    const { apiBaseUrl, requests } = await startFakeFeishu((req, count) => {
      if (req.url.includes('/tenant_access_token')) {
        if (count.token === 1) {
          return {
            status: 200,
            body: { code: 0, tenant_access_token: 'tok-1', expire: 300 },
          };
        }
        // Second token fetch (triggered before chunk 1 of the second multi-chunk
        // send after advancing clock past expiry) returns a permanent auth code.
        return { status: 400, body: { code: 10014 } };
      }
      if (count.send === 1) return { status: 429, body: {} };
      // Multi-chunk #1: chunk 0 succeeds (send=2), chunk 1 fails with 400 (send=3).
      if (count.send === 2) return { status: 200, body: { code: 0 } };
      if (count.send === 3) return { status: 400, body: { code: 230001 } };
      // Multi-chunk #2: chunk 0 succeeds (send=4), then token expires before chunk 1.
      nowMs += 400_000;
      return { status: 200, body: { code: 0 } };
    });

    const send = createManagedFeishuSender({
      appId: 'cli_a',
      appSecret: 'sec_a',
      apiBaseUrl,
      now: () => nowMs,
    });

    let err429: FeishuSendFailure | undefined;
    try {
      await send('oc_chat1', 'rate limited', 'm1');
    } catch (err) {
      err429 = err as FeishuSendFailure;
    }
    expect(err429?.definitive).toBe(false);

    // Multi-chunk #1: chunk 0 succeeds, chunk 1 fails with 400 -> unknown; neither carries uuid.
    const longText = `${'a'.repeat(FEISHU_CHUNK_LIMIT - 50)}\n\n${'b'.repeat(500)}`;
    let errPartial: FeishuSendFailure | undefined;
    try {
      await send('oc_chat1', longText, 'm2');
    } catch (err) {
      errPartial = err as FeishuSendFailure;
    }
    expect(errPartial?.definitive).toBe(false);
    const multiPayloads = requests
      .filter((r) => r.url.includes('/im/v1/messages'))
      .slice(1, 3);
    expect(multiPayloads).toHaveLength(2);
    expect(multiPayloads[0]?.body['uuid']).toBeUndefined();
    expect(multiPayloads[1]?.body['uuid']).toBeUndefined();

    // Multi-chunk #2: chunk 0 succeeds, chunk 1 hits permanent token refusal (10014) -> downgraded to unknown.
    await expect(send('oc_chat1', longText, 'm3')).rejects.toMatchObject({
      definitive: false,
    });
  });

  it('treats HTTP 400 invalid-token (99991663) and rate-limit (99991400) as unknown and evicts token cache', async () => {
    let tokenSeq = 0;
    const { apiBaseUrl, count, requests } = await startFakeFeishu((req) => {
      if (req.url.includes('/tenant_access_token')) {
        tokenSeq += 1;
        return {
          status: 200,
          body: {
            code: 0,
            tenant_access_token: `tok-${tokenSeq}`,
            expire: 7200,
          },
        };
      }
      if (count.send === 1) return { status: 400, body: { code: 99991663 } };
      if (count.send === 2) return { status: 400, body: { code: 99991400 } };
      if (count.send === 3) return { status: 400, body: { code: 230001 } };
      return { status: 200, body: { code: 0 } };
    });

    const send = createManagedFeishuSender({
      appId: 'cli_a',
      appSecret: 'sec_a',
      apiBaseUrl,
    });

    // HTTP 400 + 99991663 -> unknown + evicts cached token.
    await expect(send('oc_chat1', 'one', 'm1')).rejects.toMatchObject({
      definitive: false,
    });
    // Next send re-fetches token, then hits HTTP 400 + 99991400 -> unknown (keeps token).
    await expect(send('oc_chat1', 'two', 'm2')).rejects.toMatchObject({
      definitive: false,
    });
    expect(count.token).toBe(2);
    expect(requests.at(-1)?.headers['authorization']).toBe('Bearer tok-2');

    // HTTP 400 + permanent business code (invalid chat) -> definitive rejection.
    await expect(send('oc_chat1', 'three', 'm3')).rejects.toMatchObject({
      definitive: true,
    });
    expect(count.token).toBe(2);
  });

  it('rejects invalid chat_id definitively before calling Feishu API', async () => {
    const { apiBaseUrl, requests } = await startFakeFeishu(() => ({
      status: 200,
      body: { code: 0 },
    }));
    const send = createManagedFeishuSender({
      appId: 'cli_a',
      appSecret: 'sec_a',
      apiBaseUrl,
    });
    await expect(send('../bad', 'hi', 'm1')).rejects.toMatchObject({
      definitive: true,
    });
    expect(requests).toHaveLength(0);
  });
});
