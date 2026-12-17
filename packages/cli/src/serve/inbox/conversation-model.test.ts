/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import {
  createServer,
  type IncomingHttpHeaders,
  type ServerResponse,
} from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  complete,
  inboxRoutes,
  resolveDefaultInboxModelId,
  type InboxModelProtocol,
  type InboxModelRoute,
} from './conversation-model.js';

interface RecordedRequest {
  method?: string;
  url?: string;
  headers: IncomingHttpHeaders;
  body: unknown;
}

const servers: Array<ReturnType<typeof createServer>> = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

async function startServer(
  respond: (res: ServerResponse, req: RecordedRequest) => void,
) {
  const requests: RecordedRequest[] = [];
  let handler = respond;
  const server = createServer(async (req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    for await (const chunk of req) raw += chunk;
    const recorded: RecordedRequest = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: raw ? JSON.parse(raw) : undefined,
    };
    requests.push(recorded);
    handler(res, recorded);
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind loopback server');
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    setHandler(next: (res: ServerResponse, req: RecordedRequest) => void) {
      handler = next;
    },
  };
}

function makeRoute(
  protocol: InboxModelProtocol,
  model: string,
  overrides: Partial<InboxModelRoute> = {},
): InboxModelRoute {
  return {
    id: `${model}(${protocol})`,
    label: model,
    model,
    protocol,
    endpoint: `https://${protocol}.example/endpoint`,
    apiKey: `key-${protocol}`,
    ...overrides,
  };
}

function providerModel(
  id: string,
  envKey: string | undefined,
  baseUrl?: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    name: id,
    ...(envKey !== undefined ? { envKey } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...extra,
  };
}

