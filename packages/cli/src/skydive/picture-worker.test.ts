/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';

it('negotiates an exact configured route and sends one tool-free preview request', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'qwen-skydive-worker-'));
  const model = 'fixture-vision';
  const fixture = {
    kind: 'ink',
    surface: 'canvas',
    arrow: { from: [0.2, 0.3], to: [0.5, 0.6] },
    box: { from: [0.3, 0.4], to: [0.8, 0.9] },
    stroke: [
      { x: 0.1, y: 0.2, pressure: 0.2, t: 0 },
      { x: 0.6, y: 0.6, pressure: 0.8, t: 70 },
    ],
  };
  let reply: unknown = fixture;
  const calls: Array<{ path?: string; authorization?: string; body: unknown }> = [];
  let heldRequest: ((closed: Promise<unknown>) => void) | undefined;
  const server = createServer(async (request, response) => {
    const parts = [];
    for await (const part of request) parts.push(part);
    calls.push({
      path: request.url,
      authorization: request.headers.authorization,
      body: JSON.parse(Buffer.concat(parts).toString('utf8')),
    });
    if (heldRequest) {
      heldRequest(once(response, 'close'));
      heldRequest = undefined;
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify(reply),
              tool_calls: null,
              function_call: null,
            },
          },
        ],
      }),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (typeof address !== 'object' || !address)
    throw new Error('Missing test endpoint');
  const origin = `http://127.0.0.1:${address.port}`;
  const endpoint = `${origin}/v1/chat/completions`;
  const qwenHome = join(directory, 'home');
  const cli = fileURLToPath(new URL('../../index.ts', import.meta.url));
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
  try {
    await mkdir(qwenHome);
    const configured = {
      id: model,
      baseUrl: `${origin}/v1`,
      envKey: 'SKYDIVE_FIXTURE_KEY',
      capabilities: { vision: true },
    };
    const settingsPath = join(qwenHome, 'settings.json');
    const writeModels = (models: Array<typeof configured>) =>
      writeFile(
        settingsPath,
        JSON.stringify({ modelProviders: { openai: models } }),
      );
    await writeModels([configured]);
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0xff, 0xd9]).toString(
      'base64',
    );
    const question = 'Point to the export icon.';
    async function run(
      requestEndpoint?: string,
      options: {
        duplicate?: boolean;
        cancel?: boolean;
        allowInk?: boolean;
      } = {},
    ) {
      const worker = spawn(
        process.execPath,
        ['--import', tsx, cli, '--skydive-picture-worker'],
        {
          cwd: directory,
          env: {
            ...process.env,
            QWEN_CODE_DESKTOP: '1',
            QWEN_HOME: qwenHome,
            SKYDIVE_FIXTURE_KEY: 'fixture-token',
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      const exit = once(worker, 'exit');
      const output = createInterface({ input: worker.stdout });
      const lines = output[Symbol.asyncIterator]();
      try {
        const initial = await lines.next();
        expect(JSON.parse(initial.value!)).toEqual({
          kind: 'routes',
          routes: options.duplicate ? [] : [{ model, endpoint }],
        });
        if (!requestEndpoint) {
          worker.stdin.end();
          expect(await lines.next()).toMatchObject({ done: true });
          return;
        }
        const connected = options.cancel
          ? new Promise<{ closed: Promise<unknown> }>((resolve) => {
              heldRequest = (closed) => resolve({ closed });
            })
          : undefined;
        worker.stdin.write(
          `${JSON.stringify({ kind: 'inspect', model, endpoint: requestEndpoint, question, jpeg, allowInk: options.allowInk ?? true })}\n`,
        );
        if (connected) {
          const { closed } = await connected;
          worker.stdin.end();
          expect(await lines.next()).toMatchObject({ done: true });
          await closed;
          return;
        }
        return JSON.parse((await lines.next()).value!);
      } finally {
        output.close();
        worker.stdin.end();
        if (worker.exitCode === null && worker.signalCode === null)
          worker.kill();
        await exit;
      }
    }
    await run(undefined);
    expect(await run(`${origin}/different`)).toMatchObject({ kind: 'error' });
    expect(calls).toEqual([]);
    expect(await run(endpoint)).toEqual({ kind: 'result', proposal: fixture });
    expect(calls).toEqual([
      {
        path: '/v1/chat/completions',
        authorization: 'Bearer fixture-token',
        body: {
          model,
          stream: false,
          max_tokens: 1200,
          messages: [
            { role: 'system', content: expect.any(String) },
            {
              role: 'user',
              content: [
                {
                  type: 'image_url',
                  image_url: { url: `data:image/jpeg;base64,${jpeg}` },
                },
                { type: 'text', text: question },
              ],
            },
          ],
        },
      },
    ]);
    expect(await run(endpoint, { allowInk: false })).toMatchObject({
      kind: 'error',
    });
    reply = {
      ...fixture,
      stroke: [fixture.stroke[0], { ...fixture.stroke[1], pressure: 1.5 }],
    };
    expect(await run(endpoint)).toMatchObject({ kind: 'error' });
    reply = { ...fixture, box: { from: [0.6, 0.2], to: [0.2, 0.6] } };
    expect(await run(endpoint)).toMatchObject({ kind: 'error' });
    reply = { kind: 'answer', answer: '这是导出菜单。\n<PDF> 是一个选项。' };
    expect(await run(endpoint, { allowInk: false })).toEqual({
      kind: 'result',
      proposal: reply,
    });
    for (const answer of ['   ', 'x'.repeat(601), 'one\u202etwo']) {
      reply = { kind: 'answer', answer };
      expect(await run(endpoint)).toMatchObject({ kind: 'error' });
    }
    await run(endpoint, { cancel: true });
    expect(calls).toHaveLength(9);
    await writeModels([
      configured,
      { ...configured, envKey: 'UNKNOWN_SECOND_KEY' },
    ]);
    await run(undefined, { duplicate: true });
    expect(calls).toHaveLength(9);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
}, 20_000);
