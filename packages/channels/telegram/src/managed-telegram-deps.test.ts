/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TELEGRAM_MESSAGE_LIMIT,
  filterNonEmptyTelegramChunks,
  isDefinitiveTelegramError,
  isTelegramHtmlParseError,
  splitAttributedTelegramHtml,
  splitAttributedTelegramText,
  splitTelegramHtmlAtLimit,
  stripTelegramHtmlToPlainText,
} from './telegram-protocol.js';
import {
  createManagedTelegramClient,
  createManagedTelegramDeps,
} from './managed-telegram-deps.js';
import type { TelegramSendFailure } from './managed-telegram-adapter.js';

const TOKEN_SECRET = 'SECRET_TOKEN_98765_XYZ';
const TEST_TOKEN = `555123:${TOKEN_SECRET}`;

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
}

type FakeReply =
  | { status: number; body: Record<string, unknown>; rawBody?: undefined }
  | { status: number; rawBody: string; body?: undefined }
  | { dropConnection: true };

describe('telegram-protocol error helpers', () => {
  it('classifies HTML parse errors and definitive vs non-definitive Telegram errors accurately', () => {
    expect(
      isTelegramHtmlParseError(
        400,
        400,
        "Bad Request: can't parse entities: Unsupported start tag",
      ),
    ).toBe(true);
    expect(
      isDefinitiveTelegramError(
        400,
        400,
        "Bad Request: can't parse entities: Unsupported start tag",
      ),
    ).toBe(false);
    expect(
      isDefinitiveTelegramError(400, 400, 'Bad Request: chat not found'),
    ).toBe(true);
    expect(
      isDefinitiveTelegramError(
        403,
        403,
        'Forbidden: bot was blocked by the user',
      ),
    ).toBe(true);
    expect(isDefinitiveTelegramError(401, 401, 'Unauthorized')).toBe(false);
    expect(isDefinitiveTelegramError(407, 400, 'Proxy Auth Required')).toBe(
      false,
    );
    expect(isDefinitiveTelegramError(408, 400, 'Request Timeout')).toBe(false);
    expect(isDefinitiveTelegramError(429, 429, 'Too Many Requests')).toBe(
      false,
    );
    expect(isDefinitiveTelegramError(400, 429, 'Too Many Requests')).toBe(
      false,
    );
    expect(
      isDefinitiveTelegramError(400, 400, 'Too Many Requests: retry after 5'),
    ).toBe(false);
    expect(isDefinitiveTelegramError(500, 500, 'Internal Server Error')).toBe(
      false,
    );
    expect(isDefinitiveTelegramError(400, undefined, undefined)).toBe(false);
    expect(isDefinitiveTelegramError(200, 400, 'Bad Request')).toBe(false);

    expect(
      stripTelegramHtmlToPlainText('<b>a &lt; b &amp; c &amp;lt; d</b>'),
    ).toBe('a < b & c &lt; d');

    expect(
      filterNonEmptyTelegramChunks([
        { text: '   \n\n  ', isHtml: false },
        { text: '<pre><code>   \n\t  </code></pre>', isHtml: true },
        { text: '<b>   </b>', isHtml: true },
        { text: '<b>&lt;ok&gt;</b>', isHtml: true },
        { text: '0', isHtml: false },
      ]),
    ).toEqual([
      { text: '<b>&lt;ok&gt;</b>', isHtml: true },
      { text: '0', isHtml: false },
    ]);
  });
});