describe('inboxRoutes', () => {
  it('discovers OpenAI, Anthropic, and Gemini routes with unique ACP IDs and normalized endpoints', () => {
    const routes = inboxRoutes({
      modelProviders: {
        openai: [
          providerModel('gpt-mini', 'OAI_KEY', 'https://oai.example/v1'),
          providerModel('shared', 'OAI_KEY', 'https://oai.example/v1/'),
          providerModel('root-openai', 'OAI_KEY', 'https://oai.example'),
        ],
        anthropic: [
          providerModel('claude-haiku', 'ANT_KEY', 'https://ant.example'),
          providerModel('shared', 'ANT_KEY', 'https://ant.example/v1'),
        ],
        customAnthropic: [
          providerModel(
            'claude-proxy-slash',
            'ANT_KEY',
            'https://proxy.example/anthropic/v1/',
          ),
          providerModel(
            'claude-proxy-base',
            'ANT_KEY',
            'https://proxy.example/myv1',
          ),
        ],
        gemini: [
          providerModel('gemini-flash', 'GEM_KEY', 'https://gem.example'),
          providerModel('shared', 'GEM_KEY', 'https://gem.example/v1beta'),
        ],
        customGemini: [
          providerModel(
            'models/gemini-custom',
            'GEM_KEY',
            'https://proxy.example/gemini/v1beta/',
          ),
          providerModel(
            'gemini-proxy-base',
            'GEM_KEY',
            'https://proxy.example/google',
          ),
        ],
      },
      providerProtocol: {
        customAnthropic: 'anthropic',
        customGemini: 'gemini',
      },
      env: {
        OAI_KEY: 'oai-secret',
        ANT_KEY: 'ant-secret',
        GEM_KEY: 'gem-secret',
      },
    });

    expect(routes).toEqual([
      makeRoute('openai', 'gpt-mini', {
        endpoint: 'https://oai.example/v1/chat/completions',
        apiKey: 'oai-secret',
      }),
      makeRoute('openai', 'shared', {
        endpoint: 'https://oai.example/v1/chat/completions',
        apiKey: 'oai-secret',
      }),
      makeRoute('openai', 'root-openai', {
        endpoint: 'https://oai.example/chat/completions',
        apiKey: 'oai-secret',
      }),
      makeRoute('anthropic', 'claude-haiku', {
        endpoint: 'https://ant.example/v1/messages',
        apiKey: 'ant-secret',
      }),
      makeRoute('anthropic', 'shared', {
        endpoint: 'https://ant.example/v1/messages',
        apiKey: 'ant-secret',
      }),
      makeRoute('anthropic', 'claude-proxy-slash', {
        endpoint: 'https://proxy.example/anthropic/v1/messages',
        apiKey: 'ant-secret',
      }),
      makeRoute('anthropic', 'claude-proxy-base', {
        endpoint: 'https://proxy.example/myv1/v1/messages',
        apiKey: 'ant-secret',
      }),
      makeRoute('gemini', 'gemini-flash', {
        endpoint:
          'https://gem.example/v1beta/models/gemini-flash:generateContent',
        apiKey: 'gem-secret',
      }),
      makeRoute('gemini', 'shared', {
        endpoint: 'https://gem.example/v1beta/models/shared:generateContent',
        apiKey: 'gem-secret',
      }),
      makeRoute('gemini', 'models/gemini-custom', {
        endpoint:
          'https://proxy.example/gemini/v1beta/models/models%2Fgemini-custom:generateContent',
        apiKey: 'gem-secret',
      }),
      makeRoute('gemini', 'gemini-proxy-base', {
        endpoint:
          'https://proxy.example/google/v1beta/models/gemini-proxy-base:generateContent',
        apiKey: 'gem-secret',
      }),
    ]);
  });

  it('preserves all safety gates across protocols and excludes unsupported auth types', () => {
    const inheritedEnv = Object.assign(
      Object.create({ INHERITED_KEY: 'must-ignore' }),
      {
        GOOD_KEY: 'valid-secret',
        BLANK_KEY: '   ',
        OPENAI_API_KEY: 'fallback-openai',
        ANTHROPIC_API_KEY: 'fallback-anthropic',
        GEMINI_API_KEY: 'fallback-gemini',
      },
    ) as NodeJS.ProcessEnv;

    const routes = inboxRoutes({
      modelProviders: {
        openai: [
          providerModel(
            'ok-loopback-v4',
            'GOOD_KEY',
            'http://127.0.0.1:4100/v1',
          ),
          providerModel('ok-loopback-v6', 'GOOD_KEY', 'http://[::1]:4100/v1'),
          providerModel('vision-only', 'GOOD_KEY', 'https://api.example/v1', {
            visionOnly: true,
          }),
          providerModel('no-base-url', 'GOOD_KEY'),
          providerModel('no-env-key', undefined, 'https://api.example/v1'),
          providerModel('missing-env', 'NOT_PRESENT', 'https://api.example/v1'),
          providerModel(
            'inherited-env',
            'INHERITED_KEY',
            'https://api.example/v1',
          ),
          providerModel('blank-key', 'BLANK_KEY', 'https://api.example/v1'),
          providerModel('bad-url', 'GOOD_KEY', 'not a url'),
          providerModel(
            'responses-wire',
            'GOOD_KEY',
            'https://api.example/v1',
            {
              wireApi: 'responses',
            },
          ),
        ],
        anthropic: [
          providerModel(
            'plain-http-external',
            'GOOD_KEY',
            'http://ant.example/v1',
          ),
          providerModel(
            'localhost-http',
            'GOOD_KEY',
            'http://localhost:4100/v1',
          ),
          providerModel(
            'with-username',
            'GOOD_KEY',
            'https://user@ant.example/v1',
          ),
          providerModel(
            'with-password',
            'GOOD_KEY',
            'https://:pass@ant.example/v1',
          ),
          providerModel(
            'with-search',
            'GOOD_KEY',
            'https://ant.example/v1?x=1',
          ),
          providerModel('with-hash', 'GOOD_KEY', 'https://ant.example/v1#frag'),
        ],
        gemini: [
          providerModel(
            'ok-gemini-https',
            'GOOD_KEY',
            'https://gem.example/v1beta',
          ),
          providerModel('gemini-http', 'GOOD_KEY', 'http://gem.example/v1beta'),
        ],
        'vertex-ai': [
          providerModel(
            'vertex-model',
            'GOOD_KEY',
            'https://vertex.example/v1',
          ),
        ],
      },
      env: inheritedEnv,
    });

    expect(routes.map((route) => [route.id, route.protocol])).toEqual([
      ['ok-loopback-v4(openai)', 'openai'],
      ['ok-loopback-v6(openai)', 'openai'],
      ['ok-gemini-https(gemini)', 'gemini'],
    ]);
  });

  it('returns empty routes when no supported providers are configured (excluding built-in qwen-oauth)', () => {
    expect(inboxRoutes({ env: {} })).toEqual([]);
  });

  it('assigns distinct opaque IDs when duplicate models share an authType', () => {
    const routes = inboxRoutes({
      modelProviders: {
        anthropic: [
          providerModel('claude-haiku', 'KEY_A', 'https://a.example/v1', {
            name: 'Haiku A',
          }),
          providerModel('claude-haiku', 'KEY_B', 'https://b.example/v1', {
            name: 'Haiku B',
          }),
        ],
      },
      env: { KEY_A: 'a', KEY_B: 'b' },
    });

    expect(routes).toHaveLength(2);
    expect(routes[0].id).not.toBe(routes[1].id);
    expect(routes[0].id.startsWith('qwen-route:v1:')).toBe(true);
    expect(routes[1].id.startsWith('qwen-route:v1:')).toBe(true);
  });
});

