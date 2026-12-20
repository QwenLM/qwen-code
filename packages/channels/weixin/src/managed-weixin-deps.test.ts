/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { MessageItemType, MessageType } from './types.js';
import {
  deriveWeixinAccountId,
  extractWeixinInboundText,
  isDefinitiveWeixinSendFailure,
  isValidWeixinBaseUrl,
  isWeixinSessionExpiredResponse,
  parseWeixinJsonObject,
  splitWeixinText,
} from './weixin-protocol.js';
import {
  createManagedWeixinClient,
  createManagedWeixinSender,
} from './managed-weixin-deps.js';

interface RecordedRequest {
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
}

type FakeReply =
  | {
      status: number;
      body: unknown;
      rawBody?: undefined;
      delayMs?: number;
    }
  | {
      status: number;
      rawBody: string;
      body?: undefined;
      delayMs?: number;
    };

describe('weixin-protocol pure helpers', () => {
  it('extracts and joins text items while ignoring non-text items', () => {
    expect(
      extractWeixinInboundText({
        message_type: MessageType.USER,
        item_list: [
          { type: MessageItemType.TEXT, text_item: { text: 'line 1' } },
          { type: MessageItemType.IMAGE, image_item: {} },
          { type: MessageItemType.TEXT, text_item: { text: 'line 2' } },
        ],
      }),
    ).toBe('line 1\nline 2');
    expect(
      extractWeixinInboundText({
        message_type: MessageType.USER,
        item_list: [{ type: MessageItemType.IMAGE, image_item: {} }],
      }),
    ).toBe('');
  });

  it('splits text safely without breaking UTF-16 surrogate pairs', () => {
    // 'a' (1) + '😀' (2 UTF-16 units) + 'b' (1) -> limit 2 must not split '😀'.
    const chunks = splitWeixinText('a😀b', 2);
    expect(chunks).toEqual(['a', '😀', 'b']);
    for (const chunk of chunks) {
      // No dangling high or low surrogates.
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(chunk)).toBe(false);
      expect(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(chunk)).toBe(false);
    }

    // Prefers paragraph breaks in the second half of the window.
    const para = splitWeixinText('aaaa\n\nbbbb', 6);
    expect(para).toEqual(['aaaa', 'bbbb']);
  });

  it('derives stable non-secret accountId and validates baseUrl strictly', () => {
    expect(
      deriveWeixinAccountId({ userId: 'bot@im.bot', token: 'secret-tok' }),
    ).toBe('bot@im.bot');
    // Missing userId, control characters, or userId matching token are rejected.
    expect(deriveWeixinAccountId({ token: 'secret-tok' })).toBeUndefined();
    expect(
      deriveWeixinAccountId({ userId: 'secret-tok', token: 'secret-tok' }),
    ).toBeUndefined();
    expect(
      deriveWeixinAccountId({ userId: 'bad\nid', token: 'secret-tok' }),
    ).toBeUndefined();

    expect(isValidWeixinBaseUrl('https://ilinkai.weixin.qq.com')).toBe(true);
    expect(isValidWeixinBaseUrl('http://127.0.0.1:8080')).toBe(true);
    expect(isValidWeixinBaseUrl('ftp://ilinkai.weixin.qq.com')).toBe(false);
    expect(isValidWeixinBaseUrl('https://user:pass@example.com')).toBe(false);
    expect(isValidWeixinBaseUrl('https://example.com\n')).toBe(false);
  });

  it('losslessly preserves uint64 message_id beyond MAX_SAFE_INTEGER and recognizes -14 on both ret and errcode', () => {
    const raw =
      '{"ret":0,"msgs":[{"message_id":9223372036854775808,"item_list":[{"type":1,"text_item":{"text":"literal \\"message_id\\": 9223372036854775808"}}]},{"message_id":9223372036854775809},{"message_id":77}]}';
    const parsed = parseWeixinJsonObject(raw) as {
      msgs: Array<{
        message_id: number | string;
        item_list?: Array<{ text_item?: { text?: string } }>;
      }>;
    };
    expect(parsed.msgs[0]?.message_id).toBe('9223372036854775808');
    expect(parsed.msgs[1]?.message_id).toBe('9223372036854775809');
    expect(parsed.msgs[0]?.message_id).not.toBe(parsed.msgs[1]?.message_id);
    expect(parsed.msgs[2]?.message_id).toBe(77);
    expect(parsed.msgs[0]?.item_list?.[0]?.text_item?.text).toBe(
      'literal "message_id": 9223372036854775808',
    );

    expect(isWeixinSessionExpiredResponse({ errcode: -14 })).toBe(true);
    expect(isWeixinSessionExpiredResponse({ ret: -14 })).toBe(true);
    expect(isWeixinSessionExpiredResponse({ ret: 0, errcode: 0 })).toBe(false);
  });

  it('classifies send failures conservatively', () => {
    expect(isDefinitiveWeixinSendFailure({ status: 400, errcode: 40003 })).toBe(
      true,
    );
    expect(isDefinitiveWeixinSendFailure({ status: 400, ret: 1001 })).toBe(
      true,
    );
    expect(isDefinitiveWeixinSendFailure({ status: 400, errcode: -14 })).toBe(
      false,
    );
    expect(isDefinitiveWeixinSendFailure({ status: 400, errcode: -1 })).toBe(
      false,
    );
    expect(isDefinitiveWeixinSendFailure({ status: 400, errcode: 45011 })).toBe(
      false,
    );
    expect(isDefinitiveWeixinSendFailure({ status: 400, ret: -1 })).toBe(false);
    expect(isDefinitiveWeixinSendFailure({ status: 400 })).toBe(false);
    expect(isDefinitiveWeixinSendFailure({ status: 400, errcode: 0 })).toBe(
      false,
    );
    expect(isDefinitiveWeixinSendFailure({ status: 401, errcode: 40003 })).toBe(
      false,
    );
    expect(isDefinitiveWeixinSendFailure({ status: 407, errcode: 40003 })).toBe(
      false,
    );
    expect(isDefinitiveWeixinSendFailure({ status: 408, errcode: 40003 })).toBe(
      false,
    );
    expect(isDefinitiveWeixinSendFailure({ status: 429, errcode: 40003 })).toBe(
      false,
    );
    expect(isDefinitiveWeixinSendFailure({ status: 500, errcode: 40003 })).toBe(
      false,
    );
    expect(isDefinitiveWeixinSendFailure({ status: 200, errcode: 40003 })).toBe(
      false,
    );
    expect(isDefinitiveWeixinSendFailure(new Error('network'))).toBe(false);
  });
});

