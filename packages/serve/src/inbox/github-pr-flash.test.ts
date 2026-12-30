/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync, statSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect, vi } from 'vitest';
import { listenPrFlash } from './github-pr-flash.js';

async function fixture(maxRequests = 3, maxTokens = 20) {
  const dir = await mkdtemp(join(tmpdir(), 'pr-model-'));
  const usageFile = join(dir, 'usage.jsonl');
  const onBudgetDenied = vi.fn();
  const stop = await listenPrFlash(
    dir,
    'flash',
    new URL('https://example.invalid/v1'),
    'fixture',
    { maxRequests, maxTokens, usageFile, onBudgetDenied },
  );
  const upstream = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => new Response('{}'));
  return {
    onBudgetDenied,
    usageFile,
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
    send: (stream = false) =>
      new Promise((resolve, reject) => {
        const req = request(
          {
            socketPath: join(dir, 'model.sock'),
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
        req.end(JSON.stringify({ model: 'flash', stream }));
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
        new Response(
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
    expect(f.upstream.mock.calls[0]?.[1]?.body).toContain(
      '"include_usage":true',
    );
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
    f.upstream.mockResolvedValueOnce(new Response(body));
    expect(await f.send(true)).toEqual({ status: 200, body });
    expect(f.snapshots[0]).toMatchObject({
      totalTokens: 5,
      cachedTokens: null,
    });
  },
);

it.skipIf(process.platform === 'win32')(
  'preserves an existing usage file and stops forwarding after a write failure',
  async ({ onTestFinished }) => {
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
    expect(await f.send()).toEqual({ status: 429, body: '' });
    expect(f.onBudgetDenied).toHaveBeenCalledOnce();
    expect(f.upstream).toHaveBeenCalledOnce();
    expect(readFileSync(f.usageFile, 'utf8')).toBe('existing');
  },
);

it.skipIf(process.platform === 'win32')(
  'returns an empty 502 when recording fails before any response bytes',
  async ({ onTestFinished }) => {
    const f = await fixture();
    onTestFinished(f.close);
    await writeFile(f.usageFile, 'existing');
    f.upstream.mockResolvedValueOnce(new Response(''));
    expect(await f.send()).toEqual({ status: 502, body: '' });
    expect(f.onBudgetDenied.mock.calls).toEqual([['usage_unknown']]);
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
    const dir = await mkdtemp(join(tmpdir(), 'pr-model-'));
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
      expect(upstream).toHaveBeenCalledOnce();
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