describe('resolveDefaultInboxModelId', () => {
  const routes: InboxModelRoute[] = [
    makeRoute('openai', 'deepseek-v4.1-flash-1214'),
    makeRoute('openai', 'dup-model', { id: 'qwen-route:v1:dup-a' }),
    makeRoute('openai', 'dup-model', { id: 'qwen-route:v1:dup-b' }),
    makeRoute('openai', 'shared'),
    makeRoute('anthropic', 'shared'),
    makeRoute('anthropic', 'claude-haiku'),
    makeRoute('gemini', 'gemini-flash'),
    makeRoute('openai', 'qwen3:32b'),
  ];

  it('returns undefined when fastModel is missing, blank, or unmatched', () => {
    for (const candidate of [
      undefined,
      '',
      '   \t ',
      'nonexistent',
      'qwen-oauth:coder-model',
    ]) {
      expect(resolveDefaultInboxModelId(routes, candidate)).toBeUndefined();
    }
    expect(resolveDefaultInboxModelId([], 'claude-haiku')).toBeUndefined();
  });

  it('matches exact route.id first, including opaque route IDs and trimmed input', () => {
    expect(
      resolveDefaultInboxModelId(routes, '  claude-haiku(anthropic)  '),
    ).toBe('claude-haiku(anthropic)');
    expect(resolveDefaultInboxModelId(routes, 'qwen-route:v1:dup-b')).toBe(
      'qwen-route:v1:dup-b',
    );
    expect(resolveDefaultInboxModelId(routes, 'shared(anthropic)')).toBe(
      'shared(anthropic)',
    );
    const precedenceRoutes: InboxModelRoute[] = [
      makeRoute('anthropic', 'other', { id: 'openai:exact-first' }),
      makeRoute('openai', 'exact-first'),
    ];
    expect(
      resolveDefaultInboxModelId(precedenceRoutes, 'openai:exact-first'),
    ).toBe('openai:exact-first');
  });

  it('matches unique <protocol>:<model> selectors including colon-bearing model IDs', () => {
    expect(
      resolveDefaultInboxModelId(routes, 'openai:deepseek-v4.1-flash-1214'),
    ).toBe('deepseek-v4.1-flash-1214(openai)');
    expect(resolveDefaultInboxModelId(routes, 'anthropic:claude-haiku')).toBe(
      'claude-haiku(anthropic)',
    );
    expect(resolveDefaultInboxModelId(routes, 'gemini:gemini-flash')).toBe(
      'gemini-flash(gemini)',
    );
    expect(resolveDefaultInboxModelId(routes, 'anthropic:shared')).toBe(
      'shared(anthropic)',
    );
    expect(resolveDefaultInboxModelId(routes, 'openai:qwen3:32b')).toBe(
      'qwen3:32b(openai)',
    );
  });

  it('returns undefined for ambiguous, mismatched, or empty prefixed selectors', () => {
    expect(
      resolveDefaultInboxModelId(routes, 'openai:dup-model'),
    ).toBeUndefined();
    expect(
      resolveDefaultInboxModelId(routes, 'gemini:claude-haiku'),
    ).toBeUndefined();
    expect(resolveDefaultInboxModelId(routes, 'openai:')).toBeUndefined();
  });

  it('falls back to unique route.model match and rejects ambiguous bare model names', () => {
    expect(resolveDefaultInboxModelId(routes, 'claude-haiku')).toBe(
      'claude-haiku(anthropic)',
    );
    expect(resolveDefaultInboxModelId(routes, 'gemini-flash')).toBe(
      'gemini-flash(gemini)',
    );
    expect(resolveDefaultInboxModelId(routes, 'qwen3:32b')).toBe(
      'qwen3:32b(openai)',
    );
    expect(resolveDefaultInboxModelId(routes, 'shared')).toBeUndefined();
    expect(resolveDefaultInboxModelId(routes, 'dup-model')).toBeUndefined();
  });
});

