/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createInboxConversation } from './conversation.js';

afterEach(() => {
  vi.restoreAllMocks();
});

async function setup() {
  const stateDir = mkdtempSync(join(tmpdir(), 'inbox-s2-'));
  const file = join(stateDir, 'inbox-conversation.json');
  const requests: Array<{
    url?: string;
    auth?: string;
    body: { messages: unknown[] };
  }> = [];
  const reply = (res: ServerResponse) =>
    res.end(
      JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'ok' } }],
      }),
    );
  const fake: { respond: (res: ServerResponse) => void } = { respond: reply };
  const server = createServer(async (req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    for await (const piece of req) raw += piece;
    requests.push({
      url: req.url,
      auth: req.headers.authorization,
      body: JSON.parse(raw),
    });
    fake.respond(res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  const model = {
    id: 'demo',
    name: 'Label',
    envKey: 'S2_TOKEN',
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
  };
  const config = {
    modelProviders: { custom: [model] },
    providerProtocol: { custom: 'openai' },
    env: { S2_TOKEN: 'fixture-value', OPENAI_API_KEY: 'not-selected' },
  };
  const scope: { key?: string } = { key: 'revision-1' };
  const open = () =>
    createInboxConversation({
      stateDir,
      getConfig: () => config,
      getContextKey: () => scope.key,
    });
  const engine = open();
  const input = {
    modelServiceId: 'demo(openai)',
    prompt: 'event',
    signal: new AbortController().signal,
  };
  return {
    engine,
    input,
    scope,
    config,
    model,
    requests,
    open,
    file,
    fake,
    reply,
    async [Symbol.asyncDispose]() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(stateDir, { recursive: true, force: true });
    },
  };
}

it('uses only registered chat credentials and sends nothing during discovery or invalid requests', async () => {
  await using t = await setup();
  const { model, config, engine, input } = t;
  config.modelProviders.custom.push(
    { ...model, id: 'missing', envKey: 'ABSENT' },
    { ...model, id: 'unsafe', baseUrl: 'http://example.invalid' },
    { ...model, id: 'credentials', baseUrl: 'https://token@example.invalid' },
  );
  expect(engine.listModels()).toEqual([
    { id: input.modelServiceId, label: 'Label' },
  ]);
  for (const patch of [
    { modelServiceId: '' },
    { modelServiceId: 'demo' },
    { modelServiceId: model.baseUrl },
    { prompt: ' ' },
    { prompt: '字'.repeat(33000) },
    { signal: AbortSignal.abort() },
  ])
    await expect(engine.run({ ...input, ...patch })).rejects.toThrow();
  expect(t.requests).toHaveLength(0);
  const long = '字'.repeat(12000);
  await expect(engine.run({ ...input, prompt: long })).resolves.toBe('ok');
  await expect(engine.run({ ...input, prompt: 'next' })).resolves.toBe('ok');
  expect(t.requests.map((r) => r.body.messages)).toEqual([
    [{ role: 'user', content: long }],
    [
      { role: 'user', content: long },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'next' },
    ],
  ]);
  t.scope.key = undefined;
  await expect(engine.run(input)).rejects.toThrow();
});

it('sends only text, resumes private state and bounds complete pairs', async () => {
  await using t = await setup();
  const { engine, input, file, requests } = t;
  await expect(engine.run(input)).resolves.toBe('ok');
  const user = { role: 'user', content: 'event' };
  expect(requests).toEqual([
    {
      url: '/v1/chat/completions',
      auth: 'Bearer fixture-value',
      body: { model: 'demo', messages: [user], max_tokens: 4096 },
    },
  ]);
  if (process.platform !== 'win32')
    expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readFileSync(file, 'utf8')).not.toMatch(
    /fixture-value|revision-1|127\.0\.0\.1/,
  );
  const resumed = t.open();
  for (let i = 1; i <= 7; i++)
    await resumed.run({ ...input, prompt: String(i) });
  expect(requests[1].body.messages).toEqual([
    user,
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: '1' },
  ]);
  expect(requests[7].body.messages).toHaveLength(13);
  expect(requests[7].body.messages[0]).toEqual({ role: 'user', content: '1' });
  resumed.clearContext();
  expect(existsSync(file)).toBe(false);
});

