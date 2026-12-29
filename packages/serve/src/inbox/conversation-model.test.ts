/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import * as http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as cm from './conversation-model.js';
import { deferred, sig } from './inbox-fixtures.test-helper.js';
const {
  complete,
  INBOX_PROMPT_MAX_BYTES,
  inboxRoutes,
  promptText,
  resolveDefaultInboxModelId,
} = cm;
type Req = {
  method?: string;
  url?: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
};
type AnyRoute = Omit<cm.InboxModelRoute, 'protocol' | 'registryRouteKey'> & {
  protocol?: cm.InboxModelProtocol;
};
const servers: Array<ReturnType<typeof http.createServer>> = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((r) => {
          s.closeAllConnections();
          s.close(() => r());
        }),
    ),
  );
});
async function startServer(
  respond: (res: http.ServerResponse, req: Req) => void,
) {
  const requests: Req[] = [];
  let handler = respond;
  const server = http.createServer(async (req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    for await (const chunk of req) raw += chunk;
    const rec: Req = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: raw ? JSON.parse(raw) : undefined,
    };
    requests.push(rec);
    handler(res, rec);
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Bind failed');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    setHandler: (next: (res: http.ServerResponse, req: Req) => void) => {
      handler = next;
    },
  };
}
const msg = (role: string, content: string, x?: Record<string, unknown>) => ({
  role,
  content,
  ...x,
});
const hi = [msg('user', 'hi')];
const mkRoute = (
  protocol: cm.InboxModelProtocol,
  model: string,
  o: Partial<cm.InboxModelRoute> = {},
): cm.InboxModelRoute => ({
  id: `${model}(${protocol})`,
  label: model,
  model,
  protocol,
  registryRouteKey: `${protocol}/${model}`,
  endpoint: `https://${protocol}.example/endpoint`,
  apiKey: `key-${protocol}`,
  ...o,
});
const pm = (
  id: string,
  envKey: string | undefined,
  baseUrl?: string,
  extra?: Record<string, unknown>,
) => ({
  id,
  name: id,
  ...(envKey !== undefined ? { envKey } : {}),
  ...(baseUrl !== undefined ? { baseUrl } : {}),
  ...extra,
});
const BAD_MSGS = [
  [],
  [msg('system', 'override')],
  [msg('tool', 'result')],
  [msg('', 'empty-role')],
];
async function checkStrict(
  route: AnyRoute,
  srv: Awaited<ReturnType<typeof startServer>>,
  badPayloads: unknown[],
) {
  const before = srv.requests.length;
  for (const m of BAD_MSGS)
    await expect(complete(route, m, sig())).rejects.toThrow(
      /^Invalid inbox messages$/,
    );
  expect(srv.requests).toHaveLength(before);
  for (const bad of badPayloads) {
    srv.setHandler((res) => res.end(JSON.stringify(bad)));
    await expect(complete(route, hi, sig())).rejects.toThrow(
      /^Invalid inbox response$/,
    );
  }
}