describe('complete', () => {
  it('supports OpenAI protocol and defaults legacy routes without protocol to openai', async () => {
    const server = await startServer((res) => {
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: 'openai-ok',
                tool_calls: null,
                function_call: null,
              },
            },
          ],
        }),
      );
    });
    const legacyRoute = {
      id: 'demo(openai)',
      label: 'Demo',
      model: 'demo',
      endpoint: `${server.baseUrl}/v1/chat/completions`,
      apiKey: 'oai-token',
    };

    const reply = await complete(
      legacyRoute,
      [{ role: 'user', content: 'hello' }],
      new AbortController().signal,
    );

    expect(reply).toBe('openai-ok');
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0].url).toBe('/v1/chat/completions');
    expect(server.requests[0].headers['authorization']).toBe(
      'Bearer oai-token',
    );
    expect(server.requests[0].headers['content-type']).toBe('application/json');
    expect(server.requests[0].body).toEqual({
      model: 'demo',
      messages: [{ role: 'user', content: 'hello' }],
      max_tokens: 4096,
    });

    const openaiPayload = (
      message: Record<string, unknown>,
      finish_reason?: string,
    ) => ({
      choices: [{ ...(finish_reason ? { finish_reason } : {}), message }],
    });

    for (const badPayload of [
      { choices: [] },
      {
        choices: [
          { message: { role: 'assistant', content: 'a' } },
          { message: { role: 'assistant', content: 'b' } },
        ],
      },
      openaiPayload({ role: 'assistant', content: 'ok' }, 'tool_calls'),
      openaiPayload({ role: 'assistant', content: 'ok', tool_calls: [{}] }),
      openaiPayload({ role: 'assistant', content: 'ok', function_call: {} }),
      openaiPayload({ role: 'user', content: 'ok' }),
      openaiPayload({ role: 'assistant', content: '   ' }),
      openaiPayload({ role: 'assistant', content: '字'.repeat(12000) }),
    ]) {
      server.setHandler((res) => res.end(JSON.stringify(badPayload)));
      await expect(
        complete(
          legacyRoute,
          [{ role: 'user', content: 'hello' }],
          new AbortController().signal,
        ),
      ).rejects.toThrow(/^Invalid inbox response$/);
    }
  });

  it('sends Anthropic wire format and validates text-only responses strictly', async () => {
    const server = await startServer((res) => {
      res.end(
        JSON.stringify({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          stop_reason: 'end_turn',
          content: [
            { type: 'text', text: 'hello ' },
            { type: 'text', text: 'anthropic' },
          ],
        }),
      );
    });
    const [route] = inboxRoutes({
      modelProviders: {
        anthropic: [providerModel('claude-haiku', 'ANT_TOKEN', server.baseUrl)],
      },
      env: { ANT_TOKEN: 'ant-token' },
    });
    expect(route).toBeDefined();

    const reply = await complete(
      route,
      [
        { role: 'user', content: 'q1' },
        { role: 'assistant', content: 'a1' },
        { role: 'user', content: 'q2', extra: 'must-strip' } as {
          role: string;
          content: string;
        },
      ],
      new AbortController().signal,
    );

    expect(reply).toBe('hello anthropic');
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0].url).toBe('/v1/messages');
    expect(server.requests[0].headers['x-api-key']).toBe('ant-token');
    expect(server.requests[0].headers['anthropic-version']).toBe('2023-06-01');
    expect(server.requests[0].headers['authorization']).toBeUndefined();
    expect(server.requests[0].body).toEqual({
      model: 'claude-haiku',
      max_tokens: 4096,
      messages: [
        { role: 'user', content: 'q1' },
        { role: 'assistant', content: 'a1' },
        { role: 'user', content: 'q2' },
      ],
    });

    server.setHandler((res) =>
      res.end(
        JSON.stringify({
          role: 'assistant',
          stop_reason: null,
          content: [{ type: 'text', text: 'proxy-ok' }],
        }),
      ),
    );
    await expect(
      complete(
        route,
        [{ role: 'user', content: 'hi' }],
        new AbortController().signal,
      ),
    ).resolves.toBe('proxy-ok');

    const sentBefore = server.requests.length;
    for (const invalidMessages of [
      [],
      [{ role: 'system', content: 'override' }],
      [{ role: 'tool', content: 'result' }],
      [{ role: '', content: 'empty-role' }],
    ]) {
      await expect(
        complete(route, invalidMessages, new AbortController().signal),
      ).rejects.toThrow(/^Invalid inbox messages$/);
    }
    expect(server.requests).toHaveLength(sentBefore);

    const antPayload = (
      content: unknown[],
      overrides: Record<string, unknown> = {},
    ) => ({
      type: 'message',
      role: 'assistant',
      stop_reason: 'end_turn',
      content,
      ...overrides,
    });

    for (const badPayload of [
      antPayload([{ type: 'text', text: 'ok' }], { type: 'error' }),
      antPayload([{ type: 'text', text: 'ok' }], { role: 'user' }),
      antPayload([{ type: 'text', text: 'ok' }], { stop_reason: 'tool_use' }),
      antPayload([]),
      antPayload([
        { type: 'text', text: 'ok' },
        { type: 'tool_use', id: 'tu_1', name: 'bash', input: {} },
      ]),
      antPayload([
        { type: 'thinking', thinking: 'secret' },
        { type: 'text', text: 'ok' },
      ]),
      antPayload([{ type: 'text', text: '   ' }]),
      antPayload([{ type: 'text', text: 'a'.repeat(32 * 1024 + 1) }]),
    ]) {
      server.setHandler((res) => res.end(JSON.stringify(badPayload)));
      await expect(
        complete(
          route,
          [{ role: 'user', content: 'hi' }],
          new AbortController().signal,
        ),
      ).rejects.toThrow(/^Invalid inbox response$/);
    }
  });

  it('sends Gemini wire format and rejects functionCall, functionResponse, and non-text parts', async () => {
    const server = await startServer((res) => {
      res.end(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ text: 'hello ' }, { text: 'gemini' }],
              },
              finishReason: 'STOP',
            },
          ],
        }),
      );
    });
    const [route] = inboxRoutes({
      modelProviders: {
        gemini: [
          providerModel(
            'gemini-flash',
            'GEM_TOKEN',
            `${server.baseUrl}/v1beta/`,
          ),
        ],
      },
      env: { GEM_TOKEN: 'gem-token' },
    });
    expect(route).toBeDefined();

    const reply = await complete(
      route,
      [
        { role: 'user', content: 'q1' },
        { role: 'assistant', content: 'a1' },
        { role: 'user', content: 'q2' },
      ],
      new AbortController().signal,
    );

    expect(reply).toBe('hello gemini');
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0].url).toBe(
      '/v1beta/models/gemini-flash:generateContent',
    );
    expect(server.requests[0].headers['x-goog-api-key']).toBe('gem-token');
    expect(server.requests[0].headers['authorization']).toBeUndefined();
    expect(server.requests[0].body).toEqual({
      contents: [
        { role: 'user', parts: [{ text: 'q1' }] },
        { role: 'model', parts: [{ text: 'a1' }] },
        { role: 'user', parts: [{ text: 'q2' }] },
      ],
      generationConfig: { maxOutputTokens: 4096 },
    });

    server.setHandler((res) =>
      res.end(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'no-role-ok' }] } }],
        }),
      ),
    );
    await expect(
      complete(
        route,
        [{ role: 'user', content: 'hi' }],
        new AbortController().signal,
      ),
    ).resolves.toBe('no-role-ok');

    const sentBefore = server.requests.length;
    for (const invalidMessages of [[], [{ role: 'system', content: 'sys' }]]) {
      await expect(
        complete(route, invalidMessages, new AbortController().signal),
      ).rejects.toThrow(/^Invalid inbox messages$/);
    }
    expect(server.requests).toHaveLength(sentBefore);

    const gemParts = (parts: unknown[], role?: string) => ({
      candidates: [{ content: { ...(role ? { role } : {}), parts } }],
    });

    for (const badPayload of [
      { candidates: [] },
      {
        candidates: [
          { content: { parts: [{ text: 'a' }] } },
          { content: { parts: [{ text: 'b' }] } },
        ],
      },
      gemParts([{ text: 'a' }], 'user'),
      gemParts([]),
      gemParts([{ functionCall: { name: 'bash', args: {} } }]),
      gemParts([{ text: 'ok', functionCall: { name: 'bash', args: {} } }]),
      gemParts([{ text: 'ok', functionCall: null }]),
      gemParts([
        { text: 'ok', functionResponse: { name: 'bash', response: {} } },
      ]),
      gemParts([
        { text: 'ok' },
        { inlineData: { mimeType: 'image/png', data: 'abc' } },
      ]),
      gemParts([{ text: '  ' }]),
      gemParts([{ text: '字'.repeat(12000) }]),
    ]) {
      server.setHandler((res) => res.end(JSON.stringify(badPayload)));
      await expect(
        complete(
          route,
          [{ role: 'user', content: 'hi' }],
          new AbortController().signal,
        ),
      ).rejects.toThrow(/^Invalid inbox response$/);
    }
  });

  it('enforces redirect blocking, 256 KiB cap, abort propagation, and secret-free errors', async () => {
    const server = await startServer((res) => {
      res.writeHead(307, { Location: 'https://secret.invalid/leak' }).end();
    });
    const route = makeRoute('anthropic', 'claude-haiku', {
      endpoint: `${server.baseUrl}/v1/messages`,
      apiKey: 'super-secret-api-key',
    });

    await expect(
      complete(
        route,
        [{ role: 'user', content: 'hi' }],
        new AbortController().signal,
      ),
    ).rejects.toThrow(/^Inbox model failed$/);

    server.setHandler((res) => {
      res.writeHead(401).end('bad key super-secret-api-key');
    });
    await expect(
      complete(
        route,
        [{ role: 'user', content: 'hi' }],
        new AbortController().signal,
      ),
    ).rejects.toThrow(/^Inbox model failed$/);

    server.setHandler((res) => res.end('plain text super-secret-api-key'));
    await expect(
      complete(
        route,
        [{ role: 'user', content: 'hi' }],
        new AbortController().signal,
      ),
    ).rejects.toThrow(/^Invalid inbox response$/);

    server.setHandler((res) =>
      res.end(
        ' '.repeat(256 * 1024 + 1) +
          JSON.stringify({
            role: 'assistant',
            content: [{ type: 'text', text: 'ok' }],
          }),
      ),
    );
    await expect(
      complete(
        route,
        [{ role: 'user', content: 'hi' }],
        new AbortController().signal,
      ),
    ).rejects.toThrow(/^Oversized inbox response$/);

    const sentBefore = server.requests.length;
    await expect(
      complete(route, [{ role: 'user', content: 'hi' }], AbortSignal.abort()),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(server.requests).toHaveLength(sentBefore);

    const controller = new AbortController();
    let releaseRes!: (res: ServerResponse) => void;
    const arrived = new Promise<ServerResponse>((resolve) => {
      releaseRes = resolve;
    });
    server.setHandler((res) => releaseRes(res));
    const inflight = complete(
      route,
      [{ role: 'user', content: 'hi' }],
      controller.signal,
    );
    const heldRes = await arrived;
    controller.abort();
    await expect(inflight).rejects.toMatchObject({ name: 'AbortError' });
    heldRes.end();
  });
});