it('separates duplicate service IDs and resets on route, credential, revision, corruption and absolute expiry', async () => {
  await using t = await setup();
  const { engine, input, model, config, requests } = t;
  config.modelProviders.custom.push({
    ...model,
    baseUrl: model.baseUrl + '/second',
    name: 'Second',
  });
  const rows = engine.listModels();
  expect(rows).toHaveLength(2);
  const first = rows.find((r) => r.label === 'Label')!.id;
  const second = rows.find((r) => r.label === 'Second')!.id;
  expect(second).not.toBe(first);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(10000000);
  const run = () => engine.run({ ...input, modelServiceId: second });
  await engine.run({ ...input, modelServiceId: first });
  await run();
  expect(requests[1].url).toBe('/v1/second/chat/completions');
  config.env.S2_TOKEN = 'rotated';
  await run();
  t.scope.key = 'revision-2';
  await run();
  writeFileSync(t.file, '{');
  await run();
  clock.mockReturnValue(10000000 + 1799999);
  await run();
  clock.mockReturnValue(10000000 + 1800000);
  await run();
  expect(requests.map((r) => r.body.messages.length)).toEqual([
    1, 1, 1, 1, 1, 3, 1,
  ]);
});

it.each(['clear', 'revoke', 'cancel', 'timeout'])(
  'rejects overlap and drops late replies on %s',
  async (reason) => {
    await using t = await setup();
    const { engine, input, fake } = t;
    await engine.run(input);
    const controller = new AbortController();
    const timeout = new AbortController();
    const timer = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValueOnce(timeout.signal);
    const pending = new Promise<ServerResponse>((resolve) => {
      fake.respond = resolve;
    });
    const task = engine.run({ ...input, signal: controller.signal });
    const res = await pending;
    await expect(engine.run(input)).rejects.toThrow('busy');
    if (reason === 'clear') engine.clearContext();
    if (reason === 'revoke') t.scope.key = undefined;
    if (reason === 'cancel') controller.abort();
    if (reason === 'timeout') {
      expect(timer).toHaveBeenCalledWith(60000);
      timeout.abort(new DOMException('Expired', 'TimeoutError'));
    }
    if (reason === 'revoke') t.reply(res);
    await expect(task).rejects.toThrow();
    const invalidated = reason === 'clear' || reason === 'revoke';
    expect(existsSync(t.file)).toBe(!invalidated);
    t.scope.key = 'revision-1';
    fake.respond = t.reply;
    await expect(engine.run(input)).resolves.toBe('ok');
    expect(t.requests[2].body.messages).toHaveLength(invalidated ? 1 : 3);
  },
);

it('rejects redirects, provider errors, oversized bodies and tool responses without exposing or saving them', async () => {
  await using t = await setup();
  for (const respond of [
    (res: ServerResponse) => res.writeHead(307, { Location: '/other' }).end(),
    (res: ServerResponse) => res.writeHead(401).end('sensitive'),
    (res: ServerResponse) =>
      res.end(
        ' '.repeat(262145) +
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'ok' } }],
          }),
      ),
    (res: ServerResponse) =>
      res.end(
        JSON.stringify({
          choices: [
            { message: { role: 'assistant', content: 'ok', tool_calls: [{}] } },
          ],
        }),
      ),
  ]) {
    t.fake.respond = respond;
    await expect(t.engine.run(t.input)).rejects.toThrow(
      /^Inbox conversation failed$/,
    );
  }
  expect(t.requests).toHaveLength(4);
  expect(existsSync(t.file)).toBe(false);
});