describe('telegram-protocol HTML splitting', () => {
  it('splits within limits while reopening nested tags and tracking closed tags', () => {
    expect(
      splitTelegramHtmlAtLimit(`<b><i>${'a'.repeat(30)}</i></b>`, 16),
    ).toEqual(Array.from({ length: 15 }, () => '<b><i>aa</i></b>'));

    // Closing </i> before the split must drop </i> from the cached suffix.
    expect(
      splitTelegramHtmlAtLimit(`<b><i>ab</i>${'c'.repeat(20)}</b>`, 20),
    ).toEqual([
      '<b><i>ab</i>cccc</b>',
      `<b>${'c'.repeat(13)}</b>`,
      '<b>ccc</b>',
    ]);

    // A stray closing tag is kept verbatim without corrupting the tag stack
    // and without letting any chunk exceed the limit.
    const stray = splitTelegramHtmlAtLimit(
      `<b>xxxxxxxx</i>${'y'.repeat(20)}</b>`,
      16,
    );
    expect(stray).toEqual([
      '<b>xxxxxxxx</b>',
      '<b></i>yyyyy</b>',
      '<b>yyyyyyyyy</b>',
      '<b>yyyyyy</b>',
    ]);
    expect(stray?.every((chunk) => chunk.length <= 16)).toBe(true);

    // Same stray closing tag at the full Telegram message limit stays in bounds.
    for (const strayTag of ['</i>', '</span>']) {
      const longChunks = splitTelegramHtmlAtLimit(
        `<b>${'x'.repeat(4089)}${strayTag}${'y'.repeat(20)}</b>`,
        TELEGRAM_MESSAGE_LIMIT,
      );
      expect(longChunks).toBeDefined();
      expect(
        longChunks?.every((chunk) => chunk.length <= TELEGRAM_MESSAGE_LIMIT),
      ).toBe(true);
    }
  });

  it('never stalls when a surrogate pair cannot fit a one-character chunk budget', () => {
    const label = 'x'.repeat(TELEGRAM_MESSAGE_LIMIT - 2);
    const chunks = splitAttributedTelegramText('\uD83D\uDE00', label);
    expect(chunks).toHaveLength(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(TELEGRAM_MESSAGE_LIMIT);
      expect(chunk.startsWith(`${label} `)).toBe(true);
    }
  });

  it('decodes HTML entities in the plain-text fallback for over-limit links', () => {
    const html = `<a href="${'a'.repeat(4100)}">A &amp; B</a>`;
    expect(splitAttributedTelegramHtml(html, undefined, undefined)).toEqual([
      { text: 'A & B', isHtml: false },
    ]);
  });
});

