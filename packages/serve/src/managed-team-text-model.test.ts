/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createTeamTextModel } from './managed-team-text-model.js';

const prompt = [{ role: 'user', content: '你好' }] as const;
const signal = new AbortController().signal;
const failure = new Error('Team text model request failed');
const assistant = { role: 'assistant', content: '收到' };

async function localModel(handle: RequestListener) {
  const server = createServer(handle).listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  return createTeamTextModel(String(address.port), 'team/model:1')!;
}

it.each([
  [{ total_tokens: 0 }, 0],
  [{ total_tokens: 42 }, 42],
  [{ prompt_tokens: 5, completion_tokens: 6 }, 11],
  [undefined, null],
  [{ total_tokens: -1 }, null],
  [{ total_tokens: 1.5 }, null],
  [{ total_tokens: '42' }, null],
  [{ prompt_tokens: 5 }, null],
] as const)(
  'reports known and missing usage separately %#',
  async (usage, expected) => {
    const model = await localModel((_, res) =>
      res.end(JSON.stringify({ choices: [{ message: assistant }], usage })),
    );
    const record = vi.fn();
    await model(prompt, signal, record);
    expect(record).toHaveBeenCalledExactlyOnceWith(expected);
  },
);

it('only enables a complete fixed configuration', () => {
  expect(createTeamTextModel(undefined, undefined)).toBeUndefined();
  for (const port of ['1024', '65535']) {
    expect(createTeamTextModel(port, 'local')).toBeTypeOf('function');
  }
  for (const port of [undefined, '', '1023', '65536', '1e04', '4000/private']) {
    expect(() => createTeamTextModel(port, 'private')).toThrow(
      new Error('Invalid team text model configuration'),
    );
  }
  for (const model of [
    undefined,
    '',
    ' private',
    'private\nkey',
    'x'.repeat(129),
  ]) {
    expect(() => createTeamTextModel('8080', model)).toThrow(
      new Error('Invalid team text model configuration'),
    );
  }
});

it('sends only fixed model and text fields directly without credentials', async () => {
  vi.stubEnv('HTTP_PROXY', 'http://127.0.0.1:1');
  vi.stubEnv('OPENAI_API_KEY', 'synthetic-only');
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  let received: unknown;
  const model = await localModel(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    received = {
      method: req.method,
      url: req.url,
      peer: req.socket.remoteAddress,
      headers: Object.keys(req.headers).sort(),
      body: JSON.parse(Buffer.concat(chunks).toString()),
    };
    res.end(
      JSON.stringify({
        choices: [{ message: assistant, finish_reason: 'stop' }],
      }),
    );
  });
  const messages = [
    { role: 'assistant' as const, content: 'hi', tool_calls: [{}] },
    { ...prompt[0], model: 'other', tools: [{}], toJSON: () => 'private' },
  ];
  await expect(model(messages, signal)).resolves.toBe('收到');
  expect(received).toEqual({
    method: 'POST',
    url: '/v1/chat/completions',
    peer: '127.0.0.1',
    headers: ['connection', 'content-length', 'content-type', 'host'],
    body: {
      model: 'team/model:1',
      stream: false,
      messages: [{ role: 'assistant', content: 'hi' }, ...prompt],
    },
  });
});

it('rejects non-text, over-budget and cancelled inputs before sending', async () => {
  const handle = vi.fn<RequestListener>((_, res) => res.end());
  const model = await localModel(handle);
  for (const messages of [
    [],
    [{ role: 'system', content: 'private' }],
    [{ role: 'user', content: [] }],
    [{ role: 'user', content: '\u200b' }],
    [{ role: 'user', content: 'x'.repeat(16_001) }],
    Array(3).fill({ role: 'user', content: '汉'.repeat(16_000) }),
    Array(2).fill({ role: 'user', content: '\0'.repeat(16_000) }),
  ]) {
    await expect(model(messages, signal)).rejects.toEqual(failure);
  }
  await expect(model(prompt, AbortSignal.abort('private'))).rejects.toEqual(
    failure,
  );
  expect(handle).not.toHaveBeenCalled();
});

it.each([
  { message: { ...assistant, tool_calls: [] } },
  { message: { ...assistant, function_call: null } },
  { message: assistant, finish_reason: 'tool_calls' },
  { message: assistant, finish_reason: 'function_call' },
  { message: { ...assistant, audio: {} } },
  { message: { ...assistant, content: ['private'] } },
  { message: { ...assistant, content: ' ' } },
  { message: { ...assistant, content: '\u200b' } },
  { message: { ...assistant, role: 'tool' } },
])('rejects unsafe response choice %#', async (choice) => {
  const model = await localModel((_, res) =>
    res.end(JSON.stringify({ choices: [choice] })),
  );
  await expect(model(prompt, signal)).rejects.toEqual(failure);
});

it('treats an absent, null or stop finish reason as a complete reply', async () => {
  for (const choice of [
    { message: assistant },
    { message: assistant, finish_reason: null },
    { message: assistant, finish_reason: 'stop' },
  ]) {
    const model = await localModel((_, res) =>
      res.end(JSON.stringify({ choices: [choice] })),
    );
    await expect(model(prompt, signal)).resolves.toBe('收到');
  }
});

it('rejects invalid UTF-8 bytes and lone surrogates in model responses', async () => {
  const truncated = await localModel((_, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      Buffer.concat([
        Buffer.from('{"choices":[{"message":{"role":"assistant","content":"'),
        Buffer.from([0xe4, 0xbd]),
        Buffer.from('"}}]}'),
      ]),
    );
  });
  await expect(truncated(prompt, signal)).rejects.toEqual(failure);
  const surrogate = await localModel((_, res) => {
    res.end(
      JSON.stringify({
        choices: [{ message: { ...assistant, content: '\ud800' } }],
      }),
    );
  });
  await expect(surrogate(prompt, signal)).rejects.toEqual(failure);
});

it('counts UTF-16 units separately from streamed response bytes', async () => {
  const limit = '😀'.repeat(8000);
  let content = limit;
  const model = await localModel((_, res) => {
    res.write(
      JSON.stringify({ choices: [{ message: { ...assistant, content } }] }),
    );
    res.end(content === 'padding' ? ' '.repeat(128 * 1024) : '');
  });
  await expect(model(prompt, signal)).resolves.toBe(limit);
  content += 'a';
  await expect(model(prompt, signal)).rejects.toEqual(failure);
  content = 'padding';
  await expect(model(prompt, signal)).rejects.toEqual(failure);
});

it.each([200, 302, 500])(
  'redacts HTTP %i errors and never follows redirects',
  async (status) => {
    let calls = 0;
    const model = await localModel((_, res) => {
      calls++;
      res.writeHead(status, { Location: '/private' }).end('private-not-json');
    });
    await expect(model(prompt, signal)).rejects.toEqual(failure);
    expect(calls).toBe(1);
  },
);

it.each(['cancel', 'timeout'])(
  'closes the socket on %s without exposing the reason',
  async (mode) => {
    const controller = new AbortController();
    const deadline = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(deadline.signal);
    onTestFinished(() => {
      timeout.mockRestore();
    });
    let closed: Promise<unknown> | undefined;
    const model = await localModel((_, res) => {
      closed = once(res, 'close');
      res.write('partial');
      (mode === 'cancel' ? controller : deadline).abort(new Error('private'));
    });
    await expect(model(prompt, controller.signal)).rejects.toEqual(failure);
    expect(timeout).toHaveBeenCalledWith(30_000);
    expect(closed).toBeDefined();
    await closed;
  },
);