describe('managed-weixin-deps against real local HTTP server', () => {
  let server: Server | undefined;

  afterEach(async () => {
    if (server) {
      const closing = server;
      server = undefined;
      closing.closeAllConnections();
      await new Promise<void>((resolve) => closing.close(() => resolve()));
    }
  });

  async function startFakeWeixin(
    handler: (
      req: RecordedRequest,
      count: { updates: number; send: number },
    ) => FakeReply,
  ) {
    const requests: RecordedRequest[] = [];
    const count = { updates: 0, send: 0 };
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
        if (recorded.url.includes('/getupdates')) count.updates += 1;
        if (recorded.url.includes('/sendmessage')) count.send += 1;
        const reply = handler(recorded, count);
        const finish = () => {
          if (res.writableEnded || res.destroyed) return;
          res.writeHead(reply.status, { 'content-type': 'application/json' });
          res.end(
            reply.rawBody !== undefined
              ? reply.rawBody
              : JSON.stringify(reply.body),
          );
        };
        if (reply.delayMs) {
          const timer = setTimeout(finish, reply.delayMs);
          req.on('close', () => clearTimeout(timer));
        } else {
          finish();
        }
      });
    });
    await new Promise<void>((resolve) =>
      server!.listen(0, '127.0.0.1', resolve),
    );
    const port = (server.address() as { port: number }).port;
    return { baseUrl: `http://127.0.0.1:${port}`, requests, count };
  }

  it('polls /ilink/bot/getupdates once, passes cursor/auth headers, handles -14, timeout, and caller abort', async () => {
    const { baseUrl, requests, count } = await startFakeWeixin((_req, c) => {
      if (c.updates === 1) {
        return {
          status: 200,
          body: {
            ret: 0,
            get_updates_buf: 'buf-next',
            msgs: [
              {
                message_id: 77,
                from_user_id: 'wx_alice@im.wechat',
                message_type: MessageType.USER,
                context_token: 'ctx-77',
                item_list: [
                  { type: MessageItemType.TEXT, text_item: { text: 'hi' } },
                ],
              },
            ],
          },
        };
      }
      if (c.updates === 2) {
        return {
          status: 200,
          body: { ret: 0, errcode: -14, errmsg: 'expired' },
        };
      }
      if (c.updates === 3) {
        return { status: 200, body: { ret: 0, msgs: [] }, delayMs: 200 };
      }
      return { status: 200, body: { ret: 0, msgs: [] }, delayMs: 300 };
    });

    const client = createManagedWeixinClient({
      baseUrl,
      token: 'tok-live',
      timeoutMs: 60,
    });

    const r1 = await client.getUpdates('buf-0');
    expect(r1.get_updates_buf).toBe('buf-next');
    expect(r1.msgs).toHaveLength(1);
    expect(requests[0]?.headers['authorization']).toBe('Bearer tok-live');
    expect(requests[0]?.headers['authorizationtype']).toBe('ilink_bot_token');
    expect(requests[0]?.body['get_updates_buf']).toBe('buf-0');

    // -14 session expired returned verbatim (no blind retry).
    const r2 = await client.getUpdates('buf-next');
    expect(r2.errcode).toBe(-14);
    expect(count.updates).toBe(2);

    // Internal poll timeout returns empty response preserving cursor.
    const r3 = await client.getUpdates('buf-next');
    expect(r3).toEqual({ ret: 0, msgs: [], get_updates_buf: 'buf-next' });
    expect(count.updates).toBe(3);

    // Caller AbortSignal rejects immediately with AbortError.
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    await expect(client.getUpdates('buf-next', ac.signal)).rejects.toThrow();
    expect(count.updates).toBe(4);
  });

  it('sends single-shot without retries, strips markdown, attaches client_id on single chunk, and uses distinct client_ids on multi-chunk', async () => {
    const { baseUrl, requests, count } = await startFakeWeixin((_req, c) => {
      // Simulate transient 500 on request #2 to prove zero internal retry.
      if (c.send === 2) return { status: 500, body: { errmsg: 'boom' } };
      return { status: 200, body: { ret: 0, errcode: 0 } };
    });

    const send = createManagedWeixinSender({
      baseUrl,
      token: 'tok-send',
      chunkLimit: 20,
    });

    await send(
      'wx_alice@im.wechat',
      '**bold** `code`',
      'ledger-msg-1',
      'ctx-1',
    );
    expect(count.send).toBe(1);
    const msg1 = requests[0]?.body['msg'] as Record<string, unknown>;
    expect(msg1['to_user_id']).toBe('wx_alice@im.wechat');
    expect(msg1['client_id']).toBe('ledger-msg-1');
    expect(msg1['context_token']).toBe('ctx-1');
    expect(msg1['item_list']).toEqual([
      { type: MessageItemType.TEXT, text_item: { text: 'bold code' } },
    ]);

    // 500 must fail immediately with zero retries (send count increments by 1, not 4).
    await expect(
      send('wx_alice@im.wechat', 'retry check', 'ledger-msg-2', 'ctx-1'),
    ).rejects.toMatchObject({ definitive: false });
    expect(count.send).toBe(2);

    // Multi-chunk send must not reuse the same client_id across chunks.
    await send(
      'wx_alice@im.wechat',
      '123456789012345\n\nabcdefghijklmno',
      'ledger-msg-3',
      'ctx-1',
    );
    expect(count.send).toBe(4);
    const chunk0 = requests[2]?.body['msg'] as Record<string, unknown>;
    const chunk1 = requests[3]?.body['msg'] as Record<string, unknown>;
    expect(typeof chunk0['client_id']).toBe('string');
    expect(typeof chunk1['client_id']).toBe('string');
    expect(chunk0['client_id']).not.toBe(chunk1['client_id']);
    expect(chunk0['client_id']).not.toBe('ledger-msg-3');
    expect(chunk1['client_id']).not.toBe('ledger-msg-3');
  });

  it('enforces conservative outbound error classification for truncated 200/4xx, transient errcodes, HTTP statuses, and chunk > 0 downgrade', async () => {
    const replies: FakeReply[] = [
      // 1. Truncated HTTP 200 -> unknown (must never resolve accepted!)
      { status: 200, rawBody: '{"ret":0' },
      // 2. Non-object HTTP 200 (null) -> unknown
      { status: 200, rawBody: 'null' },
      // 3. HTTP 200 with non-zero errcode (-14) -> unknown
      { status: 200, body: { ret: 0, errcode: -14 } },
      // 4. HTTP 200 with ambiguous non-zero ret -> unknown
      { status: 200, body: { ret: 12345 } },
      // 5. HTTP 200 with non-numeric ret ("0") -> unknown
      { status: 200, body: { ret: '0' } },
      // 6. HTTP 400 with errcode -14 -> unknown
      { status: 400, body: { errcode: -14 } },
      // 7. HTTP 400 with errcode -1 (system busy) -> unknown
      { status: 400, body: { errcode: -1 } },
      // 8. HTTP 400 with errcode 45011 (rate limit) -> unknown
      { status: 400, body: { errcode: 45011 } },
      // 9. HTTP 400 truncated JSON -> unknown
      { status: 400, rawBody: '{"errcode":400' },
      // 10. HTTP 400 code-less body -> unknown
      { status: 400, body: {} },
      // 11. HTTP 401 with errcode -> unknown
      { status: 401, body: { errcode: 40003 } },
      // 12. HTTP 407 proxy auth -> unknown
      { status: 407, body: { errcode: 40003 } },
      // 13. HTTP 408 timeout -> unknown
      { status: 408, body: { errcode: 40003 } },
      // 14. HTTP 429 rate limit -> unknown
      { status: 429, body: { errcode: 40003 } },
      // 15. HTTP 400 with parsed permanent client errcode on chunk 0 -> definitive: true
      { status: 400, body: { errcode: 40003, errmsg: 'invalid user' } },
      // 16-17. Multi-chunk: chunk 0 OK, chunk 1 gets HTTP 400 { errcode: 40003 } -> downgraded to definitive: false
      { status: 200, body: { ret: 0 } },
      { status: 400, body: { errcode: 40003, errmsg: 'invalid user' } },
    ];
    let idx = 0;
    const { baseUrl, count } = await startFakeWeixin(
      () => replies[idx++] ?? { status: 200, body: { ret: 0 } },
    );

    const send = createManagedWeixinSender({
      baseUrl,
      token: 'tok-classify',
      chunkLimit: 10,
    });

    // Empty recipient / context token / whitespace-only text rejected before any network call.
    await expect(send('', 'hi', 'm0', 'ctx')).rejects.toMatchObject({
      definitive: true,
    });
    await expect(send('wx_a', 'hi', 'm0', '')).rejects.toMatchObject({
      definitive: true,
    });
    await expect(send('wx_a', '   \n\t  ', 'm0', 'ctx')).rejects.toMatchObject({
      definitive: true,
    });
    expect(count.send).toBe(0);

    // Cases 1..14 must all be definitive: false.
    for (let i = 1; i <= 14; i++) {
      await expect(
        send('wx_a', 'short', `m-${i}`, 'ctx-1'),
      ).rejects.toMatchObject(
        i === 3 || i === 6
          ? { definitive: false, sessionExpired: true }
          : { definitive: false },
      );
    }
    // Case 15: chunk 0 parsed permanent 4xx -> definitive: true.
    await expect(send('wx_a', 'short', 'm-15', 'ctx-1')).rejects.toMatchObject({
      definitive: true,
    });
    // Cases 16-17: chunk 0 succeeds, chunk 1 fails permanently -> downgraded to unknown.
    await expect(
      send('wx_a', '0123456789abcdefghij', 'm-16', 'ctx-1'),
    ).rejects.toMatchObject({ definitive: false });
    expect(count.send).toBe(17);
  });

  it('losslessly preserves adjacent uint64 message_id numbers over real HTTP raw JSON', async () => {
    const rawJson =
      '{"ret":0,"get_updates_buf":"buf-u64","msgs":[' +
      '{"message_id":9223372036854775808,"from_user_id":"wx_alice@im.wechat","message_type":1,"context_token":"ctx-a","item_list":[{"type":1,"text_item":{"text":"first u64"}}]},' +
      '{"message_id":9223372036854775809,"from_user_id":"wx_alice@im.wechat","message_type":1,"context_token":"ctx-b","item_list":[{"type":1,"text_item":{"text":"second u64"}}]}' +
      ']}';
    const { baseUrl } = await startFakeWeixin(() => ({
      status: 200,
      rawBody: rawJson,
    }));
    const client = createManagedWeixinClient({
      baseUrl,
      token: 'tok-u64',
    });
    const resp = await client.getUpdates('');
    expect(resp.msgs).toHaveLength(2);
    expect(resp.msgs?.[0]?.message_id).toBe('9223372036854775808');
    expect(resp.msgs?.[1]?.message_id).toBe('9223372036854775809');
  });
});
