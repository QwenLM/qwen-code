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
import { resetServeHost, setServeHost } from '../host.js';
import { createInboxConversation } from './conversation.js';
import {
  complete,
  completeInboxDecision,
  completeSupervisor,
  type CompletionError,
  inboxRoutes,
} from './conversation-model.js';

afterEach(() => {
  resetServeHost();
  vi.unstubAllGlobals();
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

it('uses Anthropic native x-api-key vs proxy Bearer/x-app/claude-cli headers and enforces strict end_turn text replies', async () => {
  const routes = inboxRoutes({
    modelProviders: {
      anthropic: [
        {
          id: 'claude-native',
          name: 'Native',
          envKey: 'ANT_NATIVE_KEY',
          baseUrl: 'https://api.anthropic.com',
        },
        {
          id: 'claude-subdomain',
          name: 'Subdomain',
          envKey: 'ANT_NATIVE_KEY',
          baseUrl: 'https://us.api.anthropic.com',
        },
        {
          id: 'claude-proxy',
          name: 'Proxy',
          envKey: 'ANT_PROXY_KEY',
          baseUrl: 'https://idealab.example/api/anthropic',
        },
        {
          id: 'claude-unsafe',
          name: 'Unsafe',
          envKey: 'ANT_PROXY_KEY',
          baseUrl: 'http://idealab.example/api/anthropic',
        },
        {
          id: 'claude-loopback',
          name: 'Loopback',
          envKey: 'ANT_PROXY_KEY',
          baseUrl: 'http://[::1]:8080/anthropic',
        },
      ],
    },
    env: { ANT_NATIVE_KEY: 'native-secret', ANT_PROXY_KEY: 'proxy-secret' },
  });
  expect(routes.map((r) => [r.id, r.protocol, r.endpoint])).toEqual([
    [
      'claude-native(anthropic)',
      'anthropic',
      'https://api.anthropic.com/v1/messages',
    ],
    [
      'claude-subdomain(anthropic)',
      'anthropic',
      'https://us.api.anthropic.com/v1/messages',
    ],
    [
      'claude-proxy(anthropic)',
      'anthropic',
      'https://idealab.example/api/anthropic/v1/messages',
    ],
    [
      'claude-loopback(anthropic)',
      'anthropic',
      'http://[::1]:8080/anthropic/v1/messages',
    ],
  ]);

  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return Response.json({
      type: 'message',
      role: 'assistant',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'anthropic ok' }],
    });
  });
  vi.stubGlobal('fetch', fetchMock);

  setServeHost({ getVersion: async () => '1.2.3-host' });

  const nativeRoute = routes.find((r) => r.model === 'claude-native')!;
  const proxyRoute = routes.find((r) => r.model === 'claude-proxy')!;
  await expect(
    completeSupervisor(
      nativeRoute,
      [
        { role: 'system', content: 'be strict' },
        { role: 'user', content: 'hello' },
      ],
      new AbortController().signal,
    ),
  ).resolves.toBe('anthropic ok');
  await expect(
    completeSupervisor(
      proxyRoute,
      [
        { role: 'system', content: 'be strict' },
        { role: 'user', content: 'hello' },
      ],
      new AbortController().signal,
    ),
  ).resolves.toBe('anthropic ok');

  const nativeHeaders = calls[0].init.headers as Record<string, string>;
  expect(calls[0].init.redirect).toBe('error');
  expect(nativeHeaders['x-api-key']).toBe('native-secret');
  expect(nativeHeaders['anthropic-version']).toBe('2023-06-01');
  expect(nativeHeaders['Authorization']).toBeUndefined();
  expect(nativeHeaders['x-app']).toBeUndefined();
  expect(nativeHeaders['User-Agent']).toMatch(/^QwenCode\/1\.2\.3-host /);
  expect(nativeHeaders['User-Agent']).not.toContain('claude-cli');

  const proxyHeaders = calls[1].init.headers as Record<string, string>;
  expect(proxyHeaders['Authorization']).toBe('Bearer proxy-secret');
  expect(proxyHeaders['anthropic-version']).toBe('2023-06-01');
  expect(proxyHeaders['x-app']).toBe('cli');
  expect(proxyHeaders['x-api-key']).toBeUndefined();
  expect(proxyHeaders['User-Agent']).toBe(
    'claude-cli/1.2.3-host (external, cli)',
  );

  const subdomainRoute = routes.find((r) => r.model === 'claude-subdomain')!;
  await expect(
    completeSupervisor(
      subdomainRoute,
      [{ role: 'user', content: 'hello' }],
      new AbortController().signal,
    ),
  ).resolves.toBe('anthropic ok');
  const subdomainHeaders = calls[2].init.headers as Record<string, string>;
  expect(subdomainHeaders['x-api-key']).toBe('native-secret');
  expect(subdomainHeaders['Authorization']).toBeUndefined();
  expect(subdomainHeaders['x-app']).toBeUndefined();
  expect(subdomainHeaders['User-Agent']).toMatch(/^QwenCode\//);

  const sentBody = JSON.parse(String(calls[1].init.body));
  expect(sentBody).toEqual({
    model: 'claude-proxy',
    system: 'be strict',
    messages: [{ role: 'user', content: 'hello' }],
    max_tokens: 8192,
  });
  expect(Object.keys(sentBody)).not.toContain('tools');

  // Allow thinking and redacted_thinking blocks while concatenating only text blocks
  fetchMock.mockResolvedValueOnce(
    Response.json({
      type: 'message',
      role: 'assistant',
      stop_reason: 'end_turn',
      content: [
        {
          type: 'thinking',
          thinking: 'private chain of thought',
          signature: 'sig-1',
        },
        { type: 'text', text: 'part-1 ' },
        { type: 'text', text: 'part-2' },
      ],
    }),
  );
  await expect(
    completeSupervisor(
      proxyRoute,
      [{ role: 'user', content: 'hi' }],
      new AbortController().signal,
    ),
  ).resolves.toBe('part-1 part-2');

  fetchMock.mockResolvedValueOnce(
    Response.json({
      type: 'message',
      role: 'assistant',
      stop_reason: 'end_turn',
      content: [
        { type: 'redacted_thinking', data: 'opaque-redacted-payload' },
        { type: 'text', text: 'after redacted' },
      ],
    }),
  );
  await expect(
    completeSupervisor(
      proxyRoute,
      [{ role: 'user', content: 'hi' }],
      new AbortController().signal,
    ),
  ).resolves.toBe('after redacted');

  for (const bad of [
    // thinking-only response without text block rejected
    Response.json({
      role: 'assistant',
      stop_reason: 'end_turn',
      content: [{ type: 'thinking', thinking: 'only thoughts' }],
    }),
    // redacted_thinking-only response without text block rejected
    Response.json({
      role: 'assistant',
      stop_reason: 'end_turn',
      content: [{ type: 'redacted_thinking', data: 'opaque' }],
    }),
    // tool_use block rejected even when paired with thinking and text
    Response.json({
      role: 'assistant',
      stop_reason: 'end_turn',
      content: [
        { type: 'thinking', thinking: 'plan' },
        { type: 'tool_use', id: 'tu_1', name: 'bash', input: {} },
        { type: 'text', text: 'ok' },
      ],
    }),
    // server_tool_use / mcp_tool_use / unknown blocks rejected even with thinking and text
    Response.json({
      role: 'assistant',
      stop_reason: 'end_turn',
      content: [
        { type: 'thinking', thinking: 'plan' },
        { type: 'server_tool_use', id: 'stu_1', name: 'web_search', input: {} },
        { type: 'text', text: 'ok' },
      ],
    }),
    Response.json({
      role: 'assistant',
      stop_reason: 'end_turn',
      content: [
        { type: 'thinking', thinking: 'plan' },
        { type: 'mcp_tool_use', id: 'mtu_1', name: 'mcp', input: {} },
        { type: 'text', text: 'ok' },
      ],
    }),
    Response.json({
      role: 'assistant',
      stop_reason: 'end_turn',
      content: [
        { type: 'thinking', thinking: 'plan' },
        { type: 'image', source: {} },
        { type: 'text', text: 'ok' },
      ],
    }),
    // tool_use block rejected even with end_turn
    Response.json({
      role: 'assistant',
      stop_reason: 'end_turn',
      content: [
        { type: 'text', text: 'ok' },
        { type: 'tool_use', id: 'tu_1', name: 'bash', input: {} },
      ],
    }),
    // tool_use stop_reason rejected
    Response.json({
      role: 'assistant',
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 'tu_1', name: 'bash', input: {} }],
    }),
    // non-end_turn stop_reason rejected (including with thinking + text)
    Response.json({
      role: 'assistant',
      stop_reason: 'max_tokens',
      content: [
        { type: 'thinking', thinking: 'long reasoning' },
        { type: 'text', text: 'truncated' },
      ],
    }),
    // blank text paired with thinking rejected
    Response.json({
      role: 'assistant',
      stop_reason: 'end_turn',
      content: [
        { type: 'thinking', thinking: 'thoughts' },
        { type: 'text', text: '   ' },
      ],
    }),
    // concatenated text > 32 KiB rejected
    Response.json({
      role: 'assistant',
      stop_reason: 'end_turn',
      content: [
        { type: 'thinking', thinking: 'thoughts' },
        { type: 'text', text: 'a'.repeat(32 * 1024 + 1) },
      ],
    }),
    // empty content rejected
    Response.json({
      role: 'assistant',
      stop_reason: 'end_turn',
      content: [],
    }),
    // oversized >256 KiB response rejected
    new Response(
      ' '.repeat(262145) +
        JSON.stringify({
          role: 'assistant',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'ok' }],
        }),
    ),
  ]) {
    fetchMock.mockResolvedValueOnce(bad);
    await expect(
      completeSupervisor(
        proxyRoute,
        [{ role: 'user', content: 'hi' }],
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      code: 'invalid',
    } satisfies Partial<CompletionError>);
  }
});

