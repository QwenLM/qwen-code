/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect, vi } from 'vitest';
import { listenPrFlash } from './github-pr-flash.js';

async function makeTempDir() {
  try {
    return await mkdtemp(join('/tmp', 'prr-'));
  } catch {
    return mkdtemp(join(tmpdir(), 'prr-'));
  }
}

async function fixture(maxRequests = 4, maxTokens = 100) {
  const dir = await makeTempDir();
  const usageFile = join(dir, 'usage.jsonl');
  const socketPath = join(dir, 'model.sock');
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
    socketPath,
    upstream,
    get records() {
      return readFileSync(usageFile, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    },
    get snapshots() {
      return this.records.map((record) => record.usage);
    },
    send: (stream = false) =>
      new Promise<{ status?: number; body: string }>((resolve, reject) => {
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
  'returns a mocked upstream 3xx status and keeps the lease retryable',
  async ({ onTestFinished }) => {
    const f = await fixture();
    onTestFinished(f.close);
    f.upstream
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'https://elsewhere.invalid/v1' },
        }),
      )
      .mockResolvedValueOnce(new Response('{"usage":{"total_tokens":1}}'));
    expect(await f.send()).toEqual({ status: 302, body: '' });
    expect(f.upstream).toHaveBeenCalledOnce();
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
  'releases a 2xx body that fails before its first byte as a refusal',
  async ({ onTestFinished }) => {
    const f = await fixture();
    onTestFinished(f.close);
    const broken = new ReadableStream({
      start(controller) {
        controller.error(new Error('connection reset'));
      },
    });
    const ok = '{"usage":{"total_tokens":1}}';
    f.upstream
      .mockResolvedValueOnce(
        new Response(broken, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(new Response(ok));
    expect(await f.send()).toEqual({ status: 502, body: '' });
    expect(f.snapshots[0]).toMatchObject({
      requests: 1,
      unknownRequests: 0,
      totalTokens: 0,
    });
    expect(await f.send()).toEqual({ status: 200, body: ok });
    expect(f.onBudgetDenied).not.toHaveBeenCalled();
  },
);

it.skipIf(process.platform === 'win32')(
  'marks an aborted oversized non-stream reply without usage as unknown',
  async ({ onTestFinished }) => {
    const f = await fixture();
    onTestFinished(f.close);
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(1_300_000).fill(120));
      },
    });
    f.upstream.mockResolvedValueOnce(
      new Response(body, {
        headers: { 'content-type': 'application/json' },
      }),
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
      req.end(JSON.stringify({ model: 'flash', stream: false }));
    });
    await vi.waitFor(
      () => expect(f.records[0]?.usage.unknownRequests).toBe(1),
      { timeout: 3000 },
    );
    expect(f.snapshots[0]).toMatchObject({
      requests: 1,
      unknownRequests: 1,
      totalTokens: null,
    });
    expect(await f.send()).toEqual({ status: 429, body: '' });
    expect(f.onBudgetDenied).toHaveBeenCalledOnce();
    expect(f.onBudgetDenied).toHaveBeenCalledWith('usage_unknown');
  },
);

it.skipIf(process.platform === 'win32')(
  'meters a large non-stream reply delivered across mixed chunk sizes',
  async ({ onTestFinished }) => {
    const f = await fixture(3, 100);
    onTestFinished(f.close);
    const body =
      JSON.stringify({
        choices: [
          { message: { role: 'assistant', content: 'x'.repeat(1_200_000) } },
        ],
        usage: {
          prompt_tokens: 7,
          completion_tokens: 8,
          total_tokens: 15,
        },
      }) + ' '.repeat(1200);
    const bytes = new TextEncoder().encode(body);
    const chunks: Uint8Array[] = [];
    const tinyStart = bytes.length - 1200;
    for (let offset = 0; offset < tinyStart; offset += 1000) {
      chunks.push(bytes.slice(offset, Math.min(offset + 1000, tinyStart)));
    }
    for (let offset = tinyStart; offset < bytes.length; offset++) {
      chunks.push(bytes.slice(offset, offset + 1));
    }
    f.upstream.mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
            controller.close();
          },
        }),
        { headers: { 'content-type': 'application/json' } },
      ),
    );
    expect(await f.send()).toEqual({ status: 200, body });
    expect(f.records[0].request).toEqual({
      inputTokens: 7,
      outputTokens: 8,
      cachedTokens: null,
      totalTokens: 15,
    });
    expect(f.snapshots[0]).toMatchObject({
      requests: 1,
      unknownRequests: 0,
      totalTokens: 15,
    });
    expect(f.onBudgetDenied).not.toHaveBeenCalled();
  },
);