describe('createManagedTelegramClient against real local HTTP server', () => {
  const servers: Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop()!;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  async function startFakeTelegram(
    handler: (req: RecordedRequest, seq: number) => FakeReply,
  ) {
    const requests: RecordedRequest[] = [];
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        const recorded: RecordedRequest = {
          url: req.url ?? '',
          method: req.method ?? '',
          headers: req.headers,
          body: parsed,
        };
        requests.push(recorded);
        const reply = handler(recorded, requests.length);
        if ('dropConnection' in reply) {
          res.socket?.destroy();
          return;
        }
        res.writeHead(reply.status, { 'content-type': 'application/json' });
        res.end(
          reply.rawBody !== undefined
            ? reply.rawBody
            : JSON.stringify(reply.body),
        );
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const port = (server.address() as { port: number }).port;
    return { apiBaseUrl: `http://127.0.0.1:${port}`, requests };
  }

  it('calls getMe, getUpdates with offset/timeout=0, and sendMessage with HTML parse_mode returning message_id', async () => {
    const { apiBaseUrl, requests } = await startFakeTelegram((req) => {
      if (req.url.endsWith('/getMe')) {
        return {
          status: 200,
          body: {
            ok: true,
            result: { id: 555123, is_bot: true, username: 'tg_bot' },
          },
        };
      }
      if (req.url.endsWith('/getUpdates')) {
        return {
          status: 200,
          body: {
            ok: true,
            result: [
              {
                update_id: 42,
                message: {
                  message_id: 7,
                  from: { id: 2002, is_bot: false },
                  chat: { id: 1001, type: 'private' },
                  text: 'hi',
                },
              },
            ],
          },
        };
      }
      return {
        status: 200,
        body: { ok: true, result: { message_id: 9001 } },
      };
    });

    const client = createManagedTelegramClient({
      token: TEST_TOKEN,
      apiBaseUrl,
    });

    const me = await client.getMe();
    expect(me.id).toBe(555123);

    const updates = await client.getUpdates(41);
    expect(updates).toHaveLength(1);
    expect(updates[0]?.update_id).toBe(42);
    expect(requests[1]?.body).toEqual({
      offset: 41,
      timeout: 0,
      allowed_updates: ['message'],
    });

    const sent = await client.sendMessage('1001', '**bold** reply');
    expect(sent).toEqual({ messageId: '9001' });
    expect(requests[2]?.body).toEqual({
      chat_id: '1001',
      text: '<b>bold</b> reply',
      parse_mode: 'HTML',
    });
  });

  it('rejects ok:true HTTP 200 read responses with malformed results for getMe and getUpdates', async () => {
    const replies: Array<Record<string, unknown>> = [
      { ok: true, result: {} },
      { ok: true, result: { id: '123' } },
      { ok: true, result: { id: 0 } },
      { ok: true, result: {} },
      { ok: true, result: null },
    ];
    const { apiBaseUrl } = await startFakeTelegram((_req, seq) => ({
      status: 200,
      body: replies[seq - 1]!,
    }));
    const client = createManagedTelegramClient({
      token: TEST_TOKEN,
      apiBaseUrl,
    });

    for (let i = 0; i < 3; i++) {
      await expect(client.getMe()).rejects.toMatchObject({
        message: 'Telegram getMe returned an invalid bot identity.',
        definitive: false,
      });
    }
    for (let i = 0; i < 2; i++) {
      await expect(client.getUpdates()).rejects.toMatchObject({
        message: 'Telegram getUpdates returned a non-array result.',
        definitive: false,
      });
    }
  });

  it('falls back to plain text on HTTP 400 parse-entities refusal before classifying', async () => {
    const { apiBaseUrl, requests } = await startFakeTelegram((_req, seq) => {
      if (seq === 1) {
        return {
          status: 400,
          body: {
            ok: false,
            error_code: 400,
            description:
              "Bad Request: can't parse entities: Can't find end tag",
          },
        };
      }
      return {
        status: 200,
        body: { ok: true, result: { message_id: 777 } },
      };
    });

    const client = createManagedTelegramClient({
      token: TEST_TOKEN,
      apiBaseUrl,
    });
    const res = await client.sendMessage('1001', '**hello** <tag>');
    expect(res).toEqual({ messageId: '777' });
    expect(requests).toHaveLength(2);
    expect(requests[0]?.body['parse_mode']).toBe('HTML');
    expect(requests[1]?.body['parse_mode']).toBeUndefined();
    expect(requests[1]?.body['text']).toBe('hello <tag>');
  });

  it('classifies truncated 200, ok!==true 200, 401/407/408/429/5xx, empty/HTML/truncated 4xx, and socket drops as unknown', async () => {
    const replies: FakeReply[] = [
      // 1. Truncated HTTP 200 JSON -> unknown (never accepted!)
      { status: 200, rawBody: '{"ok":true,"result":{"message_id":1' },
      // 2. Non-JSON HTML HTTP 200 -> unknown
      { status: 200, rawBody: '<html>OK</html>' },
      // 3. HTTP 200 with ok: false -> unknown
      {
        status: 200,
        body: { ok: false, error_code: 400, description: 'Bad Request' },
      },
      // 4. HTTP 429 rate limit -> unknown
      {
        status: 429,
        body: {
          ok: false,
          error_code: 429,
          description: 'Too Many Requests',
          parameters: { retry_after: 5 },
        },
      },
      // 5. HTTP 400 carrying error_code 429 -> unknown
      {
        status: 400,
        body: { ok: false, error_code: 429, description: 'Rate limit' },
      },
      // 6. HTTP 401 unauthorized -> unknown
      {
        status: 401,
        body: { ok: false, error_code: 401, description: 'Unauthorized' },
      },
      // 7. HTTP 407 proxy auth -> unknown
      {
        status: 407,
        body: { ok: false, error_code: 400, description: 'Proxy auth' },
      },
      // 8. HTTP 408 timeout -> unknown
      {
        status: 408,
        body: { ok: false, error_code: 400, description: 'Timeout' },
      },
      // 9. HTTP 502 gateway -> unknown
      { status: 502, rawBody: 'Bad Gateway' },
      // 10. Empty 400 body -> unknown
      { status: 400, rawBody: '' },
      // 11. HTML 403 body -> unknown
      { status: 403, rawBody: '<html>Forbidden</html>' },
      // 12. Truncated 400 JSON body -> unknown
      { status: 400, rawBody: '{"ok":false,"error_co' },
      // 13. Premature socket close -> unknown
      { dropConnection: true },
    ];
    const { apiBaseUrl } = await startFakeTelegram(
      (_req, seq) => replies[seq - 1]!,
    );
    const client = createManagedTelegramClient({
      token: TEST_TOKEN,
      apiBaseUrl,
    });

    for (let i = 0; i < replies.length; i++) {
      await expect(
        client.sendMessage('1001', `case ${i}`),
      ).rejects.toMatchObject({ definitive: false });
    }
  });

  it('classifies permanent chunk-0 400/403 JSON errors as definitive, rejects invalid chat_id upfront, and scrubs token from errors', async () => {
    const { apiBaseUrl, requests } = await startFakeTelegram((_req, seq) => {
      if (seq === 1) {
        return {
          status: 400,
          body: {
            ok: false,
            error_code: 400,
            description: `Bad Request: chat not found (${TEST_TOKEN})`,
          },
        };
      }
      return {
        status: 403,
        body: {
          ok: false,
          error_code: 403,
          description: 'Forbidden: bot was blocked by the user',
        },
      };
    });

    const client = createManagedTelegramClient({
      token: TEST_TOKEN,
      apiBaseUrl,
    });

    await expect(client.sendMessage('../bad', 'hi')).rejects.toMatchObject({
      definitive: true,
    });
    expect(requests).toHaveLength(0);

    let err400: TelegramSendFailure | undefined;
    try {
      await client.sendMessage('1001', 'first');
    } catch (err) {
      err400 = err as TelegramSendFailure;
    }
    expect(err400?.definitive).toBe(true);
    expect(err400?.message).not.toContain(TOKEN_SECRET);
    expect(err400?.message).toContain('[REDACTED]');

    await expect(client.sendMessage('1001', 'second')).rejects.toMatchObject({
      definitive: true,
    });
  });

  it('downgrades permanent errors on chunk > 0 of a multi-chunk send to unknown', async () => {
    const { apiBaseUrl, requests } = await startFakeTelegram((_req, seq) => {
      if (seq === 1) {
        return { status: 200, body: { ok: true, result: { message_id: 501 } } };
      }
      return {
        status: 400,
        body: {
          ok: false,
          error_code: 400,
          description: 'Bad Request: chat not found',
        },
      };
    });

    const client = createManagedTelegramClient({
      token: TEST_TOKEN,
      apiBaseUrl,
    });
    const longText = `${'a'.repeat(TELEGRAM_MESSAGE_LIMIT - 20)}\n\n${'b'.repeat(500)}`;

    await expect(client.sendMessage('1001', longText)).rejects.toMatchObject({
      definitive: false,
    });
    expect(requests).toHaveLength(2);
  });

  it('routes requests through an HTTP proxy when proxyUrl is configured', async () => {
    const proxyHits: Array<{
      url: string;
      host?: string;
      proxyAuth?: string;
    }> = [];
    const proxyServer = createServer((req, res) => {
      proxyHits.push({
        url: req.url ?? '',
        host: req.headers['host'],
        proxyAuth: req.headers['proxy-authorization'],
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { message_id: 888 } }));
    });
    servers.push(proxyServer);
    await new Promise<void>((resolve) =>
      proxyServer.listen(0, '127.0.0.1', resolve),
    );
    const proxyPort = (proxyServer.address() as { port: number }).port;

    const client = createManagedTelegramClient({
      token: TEST_TOKEN,
      apiBaseUrl: 'http://telegram.internal.test:8081',
      proxyUrl: `http://user:pass@127.0.0.1:${proxyPort}`,
    });

    const res = await client.sendMessage('1001', 'via proxy');
    expect(res).toEqual({ messageId: '888' });
    expect(proxyHits).toHaveLength(1);
    expect(proxyHits[0]?.url).toBe(
      `http://telegram.internal.test:8081/bot${TEST_TOKEN}/sendMessage`,
    );
    expect(proxyHits[0]?.host).toBe('telegram.internal.test:8081');
    expect(proxyHits[0]?.proxyAuth).toBe(
      `Basic ${Buffer.from('user:pass').toString('base64')}`,
    );

    // Invalid proxy URLs and unsupported proxy schemes fail cleanly as unknown
    // (never ReferenceError or definitive rejection).
    const badProxyClient = createManagedTelegramClient({
      token: TEST_TOKEN,
      apiBaseUrl: 'http://telegram.internal.test:8081',
      proxyUrl: 'not a valid url',
    });
    await expect(
      badProxyClient.sendMessage('1001', 'bad proxy'),
    ).rejects.toMatchObject({
      message: 'Telegram proxy URL is invalid.',
      definitive: false,
    });

    const socksProxyClient = createManagedTelegramClient({
      token: TEST_TOKEN,
      apiBaseUrl: 'http://telegram.internal.test:8081',
      proxyUrl: 'socks5://127.0.0.1:1080',
    });
    await expect(
      socksProxyClient.sendMessage('1001', 'socks proxy'),
    ).rejects.toMatchObject({
      message: 'Unsupported Telegram proxy protocol: socks5:',
      definitive: false,
    });
  });

  it('times out and closes the underlying socket when an HTTPS target hits a silent CONNECT proxy', async () => {
    let connectRequests = 0;
    let closedSockets = 0;
    const silentProxy = net.createServer((socket) => {
      socket.on('data', (chunk) => {
        if (chunk.toString('utf8').startsWith('CONNECT ')) {
          connectRequests += 1;
        }
      });
      socket.on('close', () => {
        closedSockets += 1;
      });
    });
    await new Promise<void>((resolve) =>
      silentProxy.listen(0, '127.0.0.1', resolve),
    );
    const proxyPort = (silentProxy.address() as net.AddressInfo).port;

    try {
      const client = createManagedTelegramClient({
        token: TEST_TOKEN,
        apiBaseUrl: 'https://api.telegram.org',
        proxyUrl: `http://127.0.0.1:${proxyPort}`,
        timeoutMs: 100,
      });

      const started = Date.now();
      await expect(client.getUpdates()).rejects.toMatchObject({
        message: expect.stringMatching(/timed out after 100ms/),
        definitive: false,
      });
      const elapsed = Date.now() - started;
      expect(elapsed).toBeLessThan(1000);

      await expect(client.getMe()).rejects.toMatchObject({
        message: expect.stringMatching(/timed out after 100ms/),
        definitive: false,
      });

      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(connectRequests).toBe(2);
      expect(closedSockets).toBe(2);
    } finally {
      await new Promise<void>((resolve) => silentProxy.close(() => resolve()));
    }
  });

  it('reports a deterministic timeout error and closes the socket on a stalled direct HTTP server', async () => {
    let closedSockets = 0;
    const stalledServer = createServer((req, _res) => {
      req.resume();
      req.socket.on('close', () => {
        closedSockets += 1;
      });
    });
    servers.push(stalledServer);
    await new Promise<void>((resolve) =>
      stalledServer.listen(0, '127.0.0.1', resolve),
    );
    const port = (stalledServer.address() as net.AddressInfo).port;

    const client = createManagedTelegramClient({
      token: TEST_TOKEN,
      apiBaseUrl: `http://127.0.0.1:${port}`,
      timeoutMs: 80,
    });
    await expect(client.getUpdates()).rejects.toMatchObject({
      message: 'Telegram API request timed out after 80ms',
      definitive: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(closedSockets).toBe(1);
  });

  it('omits whitespace-only separator and HTML code chunks before numbering so multi-chunk replies settle accepted', async () => {
    let msgId = 700;
    const { apiBaseUrl, requests } = await startFakeTelegram((req) => {
      const text = String(req.body['text'] ?? '');
      // Mirror TDLib rejecting empty or whitespace-only text (including HTML tags around whitespace).
      const visible =
        req.body['parse_mode'] === 'HTML' ? text.replace(/<[^>]*>/g, '') : text;
      if (visible.trim().length === 0) {
        return {
          status: 400,
          body: {
            ok: false,
            error_code: 400,
            description: 'Bad Request: message text is empty',
          },
        };
      }
      msgId += 1;
      return {
        status: 200,
        body: { ok: true, result: { message_id: msgId } },
      };
    });

    const client = createManagedTelegramClient({
      token: TEST_TOKEN,
      apiBaseUrl,
    });

    // Exact boundary case: 4096 'a' + '\n\n' + 4096 'b' previously emitted a standalone '\n\n' chunk.
    const twoParagraphs = `${'a'.repeat(TELEGRAM_MESSAGE_LIMIT)}\n\n${'b'.repeat(TELEGRAM_MESSAGE_LIMIT)}`;
    const res1 = await client.sendMessage('1001', twoParagraphs);
    expect(res1).toEqual({ messageId: '701' });
    expect(requests).toHaveLength(2);
    expect(requests[0]?.body['text']).toBe('a'.repeat(TELEGRAM_MESSAGE_LIMIT));
    expect(requests[1]?.body['text']).toBe('b'.repeat(TELEGRAM_MESSAGE_LIMIT));

    // Whitespace-only fenced code block between two full-length paragraphs is also skipped cleanly.
    const withBlankCodeBlock = `${'c'.repeat(TELEGRAM_MESSAGE_LIMIT)}\n\`\`\`\n   \n\`\`\`\n${'d'.repeat(TELEGRAM_MESSAGE_LIMIT)}`;
    const res2 = await client.sendMessage('1001', withBlankCodeBlock);
    expect(res2).toEqual({ messageId: '703' });
    expect(requests).toHaveLength(4);
    expect(requests[2]?.body['text']).toBe('c'.repeat(TELEGRAM_MESSAGE_LIMIT));
    expect(requests[3]?.body['text']).toBe('d'.repeat(TELEGRAM_MESSAGE_LIMIT));
  });

  it('routes requests through an IPv6 HTTP proxy with a bracketed hostname', async () => {
    const proxyHits: string[] = [];
    const proxyServer = createServer((req, res) => {
      proxyHits.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { message_id: 824 } }));
    });
    servers.push(proxyServer);
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => reject(error);
        proxyServer.once('error', onError);
        proxyServer.listen(0, '::1', () => {
          proxyServer.off('error', onError);
          resolve();
        });
      });
    } catch {
      return;
    }
    const proxyPort = (proxyServer.address() as net.AddressInfo).port;
    const client = createManagedTelegramClient({
      token: TEST_TOKEN,
      apiBaseUrl: 'http://telegram.internal.test:8081',
      proxyUrl: `http://[::1]:${proxyPort}`,
    });
    const res = await client.sendMessage('1001', 'via ipv6 proxy');
    expect(res).toEqual({ messageId: '824' });
    expect(proxyHits).toEqual([
      `http://telegram.internal.test:8081/bot${TEST_TOKEN}/sendMessage`,
    ]);
  });

  it('rejects oversized and truncated HTTP responses as non-definitive failures', async () => {
    const oversizedServer = createServer((req, res) => {
      req.resume();
      res.on('error', () => undefined);
      res.socket?.on('error', () => undefined);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('x'.repeat(11 * 1024 * 1024));
    });
    servers.push(oversizedServer);
    await new Promise<void>((resolve) =>
      oversizedServer.listen(0, '127.0.0.1', resolve),
    );
    const oversizedPort = (oversizedServer.address() as net.AddressInfo).port;
    const oversizedClient = createManagedTelegramClient({
      token: TEST_TOKEN,
      apiBaseUrl: `http://127.0.0.1:${oversizedPort}`,
    });
    await expect(oversizedClient.getMe()).rejects.toMatchObject({
      message: 'Telegram API response exceeded maximum size.',
      definitive: false,
    });

    const truncatedServer = createServer((req, res) => {
      req.resume();
      res.on('error', () => undefined);
      res.socket?.on('error', () => undefined);
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-length': '1000',
      });
      res.write('{"ok":true,');
      setTimeout(() => res.socket?.destroy(), 20);
    });
    servers.push(truncatedServer);
    await new Promise<void>((resolve) =>
      truncatedServer.listen(0, '127.0.0.1', resolve),
    );
    const truncatedPort = (truncatedServer.address() as net.AddressInfo).port;
    const truncatedClient = createManagedTelegramClient({
      token: TEST_TOKEN,
      apiBaseUrl: `http://127.0.0.1:${truncatedPort}`,
    });
    await expect(truncatedClient.getMe()).rejects.toMatchObject({
      message: expect.stringMatching(
        /Telegram API response error|connection closed before response completed|response was truncated/,
      ),
      definitive: false,
    });
  });
});

