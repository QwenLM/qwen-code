/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, unlink } from 'node:fs/promises';
import { request, type IncomingHttpHeaders } from 'node:http';
import { connect, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect, vi } from 'vitest';
import { listenPrFlash } from './github-pr-flash.js';

async function makeTempDir() {
  if (process.platform !== 'win32') {
    try {
      return await mkdtemp(join('/tmp', 'prm-'));
    } catch {
      // fall through to the platform temp directory
    }
  }
  return mkdtemp(join(tmpdir(), 'prm-'));
}

const sse = (
  body: ConstructorParameters<typeof Response>[0],
  init: ResponseInit = {},
) =>
  new Response(body, {
    ...init,
    headers: {
      'content-type': 'text/event-stream',
      ...(init.headers as Record<string, string> | undefined),
    },
  });

async function createStaleSocket(socketPath: string) {
  const child = spawn(
    process.execPath,
    [
      '-e',
      `const net = require('node:net'); const s = net.createServer(); s.listen(${JSON.stringify(socketPath)}, () => process.kill(process.pid, 'SIGKILL'));`,
    ],
    { stdio: 'ignore' },
  );
  await once(child, 'exit');
  expect(statSync(socketPath).isSocket()).toBe(true);
}

async function fixture(
  maxRequests = 4,
  maxTokens = 100,
  requestTimeoutMs?: number,
) {
  const dir = await makeTempDir();
  const usageFile = join(dir, 'usage.jsonl');
  const socketPath = join(dir, 'model.sock');
  const onBudgetDenied = vi.fn();
  const stop = await listenPrFlash(
    dir,
    'flash',
    new URL('https://example.invalid/v1'),
    'fixture',
    {
      maxRequests,
      maxTokens,
      usageFile,
      onBudgetDenied,
      ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
    },
  );
  const upstream = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => new Response('{}'));
  const post = (
    stream = false,
    payload: Record<string, unknown> = {},
  ): Promise<{
    status?: number;
    body: string;
    headers: IncomingHttpHeaders;
    aborted?: boolean;
  }> =>
    new Promise((resolve, reject) => {
      const req = request(
        {
          socketPath,
          method: 'POST',
          path: '/v1/chat/completions',
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('aborted', () =>
            resolve({ aborted: true, body, headers: res.headers }),
          );
          res.on('end', () =>
            resolve({
              status: res.statusCode,
              body,
              headers: res.headers,
            }),
          );
        },
      );
      req.on('error', reject);
      req.end(JSON.stringify({ model: 'flash', stream, ...payload }));
    });
  return {
    dir,
    onBudgetDenied,
    usageFile,
    socketPath,
    get records() {
      return readFileSync(usageFile, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    },
    get snapshots() {
      return this.records.map((record) => record.usage);
    },
    upstream,
    sendResponse: post,
    send: async (stream = false, payload: Record<string, unknown> = {}) => {
      const { status, body } = await post(stream, payload);
      return { status, body };
    },
    close: async () => {
      upstream.mockRestore();
      await stop();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

it.skipIf(process.platform === 'win32')(
  'rejects unknown routing keys and forwards only allowlisted request fields',
  async ({ onTestFinished }) => {
    const f = await fixture();
    onTestFinished(f.close);
    for (const payload of [
      { fallbacks: ['gpt-5'], messages: [] },
      { route: 'fallback', transforms: ['x'] },
      { metadata: { model: 'gpt-5' } },
      { fallback: 'other' },
      { provider: 'other' },
      { models: ['other'] },
    ]) {
      expect(await f.send(false, payload)).toEqual({
        status: 403,
        body: '',
      });
    }
    expect(f.upstream).not.toHaveBeenCalled();
    const json = JSON.stringify({
      usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
    });
    f.upstream.mockResolvedValueOnce(
      new Response(json, { headers: { 'content-type': 'application/json' } }),
    );
    const allowed = {
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        {
          type: 'function',
          function: { name: 'x', parameters: {} },
        },
      ],
      tool_choice: 'auto',
      temperature: 0.2,
      max_tokens: 64,
      top_p: 0.9,
      user: 'reviewer-42',
    };
    expect(await f.send(false, allowed)).toEqual({
      status: 200,
      body: json,
    });
    expect(JSON.parse(String(f.upstream.mock.calls[0]?.[1]?.body))).toEqual({
      model: 'flash',
      stream: false,
      ...allowed,
    });
  },
);

it.skipIf(process.platform === 'win32')(
  'allows only one concurrent start over a stale socket',
  async ({ onTestFinished }) => {
    const dir = await makeTempDir();
    const socketPath = join(dir, 'model.sock');
    const cleanup: { stops: Array<() => Promise<void>> } = { stops: [] };
    const upstream = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(
        async () => new Response('{"usage":{"total_tokens":1}}'),
      );
    onTestFinished(async () => {
      upstream.mockRestore();
      for (const stop of cleanup.stops) await stop().catch(() => {});
      await rm(dir, { recursive: true, force: true });
    });
    await createStaleSocket(socketPath);
    const options = {
      maxRequests: 2,
      maxTokens: 20,
      usageFile: join(dir, 'usage.jsonl'),
    };
    const url = new URL('https://example.invalid/v1');
    const results = await Promise.allSettled([
      listenPrFlash(dir, 'aaa', url, 'fixture', options),
      listenPrFlash(dir, 'bbb', url, 'fixture', options),
    ]);
    const fulfilled = results.filter(
      (result): result is PromiseFulfilledResult<() => Promise<void>> =>
        result.status === 'fulfilled',
    );
    expect(fulfilled).toHaveLength(1);
    expect(
      results.filter((result) => result.status === 'rejected'),
    ).toHaveLength(1);
    cleanup.stops.push(fulfilled[0].value);
    const winner = results[0].status === 'fulfilled' ? 'aaa' : 'bbb';
    const loser = winner === 'aaa' ? 'bbb' : 'aaa';
    const sendModel = (model: string) =>
      new Promise<number>((resolve, reject) => {
        const req = request(
          { socketPath, method: 'POST', path: '/v1/chat/completions' },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.end(JSON.stringify({ model }));
      });
    expect(await sendModel(winner)).toBe(200);
    expect(await sendModel(loser)).toBe(403);
  },
);

it.skipIf(process.platform === 'win32')(
  'normalizes invalid requestTimeoutMs values to the default deadline',
  async () => {
    for (const value of [0, Number.NaN, -1, 2_147_483_648]) {
      const f = await fixture(1, 20, value);
      try {
        const ok = JSON.stringify({
          usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
        });
        f.upstream.mockResolvedValueOnce(
          new Response(ok, {
            headers: { 'content-type': 'application/json' },
          }),
        );
        expect(await f.send()).toEqual({ status: 200, body: ok });
        expect(f.snapshots[0]).toMatchObject({
          unknownRequests: 0,
          totalTokens: 3,
        });
      } finally {
        await f.close();
      }
    }
  },
);

it.skipIf(process.platform === 'win32')(
  'answers concurrent sockets with HTTP statuses instead of dropping at accept',
  async ({ onTestFinished }) => {
    const f = await fixture();
    onTestFinished(f.close);
    let release!: (response: Response) => void;
    f.upstream.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const first = f.send();
    await vi.waitFor(() => expect(f.upstream).toHaveBeenCalledOnce());
    const rest = Array.from({ length: 4 }, () => f.send());
    expect(await Promise.all(rest)).toEqual(
      Array.from({ length: 4 }, () => ({ status: 429, body: '' })),
    );
    release(new Response('{"usage":{"total_tokens":1}}'));
    expect(await first).toMatchObject({ status: 200 });
    expect(f.onBudgetDenied).not.toHaveBeenCalled();
  },
);

it.skipIf(process.platform === 'win32')(
  'derives metering mode and response content type from the upstream response',
  async ({ onTestFinished }) => {
    const f = await fixture(5, 100);
    onTestFinished(f.close);
    const json = JSON.stringify({
      usage: { prompt_tokens: 6, completion_tokens: 4, total_tokens: 10 },
    });
    const sseBody =
      'data: {"usage":{"prompt_tokens":6,"completion_tokens":4,"total_tokens":10}}\n\n';
    f.upstream
      .mockResolvedValueOnce(
        new Response(json, {
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(sse(sseBody))
      .mockResolvedValueOnce(
        new Response(json, {
          headers: { 'content-type': 'application/json' },
        }),
      );
    expect(await f.sendResponse(true)).toMatchObject({
      status: 200,
      body: json,
      headers: { 'content-type': 'application/json' },
    });
    expect(await f.sendResponse(false)).toMatchObject({
      status: 200,
      body: sseBody,
      headers: { 'content-type': 'text/event-stream' },
    });
    expect(f.snapshots[1]).toMatchObject({
      requests: 2,
      unknownRequests: 0,
      inputTokens: 12,
      outputTokens: 8,
      totalTokens: 20,
    });
    expect(await f.send()).toMatchObject({ status: 200 });
    expect(f.onBudgetDenied).not.toHaveBeenCalled();
  },
);

it.skipIf(process.platform === 'win32')(
  'falls back to the request stream flag when upstream content-type is absent',
  async ({ onTestFinished }) => {
    const f = await fixture(4, 100);
    onTestFinished(f.close);
    const sseBody =
      'data: {"usage":{"prompt_tokens":2,"completion_tokens":3}}\n\n';
    const jsonBody = JSON.stringify({
      usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
    });
    const noHeader = (body: string) =>
      new Response(new TextEncoder().encode(body));
    f.upstream
      .mockResolvedValueOnce(noHeader(sseBody))
      .mockResolvedValueOnce(noHeader(jsonBody))
      .mockResolvedValueOnce(noHeader(jsonBody));
    expect(await f.sendResponse(true)).toMatchObject({
      status: 200,
      body: sseBody,
      headers: { 'content-type': 'text/event-stream' },
    });
    expect(await f.sendResponse(false)).toMatchObject({
      status: 200,
      body: jsonBody,
      headers: { 'content-type': 'application/json' },
    });
    expect(f.snapshots[1]).toMatchObject({
      requests: 2,
      unknownRequests: 0,
      inputTokens: 4,
      outputTokens: 4,
      cachedTokens: null,
      totalTokens: 8,
    });
    expect(await f.send()).toMatchObject({ status: 200 });
    expect(f.onBudgetDenied).not.toHaveBeenCalled();
  },
);

it.skipIf(process.platform === 'win32')(
  'times out a stalled request body before admission',
  async ({ onTestFinished }) => {
    const f = await fixture(3, 20, 100);
    onTestFinished(f.close);
    const startedAt = Date.now();
    const outcome = await new Promise<string>((resolve) => {
      const req = request(
        {
          socketPath: f.socketPath,
          method: 'POST',
          path: '/v1/chat/completions',
          headers: {
            'content-type': 'application/json',
            'content-length': String(8 * 1024 * 1024),
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(`status:${res.statusCode}`));
          res.on('aborted', () => resolve('aborted'));
          res.on('error', () => resolve('res-error'));
        },
      );
      req.on('error', () => resolve('req-error'));
      req.write('{"model":"flash"');
    });
    expect(Date.now() - startedAt).toBeLessThan(3000);
    expect(['status:408', 'aborted', 'res-error', 'req-error']).toContain(
      outcome,
    );
    expect(f.upstream).not.toHaveBeenCalled();
    expect(f.onBudgetDenied).not.toHaveBeenCalled();
    f.upstream.mockResolvedValueOnce(
      new Response('{"usage":{"total_tokens":1}}'),
    );
    expect(await f.send()).toMatchObject({ status: 200 });
  },
);

it.skipIf(process.platform === 'win32')(
  'treats body-less and empty-bodied 2xx responses as refusals',
  async ({ onTestFinished }) => {
    const f = await fixture();
    onTestFinished(f.close);
    const empty = (headers: Record<string, string> = {}) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.close();
          },
        }),
        { status: 200, headers },
      );
    const ok = '{"usage":{"total_tokens":1}}';
    f.upstream
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(empty())
      .mockResolvedValueOnce(empty({ 'content-length': '0' }))
      .mockResolvedValueOnce(new Response(ok));
    for (let index = 0; index < 3; index++) {
      expect(await f.send()).toEqual({ status: 502, body: '' });
      expect(f.snapshots[index]).toMatchObject({
        requests: index + 1,
        unknownRequests: 0,
        totalTokens: 0,
      });
    }
    expect(await f.send()).toEqual({ status: 200, body: ok });
    expect(f.snapshots[3]).toMatchObject({
      requests: 4,
      unknownRequests: 0,
      totalTokens: 1,
    });
    expect(f.onBudgetDenied).not.toHaveBeenCalled();
  },
);

it.skipIf(process.platform === 'win32')(
  'does not unlink a successor socket on stop',
  async ({ onTestFinished }) => {
    const dir = await makeTempDir();
    const socketPath = join(dir, 'model.sock');
    const upstream = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response('{}'));
    const stop = await listenPrFlash(
      dir,
      'flash',
      new URL('https://example.invalid/v1'),
      'fixture',
      { maxRequests: 1, maxTokens: 20, usageFile: join(dir, 'usage.jsonl') },
    );
    const holder: { successor?: ReturnType<typeof createNetServer> } = {};
    onTestFinished(async () => {
      upstream.mockRestore();
      await stop().catch(() => {});
      if (holder.successor) {
        await new Promise<void>((resolve) =>
          holder.successor!.close(() => resolve()),
        );
      }
      await rm(dir, { recursive: true, force: true });
    });
    await unlink(socketPath);
    holder.successor = createNetServer((socket) => {
      socket.end('ok');
    });
    holder.successor.listen(socketPath);
    await once(holder.successor, 'listening');
    await stop();
    expect(lstatSync(socketPath).isSocket()).toBe(true);
    const data = await new Promise<string>((resolve, reject) => {
      const client = connect(socketPath);
      client.on('error', reject);
      client.once('data', (chunk) => {
        resolve(chunk.toString());
        client.destroy();
      });
    });
    expect(data).toBe('ok');
  },
);

it.skipIf(process.platform === 'win32')(
  'preserves a complete SSE usage frame when the client aborts mid-stream',
  async ({ onTestFinished }) => {
    const f = await fixture(3, 20);
    onTestFinished(f.close);
    const frame =
      'data: {"usage":{"prompt_tokens":2,"completion_tokens":3}}\n\n' +
      'data: [DONE]';
    f.upstream.mockResolvedValueOnce(
      sse(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(frame));
          },
        }),
      ),
    );
    await new Promise<void>((resolve) => {
      const req = request(
        {
          socketPath: f.socketPath,
          method: 'POST',
          path: '/v1/chat/completions',
        },
        (res) => {
          res.once('data', () => {
            req.destroy();
            resolve();
          });
        },
      );
      req.on('error', () => {});
      req.end(JSON.stringify({ model: 'flash', stream: true }));
    });
    await vi.waitFor(
      () => expect(f.records[0]?.usage.unknownRequests).toBe(0),
      { timeout: 3000 },
    );
    expect(f.records[0].request).toMatchObject({
      inputTokens: 2,
      outputTokens: 3,
      totalTokens: 5,
    });
    expect(f.snapshots[0]).toMatchObject({
      inputTokens: 2,
      outputTokens: 3,
      totalTokens: 5,
      unknownRequests: 0,
    });
    f.upstream.mockResolvedValueOnce(
      new Response('{"usage":{"total_tokens":1}}'),
    );
    expect(await f.send()).toMatchObject({ status: 200 });
    expect(f.onBudgetDenied).not.toHaveBeenCalled();
  },
);

