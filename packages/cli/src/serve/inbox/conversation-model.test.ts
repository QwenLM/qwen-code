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
import { deferred, sig } from './inbox-fixtures.test-helper.js';

interface Req {
  method?: string;
  url?: string;
  headers: IncomingHttpHeaders;
  body: unknown;
}
type AnyRoute = Omit<InboxModelRoute, 'protocol'> & {
  protocol?: InboxModelProtocol;
};

const servers: Array<ReturnType<typeof createServer>> = [];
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

async function startServer(respond: (res: ServerResponse, req: Req) => void) {
  const requests: Req[] = [];
  let handler = respond;
  const server = createServer(async (req, res) => {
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
    setHandler: (next: (res: ServerResponse, req: Req) => void) => {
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
  protocol: InboxModelProtocol,
  model: string,
  o: Partial<InboxModelRoute> = {},
): InboxModelRoute => ({
  id: `${model}(${protocol})`,
  label: model,
  model,
  protocol,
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
  for (const m of BAD_MSGS) {
    await expect(complete(route, m, sig())).rejects.toThrow(
      /^Invalid inbox messages$/,
    );
  }
  expect(srv.requests).toHaveLength(before);
  for (const bad of badPayloads) {
    srv.setHandler((res) => res.end(JSON.stringify(bad)));
    await expect(complete(route, hi, sig())).rejects.toThrow(
      /^Invalid inbox response$/,
    );
  }
}

describe('inboxRoutes', () => {
  it('discovers OpenAI, Anthropic, and Gemini routes with unique ACP IDs and normalized endpoints', () => {
    const px = 'https://proxy.example';
    const routes = inboxRoutes({
      modelProviders: {
        openai: [
          pm('gpt-mini', 'O', 'https://oai.example/v1'),
          pm('shared', 'O', 'https://oai.example/v1/'),
          pm('root-openai', 'O', 'https://oai.example'),
        ],
        anthropic: [
          pm('claude-haiku', 'A', 'https://ant.example'),
          pm('shared', 'A', 'https://ant.example/v1'),
        ],
        customAnthropic: [
          pm('claude-proxy-slash', 'A', `${px}/anthropic/v1/`),
          pm('claude-proxy-base', 'A', `${px}/myv1`),
        ],
        gemini: [
          pm('gemini-flash', 'G', 'https://gem.example'),
          pm('shared', 'G', 'https://gem.example/v1beta'),
        ],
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
    const g = (b: string, id: string) => `${b}/models/${id}:generateContent`;
    const gm = 'https://gem.example/v1beta';
    const rows: Array<[InboxModelProtocol, string, string, string]> = [
      ['openai', 'gpt-mini', 'https://oai.example/v1/chat/completions', 'o'],
      ['openai', 'shared', 'https://oai.example/v1/chat/completions', 'o'],
      ['openai', 'root-openai', 'https://oai.example/chat/completions', 'o'],
      ['anthropic', 'claude-haiku', 'https://ant.example/v1/messages', 'a'],
      ['anthropic', 'shared', 'https://ant.example/v1/messages', 'a'],
      ['anthropic', 'claude-proxy-slash', `${px}/anthropic/v1/messages`, 'a'],
      ['anthropic', 'claude-proxy-base', `${px}/myv1/v1/messages`, 'a'],
      ['gemini', 'gemini-flash', g(gm, 'gemini-flash'), 'g'],
      ['gemini', 'shared', g(gm, 'shared'), 'g'],
      [
        'gemini',
        'models/gemini-custom',
        g(`${px}/gemini/v1beta`, 'models%2Fgemini-custom'),
        'g',
      ],
      [
        'gemini',
        'gemini-proxy-base',
        g(`${px}/google/v1beta`, 'gemini-proxy-base'),
        'g',
      ],
    ];
    expect(routes).toEqual(
      rows.map(([p, m, endpoint, apiKey]) =>
        mkRoute(p, m, { endpoint, apiKey }),
      ),
    );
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
          pm('no-base-url', k),
          pm('no-env-key', undefined, api),
          pm('missing-env', 'ABSENT', api),
          pm('inherited-env', 'INH', api),
          pm('blank-key', 'BLANK', api),
          pm('bad-url', k, 'not a url'),
          pm('responses-wire', k, api, { wireApi: 'responses' }),
        ],
        anthropic: [
          pm('plain-http', k, 'http://ant.example/v1'),
          pm('localhost-http', k, 'http://localhost:4100/v1'),
          pm('with-user', k, 'https://user@ant.example/v1'),
          pm('with-pass', k, 'https://:pass@ant.example/v1'),
          pm('with-search', k, `${ant}?x=1`),
          pm('with-hash', k, `${ant}#frag`),
        ],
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
    const routes = inboxRoutes({
      modelProviders: {
        anthropic: [
          pm('claude-haiku', 'A', 'https://a.example/v1', { name: 'Haiku A' }),
          pm('claude-haiku', 'B', 'https://b.example/v1', { name: 'Haiku B' }),
        ],
      },
      env: { A: 'a', B: 'b' },
    });
    expect(routes).toHaveLength(2);
    expect(routes[0].id).not.toBe(routes[1].id);
    expect(routes.every((r) => r.id.startsWith('qwen-route:v1:'))).toBe(true);
  });
});

describe('resolveDefaultInboxModelId', () => {
  const routes: InboxModelRoute[] = [
    mkRoute('openai', 'deepseek-v4.1-flash-1214'),
    mkRoute('openai', 'dup-model', { id: 'qwen-route:v1:dup-a' }),
    mkRoute('openai', 'dup-model', { id: 'qwen-route:v1:dup-b' }),
    mkRoute('openai', 'shared'),
    mkRoute('anthropic', 'shared'),
    mkRoute('anthropic', 'claude-haiku'),
    mkRoute('gemini', 'gemini-flash'),
    mkRoute('openai', 'qwen3:32b'),
  ];

  it.each<[string | undefined, string | undefined]>([
    [undefined, undefined],
    ['', undefined],
    ['   \t ', undefined],
    ['nonexistent', undefined],
    ['qwen-oauth:coder-model', undefined],
    ['  claude-haiku(anthropic)  ', 'claude-haiku(anthropic)'],
    ['qwen-route:v1:dup-b', 'qwen-route:v1:dup-b'],
    ['shared(anthropic)', 'shared(anthropic)'],
    ['openai:deepseek-v4.1-flash-1214', 'deepseek-v4.1-flash-1214(openai)'],
    ['anthropic:claude-haiku', 'claude-haiku(anthropic)'],
    ['gemini:gemini-flash', 'gemini-flash(gemini)'],
    ['anthropic:shared', 'shared(anthropic)'],
    ['openai:qwen3:32b', 'qwen3:32b(openai)'],
    ['openai:dup-model', undefined],
    ['gemini:claude-haiku', undefined],
    ['openai:', undefined],
    ['claude-haiku', 'claude-haiku(anthropic)'],
    ['gemini-flash', 'gemini-flash(gemini)'],
    ['qwen3:32b', 'qwen3:32b(openai)'],
    ['shared', undefined],
    ['dup-model', undefined],
  ])('resolves %j -> %j', (sel, expected) => {
    expect(resolveDefaultInboxModelId(routes, sel)).toBe(expected);
  });

  it('prefers exact route.id over <protocol>:<model> and handles empty routes', () => {
    expect(resolveDefaultInboxModelId([], 'claude-haiku')).toBeUndefined();
    const prec = [
      mkRoute('anthropic', 'other', { id: 'openai:exact-first' }),
      mkRoute('openai', 'exact-first'),
    ];
    expect(resolveDefaultInboxModelId(prec, 'openai:exact-first')).toBe(
      'openai:exact-first',
    );
  });
});

describe('complete', () => {
  it('supports OpenAI protocol, defaults legacy routes, enforces strict roles, and validates responses', async () => {
    const m = (c: string, x?: Record<string, unknown>) =>
      msg('assistant', c, x);
    const oai = (message: Record<string, unknown>, fr?: string) => ({
      choices: [{ ...(fr ? { finish_reason: fr } : {}), message }],
    });
    const ok = oai(
      m('openai-ok', { tool_calls: null, function_call: null }),
      'stop',
    );
    const srv = await startServer((r) => r.end(JSON.stringify(ok)));
    const route: AnyRoute = {
      id: 'demo(openai)',
      label: 'Demo',
      model: 'demo',
      endpoint: `${srv.baseUrl}/v1/chat/completions`,
      apiKey: 'oai-token',
    };

    const raw = [msg('user', 'hello', { extra: 'strip' })];
    expect(await complete(route, raw, sig())).toBe('openai-ok');
    expect(srv.requests).toHaveLength(1);
    expect(srv.requests[0]).toMatchObject({
      url: '/v1/chat/completions',
      headers: {
        authorization: 'Bearer oai-token',
        'content-type': 'application/json',
      },
    });
    expect(srv.requests[0].body).toEqual({
      model: 'demo',
      messages: [msg('user', 'hello')],
      max_tokens: 4096,
    });

    await checkStrict(route, srv, [
      { choices: [] },
      { choices: [{ message: m('a') }, { message: m('b') }] },
      oai(m('ok'), 'tool_calls'),
      oai(m('ok', { tool_calls: [{}] })),
      oai(m('ok', { function_call: {} })),
      oai(msg('user', 'ok')),
      oai(m('   ')),
      oai(m('字'.repeat(12000))),
    ]);
  });

  it('sends Anthropic wire format and validates text-only responses strictly', async () => {
    const txt = (text: string) => ({ type: 'text', text });
    const ant = (content: unknown[], o?: Record<string, unknown>) => ({
      type: 'message',
      role: 'assistant',
      stop_reason: 'end_turn',
      content,
      ...o,
    });
    const ok = JSON.stringify(
      ant([txt('hello '), txt('anthropic')], { id: 'msg_1' }),
    );
    const srv = await startServer((r) => r.end(ok));
    const [route] = inboxRoutes({
      modelProviders: { anthropic: [pm('claude-haiku', 'T', srv.baseUrl)] },
      env: { T: 'ant-token' },
    });

    const msgs = [
      msg('user', 'q1'),
      msg('assistant', 'a1'),
      msg('user', 'q2', { extra: 'strip' }),
    ];
    const clean = [
      msg('user', 'q1'),
      msg('assistant', 'a1'),
      msg('user', 'q2'),
    ];
    expect(await complete(route, msgs, sig())).toBe('hello anthropic');
    expect([
      srv.requests.length,
      srv.requests[0].headers['authorization'],
    ]).toEqual([1, undefined]);
    expect(srv.requests[0]).toMatchObject({
      url: '/v1/messages',
      headers: { 'x-api-key': 'ant-token', 'anthropic-version': '2023-06-01' },
    });
    expect(srv.requests[0].body).toEqual({
      model: 'claude-haiku',
      max_tokens: 4096,
      messages: clean,
    });

    const proxyOk = JSON.stringify({
      role: 'assistant',
      stop_reason: null,
      content: [txt('proxy-ok')],
    });
    srv.setHandler((r) => r.end(proxyOk));
    expect(await complete(route, hi, sig())).toBe('proxy-ok');

    const tu = { type: 'tool_use', id: 'tu_1', name: 'bash', input: {} };
    await checkStrict(route, srv, [
      ant([txt('ok')], { type: 'error' }),
      ant([txt('ok')], { role: 'user' }),
      ant([txt('ok')], { stop_reason: 'tool_use' }),
      ant([]),
      ant([txt('ok'), tu]),
      ant([{ type: 'thinking', thinking: 'secret' }, txt('ok')]),
      ant([txt('   ')]),
      ant([txt('a'.repeat(32 * 1024 + 1))]),
    ]);
  });

  it('sends Gemini wire format and rejects functionCall, functionResponse, and non-text parts', async () => {
    const gem = (parts: unknown[], role?: string) => ({
      candidates: [{ content: { ...(role ? { role } : {}), parts } }],
    });
    const ok = JSON.stringify({
      candidates: [
        {
          content: {
            role: 'model',
            parts: [{ text: 'hello ' }, { text: 'gemini' }],
          },
          finishReason: 'STOP',
        },
      ],
    });
    const srv = await startServer((r) => r.end(ok));
    const [route] = inboxRoutes({
      modelProviders: {
        gemini: [pm('gemini-flash', 'T', `${srv.baseUrl}/v1beta/`)],
      },
      env: { T: 'gem-token' },
    });

    const msgs = [msg('user', 'q1'), msg('assistant', 'a1'), msg('user', 'q2')];
    expect(await complete(route, msgs, sig())).toBe('hello gemini');
    expect([
      srv.requests.length,
      srv.requests[0].headers['authorization'],
    ]).toEqual([1, undefined]);
    expect(srv.requests[0]).toMatchObject({
      url: '/v1beta/models/gemini-flash:generateContent',
      headers: { 'x-goog-api-key': 'gem-token' },
    });
    expect(srv.requests[0].body).toEqual({
      contents: [
        { role: 'user', parts: [{ text: 'q1' }] },
        { role: 'model', parts: [{ text: 'a1' }] },
        { role: 'user', parts: [{ text: 'q2' }] },
      ],
      generationConfig: { maxOutputTokens: 4096 },
    });

    srv.setHandler((r) => r.end(JSON.stringify(gem([{ text: 'no-role-ok' }]))));
    expect(await complete(route, hi, sig())).toBe('no-role-ok');

    const fc = { name: 'bash', args: {} };
    const fr = { name: 'bash', response: {} };
    const img = { inlineData: { mimeType: 'image/png', data: 'abc' } };
    const [cA, cB] = [
      gem([{ text: 'a' }]).candidates[0],
      gem([{ text: 'b' }]).candidates[0],
    ];
    await checkStrict(route, srv, [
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
    const cases: Array<[(r: ServerResponse) => void, RegExp]> = [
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
    const gate = deferred<ServerResponse>();
    srv.setHandler((r) => gate.resolve(r));
    const inflight = complete(route, hi, ctrl.signal);
    const held = await gate.promise;
    ctrl.abort();
    await expect(inflight).rejects.toMatchObject({ name: 'AbortError' });
    held.end();
  });
});