it.each([
  ['https://api.anthropic.com', { 'x-api-key': 'secret' }, 'Authorization'],
  ['https://api.anthropic.com.', { 'x-api-key': 'secret' }, 'Authorization'],
  ['https://anthropic.com', { 'x-api-key': 'secret' }, 'Authorization'],
  [
    'https://proxy.example/anthropic',
    { Authorization: 'Bearer secret', 'x-app': 'cli' },
    'x-api-key',
  ],
])(
  'authenticates every completion the same way at %s',
  async (baseUrl, expected, absent) => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({
        role: 'assistant',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'ok' }],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const [route] = inboxRoutes({
      modelProviders: {
        anthropic: [{ id: 'm', name: 'M', envKey: 'KEY', baseUrl }],
      },
      env: { KEY: 'secret' },
    });
    const messages = [{ role: 'user', content: 'hello' }];
    const { signal } = new AbortController();
    await complete(route, messages, signal);
    await completeInboxDecision(route, 'hello', signal);
    await completeSupervisor(route, messages, signal);
    const headers = fetchMock.mock.calls.map(([, init]) => init.headers);
    expect(headers).toHaveLength(3);
    for (const sent of headers) {
      expect(sent).toMatchObject(expected);
      expect(sent).not.toHaveProperty(absent);
      expect(sent).toEqual(headers[2]);
    }
  },
);

