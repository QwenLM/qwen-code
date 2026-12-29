/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readSettingsSnapshot } from '@qwen-code/settings/config/settings.js';
import { listModelConfigurations } from './model-configuration.js';
import {
  probeModelConfigurationConnection,
  type ProbeModelConnectionOptions,
} from './model-connection-probe.js';
import { Agent } from 'undici';

type CapturedPinnedLookup = (
  hostname: string,
  options: { all?: boolean },
  callback: (
    error: NodeJS.ErrnoException | null,
    address: string | Array<{ address: string; family: number }>,
    family?: number,
  ) => void,
) => void;

const capturedAgentLookups = vi.hoisted(
  () => new WeakMap<object, CapturedPinnedLookup | undefined>(),
);

vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  class CapturingAgent extends actual.Agent {
    constructor(options?: ConstructorParameters<typeof actual.Agent>[0]) {
      super(options);
      const lookup = (options as { connect?: { lookup?: unknown } } | undefined)
        ?.connect?.lookup;
      capturedAgentLookups.set(
        this,
        typeof lookup === 'function'
          ? (lookup as CapturedPinnedLookup)
          : undefined,
      );
    }
  }
  return { ...actual, Agent: CapturingAgent };
});

const asFetch = (impl: unknown): typeof fetch => impl as typeof fetch;
const PUBLIC_LOOKUP = async () => [{ address: '93.184.216.34' }];