describe('inboxRoutes', () => {
  it('selects the configured credential from a Windows runtime snapshot', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      const modelProviders = {
        openai: [pm('gpt-mini', 'provider_Token', 'https://oai.example/v1')],
      };
      expect(
        inboxRoutes({
          modelProviders,
          env: { PROVIDER_TOKEN: 'fixture-value' },
        }),
      ).toMatchObject([{ model: 'gpt-mini', apiKey: 'fixture-value' }]);
      expect(
        inboxRoutes({ modelProviders, env: { OPENAI_API_KEY: 'other-key' } }),
      ).toEqual([]);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('discovers OpenAI, Anthropic, and Gemini routes with unique ACP IDs and normalized endpoints', () => {
    const [o, a, g, px] = [
      'https://oai.example',
      'https://ant.example',
      'https://gem.example',
      'https://proxy.example',
    ];
    const routes = inboxRoutes({
      modelProviders: {
        openai: [
          pm('gpt-mini', 'O', `${o}/v1`),
          pm('shared', 'O', `${o}/v1/`),
          pm('root-openai', 'O', o),
        ],
        anthropic: [pm('claude-haiku', 'A', a), pm('shared', 'A', `${a}/v1`)],
        customAnthropic: [
          pm('claude-proxy-slash', 'A', `${px}/anthropic/v1/`),
          pm('claude-proxy-base', 'A', `${px}/myv1`),
        ],
        gemini: [pm('gemini-flash', 'G', g), pm('shared', 'G', `${g}/v1beta`)],
        customGemini: [
          pm('models/gemini-custom', 'G', `${px}/gemini/v1beta/`),
          pm('gemini-proxy-base', 'G', `${px}/google`),
        ],
      },
      providerProtocol: {
        customAnthropic: 'anthropic',
        customGemini: 'gemini',
      },
      env: { O: 'o', A: 'a', G: 'g' },
    });
    const gm = (b: string, id: string) => `${b}/models/${id}:generateContent`;
    const g1 = gm(`${g}/v1beta`, 'gemini-flash');
    const g2 = gm(`${g}/v1beta`, 'shared');
    const g3 = gm(`${px}/gemini/v1beta`, 'models%2Fgemini-custom');
    const g4 = gm(`${px}/google/v1beta`, 'gemini-proxy-base');
    const rows: Array<[cm.InboxModelProtocol, string, string, string]> = [
      ['openai', 'gpt-mini', `${o}/v1/chat/completions`, 'o'],
      ['openai', 'shared', `${o}/v1/chat/completions`, 'o'],
      ['openai', 'root-openai', `${o}/chat/completions`, 'o'],
      ['anthropic', 'claude-haiku', `${a}/v1/messages`, 'a'],
      ['anthropic', 'shared', `${a}/v1/messages`, 'a'],
      ['anthropic', 'claude-proxy-slash', `${px}/anthropic/v1/messages`, 'a'],
      ['anthropic', 'claude-proxy-base', `${px}/myv1/v1/messages`, 'a'],
      ['gemini', 'gemini-flash', g1, 'g'],
      ['gemini', 'shared', g2, 'g'],
      ['gemini', 'models/gemini-custom', g3, 'g'],
      ['gemini', 'gemini-proxy-base', g4, 'g'],
    ];
    const exp = rows.map(([p, m, endpoint, apiKey]) =>
      mkRoute(p, m, { endpoint, apiKey }),
    );
    expect(routes.map(({ registryRouteKey: _key, ...route }) => route)).toEqual(
      exp.map(({ registryRouteKey: _key, ...route }) => route),
    );
    expect(
      routes.every((route) =>
        /^[^/]+\/[^#]+#[a-f0-9]{64}$/.test(route.registryRouteKey),
      ),
    ).toBe(true);
  });

  it('preserves all safety gates across protocols and excludes unsupported auth types', () => {
    const [api, ant, k] = [
      'https://api.example/v1',
      'https://ant.example/v1',
      'GOOD',
    ];
    const env = Object.assign(Object.create({ INH: 'ignore' }), {
      GOOD: 'valid-secret',
      BLANK: '   ',
      OPENAI_API_KEY: 'fb-o',
      ANTHROPIC_API_KEY: 'fb-a',
      GEMINI_API_KEY: 'fb-g',
    }) as NodeJS.ProcessEnv;
    const routes = inboxRoutes({
      modelProviders: {
        openai: [
          pm('ok-loopback-v4', k, 'http://127.0.0.1:4100/v1'),
          pm('ok-loopback-v6', k, 'http://[::1]:4100/v1'),
          pm('vision-only', k, api, { visionOnly: true }),
          pm('voice-only', k, api, { voiceOnly: true }),
          pm('image-only', k, api, { imageOnly: true }),
          pm('qwen3-asr-flash', k, api),
          pm('qwen3-asr-flash-realtime', k, api),
          pm('qwen3-asr-flash-filetrans', k, api),
          pm('paraformer-v2', k, api),
          pm('paraformer-realtime-v2', k, api),
          pm('fun-asr', k, api),
          pm('fun-asr-realtime', k, api),
          pm('qwen-audio-asr', k, api),
          pm('qwen-audio-asr-latest', k, api),
          pm('sensevoice-v1', k, api),
          pm('cosyvoice-v2', k, api),
          pm('sambert-zhichu-v1', k, api),
          pm('gummy-chat-v1', k, api),
          pm('text-embedding-3-small', k, api),
          pm('text-embeddings-3-large', k, api),
          pm('bge-rerank-v2', k, api),
          pm('BAAI/bge-reranker-v2-m3', k, api),
          pm('omni-moderation-latest', k, api),
          pm('dall-e-3', k, api),
          pm('gpt-image-1', k, api),
          pm('imagen-3', k, api),
          pm('sora-2', k, api),
          pm('veo-3', k, api),
          pm('qwen-video-01', k, api),
          pm('qwen-ocr', k, api),
          pm('qwen-audio-turbo', k, api),
          pm('qwen2-audio-instruct', k, api),
          pm('gpt-4o-audio-preview', k, api),
          pm('speech-01', k, api),
          pm('FunAudioLLM/SenseVoiceSmall', k, api),
          pm('FunAudioLLM/CosyVoice2-0.5B', k, api),
          pm('GPT4oRealtime', k, api),
          pm('whisper-1', k, api),
          pm('gpt-4o-transcribe', k, api),
          pm('gpt-4o-mini-tts', k, api),
          pm('tts-1', k, api),
          pm('gpt-4o-realtime-preview', k, api),
          pm('no-base-url', k),
          pm('no-env-key', undefined, api),
          pm('missing-env', 'ABSENT', api),
          pm('inherited-env', 'INH', api),
          pm('blank-key', 'BLANK', api),
          pm('bad-url', k, 'not a url'),
          pm('responses-wire', k, api, { wireApi: 'responses' }),
        ],
        anthropic: [
          'http://ant.example/v1',
          'http://localhost:4100/v1',
          'https://user@ant.example/v1',
          'https://:pass@ant.example/v1',
          `${ant}?x=1`,
          `${ant}#frag`,
        ].map((u, i) => pm(`bad-ant-${i}`, k, u)),
        gemini: [
          pm('ok-gemini-https', k, 'https://gem.example/v1beta'),
          pm('gemini-http', k, 'http://gem.example/v1beta'),
        ],
        'vertex-ai': [pm('vertex-model', k, 'https://vertex.example/v1')],
      },
      env,
    });
    expect(routes.map((r) => [r.id, r.protocol])).toEqual([
      ['ok-loopback-v4(openai)', 'openai'],
      ['ok-loopback-v6(openai)', 'openai'],
      ['ok-gemini-https(gemini)', 'gemini'],
    ]);
  });

  it('returns empty routes when unconfigured and disambiguates duplicate models with opaque IDs', () => {
    expect(inboxRoutes({ env: {} })).toEqual([]);
    const p = [
      pm('claude-haiku', 'A', 'https://a.example/v1', { name: 'Haiku A' }),
      pm('claude-haiku', 'B', 'https://b.example/v1', { name: 'Haiku B' }),
    ];
    const routes = inboxRoutes({
      modelProviders: { anthropic: p },
      env: { A: 'a', B: 'b' },
    });
    expect([
      routes.length,
      routes[0].id !== routes[1].id,
      routes.every((r) => r.id.startsWith('qwen-route:v1:')),
    ]).toEqual([2, true, true]);
  });
});

describe('resolveDefaultInboxModelId', () => {
  const routes: cm.InboxModelRoute[] = [
    mkRoute('openai', 'deepseek-v4.1-flash-1214'),
    mkRoute('openai', 'dup-model', { id: 'qwen-route:v1:dup-a' }),
    mkRoute('openai', 'dup-model', { id: 'qwen-route:v1:dup-b' }),
    mkRoute('openai', 'shared'),
    mkRoute('anthropic', 'shared'),
    mkRoute('anthropic', 'claude-haiku'),
    mkRoute('gemini', 'gemini-flash'),
    mkRoute('openai', 'qwen3:32b'),
  ];

  it('resolves default selectors, exact IDs, protocol qualifiers, and ambiguous/missing cases', () => {
    const r = resolveDefaultInboxModelId;
    const raw =
      '|   \t |nonexistent|qwen-oauth:coder-model|openai:dup-model|gemini:claude-haiku|openai:|shared|dup-model';
    for (const s of [undefined, ...raw.split('|')])
      expect(r(routes, s)).toBeUndefined();
    const hits: Array<[string, string]> = [
      ['  claude-haiku(anthropic)  ', 'claude-haiku(anthropic)'],
      ['qwen-route:v1:dup-b', 'qwen-route:v1:dup-b'],
      ['shared(anthropic)', 'shared(anthropic)'],
      ['openai:deepseek-v4.1-flash-1214', 'deepseek-v4.1-flash-1214(openai)'],
      ['anthropic:claude-haiku', 'claude-haiku(anthropic)'],
      ['gemini:gemini-flash', 'gemini-flash(gemini)'],
      ['anthropic:shared', 'shared(anthropic)'],
      ['openai:qwen3:32b', 'qwen3:32b(openai)'],
      ['claude-haiku', 'claude-haiku(anthropic)'],
      ['gemini-flash', 'gemini-flash(gemini)'],
      ['qwen3:32b', 'qwen3:32b(openai)'],
    ];
    for (const [s, exp] of hits) expect(r(routes, s)).toBe(exp);
    expect(r([], 'claude-haiku')).toBeUndefined();
    const prec = [
      mkRoute('anthropic', 'other', { id: 'openai:exact-first' }),
      mkRoute('openai', 'exact-first'),
    ];
    expect(r(prec, 'openai:exact-first')).toBe('openai:exact-first');
  });
});

it('completeInboxDecision extracts only text from completed Anthropic thinking replies', async () => {
  const srv = await startServer((r) => r.end('{}'));
  const route = mkRoute('anthropic', 'demo', { endpoint: srv.baseUrl });
  const decide = (content: unknown[], stopReason?: string | null) => {
    srv.setHandler((r) =>
      r.end(
        JSON.stringify({ role: 'assistant', stop_reason: stopReason, content }),
      ),
    );
    return cm.completeInboxDecision(route, 'decide', sig());
  };
  const thinking = { type: 'thinking', thinking: 'ignored' };
  const redacted = { type: 'redacted_thinking', data: 'opaque' };
  const text = { type: 'text', text: '{"ok":true}' };
  for (const block of [thinking, redacted]) {
    await expect(decide([block, text], 'end_turn')).resolves.toBe(text.text);
  }
  const invalid = { code: 'invalid', message: 'Invalid inbox response' };
  for (const content of [
    [thinking],
    [redacted],
    [thinking, { type: 'text', text: ' ' }],
    [thinking, text, { type: 'tool_use' }],
    [thinking, text, { type: 'unknown' }],
  ]) {
    await expect(decide(content, 'end_turn')).rejects.toMatchObject(invalid);
  }
  for (const reason of [undefined, null, 'max_tokens', 'tool_use']) {
    await expect(decide([thinking, text], reason)).rejects.toMatchObject(
      invalid,
    );
  }
});

describe('completeInboxDecisionWithUsage', () => {
  const replies = {
    openai: {
      choices: [{ finish_reason: 'stop', message: msg('assistant', 'ok') }],
    },
    anthropic: {
      role: 'assistant',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'ok' }],
    },
    gemini: {
      candidates: [
        { finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } },
      ],
    },
  };
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    [
      'openai',
      {
        prompt_tokens: 20,
        completion_tokens: 7,
        prompt_tokens_details: { cached_tokens: 8 },
      },
    ],
    [
      'gemini',
      {
        promptTokenCount: 20,
        candidatesTokenCount: 7,
        cachedContentTokenCount: 8,
      },
    ],
    [
      'anthropic',
      { input_tokens: 20, output_tokens: 7, cache_read_input_tokens: 8 },
    ],
    [
      'anthropic',
      {
        input_tokens: 12,
        output_tokens: 7,
        cache_read_input_tokens: 8,
        cache_creation_input_tokens: 0,
      },
    ],
    [
      'anthropic',
      {
        input_tokens: 9,
        output_tokens: 7,
        cache_read_input_tokens: 8,
        cache_creation_input_tokens: 3,
      },
    ],
  ] as const)(
    'keeps cache within input and isolates %s metadata',
    async (protocol, usage) => {
      const route = mkRoute(protocol, 'alias');
      const payload = {
        ...replies[protocol],
        id: 'private-id',
        extra: route.endpoint,
        ...(protocol === 'gemini'
          ? { modelVersion: 'served-v2', usageMetadata: usage }
          : { model: 'served-v2', usage }),
      };
      const fetch = vi.fn(async () => Response.json(payload));
      vi.stubGlobal('fetch', fetch);
      expect(
        await cm.completeInboxDecisionWithUsage(route, 'private', sig()),
      ).toStrictEqual({
        text: 'ok',
        metadata: {
          configuredModel: 'alias',
          responseModel: 'served-v2',
          inputTokens: 20,
          outputTokens: 7,
          cacheReadTokens: 8,
          ...('cache_creation_input_tokens' in usage
            ? { cacheCreationTokens: usage.cache_creation_input_tokens }
            : {}),
        },
      });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(await cm.completeInboxDecision(route, 'private', sig())).toBe(
        'ok',
      );
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    ['openai', {}],
    ['openai', { model: 'not a model id' }],
    ['gemini', { modelVersion: 'a'.repeat(129) }],
    ['openai', { usage: { prompt_tokens: '2' } }],
    [
      'openai',
      {
        usage: {
          prompt_tokens: 1,
          prompt_tokens_details: { cached_tokens: 2 },
        },
      },
    ],
    [
      'anthropic',
      {
        usage: {
          input_tokens: Number.MAX_SAFE_INTEGER,
          cache_creation_input_tokens: 1,
        },
      },
    ],
    ['anthropic', { usage: { output_tokens: -1 } }],
    ['gemini', { usageMetadata: { candidatesTokenCount: 1.5 } }],
    ['gemini', { usageMetadata: null }],
  ] as const)(
    'preserves %s text without inventing missing or invalid evidence',
    async (protocol, fields) => {
      const route = mkRoute(protocol, 'alias');
      vi.stubGlobal('fetch', async () =>
        Response.json({
          ...replies[protocol],
          model: route.apiKey,
          modelVersion: route.endpoint,
          ...fields,
        }),
      );
      expect(
        await cm.completeInboxDecisionWithUsage(route, 'private', sig()),
      ).toStrictEqual({ text: 'ok', metadata: { configuredModel: 'alias' } });
    },
  );

  it('retains a partial count but still rejects truncated decisions', async () => {
    const route = mkRoute('openai', 'alias');
    const usage = { completion_tokens: 0 };
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ ...replies.openai, usage }))
        .mockResolvedValueOnce(
          Response.json({
            choices: [{ message: msg('assistant', 'ok') }],
            usage,
          }),
        ),
    );
    expect(
      (await cm.completeInboxDecisionWithUsage(route, 'hi', sig())).metadata,
    ).toStrictEqual({ configuredModel: 'alias', outputTokens: 0 });
    await expect(
      cm.completeInboxDecisionWithUsage(route, 'hi', sig()),
    ).rejects.toMatchObject({ code: 'invalid' });
  });

  it('extracts text and sanitized usage from Anthropic thinking replies and explicit HTTP routes', async () => {
    const antRoute = mkRoute('anthropic', 'kimi-k2');
    const [httpRoute] = cm.inboxRoutes({
      modelProviders: {
        gemini: [
          {
            id: 'gemini-flash',
            name: 'Flash',
            baseUrl: 'http://models.example:8080/team/v1beta',
            envKey: 'KEY',
          },
        ],
      },
      env: { KEY: 'secret-http-key' },
      inboxHttpModelBaseUrls: ['http://models.example:8080/team/v1beta'],
    });
    expect(httpRoute?.id).toMatch(/^inbox-http:/);
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            role: 'assistant',
            stop_reason: 'end_turn',
            model: 'kimi-k2-thinking',
            content: [
              { type: 'thinking', thinking: 'SECRET_THOUGHT' },
              { type: 'redacted_thinking', data: 'OPAQUE' },
              { type: 'text', text: '{"ok":true}' },
            ],
            usage: {
              input_tokens: 9,
              output_tokens: 7,
              cache_read_input_tokens: 8,
              cache_creation_input_tokens: 3,
              reasoning_tokens: 99,
            },
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            ...replies.gemini,
            modelVersion: httpRoute!.id,
            usageMetadata: {
              promptTokenCount: 12,
              candidatesTokenCount: 4,
              cachedContentTokenCount: 3,
              thoughtsTokenCount: 55,
            },
          }),
        ),
    );
    expect(
      await cm.completeInboxDecisionWithUsage(antRoute, 'decide', sig()),
    ).toStrictEqual({
      text: '{"ok":true}',
      metadata: {
        configuredModel: 'kimi-k2',
        responseModel: 'kimi-k2-thinking',
        inputTokens: 20,
        outputTokens: 7,
        cacheReadTokens: 8,
        cacheCreationTokens: 3,
      },
    });
    expect(
      await cm.completeInboxDecisionWithUsage(httpRoute!, 'decide', sig()),
    ).toStrictEqual({
      text: 'ok',
      metadata: {
        configuredModel: 'gemini-flash',
        inputTokens: 12,
        outputTokens: 59,
        cacheReadTokens: 3,
      },
    });
    expect(
      cm.sanitizeInboxDecisionUsage({
        configuredModel: 'alias',
        responseModel: 'inbox-http:leaked',
        inputTokens: 10,
        cacheReadTokens: 8,
        cacheCreationTokens: 3,
        reason: 'SECRET',
        thinking: 'SECRET',
        cost: 0.5,
      }),
    ).toStrictEqual({ configuredModel: 'alias' });
    expect(
      cm.sanitizeInboxDecisionUsage({
        responseModel: 'https://secret.example/v1',
        outputTokens: -1,
      }),
    ).toBeUndefined();
  });
});