describe('createManagedTelegramDeps factory', () => {
  const servers: Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop()!;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('forwards sendMessage/getUpdates arguments and delegates lock to the shared lockfile helper', async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        requests.push({
          url: req.url ?? '',
          body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify(
            req.url?.endsWith('/sendMessage')
              ? { ok: true, result: { message_id: 321 } }
              : { ok: true, result: [] },
          ),
        );
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const port = (server.address() as net.AddressInfo).port;

    const deps = createManagedTelegramDeps({
      token: TEST_TOKEN,
      apiBaseUrl: `http://127.0.0.1:${port}`,
    });
    const sent = await deps.sendMessage('1001', 'hello factory');
    expect(sent).toEqual({ messageId: '321' });
    expect(requests[0]?.url).toContain('/sendMessage');
    expect(requests[0]?.body).toEqual({
      chat_id: '1001',
      text: 'hello factory',
      parse_mode: 'HTML',
    });

    const updates = await deps.getUpdates(41);
    expect(updates).toEqual([]);
    expect(requests[1]?.url).toContain('/getUpdates');
    expect(requests[1]?.body['offset']).toBe(41);

    const dir = mkdtempSync(join(tmpdir(), 'telegram-deps-lock-'));
    try {
      const onCompromised = vi.fn();
      const release = await deps.lock(dir, onCompromised);
      expect(typeof release).toBe('function');
      await expect(deps.lock(dir, onCompromised)).rejects.toThrow();
      await release();
      const releaseAgain = await deps.lock(dir, onCompromised);
      await releaseAgain();
      expect(onCompromised).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