it.skipIf(process.platform === 'win32')(
  'keeps cumulative token columns numeric across partial and cache-less frames',
  async ({ onTestFinished }) => {
    const f = await fixture(4, 50);
    onTestFinished(f.close);
    const first = JSON.stringify({
      usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
    });
    const second = JSON.stringify({
      usage: {
        prompt_tokens: 2,
        completion_tokens: 1,
        prompt_tokens_details: { cached_tokens: 2 },
        total_tokens: 3,
      },
    });
    const partial = JSON.stringify({ usage: { total_tokens: 3 } });
    f.upstream
      .mockResolvedValueOnce(
        new Response(first, {
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(second, {
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(partial, {
          headers: { 'content-type': 'application/json' },
        }),
      );
    expect(await f.send()).toEqual({ status: 200, body: first });
    expect(f.records[0].request).toMatchObject({
      inputTokens: 2,
      outputTokens: 1,
      cachedTokens: null,
      totalTokens: 3,
    });
    expect(f.snapshots[0]).toMatchObject({
      inputTokens: 2,
      outputTokens: 1,
      cachedTokens: null,
      totalTokens: 3,
    });
    expect(await f.send()).toEqual({ status: 200, body: second });
    expect(f.records[1].request).toMatchObject({
      inputTokens: 2,
      outputTokens: 1,
      cachedTokens: 2,
      totalTokens: 3,
    });
    expect(f.snapshots[1]).toMatchObject({
      inputTokens: 4,
      outputTokens: 2,
      cachedTokens: 2,
      totalTokens: 6,
    });
    expect(await f.send()).toEqual({ status: 200, body: partial });
    expect(f.records[2].request).toEqual({
      inputTokens: null,
      outputTokens: null,
      cachedTokens: null,
      totalTokens: 3,
    });
    expect(f.snapshots[2]).toMatchObject({
      inputTokens: 4,
      outputTokens: 2,
      cachedTokens: 2,
      totalTokens: 9,
      unknownRequests: 0,
    });
    expect(f.onBudgetDenied).not.toHaveBeenCalled();
  },
);

it.skipIf(process.platform === 'win32')(
  'merges partial SSE usage frames with an earlier complete frame in the same response',
  async ({ onTestFinished }) => {
    const f = await fixture(2, 50);
    onTestFinished(f.close);
    const complete =
      '{"prompt_tokens":6,"completion_tokens":4,"prompt_tokens_details":{"cached_tokens":2},"total_tokens":10}';
    const totalOnly = '{"total_tokens":10}';
    const first = `data: {"usage":${complete}}\n\ndata: {"usage":${totalOnly}}\n\n`;
    const second = `data: {"usage":${totalOnly}}\n\ndata: {"usage":${complete}}\n\n`;
    f.upstream
      .mockResolvedValueOnce(sse(first))
      .mockResolvedValueOnce(sse(second));
    expect(await f.send(true)).toEqual({ status: 200, body: first });
    expect(f.records[0].request).toEqual({
      inputTokens: 6,
      outputTokens: 4,
      cachedTokens: 2,
      totalTokens: 10,
    });
    expect(f.snapshots[0]).toMatchObject({
      inputTokens: 6,
      outputTokens: 4,
      cachedTokens: 2,
      totalTokens: 10,
      unknownRequests: 0,
    });
    expect(await f.send(true)).toEqual({ status: 200, body: second });
    expect(f.records[1].request).toEqual({
      inputTokens: 6,
      outputTokens: 4,
      cachedTokens: 2,
      totalTokens: 10,
    });
    expect(f.snapshots[1]).toMatchObject({
      inputTokens: 12,
      outputTokens: 8,
      cachedTokens: 4,
      totalTokens: 20,
      unknownRequests: 0,
    });
  },
);

it.skipIf(process.platform === 'win32')(
  'restores cumulative splits after an initial total-only usage frame',
  async ({ onTestFinished }) => {
    const f = await fixture(2, 50);
    onTestFinished(f.close);
    const partial = JSON.stringify({ usage: { total_tokens: 10 } });
    const complete = JSON.stringify({
      usage: { prompt_tokens: 6, completion_tokens: 4, total_tokens: 10 },
    });
    f.upstream
      .mockResolvedValueOnce(
        new Response(partial, {
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(complete, {
          headers: { 'content-type': 'application/json' },
        }),
      );
    expect(await f.send()).toEqual({ status: 200, body: partial });
    expect(f.records[0].request).toEqual({
      inputTokens: null,
      outputTokens: null,
      cachedTokens: null,
      totalTokens: 10,
    });
    expect(f.snapshots[0]).toMatchObject({
      inputTokens: null,
      outputTokens: null,
      cachedTokens: null,
      totalTokens: 10,
      unknownRequests: 0,
    });
    expect(await f.send()).toEqual({ status: 200, body: complete });
    expect(f.records[1].request).toEqual({
      inputTokens: 6,
      outputTokens: 4,
      cachedTokens: null,
      totalTokens: 10,
    });
    expect(f.snapshots[1]).toMatchObject({
      inputTokens: 6,
      outputTokens: 4,
      cachedTokens: null,
      totalTokens: 20,
      unknownRequests: 0,
    });
  },
);

it.skipIf(process.platform === 'win32')(
  'recovers a stale published symlink and removes its dead target',
  async ({ onTestFinished }) => {
    const dir = await makeTempDir();
    const socketPath = join(dir, 'model.sock');
    const deadTarget = join(dir, '.dead');
    const cleanup: { stop?: () => Promise<void> } = {};
    const upstream = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(
        async () => new Response('{"usage":{"total_tokens":1}}'),
      );
    onTestFinished(async () => {
      upstream.mockRestore();
      await cleanup.stop?.();
      await rm(dir, { recursive: true, force: true });
    });
    await createStaleSocket(deadTarget);
    await symlink('.dead', socketPath);
    cleanup.stop = await listenPrFlash(
      dir,
      'flash',
      new URL('https://example.invalid/v1'),
      'fixture',
      { maxRequests: 1, maxTokens: 20, usageFile: join(dir, 'usage.jsonl') },
    );
    expect(() => statSync(deadTarget)).toThrow();
    expect(statSync(socketPath).isSocket()).toBe(true);
    expect(
      await new Promise<number>((resolve, reject) => {
        const req = request(
          { socketPath, method: 'POST', path: '/v1/chat/completions' },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.end(JSON.stringify({ model: 'flash' }));
      }),
    ).toBe(200);
  },
);

it.skipIf(process.platform === 'win32')(
  'recovers a stale startup lock from a dead pid',
  async ({ onTestFinished }) => {
    const dir = await makeTempDir();
    const lockPath = join(dir, 'model.sock.lock');
    const cleanup: { stop?: () => Promise<void> } = {};
    onTestFinished(async () => {
      await cleanup.stop?.();
      await rm(dir, { recursive: true, force: true });
    });
    await symlink('2147483647:dead', lockPath);
    cleanup.stop = await listenPrFlash(
      dir,
      'flash',
      new URL('https://example.invalid/v1'),
      'fixture',
      { maxRequests: 1, maxTokens: 20, usageFile: join(dir, 'usage.jsonl') },
    );
    expect(() => lstatSync(lockPath)).toThrow();
    expect(statSync(join(dir, 'model.sock')).isSocket()).toBe(true);
  },
);

it.skipIf(process.platform === 'win32')(
  'clamps cached_tokens to prompt_tokens',
  async ({ onTestFinished }) => {
    const f = await fixture();
    onTestFinished(f.close);
    const body = JSON.stringify({
      usage: {
        prompt_tokens: 1,
        completion_tokens: 0,
        cached_tokens: 3,
        total_tokens: 1,
      },
    });
    f.upstream.mockResolvedValueOnce(
      new Response(body, {
        headers: { 'content-type': 'application/json' },
      }),
    );
    expect(await f.send()).toEqual({ status: 200, body });
    expect(f.records[0].request).toMatchObject({
      inputTokens: 1,
      cachedTokens: 1,
      totalTokens: 1,
    });
    expect(f.snapshots[0]).toMatchObject({ cachedTokens: 1 });
  },
);

it.skipIf(process.platform === 'win32')(
  'rejects invalid Flash routes before creating a socket',
  async ({ onTestFinished }) => {
    const dir = await makeTempDir();
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const options = {
      maxRequests: 1,
      maxTokens: 20,
      usageFile: join(dir, 'usage.jsonl'),
    };
    const url = new URL('https://example.invalid/v1');
    const cases: Array<[string, () => Promise<unknown>]> = [
      [
        'http',
        () =>
          listenPrFlash(
            dir,
            'flash',
            new URL('http://example.invalid/v1'),
            'fixture',
            options,
          ),
      ],
      [
        'userinfo',
        () =>
          listenPrFlash(
            dir,
            'flash',
            new URL('https://user:pass@example.invalid/v1'),
            'fixture',
            options,
          ),
      ],
      [
        'query',
        () =>
          listenPrFlash(
            dir,
            'flash',
            new URL('https://example.invalid/v1?x=1'),
            'fixture',
            options,
          ),
      ],
      [
        'hash',
        () =>
          listenPrFlash(
            dir,
            'flash',
            new URL('https://example.invalid/v1#x'),
            'fixture',
            options,
          ),
      ],
      ['blank model', () => listenPrFlash(dir, '  ', url, 'fixture', options)],
      ['empty key', () => listenPrFlash(dir, 'flash', url, '', options)],
    ];
    for (const [, call] of cases) {
      await expect(call()).rejects.toThrow('Invalid Flash route');
    }
    expect(() => statSync(join(dir, 'model.sock'))).toThrow();
  },
);

it.skipIf(process.platform === 'win32')(
  'rejects invalid, malformed and oversized requests before admission',
  async ({ onTestFinished }) => {
    const f = await fixture();
    onTestFinished(f.close);
    const raw = (
      method: string,
      path: string,
      data = '',
      headers: Record<string, string> = {},
    ) =>
      new Promise<{ status?: number; body: string }>((resolve, reject) => {
        let status: number | undefined;
        let body = '';
        let responseEnded = false;
        let requestClosed = false;
        let settled = false;
        const finish = () => {
          if (settled || !responseEnded || !requestClosed) return;
          settled = true;
          resolve({ status, body });
        };
        const req = request(
          { socketPath: f.socketPath, method, path, headers },
          (res) => {
            status = res.statusCode;
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
              body += chunk;
            });
            res.on('end', () => {
              responseEnded = true;
              req.destroy();
              finish();
            });
          },
        );
        req.on('error', (error) => {
          if (!settled && status === undefined) reject(error);
        });
        req.on('close', () => {
          requestClosed = true;
          finish();
        });
        req.end(data);
      });
    expect(await raw('GET', '/v1/chat/completions')).toEqual({
      status: 403,
      body: '',
    });
    expect(await raw('POST', '/v1/other', '{}')).toEqual({
      status: 403,
      body: '',
    });
    expect(
      await raw(
        'POST',
        '/v1/chat/completions',
        JSON.stringify({ model: 'flash' }),
        { 'content-encoding': 'gzip' },
      ),
    ).toEqual({ status: 403, body: '' });
    expect(await raw('POST', '/v1/chat/completions', '{')).toEqual({
      status: 400,
      body: '',
    });
    expect(
      await raw(
        'POST',
        '/v1/chat/completions',
        'x'.repeat(8 * 1024 * 1024 + 1),
      ),
    ).toEqual({ status: 413, body: '' });
    expect(f.upstream).not.toHaveBeenCalled();
    expect(f.onBudgetDenied).not.toHaveBeenCalled();
  },
);

it.skipIf(process.platform === 'win32')(
  'rejects a socket path beyond the Unix socket limit before binding',
  async ({ onTestFinished }) => {
    const dir = await makeTempDir();
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const deep = join(dir, 'x'.repeat(90));
    await mkdir(deep);
    await expect(
      listenPrFlash(
        deep,
        'flash',
        new URL('https://example.invalid/v1'),
        'fixture',
        {
          maxRequests: 1,
          maxTokens: 20,
          usageFile: join(deep, 'usage.jsonl'),
        },
      ),
    ).rejects.toThrow(/socket path too long/i);
  },
);
