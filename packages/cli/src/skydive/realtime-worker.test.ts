/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';

const model = 'qwen3.8-omni-flash-realtime';
const host = 'fixture.cn-beijing.maas.aliyuncs.com';
const endpoint = `https://${host}/api/v1/webrtc/realtime?model=${model}`;
const sdp =
  'v=0\r\nm=audio 9 test\r\nm=video 9 test\r\nm=application 9 test\r\n';

it('lists only configured realtime routes and exchanges a pinned pure SDP once', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'qwen-skydive-sdp-'));
  const intercepted = join(directory, 'requests.ndjson');
  const fixture = join(directory, 'fetch.mjs');
  try {
    await writeFile(
      join(directory, 'settings.json'),
      JSON.stringify({
        modelProviders: {
          openai: [
            {
              id: model,
              realtimeOnly: true,
              baseUrl: `https://${host}`,
              envKey: 'SKYDIVE_FIXTURE_KEY',
            },
            {
              id: model,
              realtimeOnly: true,
              baseUrl: 'https://example.test',
              envKey: 'SKYDIVE_FIXTURE_KEY',
            },
          ],
        },
      }),
    );
    await writeFile(
      fixture,
      `
import { appendFile } from 'node:fs/promises';
globalThis.fetch = async (url, request) => {
  const scenario = process.env.SKYDIVE_FIXTURE_RESPONSE;
  if (scenario === 'abort') {
    return new Promise((_resolve, reject) => {
      request.signal.addEventListener('abort', () => {
        process.stderr.write('fixture-aborted\\n');
        reject(request.signal.reason);
      }, { once: true });
      process.stderr.write('fixture-fetching\\n');
    });
  }
  if (scenario === 'invalid-sdp') {
    return new Response(JSON.stringify({ answer: 'synthetic-private-body' }));
  }
  if (scenario === 'offline') throw new Error('synthetic-private-body');
  if (scenario) {
    return new Response('synthetic-private-body', { status: Number(scenario) });
  }
  await appendFile(${JSON.stringify(intercepted)}, JSON.stringify({
    url, headers: request.headers, method: request.method,
    redirect: request.redirect, body: request.body
  }) + '\\n');
  return new Response(${JSON.stringify(sdp)});
};`,
    );
    const cli = fileURLToPath(new URL('../../index.ts', import.meta.url));
    const tsx = pathToFileURL(
      createRequire(import.meta.url).resolve('tsx'),
    ).href;
    async function exchange(offer?: object, fixtureResponse = '') {
      const worker = spawn(
        process.execPath,
        [
          '--import',
          tsx,
          '--import',
          pathToFileURL(fixture).href,
          cli,
          '--skydive-realtime-worker',
        ],
        {
          cwd: directory,
          env: {
            ...process.env,
            QWEN_HOME: directory,
            QWEN_CODE_DESKTOP: '1',
            SKYDIVE_FIXTURE_KEY: 'sdp-fixture-token',
            SKYDIVE_FIXTURE_RESPONSE: fixtureResponse,
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      const exit = once(worker, 'exit');
      const output = createInterface({ input: worker.stdout });
      const diagnostics = createInterface({ input: worker.stderr });
      const stderr = diagnostics[Symbol.asyncIterator]();
      const lines = output[Symbol.asyncIterator]();
      try {
        const routeList = JSON.parse((await lines.next()).value!);
        expect(routeList).toEqual({
          kind: 'routes',
          routes: [{ model, endpoint }],
        });
        if (!offer) {
          worker.stdin.end();
          expect(await lines.next()).toMatchObject({ done: true });
          return;
        }
        worker.stdin.write(`${JSON.stringify(offer)}\n`);
        if (fixtureResponse === 'abort') {
          expect(await stderr.next()).toMatchObject({
            value: 'fixture-fetching',
          });
          worker.stdin.end();
          expect(await stderr.next()).toMatchObject({
            value: 'fixture-aborted',
          });
          expect(await lines.next()).toMatchObject({ done: true });
          return;
        }
        return JSON.parse((await lines.next()).value!);
      } finally {
        output.close();
        diagnostics.close();
        worker.stdin.end();
        if (worker.exitCode === null && worker.signalCode === null)
          worker.kill();
        await exit;
      }
    }
    await exchange();
    const offer = { kind: 'offer', model, endpoint, sdp };
    await exchange(offer, 'abort');
    expect(
      await exchange({
        kind: 'offer',
        model,
        endpoint: 'https://example.test',
        sdp,
      }),
    ).toHaveProperty('kind', 'error');
    expect(
      await exchange({
        kind: 'offer',
        model,
        endpoint,
        sdp: 'v=0\r\nm=audio 9 test\r\n',
      }),
    ).toHaveProperty('kind', 'error');
    await expect(readFile(intercepted)).rejects.toHaveProperty(
      'code',
      'ENOENT',
    );
    for (const [reply, reason] of [
      ['401', 'access_denied'],
      ['403', 'access_denied'],
      ['429', 'rate_or_quota_limit'],
      ['500', 'sdp_exchange_failed'],
      ['invalid-sdp', 'sdp_exchange_failed'],
      ['offline', 'sdp_exchange_failed'],
    ]) {
      expect(await exchange(offer, reply)).toEqual({
        kind: 'rejected',
        reason,
      });
    }
    expect(await exchange(offer)).toEqual({
      kind: 'answer',
      sdp,
    });
    expect(JSON.parse(await readFile(intercepted, 'utf8'))).toEqual({
      url: endpoint,
      headers: {
        Authorization: 'Bearer sdp-fixture-token',
        'Content-Type': 'application/sdp',
      },
      method: 'POST',
      redirect: 'error',
      body: sdp,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 20_000);
