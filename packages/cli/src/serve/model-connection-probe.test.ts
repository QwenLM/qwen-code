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
import { probeModelConfigurationConnection } from './model-connection-probe.js';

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

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-probe-home-'));
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-probe-ws-'));
  });

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it('returns undefined for an unknown key', async () => {
    writeUser({ modelProviders: { openai: [{ id: 'gpt-4o' }] } });
    const fetchMock = vi.fn();
    const res = await probeModelConfigurationConnection(
      loadSnapshot(),
      'f'.repeat(64),
      {
        env: {},
        allowPrivateBaseUrl: false,
        fetchImpl: fetchMock as unknown as typeof fetch,
      },
    );
    expect(res).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('short-circuits with missing_credential and zero network calls when envKey is absent in target env', async () => {
    process.env['ONLY_IN_PROCESS_ENV'] = 'should-not-be-read';
    try {
      writeUser({
        modelProviders: {
          openai: [
            {
              id: 'gpt-4o',
              baseUrl: 'https://api.example.com/v1',
              envKey: 'ONLY_IN_PROCESS_ENV',
            },
          ],
        },
      });
      const loaded = loadSnapshot();
      const key = listModelConfigurations(loaded)[0]!.key;
      const fetchMock = vi.fn();
      const res = await probeModelConfigurationConnection(loaded, key, {
        env: {},
        allowPrivateBaseUrl: false,
        fetchImpl: fetchMock as unknown as typeof fetch,
      });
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

    const localRes = await probeModelConfigurationConnection(
      loaded,
      configs.find((c) => c.modelId === 'local-m')!.key,
      {
        env,
        allowPrivateBaseUrl: false,
        fetchImpl: fetchMock as unknown as typeof fetch,
      },
    );
    expect(localRes).toMatchObject({ ok: false, code: 'blocked_host' });

    const rebindRes = await probeModelConfigurationConnection(
      loaded,
      configs.find((c) => c.modelId === 'rebind-m')!.key,
      {
        env,
        allowPrivateBaseUrl: false,
        fetchImpl: fetchMock as unknown as typeof fetch,
        lookupHost: async () => [{ address: '169.254.169.254' }],
      },
    );
    expect(rebindRes).toMatchObject({ ok: false, code: 'blocked_host' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects credential-bearing baseUrl without leaking embedded credentials', async () => {
    writeUser({
      modelProviders: {
        openai: [
          {
            id: 'cred-m',
            baseUrl: 'https://user:super-secret@api.example.com/v1?token=leak',
            envKey: 'K',
          },
        ],
      },
    });
    const env = { K: 'sk-real-secret' };
    const loaded = loadSnapshot(env);
    const key = listModelConfigurations(loaded)[0]!.key;
    const fetchMock = vi.fn();
    const res = await probeModelConfigurationConnection(loaded, key, {
      env,
      allowPrivateBaseUrl: false,
      fetchImpl: fetchMock as unknown as typeof fetch,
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
      modelProviders: {
        openai: [{ id: 'gpt-4o' }],
      },
    });
    const loaded = loadSnapshot();
    const key = listModelConfigurations(loaded)[0]!.key;
    const fetchMock = vi.fn();
    const res = await probeModelConfigurationConnection(loaded, key, {
      env: {},
      allowPrivateBaseUrl: false,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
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
    const configs = listModelConfigurations(loaded);
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response('{}', { status: 200 });
    });

    for (const cfg of configs) {
      const res = await probeModelConfigurationConnection(loaded, cfg.key, {
        env,
        allowPrivateBaseUrl: false,
        fetchImpl: fetchMock as unknown as typeof fetch,
        lookupHost: async () => [{ address: '93.184.216.34' }],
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
      writeUser({
        modelProviders: {
          openai: [
            {
              id: 'gpt-4o',
              baseUrl: 'https://api.example.com/v1',
              envKey: 'API_KEY',
            },
          ],
        },
      });
      const env = { API_KEY: 'sk-never-leak' };
      const loaded = loadSnapshot(env);
      const key = listModelConfigurations(loaded)[0]!.key;
      const res = await probeModelConfigurationConnection(loaded, key, {
        env,
        allowPrivateBaseUrl: false,
        fetchImpl: (async () =>
          new Response('sk-never-leak', { status })) as unknown as typeof fetch,
        lookupHost: async () => [{ address: '93.184.216.34' }],
      });
      expect(res).toMatchObject({
        ok: false,
        code: expectedCode,
        httpStatus: status,
      });
      expect(JSON.stringify(res)).not.toContain('sk-never-leak');
    },
  );

  it('classifies timeout and TLS/network errors safely without echoing raw error messages', async () => {
    writeUser({
      modelProviders: {
        openai: [
          {
            id: 'gpt-4o',
            baseUrl: 'https://api.example.com/v1',
            envKey: 'API_KEY',
          },
        ],
      },
    });
    const env = { API_KEY: 'sk-secret-value' };
    const loaded = loadSnapshot(env);
    const key = listModelConfigurations(loaded)[0]!.key;

    const timeoutRes = await probeModelConfigurationConnection(loaded, key, {
      env,
      allowPrivateBaseUrl: false,
      fetchImpl: (async () => {
        const err = new Error('aborted');
        err.name = 'TimeoutError';
        throw err;
      }) as unknown as typeof fetch,
      lookupHost: async () => [{ address: '93.184.216.34' }],
    });
    expect(timeoutRes).toMatchObject({ ok: false, code: 'timeout' });

    const tlsRes = await probeModelConfigurationConnection(loaded, key, {
      env,
      allowPrivateBaseUrl: false,
      fetchImpl: (async () => {
        const err = Object.assign(
          new Error('fetch failed for sk-secret-value'),
          { cause: { code: 'CERT_HAS_EXPIRED' } },
        );
        throw err;
      }) as unknown as typeof fetch,
      lookupHost: async () => [{ address: '93.184.216.34' }],
    });
    expect(tlsRes).toMatchObject({ ok: false, code: 'network_error' });
    expect(tlsRes?.message).toContain('CERT_HAS_EXPIRED');
    expect(JSON.stringify(tlsRes)).not.toContain('sk-secret-value');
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
      writeUser({
        modelProviders: {
          openai: [{ id: 'local-llm', baseUrl, envKey: 'LOCAL_TOKEN' }],
        },
      });
      const env = { LOCAL_TOKEN: 'local-dev-key' };
      const loaded = loadSnapshot(env);
      const key = listModelConfigurations(loaded)[0]!.key;
      const res = await probeModelConfigurationConnection(loaded, key, {
        env,
        allowPrivateBaseUrl: true,
      });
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