describe('probeModelConfigurationConnection', () => {
  let home: string;
  let workspace: string;

  const writeUser = (data: Record<string, unknown>) => {
    fs.writeFileSync(
      path.join(home, 'settings.json'),
      JSON.stringify({ $version: 4, ...data }),
    );
  };

  const loadSnapshot = (env: Record<string, string | undefined> = {}) =>
    readSettingsSnapshot(workspace, {
      environment: { QWEN_HOME: home, ...env },
      workspaceTrusted: true,
    });

  const firstKey = (loaded: ReturnType<typeof loadSnapshot>) =>
    listModelConfigurations(loaded)[0]!.key;

  const probe = (
    loaded: ReturnType<typeof loadSnapshot>,
    key: string,
    env: Record<string, string | undefined>,
    extra: Partial<ProbeModelConnectionOptions> = {},
  ) =>
    probeModelConfigurationConnection(loaded, key, {
      env,
      allowPrivateBaseUrl: false,
      ...extra,
    });

  const singleOpenAI = (
    env: Record<string, string | undefined>,
    provider: Record<string, unknown> = {
      id: 'gpt-4o',
      baseUrl: 'https://api.example.com/v1',
      envKey: 'API_KEY',
    },
  ) => {
    writeUser({ modelProviders: { openai: [provider] } });
    const loaded = loadSnapshot(env);
    return { loaded, key: firstKey(loaded) };
  };

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-probe-home-'));
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-probe-ws-'));
  });

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it('returns undefined for an unknown key', async () => {
    const { loaded } = singleOpenAI({}, { id: 'gpt-4o' });
    const fetchMock = vi.fn();
    const res = await probe(
      loaded,
      'f'.repeat(64),
      {},
      {
        fetchImpl: asFetch(fetchMock),
      },
    );
    expect(res).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('short-circuits with missing_credential and zero network calls when envKey is absent in target env', async () => {
    process.env['ONLY_IN_PROCESS_ENV'] = 'should-not-be-read';
    try {
      const { loaded, key } = singleOpenAI(
        {},
        {
          id: 'gpt-4o',
          baseUrl: 'https://api.example.com/v1',
          envKey: 'ONLY_IN_PROCESS_ENV',
        },
      );
      const fetchMock = vi.fn();
      const res = await probe(
        loaded,
        key,
        {},
        {
          fetchImpl: asFetch(fetchMock),
        },
      );
      expect(res).toMatchObject({
        ok: false,
        code: 'missing_credential',
        envKey: 'ONLY_IN_PROCESS_ENV',
      });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      delete process.env['ONLY_IN_PROCESS_ENV'];
    }
  });

  it('uses the configured credential from a Windows runtime snapshot', async () => {
    const env = { PROVIDER_TOKEN: 'provider-fixture' };
    const { loaded, key } = singleOpenAI(env, {
      id: 'gpt-4o',
      baseUrl: 'https://api.example.com/v1',
      envKey: 'provider_Token',
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}'));
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      const result = await probe(loaded, key, env, {
        fetchImpl: asFetch(fetchMock),
        lookupHost: PUBLIC_LOOKUP,
      });
      expect(result?.ok).toBe(true);
      expect(
        new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get('authorization'),
      ).toBe('Bearer provider-fixture');
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('short-circuits qwen-subscription models with unsupported_protocol before endpoint or credential resolution', async () => {
    writeUser({
      modelProviders: { 'qwen-subscription': [{ id: 'qwen3-coder-plus' }] },
    });
    const loaded = loadSnapshot();
    const fetchMock = vi.fn();
    const lookupHost = vi.fn(PUBLIC_LOOKUP);
    const res = await probe(
      loaded,
      firstKey(loaded),
      {},
      {
        fetchImpl: asFetch(fetchMock),
        lookupHost,
      },
    );
    expect(res).toEqual({
      ok: false,
      code: 'unsupported_protocol',
      message: expect.any(String),
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(lookupHost).not.toHaveBeenCalled();
  });

  it('short-circuits vertex-ai models with unsupported_protocol even when credentials are configured', async () => {
    const env = { VERTEX_KEY: 'sk-vertex-secret' };
    writeUser({
      modelProviders: {
        'vertex-ai': [
          {
            id: 'gemini-vertex',
            baseUrl: 'https://vertex.example.com/v1',
            envKey: 'VERTEX_KEY',
          },
        ],
      },
    });
    const loaded = loadSnapshot(env);
    const fetchMock = vi.fn();
    const lookupHost = vi.fn(PUBLIC_LOOKUP);
    const res = await probe(loaded, firstKey(loaded), env, {
      fetchImpl: asFetch(fetchMock),
      lookupHost,
    });
    expect(res).toEqual({
      ok: false,
      code: 'unsupported_protocol',
      message: expect.any(String),
    });
    expect(JSON.stringify(res)).not.toContain('sk-vertex-secret');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(lookupHost).not.toHaveBeenCalled();
  });

  it('blocks private hosts and DNS rebinding to private IPs when allowPrivateBaseUrl is false', async () => {
    writeUser({
      modelProviders: {
        openai: [
          {
            id: 'local-m',
            baseUrl: 'http://127.0.0.1:11434/v1',
            envKey: 'LOCAL_KEY',
          },
          {
            id: 'rebind-m',
            baseUrl: 'https://rebind.example.com/v1',
            envKey: 'REBIND_KEY',
          },
        ],
      },
    });
    const env = { LOCAL_KEY: 'sk-local', REBIND_KEY: 'sk-rebind' };
    const loaded = loadSnapshot(env);
    const configs = listModelConfigurations(loaded);
    const fetchMock = vi.fn();

    const localRes = await probe(
      loaded,
      configs.find((c) => c.modelId === 'local-m')!.key,
      env,
      { fetchImpl: asFetch(fetchMock) },
    );
    expect(localRes).toMatchObject({ ok: false, code: 'blocked_host' });

    const rebindRes = await probe(
      loaded,
      configs.find((c) => c.modelId === 'rebind-m')!.key,
      env,
      {
        fetchImpl: asFetch(fetchMock),
        lookupHost: async () => [{ address: '169.254.169.254' }],
      },
    );
    expect(rebindRes).toMatchObject({ ok: false, code: 'blocked_host' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects credential-bearing baseUrl without leaking embedded credentials', async () => {
    const env = { K: 'sk-real-secret' };
    const { loaded, key } = singleOpenAI(env, {
      id: 'cred-m',
      baseUrl: 'https://user:super-secret@api.example.com/v1?token=leak',
      envKey: 'K',
    });
    const fetchMock = vi.fn();
    const res = await probe(loaded, key, env, {
      fetchImpl: asFetch(fetchMock),
    });
    expect(res).toMatchObject({ ok: false, code: 'invalid_base_url' });
    expect(JSON.stringify(res)).not.toMatch(/super-secret|leak|sk-real-secret/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('never leaks security.auth.apiKey or baseUrl from a different selectedType protocol', async () => {
    writeUser({
      security: {
        auth: {
          selectedType: 'anthropic',
          apiKey: 'sk-anthropic-only-secret',
          baseUrl: 'https://anthropic-only.example.com',
        },
      },
      modelProviders: { openai: [{ id: 'gpt-4o' }] },
    });
    const loaded = loadSnapshot();
    const fetchMock = vi.fn();
    const res = await probe(
      loaded,
      firstKey(loaded),
      {},
      {
        fetchImpl: asFetch(fetchMock),
      },
    );
    expect(res).toMatchObject({
      ok: false,
      code: 'missing_credential',
      envKey: 'OPENAI_API_KEY',
    });
    expect(JSON.stringify(res)).not.toContain('sk-anthropic-only-secret');
    expect(JSON.stringify(res)).not.toContain('anthropic-only.example.com');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends protocol-appropriate endpoints and auth headers for OpenAI, Anthropic, and Gemini', async () => {
    writeUser({
      modelProviders: {
        openai: [
          {
            id: 'gpt-4o',
            baseUrl: 'https://openai.example.com/v1',
            envKey: 'OAI_KEY',
          },
          {
            id: 'o3',
            baseUrl: 'https://bare.example.com',
            wireApi: 'responses',
            envKey: 'OAI_KEY',
          },
        ],
        anthropic: [
          {
            id: 'claude-4',
            baseUrl: 'https://anthropic.example.com',
            envKey: 'ANT_KEY',
          },
        ],
        gemini: [
          {
            id: 'gemini-2.5',
            baseUrl: 'https://gemini.example.com',
            envKey: 'GEM_KEY',
          },
        ],
      },
    });
    const env = {
      OAI_KEY: 'sk-oai-secret',
      ANT_KEY: 'sk-ant-secret',
      GEM_KEY: 'sk-gem-secret',
    };
    const loaded = loadSnapshot(env);
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response('{}', { status: 200 });
    });

    for (const cfg of listModelConfigurations(loaded)) {
      const res = await probe(loaded, cfg.key, env, {
        fetchImpl: asFetch(fetchMock),
        lookupHost: PUBLIC_LOOKUP,
      });
      expect(res).toMatchObject({ ok: true, code: 'ok', httpStatus: 200 });
      expect(res?.latencyMs).toBeGreaterThanOrEqual(0);
      expect(JSON.stringify(res)).not.toMatch(
        /sk-oai-secret|sk-ant-secret|sk-gem-secret/,
      );
    }

    expect(calls[0]).toMatchObject({
      url: 'https://openai.example.com/v1/models',
      init: expect.objectContaining({
        method: 'GET',
        redirect: 'manual',
        headers: expect.objectContaining({
          Authorization: 'Bearer sk-oai-secret',
        }),
      }),
    });
    expect(calls[1]?.url).toBe('https://bare.example.com/v1/models');
    expect(calls[2]).toMatchObject({
      url: 'https://anthropic.example.com/v1/models',
      init: expect.objectContaining({
        headers: expect.objectContaining({
          'x-api-key': 'sk-ant-secret',
          'anthropic-version': '2023-06-01',
        }),
      }),
    });
    expect(calls[3]).toMatchObject({
      url: 'https://gemini.example.com/v1beta/models',
      init: expect.objectContaining({
        headers: expect.objectContaining({
          'x-goog-api-key': 'sk-gem-secret',
        }),
      }),
    });
    expect(calls[3]?.url).not.toContain('sk-gem-secret');
  });

  it.each([
    [401, 'auth_failed'],
    [403, 'auth_failed'],
    [404, 'not_found'],
    [429, 'rate_limited'],
    [302, 'http_error'],
    [502, 'http_error'],
  ] as const)(
    'classifies HTTP %s response as %s',
    async (status, expectedCode) => {
      const env = { API_KEY: 'sk-never-leak' };
      const { loaded, key } = singleOpenAI(env);
      const res = await probe(loaded, key, env, {
        fetchImpl: asFetch(
          async () => new Response('sk-never-leak', { status }),
        ),
        lookupHost: PUBLIC_LOOKUP,
      });
      expect(res).toMatchObject({
        ok: false,
        code: expectedCode,
        httpStatus: status,
      });
      expect(JSON.stringify(res)).not.toContain('sk-never-leak');
    },
  );

  it('blocks NAT64, 6to4, IPv4-compatible IPv6, and IPv4 multicast/reserved ranges both as literals and DNS answers', async () => {
    const blockedAddresses = [
      '64:ff9b::a9fe:a9fe',
      '2002:a9fe:a9fe::1',
      '::169.254.169.254',
      '224.0.0.1',
      '240.0.0.1',
      '192.0.0.192',
    ];
    const fetchSpy = vi.fn();
    const env = { API_KEY: 'sk-ssrf' };

    for (const addr of blockedAddresses) {
      const host = addr.includes(':') ? `[${addr}]` : addr;
      writeUser({
        modelProviders: {
          openai: [
            { id: 'm', baseUrl: `https://${host}/v1`, envKey: 'API_KEY' },
          ],
        },
      });
      const loaded = loadSnapshot(env);
      const literalRes = await probe(loaded, firstKey(loaded), env, {
        fetchImpl: asFetch(fetchSpy),
      });
      expect(literalRes?.code).toBe('blocked_host');
      expect(fetchSpy).not.toHaveBeenCalled();

      writeUser({
        modelProviders: {
          openai: [
            {
              id: 'm',
              baseUrl: 'https://rebind.example.com/v1',
              envKey: 'API_KEY',
            },
          ],
        },
      });
      const loadedDns = loadSnapshot(env);
      const dnsRes = await probe(loadedDns, firstKey(loadedDns), env, {
        fetchImpl: asFetch(fetchSpy),
        lookupHost: async () => [{ address: addr }],
      });
      expect(dnsRes?.code).toBe('blocked_host');
      expect(fetchSpy).not.toHaveBeenCalled();
    }

    // Positive control: Global Unicast IPv6 remains reachable.
    writeUser({
      modelProviders: {
        openai: [
          {
            id: 'm',
            baseUrl: 'https://ipv6-public.example.com/v1',
            envKey: 'API_KEY',
          },
        ],
      },
    });
    const loadedV6 = loadSnapshot(env);
    const v6Res = await probe(loadedV6, firstKey(loadedV6), env, {
      fetchImpl: asFetch(async () => new Response('{}', { status: 200 })),
      lookupHost: async () => [
        { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
      ],
    });
    expect(v6Res).toMatchObject({ ok: true, code: 'ok' });
  });

  it('pins the validated DNS records on the fetch dispatcher connect.lookup', async () => {
    const env = { API_KEY: 'sk-pin' };
    const { loaded, key } = singleOpenAI(env);
    const fetchMock = vi.fn(
      async (_url: string | URL, _init?: RequestInit) =>
        new Response('{}', { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      const res = await probe(loaded, key, env, {
        lookupHost: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
        ],
      });
      expect(res).toMatchObject({ ok: true, code: 'ok' });
      const init = fetchMock.mock.calls[0]?.[1] as
        | (RequestInit & { dispatcher?: unknown })
        | undefined;
      expect(init?.dispatcher).toBeInstanceOf(Agent);
      const pinnedLookup = capturedAgentLookups.get(init!.dispatcher as object);
      expect(pinnedLookup).toBeTypeOf('function');

      const allRecords = await new Promise<
        Array<{ address: string; family: number }>
      >((resolve, reject) =>
        pinnedLookup!('api.example.com', { all: true }, (err, addresses) =>
          err
            ? reject(err)
            : resolve(addresses as Array<{ address: string; family: number }>),
        ),
      );
      expect(allRecords).toEqual([
        { address: '93.184.216.34', family: 4 },
        { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
      ]);

      const single = await new Promise<{ address: string; family: number }>(
        (resolve, reject) =>
          pinnedLookup!('api.example.com', {}, (err, address, family) =>
            err
              ? reject(err)
              : resolve({
                  address: address as string,
                  family: family as number,
                }),
          ),
      );
      expect(single).toEqual({ address: '93.184.216.34', family: 4 });

      await expect(
        new Promise((resolve, reject) =>
          pinnedLookup!('other.example.com', { all: true }, (err, addresses) =>
            err ? reject(err) : resolve(addresses),
          ),
        ),
      ).rejects.toMatchObject({ code: 'ENOTFOUND' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps the pinned lookup working for a trailing-dot FQDN baseUrl', async () => {
    const env = { API_KEY: 'sk-fqdn' };
    writeUser({
      modelProviders: {
        openai: [
          {
            id: 'gpt-fqdn',
            baseUrl: 'https://api.example.com./v1',
            envKey: 'API_KEY',
          },
        ],
      },
    });
    const loaded = loadSnapshot(env);
    const key = firstKey(loaded);
    const fetchMock = vi.fn(
      async (_url: string | URL, _init?: RequestInit) =>
        new Response('{}', { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      const res = await probe(loaded, key, env, {
        lookupHost: PUBLIC_LOOKUP,
      });
      expect(res).toMatchObject({ ok: true, code: 'ok' });
      const init = fetchMock.mock.calls[0]?.[1] as
        | (RequestInit & { dispatcher?: unknown })
        | undefined;
      const pinnedLookup = capturedAgentLookups.get(init!.dispatcher as object);
      expect(pinnedLookup).toBeTypeOf('function');

      // undici passes the trailing-dot hostname from the URL verbatim.
      const resolved = await new Promise<
        Array<{ address: string; family: number }>
      >((resolve, reject) =>
        pinnedLookup!('api.example.com.', { all: true }, (err, addresses) =>
          err
            ? reject(err)
            : resolve(addresses as Array<{ address: string; family: number }>),
        ),
      );
      expect(resolved).toEqual([{ address: '93.184.216.34', family: 4 }]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reports an opaque redirect response as a redirect error', async () => {
    const env = { API_KEY: 'sk-never-leak' };
    const { loaded, key } = singleOpenAI(env);
    const opaque = {
      type: 'opaqueredirect',
      status: 0,
      ok: false,
    } as unknown as Response;
    const res = await probe(loaded, key, env, {
      fetchImpl: asFetch(async () => opaque),
      lookupHost: PUBLIC_LOOKUP,
    });
    expect(res).toMatchObject({
      ok: false,
      code: 'http_error',
      httpStatus: 0,
    });
    expect(res?.message).toContain('redirect');
    expect(JSON.stringify(res)).not.toContain('sk-never-leak');
  });

  it('classifies timeout and TLS/network errors safely without echoing raw error messages', async () => {
    const env = { API_KEY: 'sk-secret-value' };
    const { loaded, key } = singleOpenAI(env);

    const timeoutRes = await probe(loaded, key, env, {
      fetchImpl: asFetch(async () => {
        const err = new Error('aborted');
        err.name = 'TimeoutError';
        throw err;
      }),
      lookupHost: PUBLIC_LOOKUP,
    });
    expect(timeoutRes).toMatchObject({ ok: false, code: 'timeout' });

    const tlsRes = await probe(loaded, key, env, {
      fetchImpl: asFetch(async () => {
        throw Object.assign(new Error('fetch failed for sk-secret-value'), {
          cause: { code: 'CERT_HAS_EXPIRED' },
        });
      }),
      lookupHost: PUBLIC_LOOKUP,
    });
    expect(tlsRes).toMatchObject({ ok: false, code: 'network_error' });
    expect(tlsRes?.message).toContain('CERT_HAS_EXPIRED');
    expect(JSON.stringify(tlsRes)).not.toContain('sk-secret-value');
  });

  it('times out a stalled DNS lookup before any request is sent', async () => {
    const env = { API_KEY: 'sk-dns-stall' };
    const { loaded, key } = singleOpenAI(env);
    const fetchMock = vi.fn();
    const startedAt = Date.now();
    const res = await probe(loaded, key, env, {
      timeoutMs: 25,
      fetchImpl: asFetch(fetchMock),
      lookupHost: () => new Promise<never>(() => {}),
    });
    expect(res).toMatchObject({
      ok: false,
      code: 'timeout',
      endpoint: 'https://api.example.com/v1/models',
    });
    expect(res?.message).toContain('resolving endpoint hostname');
    expect(fetchMock).not.toHaveBeenCalled();
    // Far below the 8s default budget, so ignoring timeoutMs cannot pass.
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it('settles promptly when the caller aborts mid-lookup', async () => {
    const env = { API_KEY: 'sk-dns-abort' };
    const { loaded, key } = singleOpenAI(env);
    const fetchMock = vi.fn();
    const controller = new AbortController();
    let markLookupStarted = () => {};
    const lookupStarted = new Promise<void>((resolve) => {
      markLookupStarted = () => resolve();
    });
    const pending = probe(loaded, key, env, {
      timeoutMs: 5_000,
      fetchImpl: asFetch(fetchMock),
      signal: controller.signal,
      lookupHost: () => {
        markLookupStarted();
        return new Promise<never>(() => {});
      },
    });
    await lookupStarted;
    controller.abort();
    // The abort unwinds the race in microtasks, so the macrotask sentinel
    // can only win if the caller signal was left out of that race.
    const outcome = await Promise.race([
      pending,
      new Promise<'hung'>((resolve) => {
        setTimeout(() => resolve('hung'), 0);
      }),
    ]);
    expect(outcome).not.toBe('hung');
    expect(outcome).toMatchObject({ ok: false, code: 'timeout' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('probes a real local HTTP server when allowPrivateBaseUrl is enabled', async () => {
    let seenAuth: string | undefined;
    let seenPath: string | undefined;
    const server = http.createServer((req, res) => {
      seenAuth = req.headers.authorization;
      seenPath = req.url;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [] }));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (!address || typeof address === 'string') {
      server.close();
      throw new Error('Failed to bind local server');
    }
    try {
      const baseUrl = `http://127.0.0.1:${address.port}/v1`;
      const env = { LOCAL_TOKEN: 'local-dev-key' };
      const { loaded, key } = singleOpenAI(env, {
        id: 'local-llm',
        baseUrl,
        envKey: 'LOCAL_TOKEN',
      });
      const res = await probe(loaded, key, env, { allowPrivateBaseUrl: true });
      expect(res).toMatchObject({
        ok: true,
        code: 'ok',
        httpStatus: 200,
        endpoint: `${baseUrl}/models`,
      });
      expect(seenPath).toBe('/v1/models');
      expect(seenAuth).toBe('Bearer local-dev-key');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