describe('complete', () => {
  it('verifies OpenAI, Anthropic, and Gemini wire formats, strict roles, and text-only response validation', async () => {
    const m = (c: string, x?: Record<string, unknown>) =>
      msg('assistant', c, x);
    const oai = (message: Record<string, unknown>, fr?: string) => ({
      choices: [{ ...(fr ? { finish_reason: fr } : {}), message }],
    });
    const txt = (text: string) => ({ type: 'text', text });
    const ant = (content: unknown[], o?: Record<string, unknown>) => ({
      type: 'message',
      role: 'assistant',
      stop_reason: 'end_turn',
      content,
      ...o,
    });
    const gem = (parts: unknown[], role?: string) => ({
      candidates: [{ content: { ...(role ? { role } : {}), parts } }],
    });
    const srv = await startServer((r) => r.end('{}'));
    const run = (body: unknown) =>
      srv.setHandler((r) => r.end(JSON.stringify(body)));
    // 1. OpenAI (legacy route without protocol field)
    run(oai(m('openai-ok', { tool_calls: null, function_call: null }), 'stop'));
    const oRoute: AnyRoute = {
      id: 'demo(openai)',
      label: 'Demo',
      model: 'demo',
      endpoint: `${srv.baseUrl}/v1/chat/completions`,
      apiKey: 'oai-token',
    };
    const stripHello = [msg('user', 'hello', { extra: 'strip' })];
    expect(await complete(oRoute, stripHello, sig())).toBe('openai-ok');
    expect(srv.requests.at(-1)).toMatchObject({
      url: '/v1/chat/completions',
      headers: {
        authorization: 'Bearer oai-token',
        'content-type': 'application/json',
      },
      body: {
        model: 'demo',
        messages: [msg('user', 'hello')],
        max_tokens: 4096,
      },
    });
    const bigPrompt = 'p'.repeat(40 * 1024);
    expect(await complete(oRoute, [msg('user', bigPrompt)], sig())).toBe(
      'openai-ok',
    );
    const sentBody = srv.requests.at(-1)?.body as {
      messages: Array<{ content: string }>;
    };
    expect(sentBody.messages[0]?.content).toBe(bigPrompt);
    await checkStrict(oRoute, srv, [
      { choices: [] },
      { choices: [{ message: m('a') }, { message: m('b') }] },
      oai(m('ok'), 'tool_calls'),
      oai(m('ok', { tool_calls: [{}] })),
      oai(m('ok', { function_call: {} })),
      oai(msg('user', 'ok')),
      oai(m('   ')),
      oai(m('a'.repeat(32 * 1024 + 1))),
      oai(m('字'.repeat(12000))),
    ]);
    // 2. Anthropic
    run(ant([txt('hello '), txt('anthropic')], { id: 'msg_1' }));
    const [aRoute] = inboxRoutes({
      modelProviders: { anthropic: [pm('claude-haiku', 'T', srv.baseUrl)] },
      env: { T: 'ant-token' },
    });
    const clean = [
      msg('user', 'q1'),
      msg('assistant', 'a1'),
      msg('user', 'q2'),
    ];
    const stripMsgs = [
      ...clean.slice(0, 2),
      msg('user', 'q2', { extra: 'strip' }),
    ];
    expect(await complete(aRoute, stripMsgs, sig())).toBe('hello anthropic');
    const aReq = srv.requests.at(-1)!;
    expect(aReq.headers['x-api-key']).toBeUndefined();
    expect(aReq).toMatchObject({
      url: '/v1/messages',
      headers: {
        authorization: 'Bearer ant-token',
        'anthropic-version': '2023-06-01',
      },
      body: { model: 'claude-haiku', max_tokens: 4096, messages: clean },
    });
    run({ role: 'assistant', stop_reason: null, content: [txt('proxy-ok')] });
    expect(await complete(aRoute, hi, sig())).toBe('proxy-ok');
    const tu = { type: 'tool_use', id: 'tu_1', name: 'bash', input: {} };
    await checkStrict(aRoute, srv, [
      ant([txt('ok')], { type: 'error' }),
      ant([txt('ok')], { role: 'user' }),
      ant([txt('ok')], { stop_reason: 'tool_use' }),
      ant([]),
      ant([txt('ok'), tu]),
      ant([{ type: 'thinking', thinking: 'secret' }, txt('ok')]),
      ant([txt('   ')]),
      ant([txt('a'.repeat(32 * 1024 + 1))]),
    ]);
    // 3. Gemini
    const gContent = { role: 'model', parts: [txt('hello '), txt('gemini')] };
    run({ candidates: [{ content: gContent, finishReason: 'STOP' }] });
    const [gRoute] = inboxRoutes({
      modelProviders: {
        gemini: [pm('gemini-flash', 'T', `${srv.baseUrl}/v1beta/`)],
      },
      env: { T: 'gem-token' },
    });
    expect(await complete(gRoute, clean, sig())).toBe('hello gemini');
    const gReq = srv.requests.at(-1)!;
    expect(gReq.headers['authorization']).toBeUndefined();
    expect(gReq).toMatchObject({
      url: '/v1beta/models/gemini-flash:generateContent',
      headers: { 'x-goog-api-key': 'gem-token' },
      body: {
        contents: [
          { role: 'user', parts: [{ text: 'q1' }] },
          { role: 'model', parts: [{ text: 'a1' }] },
          { role: 'user', parts: [{ text: 'q2' }] },
        ],
        generationConfig: { maxOutputTokens: 4096 },
      },
    });
    run(gem([{ text: 'no-role-ok' }]));
    expect(await complete(gRoute, hi, sig())).toBe('no-role-ok');
    const fc = { name: 'bash', args: {} };
    const fr = { name: 'bash', response: {} };
    const img = { inlineData: { mimeType: 'image/png', data: 'abc' } };
    const [cA, cB] = ['a', 'b'].map((t) => gem([{ text: t }]).candidates[0]);
    await checkStrict(gRoute, srv, [
      { candidates: [] },
      { candidates: [cA, cB] },
      gem([{ text: 'a' }], 'user'),
      gem([]),
      gem([{ functionCall: fc }]),
      gem([{ text: 'ok', functionCall: fc }]),
      gem([{ text: 'ok', functionCall: null }]),
      gem([{ text: 'ok', functionResponse: fr }]),
      gem([{ text: 'ok' }, img]),
      gem([{ text: '  ' }]),
      gem([{ text: '字'.repeat(12000) }]),
    ]);
  });

  it('enforces redirect blocking, 256 KiB cap, abort propagation, and secret-free errors', async () => {
    const srv = await startServer((r) => r.end());
    const route = mkRoute('anthropic', 'claude-haiku', {
      endpoint: `${srv.baseUrl}/v1/messages`,
      apiKey: 'super-secret-api-key',
    });
    const ok = JSON.stringify({
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
    });
    const redir = { Location: 'https://secret.invalid/leak' };
    const cases: Array<[(r: http.ServerResponse) => void, RegExp]> = [
      [(r) => r.writeHead(307, redir).end(), /^Inbox model failed$/],
      [
        (r) => r.writeHead(401).end('bad key super-secret-api-key'),
        /^Inbox model failed$/,
      ],
      [
        (r) => r.end('plain text super-secret-api-key'),
        /^Invalid inbox response$/,
      ],
      [
        (r) => r.end(' '.repeat(256 * 1024 + 1) + ok),
        /^Oversized inbox response$/,
      ],
    ];
    for (const [respond, err] of cases) {
      srv.setHandler(respond);
      await expect(complete(route, hi, sig())).rejects.toThrow(err);
    }
    const before = srv.requests.length;
    await expect(
      complete(route, hi, AbortSignal.abort()),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(srv.requests).toHaveLength(before);
    const ctrl = new AbortController();
    const gate = deferred<http.ServerResponse>();
    srv.setHandler((r) => gate.resolve(r));
    const inflight = complete(route, hi, ctrl.signal);
    const held = await gate.promise;
    ctrl.abort();
    await expect(inflight).rejects.toMatchObject({ name: 'AbortError' });
    held.end();
  });

  it('enforces promptText 96 KiB UTF-8 byte boundary while rejecting blank or oversized prompts', () => {
    expect(INBOX_PROMPT_MAX_BYTES).toBe(96 * 1024);
    const u = '字'.repeat(INBOX_PROMPT_MAX_BYTES / 3);
    const rows: Array<[string, boolean]> = [
      ['a'.repeat(32 * 1024 + 1), true],
      ['a'.repeat(INBOX_PROMPT_MAX_BYTES), true],
      [u, true],
      ['a'.repeat(INBOX_PROMPT_MAX_BYTES + 1), false],
      [`${u}a`, false],
      ['字'.repeat(INBOX_PROMPT_MAX_BYTES / 3 + 1), false],
      ['', false],
      ['   \n\t ', false],
    ];
    expect(rows.map(([v]) => promptText.safeParse(v).success)).toEqual(
      rows.map(([, ok]) => ok),
    );
  });
});