it('supports Anthropic routes over loopback in inbox conversation without breaking OpenAI routes', async () => {
  await using t = await setup();
  const seenHeaders: Array<Record<string, string | string[] | undefined>> = [];
  const server = createServer(async (req, res) => {
    seenHeaders.push(req.headers);
    let raw = '';
    req.setEncoding('utf8');
    for await (const piece of req) raw += piece;
    const body = JSON.parse(raw);
    expect(req.url).toBe('/api/anthropic/v1/messages');
    expect(body.tools).toBeUndefined();
    res.end(
      JSON.stringify({
        type: 'message',
        role: 'assistant',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'anthropic reply' }],
      }),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const port = (server.address() as { port: number }).port;
    (t.config.modelProviders as Record<string, unknown>)['anthropic'] = [
      {
        id: 'claude-local',
        name: 'Claude Local',
        envKey: 'S2_TOKEN',
        baseUrl: `http://127.0.0.1:${port}/api/anthropic`,
      },
    ];
    expect(t.engine.listModels()).toEqual(
      expect.arrayContaining([
        { id: 'demo(openai)', label: 'Label' },
        { id: 'claude-local(anthropic)', label: 'Claude Local' },
      ]),
    );
    await expect(
      t.engine.run({
        ...t.input,
        modelServiceId: 'claude-local(anthropic)',
      }),
    ).resolves.toBe('anthropic reply');
    expect(seenHeaders[0]['authorization']).toBe('Bearer fixture-value');
    expect(seenHeaders[0]['anthropic-version']).toBe('2023-06-01');
    expect(seenHeaders[0]['x-app']).toBe('cli');
    expect(seenHeaders[0]['x-api-key']).toBeUndefined();
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('rejects explicit non-STOP Gemini finishReason values for supervisor completion only', async () => {
  const [route] = inboxRoutes({
    modelProviders: {
      gemini: [
        {
          id: 'gemini-test',
          name: 'Gemini Test',
          envKey: 'GEMINI_KEY',
          baseUrl: 'https://gemini.example/v1beta',
        },
      ],
    },
    env: { GEMINI_KEY: 'gemini-secret' },
  });
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  const reply = (finishReason?: string) =>
    Response.json({
      candidates: [
        {
          content: { role: 'model', parts: [{ text: 'ok' }] },
          ...(finishReason ? { finishReason } : {}),
        },
      ],
    });
  for (const finishReason of ['STOP', undefined]) {
    fetchMock.mockResolvedValueOnce(reply(finishReason));
    await expect(
      completeSupervisor(
        route,
        [{ role: 'user', content: 'hi' }],
        new AbortController().signal,
      ),
    ).resolves.toBe('ok');
  }
  for (const finishReason of ['MAX_TOKENS', 'SAFETY']) {
    fetchMock.mockResolvedValueOnce(reply(finishReason));
    await expect(
      completeSupervisor(
        route,
        [{ role: 'user', content: 'hi' }],
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'invalid' });
    fetchMock.mockResolvedValueOnce(reply(finishReason));
    await expect(
      complete(
        route,
        [{ role: 'user', content: 'hi' }],
        new AbortController().signal,
      ),
    ).resolves.toBe('ok');
  }
});
