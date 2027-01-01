/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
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

async function fixture(
  maxRequests = 3,
  maxTokens = 20,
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
  return {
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
    send: (stream = false, payload: Record<string, unknown> = {}) =>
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
            res.on('aborted', () => resolve({ aborted: true, body }));
            res.on('end', () => resolve({ status: res.statusCode, body }));
          },
        );
        req.on('error', reject);
        req.end(JSON.stringify({ model: 'flash', stream, ...payload }));
      }),
    close: async () => {
      upstream.mockRestore();
      await stop();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

it.skipIf(process.platform === 'win32')(
  'counts only final usage across split SSE chunks and JSON, then blocks at the token limit',
  async ({ onTestFinished }) => {
    const f = await fixture();
    onTestFinished(f.close);
    const usage = JSON.stringify({
      usage: {
        prompt_tokens: 6,
        completion_tokens: 4,
        prompt_tokens_details: { cached_tokens: 2 },
        total_tokens: 10,
      },
    });
    const text = `data: {"usage":{"total_tokens":1}}\r\n\r\ndata: ${usage}\n\ndata: [DONE]\n\n`;
    f.upstream
      .mockResolvedValueOnce(
        sse(
          new ReadableStream({
            start(controller) {
              for (const byte of Buffer.from(text))
                controller.enqueue(Uint8Array.of(byte));
              controller.close();
            },
          }),
        ),
      )
      .mockResolvedValueOnce(new Response(usage));
    expect(await f.send(true)).toEqual({ status: 200, body: text });
    expect(JSON.parse(String(f.upstream.mock.calls[0]?.[1]?.body))).toEqual({
      model: 'flash',
      stream: true,
      stream_options: { include_usage: true },
    });
    expect(await f.send()).toEqual({ status: 200, body: usage });
    expect(f.onBudgetDenied).not.toHaveBeenCalled();
    expect(await f.send()).toMatchObject({ status: 429 });
    expect(f.onBudgetDenied).toHaveBeenCalledOnce();
    expect(f.onBudgetDenied).toHaveBeenCalledWith('token_budget_exceeded');
    expect(f.upstream).toHaveBeenCalledTimes(2);
    expect(statSync(f.usageFile).mode & 0o777).toBe(0o600);
    expect(f.records[1]).toMatchObject({
      maxRequests: 3,
      maxTokens: 20,
      elapsedMs: expect.any(Number),
    });
    expect(f.records[1].request).toEqual({
      inputTokens: 6,
      outputTokens: 4,
      cachedTokens: 2,
      totalTokens: 10,
    });
    expect(f.snapshots).toEqual([
      {
        requests: 1,
        unknownRequests: 0,
        inputTokens: 6,
        outputTokens: 4,
        cachedTokens: 2,
        totalTokens: 10,
      },
      {
        requests: 2,
        unknownRequests: 0,
        inputTokens: 12,
        outputTokens: 8,
        cachedTokens: 4,
        totalTokens: 20,
      },
    ]);
  },
);

it.skipIf(process.platform === 'win32')(
  'resumes inspection after an oversized SSE line and reads the unterminated last line',
  async ({ onTestFinished }) => {
    const f = await fixture();
    onTestFinished(f.close);
    const body = `data: ${'x'.repeat(1024 * 1024)}\n\ndata: {"usage":{"prompt_tokens":2,"completion_tokens":3}}`;
    f.upstream.mockResolvedValueOnce(sse(body));
    expect(await f.send(true)).toEqual({ status: 200, body });
    expect(f.snapshots[0]).toMatchObject({
      totalTokens: 5,
      cachedTokens: null,
    });
  },
);

it.skipIf(process.platform === 'win32')(
  'keeps an earlier SSE usage frame when a later line exceeds the inspection bound',
  async ({ onTestFinished }) => {
    const f = await fixture();
    onTestFinished(f.close);
    const body = `data: {"usage":{"total_tokens":10}}\n\ndata: ${'x'.repeat(1024 * 1024)}\n\ndata: [DONE]\n\n`;
    f.upstream.mockResolvedValueOnce(sse(body));
    expect(await f.send(true)).toEqual({ status: 200, body });
    expect(f.snapshots[0]).toMatchObject({
      totalTokens: 10,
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
  'keeps the previous SSE usage frame when a later frame has an empty usage object',
  async ({ onTestFinished }) => {
    const f = await fixture();
    onTestFinished(f.close);
    const body =
      'data: {"usage":{"prompt_tokens":2,"completion_tokens":3}}\n\n' +
      'data: {"usage":{}}\n\n';
    f.upstream.mockResolvedValueOnce(sse(body));
    expect(await f.send(true)).toEqual({ status: 200, body });
    expect(f.snapshots[0]).toMatchObject({
      totalTokens: 5,
      unknownRequests: 0,
    });
    f.upstream.mockResolvedValueOnce(
      new Response(
        '{"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}',
      ),
    );
    expect(await f.send()).toMatchObject({ status: 200 });
    expect(f.onBudgetDenied).not.toHaveBeenCalled();
  },
);

it.skipIf(process.platform === 'win32')(
  'measures usage in a non-stream JSON reply larger than the inspection bound',
  async ({ onTestFinished }) => {
    const f = await fixture();
    onTestFinished(f.close);
    const body = JSON.stringify({
      choices: [
        { message: { role: 'assistant', content: 'x'.repeat(1_200_000) } },
      ],
      usage: { prompt_tokens: 6, completion_tokens: 4, total_tokens: 10 },
    });
    expect(body.length).toBeGreaterThan(1024 * 1024);
    f.upstream
      .mockResolvedValueOnce(
        new Response(body, {
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(new Response('{"usage":{"total_tokens":1}}'));
    expect(await f.send()).toEqual({ status: 200, body });
    expect(f.snapshots[0]).toMatchObject({
      requests: 1,
      unknownRequests: 0,
      totalTokens: 10,
    });
    expect(f.records[0].request).toEqual({
      inputTokens: 6,
      outputTokens: 4,
      cachedTokens: null,
      totalTokens: 10,
    });
    expect(await f.send()).toMatchObject({ status: 200 });
    expect(f.onBudgetDenied).not.toHaveBeenCalled();
  },
);

it.skipIf(process.platform === 'win32')(
  'ignores an earlier larger usage decoy in a large JSON tail',
  async ({ onTestFinished }) => {
    const f = await fixture(3, 1000);
    onTestFinished(f.close);
    const body = JSON.stringify({
      choices: [
        { message: { role: 'assistant', content: 'x'.repeat(1_200_000) } },
      ],
      echo: {
        usage: {
          prompt_tokens: 1,
          completion_tokens: 2,
          bloat: 'y'.repeat(200),
          total_tokens: 99_999,
        },
        note: 'n',
      },
      usage: { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300 },
    });
    f.upstream
      .mockResolvedValueOnce(
        new Response(body, {
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(new Response('{"usage":{"total_tokens":1}}'));
    expect(await f.send()).toEqual({ status: 200, body });
    expect(f.snapshots[0]).toMatchObject({
      requests: 1,
      unknownRequests: 0,
      totalTokens: 300,
    });
    expect(f.records[0].request).toEqual({
      inputTokens: 100,
      outputTokens: 200,
      cachedTokens: null,
      totalTokens: 300,
    });
    expect(await f.send()).toMatchObject({ status: 200 });
    expect(f.onBudgetDenied).not.toHaveBeenCalled();
  },
);

it.skipIf(process.platform === 'win32')(
  'keeps the top-level usage object in malformed oversized JSON bodies',
  async ({ onTestFinished }) => {
    const f = await fixture(10, 5000);
    onTestFinished(f.close);
    const realPadded =
      `{"prompt_tokens":100,"completion_tokens":200,` +
      `"bloat":"${'z'.repeat(300)}","total_tokens":300}`;
    const realPlain =
      '{"prompt_tokens":100,"completion_tokens":200,"total_tokens":300}';
    const decoy =
      '{"prompt_tokens":1,"completion_tokens":2,"total_tokens":99999}';
    const decoyPadded =
      `{"prompt_tokens":1,"completion_tokens":2,` +
      `"bloat":"${'y'.repeat(500)}","total_tokens":99999}`;
    const decoyRich =
      '{"prompt_tokens":1,"completion_tokens":2,' +
      '"prompt_tokens_details":{},"total_tokens":99999}';
    const prefix =
      `{"choices":[{"message":{"role":"assistant",` +
      `"content":"${'x'.repeat(1_200_000)}"}}],`;
    const bodies = [
      `${prefix}"usage":${realPadded},"echo":{"usage":${decoy}}`,
      `${prefix}"usage":${realPadded},"echo":{"usage":${decoyPadded}}`,
      `${prefix}"usage":${realPlain},"echo":{"usage":${decoyRich}}`,
      `${prefix}"echo":{"usage":${decoyPadded}},"usage":${realPlain}`,
      `${prefix}"usage":${realPlain},"usage":{}`,
      `${prefix}"usage":${realPlain},"usage":{"prompt_tokens":7}`,
      JSON.stringify({
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'x'.repeat(1_200_000) + '\\"{{{',
            },
          },
        ],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 200,
          total_tokens: 300,
        },
      }),
      '{"choices":[{"message":{"role":"assistant","content":"' +
        `${'x'.repeat(500_000)}"}}],"usage":${realPlain},` +
        `"tail":"${'x'.repeat(600_000)}{{{`,
      JSON.stringify({
        choices: [
          { message: { role: 'assistant', content: 'x'.repeat(1_200_000) } },
        ],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 200,
          total_tokens: 300,
        },
        usage_note: {
          prompt_tokens: 1,
          completion_tokens: 2,
          total_tokens: 99_999,
        },
      }),
    ];
    for (const body of bodies) {
      f.upstream.mockResolvedValueOnce(
        new Response(body, {
          headers: { 'content-type': 'application/json' },
        }),
      );
    }
    for (let index = 0; index < bodies.length; index++) {
      expect(await f.send()).toEqual({ status: 200, body: bodies[index] });
      expect(f.records[index].request).toEqual({
        inputTokens: 100,
        outputTokens: 200,
        cachedTokens: null,
        totalTokens: 300,
      });
    }
    expect(f.snapshots[bodies.length - 1]).toMatchObject({
      requests: bodies.length,
      unknownRequests: 0,
      totalTokens: bodies.length * 300,
    });
    f.upstream.mockResolvedValueOnce(
      new Response('{"usage":{"total_tokens":1}}'),
    );
    expect(await f.send()).toMatchObject({ status: 200 });
    expect(f.onBudgetDenied).not.toHaveBeenCalled();
  },
);

it.skipIf(process.platform === 'win32')(
  'releases the slot when a truncated JSON tail has no root usage',
  async ({ onTestFinished }) => {
    const f = await fixture(3, 50);
    onTestFinished(f.close);
    const noUsage = JSON.stringify({
      choices: [
        { message: { role: 'assistant', content: 'x'.repeat(1_200_000) } },
      ],
    });
    const nestedUsage = JSON.stringify({
      choices: [
        { message: { role: 'assistant', content: 'x'.repeat(1_200_000) } },
      ],
      response: {
        usage: {
          prompt_tokens: 100,
          completion_tokens: 200,
          total_tokens: 300,
        },
      },
    });
    const ok = '{"usage":{"total_tokens":1}}';
    f.upstream
      .mockResolvedValueOnce(
        new Response(noUsage, {
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(nestedUsage, {
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(new Response(ok));
    for (const [index, body] of [noUsage, nestedUsage].entries()) {
      expect(await f.send()).toEqual({ status: 200, body });
      expect(f.snapshots[index]).toMatchObject({
        requests: index + 1,
        unknownRequests: 0,
        totalTokens: 0,
      });
      expect(f.records[index].request).toEqual({
        inputTokens: null,
        outputTokens: null,
        cachedTokens: null,
        totalTokens: null,
      });
    }
    expect(await f.send()).toEqual({ status: 200, body: ok });
    expect(f.onBudgetDenied).not.toHaveBeenCalled();
  },
);

it.skipIf(process.platform === 'win32')(
  'bounds tail usage scanning on malformed oversized JSON',
  async ({ onTestFinished }) => {
    const f = await fixture(3, 50);
    onTestFinished(f.close);
    const body = '"usage":{'.repeat(150_000);
    const startedAt = Date.now();
    f.upstream
      .mockResolvedValueOnce(
        new Response(body, {
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(new Response('{"usage":{"total_tokens":1}}'));
    expect(await f.send()).toEqual({ status: 200, body });
    expect(Date.now() - startedAt).toBeLessThan(3000);
    expect(f.snapshots[0]).toMatchObject({
      requests: 1,
      unknownRequests: 0,
      totalTokens: 0,
    });
    expect(await f.send()).toMatchObject({ status: 200 });
    expect(f.onBudgetDenied).not.toHaveBeenCalled();
  },
);

it.skipIf(process.platform === 'win32')(
  'prefers the outer usage object when a large JSON tail contains nested usage keys',
  async ({ onTestFinished }) => {
    const f = await fixture(3, 1000);
    onTestFinished(f.close);
    const body = JSON.stringify({
      choices: [
        { message: { role: 'assistant', content: 'x'.repeat(1_200_000) } },
      ],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 200,
        total_tokens: 300,
        meta: {
          usage: { prompt_tokens: 0, completion_tokens: 1, total_tokens: 1 },
        },
      },
    });
    f.upstream
      .mockResolvedValueOnce(
        new Response(body, {
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(new Response('{"usage":{"total_tokens":1}}'));
    expect(await f.send()).toEqual({ status: 200, body });
    expect(f.snapshots[0]).toMatchObject({
      requests: 1,
      unknownRequests: 0,
      totalTokens: 300,
    });
    expect(f.records[0].request).toEqual({
      inputTokens: 100,
      outputTokens: 200,
      cachedTokens: null,
      totalTokens: 300,
    });
    expect(await f.send()).toMatchObject({ status: 200 });
    expect(f.onBudgetDenied).not.toHaveBeenCalled();
  },
);

it.skipIf(process.platform === 'win32')(
  'records per-request elapsedMs rather than listener age',
  async ({ onTestFinished }) => {
    const f = await fixture(3, 50);
    onTestFinished(f.close);
    f.upstream
      .mockResolvedValueOnce(new Response('{"usage":{"total_tokens":1}}'))
      .mockResolvedValueOnce(new Response('{"usage":{"total_tokens":1}}'));
    expect(await f.send()).toMatchObject({ status: 200 });
    const startedAt = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await f.send()).toMatchObject({ status: 200 });
    const gap = Date.now() - startedAt;
    expect(gap).toBeGreaterThanOrEqual(450);
    expect(f.records[0].elapsedMs).toBeLessThan(gap);
    expect(f.records[1].elapsedMs).toBeLessThan(gap / 2);
  },
);

it.skipIf(process.platform === 'win32')(
  'records top-level cached_tokens and keeps later nested cache totals non-null',
  async ({ onTestFinished }) => {
    const f = await fixture();
    onTestFinished(f.close);
    const top = JSON.stringify({
      usage: {
        prompt_tokens: 4,
        completion_tokens: 1,
        cached_tokens: 2,
        total_tokens: 5,
      },
    });
    const nested = JSON.stringify({
      usage: {
        prompt_tokens: 4,
        completion_tokens: 1,
        prompt_tokens_details: { cached_tokens: 2 },
        total_tokens: 5,
      },
    });
    f.upstream
      .mockResolvedValueOnce(new Response(top))
      .mockResolvedValueOnce(new Response(nested))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            usage: {
              prompt_tokens: 1,
              completion_tokens: 1,
              prompt_tokens_details: { cached_tokens: -1 },
              cached_tokens: 3,
              total_tokens: 2,
            },
          }),
        ),
      );
    expect(await f.send()).toEqual({ status: 200, body: top });
    expect(f.records[0].request.cachedTokens).toBe(2);
    expect(await f.send()).toEqual({ status: 200, body: nested });
    expect(f.records[1].request.cachedTokens).toBe(2);
    expect(await f.send()).toMatchObject({ status: 200 });
    expect(f.records[2].request.cachedTokens).toBe(1);
    expect(f.snapshots[2]).toMatchObject({
      cachedTokens: 5,
      totalTokens: 12,
    });
  },
);

it.skipIf(process.platform === 'win32')(
  'releases the lease after an upstream refusal without marking usage unknown',
  async ({ onTestFinished }) => {
    const f = await fixture();
    onTestFinished(f.close);
    const ok = JSON.stringify({
      usage: {
        prompt_tokens: 1,
        completion_tokens: 1,
        prompt_tokens_details: { cached_tokens: 0 },
        total_tokens: 2,
      },
    });
    f.upstream
      .mockResolvedValueOnce(new Response('busy', { status: 500 }))
      .mockResolvedValueOnce(new Response(ok));
    expect(await f.send()).toEqual({ status: 500, body: '' });
    expect(f.onBudgetDenied).not.toHaveBeenCalled();
    expect(await f.send()).toEqual({ status: 200, body: ok });
    expect(f.onBudgetDenied).not.toHaveBeenCalled();
    expect(f.upstream).toHaveBeenCalledTimes(2);
    expect(f.records[0].request).toEqual({
      inputTokens: null,
      outputTokens: null,
      cachedTokens: null,
      totalTokens: null,
    });
    expect(f.snapshots).toEqual([
      {
        requests: 1,
        unknownRequests: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
      },
      {
        requests: 2,
        unknownRequests: 0,
        inputTokens: 1,
        outputTokens: 1,
        cachedTokens: 0,
        totalTokens: 2,
      },
    ]);
  },
);

it.skipIf(process.platform === 'win32')(
  'counts an upstream refusal against the request limit without poisoning usage',
  async ({ onTestFinished }) => {
    const f = await fixture(1);
    onTestFinished(f.close);
    f.upstream.mockResolvedValueOnce(new Response('', { status: 500 }));
    expect(await f.send()).toEqual({ status: 500, body: '' });
    expect(await f.send()).toEqual({ status: 429, body: '' });
    expect(f.onBudgetDenied).toHaveBeenCalledOnce();
    expect(f.onBudgetDenied).toHaveBeenCalledWith('request_budget_exceeded');
    expect(f.upstream).toHaveBeenCalledOnce();
    expect(f.snapshots[0]).toMatchObject({
      requests: 1,
      unknownRequests: 0,
      totalTokens: 0,
    });
  },
);

it.skipIf(process.platform === 'win32')(
  'merges stream_options while forcing include_usage',
  async ({ onTestFinished }) => {
    const f = await fixture();
    onTestFinished(f.close);
    const body = 'data: {"usage":{"total_tokens":5}}\n\n';
    f.upstream.mockResolvedValueOnce(sse(body));
    expect(
      await f.send(true, {
        stream_options: { include_usage: false, continuous_usage_stats: true },
      }),
    ).toEqual({ status: 200, body });
    expect(JSON.parse(String(f.upstream.mock.calls[0]?.[1]?.body))).toEqual({
      model: 'flash',
      stream: true,
      stream_options: { include_usage: true, continuous_usage_stats: true },
    });
  },
);

it.skipIf(process.platform === 'win32')(
  'expires a stalled response and blocks the next request with usage_unknown',
  async ({ onTestFinished }) => {
    const f = await fixture(3, 20, 100);
    onTestFinished(f.close);
    let signal: AbortSignal | null | undefined;
    f.upstream.mockImplementationOnce((_url, init) => {
      signal = init?.signal;
      return Promise.resolve(
        sse(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(1024 * 1024));
            },
          }),
        ),
      );
    });
    const stalled = request(
      {
        socketPath: f.socketPath,
        method: 'POST',
        path: '/v1/chat/completions',
      },
      (res) => {
        res.on('error', () => {});
      },
    );
    stalled.on('error', () => {});
    onTestFinished(() => {
      stalled.destroy();
    });
    stalled.end(JSON.stringify({ model: 'flash', stream: true }));
    await vi.waitFor(() => expect(f.upstream).toHaveBeenCalledOnce());
    await vi.waitFor(
      () => expect(f.records[0]?.usage.unknownRequests).toBe(1),
      { timeout: 3000 },
    );
    expect(signal?.aborted).toBe(true);
    expect(await f.send()).toEqual({ status: 429, body: '' });
    expect(f.onBudgetDenied).toHaveBeenCalledOnce();
    expect(f.onBudgetDenied).toHaveBeenCalledWith('usage_unknown');
  },
);

it.skipIf(process.platform === 'win32')(
  'recovers a stale socket but rejects a live listener',
  async ({ onTestFinished }) => {
    const dir = await makeTempDir();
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
    const socketPath = join(dir, 'model.sock');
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
    cleanup.stop = await listenPrFlash(
      dir,
      'flash',
      new URL('https://example.invalid/v1'),
      'fixture',
      { maxRequests: 1, maxTokens: 20, usageFile: join(dir, 'usage.jsonl') },
    );
    await expect(
      listenPrFlash(
        dir,
        'flash',
        new URL('https://example.invalid/v1'),
        'fixture',
        {
          maxRequests: 1,
          maxTokens: 20,
          usageFile: join(dir, 'usage.jsonl'),
        },
      ),
    ).rejects.toThrow('EADDRINUSE');
    expect(() => lstatSync(join(dir, 'model.sock.lock'))).toThrow();
    await cleanup.stop();
    cleanup.stop = await listenPrFlash(
      dir,
      'flash',
      new URL('https://example.invalid/v1'),
      'fixture',
      { maxRequests: 1, maxTokens: 20, usageFile: join(dir, 'usage.jsonl') },
    );
    expect(typeof cleanup.stop).toBe('function');
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        { socketPath, method: 'POST', path: '/v1/chat/completions' },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end(JSON.stringify({ model: 'flash' }));
    });
    expect(status).toBe(200);
  },
);

it.skipIf(process.platform === 'win32')(
  'preserves an existing usage file and stops forwarding after a write failure',
  async ({ onTestFinished }) => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const f = await fixture();
    onTestFinished(f.close);
    await writeFile(f.usageFile, 'existing');
    f.upstream.mockResolvedValueOnce(
      new Response('{"usage":{"total_tokens":1}}'),
    );
    const result = await f.send();
    expect(f.onBudgetDenied.mock.calls).toEqual([['usage_unknown']]);
    expect(result).toEqual({
      aborted: true,
      body: '{"usage":{"total_tokens":1}}',
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('EEXIST'));
    expect(await f.send()).toEqual({ status: 429, body: '' });
    expect(f.onBudgetDenied).toHaveBeenCalledOnce();
    expect(f.upstream).toHaveBeenCalledOnce();
    expect(readFileSync(f.usageFile, 'utf8')).toBe('existing');
  },
);

it.skipIf(process.platform === 'win32')(
  'returns an empty 502 when recording fails before any response bytes',
  async ({ onTestFinished }) => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const f = await fixture();
    onTestFinished(f.close);
    await writeFile(f.usageFile, 'existing');
    f.upstream.mockResolvedValueOnce(new Response(''));
    expect(await f.send()).toEqual({ status: 502, body: '' });
    expect(f.onBudgetDenied.mock.calls).toEqual([['usage_unknown']]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('EEXIST'));
  },
);

it.skipIf(process.platform === 'win32')(
  'returns an empty 502 when a refusal cannot be recorded',
  async ({ onTestFinished }) => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const f = await fixture();
    onTestFinished(f.close);
    await writeFile(f.usageFile, 'existing');
    f.upstream.mockResolvedValueOnce(new Response('busy', { status: 500 }));
    expect(await f.send()).toEqual({ status: 502, body: '' });
    expect(f.onBudgetDenied.mock.calls).toEqual([['usage_unknown']]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('EEXIST'));
    expect(await f.send()).toEqual({ status: 429, body: '' });
    expect(f.onBudgetDenied).toHaveBeenCalledOnce();
    expect(f.upstream).toHaveBeenCalledOnce();
    expect(readFileSync(f.usageFile, 'utf8')).toBe('existing');
  },
);

it.skipIf(process.platform === 'win32')(
  'reports missing usage as unknown and refuses further requests',
  async ({ onTestFinished }) => {
    const f = await fixture();
    onTestFinished(f.close);
    expect(await f.send()).toMatchObject({ status: 200 });
    expect(await f.send()).toMatchObject({ status: 429 });
    expect(f.upstream).toHaveBeenCalledOnce();
    expect(f.snapshots).toEqual([
      {
        requests: 1,
        unknownRequests: 1,
        inputTokens: null,
        outputTokens: null,
        cachedTokens: null,
        totalTokens: null,
      },
    ]);
  },
);

it.skipIf(process.platform === 'win32')(
  'charges an aborted fetch as unknown and blocks retries',
  async ({ onTestFinished }) => {
    const f = await fixture();
    onTestFinished(f.close);
    f.upstream.mockRejectedValueOnce(new DOMException('aborted', 'AbortError'));
    expect(await f.send(true)).toMatchObject({ status: 502 });
    expect(await f.send()).toMatchObject({ status: 429 });
    expect(f.onBudgetDenied).toHaveBeenCalledOnce();
    expect(f.onBudgetDenied).toHaveBeenCalledWith('usage_unknown');
    expect(f.snapshots).toEqual([
      expect.objectContaining({
        requests: 1,
        unknownRequests: 1,
        totalTokens: null,
      }),
    ]);
    expect(f.upstream).toHaveBeenCalledOnce();
  },
);

it.skipIf(process.platform === 'win32')(
  'reserves a request before awaiting fetch and enforces the request limit',
  async ({ onTestFinished }) => {
    const f = await fixture(1);
    onTestFinished(f.close);
    let release!: (value: Response) => void;
    f.upstream.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const first = f.send();
    await vi.waitFor(() => expect(f.upstream).toHaveBeenCalledOnce());
    expect(await f.send()).toMatchObject({ status: 429 });
    expect(f.onBudgetDenied).not.toHaveBeenCalled();
    release(new Response('{"usage":{"total_tokens":1}}'));
    expect(await first).toMatchObject({ status: 200 });
    expect(await f.send()).toMatchObject({ status: 429 });
    expect(f.onBudgetDenied).toHaveBeenCalledOnce();
    expect(f.onBudgetDenied).toHaveBeenCalledWith('request_budget_exceeded');
    expect(f.upstream).toHaveBeenCalledOnce();
  },
);

it.skipIf(process.platform === 'win32')(
  'locks the model at the socket across requests without forwarding alternate routing',
  async () => {
    const dir = await makeTempDir();
    const upstream = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response('{}'));
    const stop = await listenPrFlash(
      dir,
      'example-flash',
      new URL('https://example.invalid/v1'),
      'fixture',
      { maxRequests: 1, maxTokens: 20, usageFile: join(dir, 'usage.jsonl') },
    );
    const send = (body: string) =>
      new Promise((resolve, reject) => {
        const req = request(
          {
            socketPath: join(dir, 'model.sock'),
            method: 'POST',
            path: '/v1/chat/completions',
          },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          },
        );
        req.on('error', reject);
        req.end(body);
      });
    try {
      expect(await send('{"model":"other","model":"example-flash"}')).toBe(200);
      expect(await send('{"model":"other"}')).toBe(403);
      expect(await send('{"model":"example-flash","models":["other"]}')).toBe(
        403,
      );
      expect(await send('{"model":"example-flash","fallback":"other"}')).toBe(
        403,
      );
      expect(await send('{"model":"example-flash","provider":"other"}')).toBe(
        403,
      );
      expect(upstream).toHaveBeenCalledOnce();
      expect(String(upstream.mock.calls[0]?.[0])).toBe(
        'https://example.invalid/v1/chat/completions',
      );
      expect(upstream.mock.calls[0]?.[1]?.headers).toEqual({
        authorization: 'Bearer fixture',
        'content-type': 'application/json',
      });
      expect(upstream.mock.calls[0]?.[1]?.redirect).toBe('manual');
      expect(upstream.mock.calls[0]?.[1]?.body).toBe(
        '{"model":"example-flash"}',
      );
    } finally {
      upstream.mockRestore();
      await stop();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
