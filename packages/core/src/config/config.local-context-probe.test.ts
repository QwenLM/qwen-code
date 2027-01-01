/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthType } from '../core/contentGenerator.js';
import { resetServerContextWindowProbeCacheForTesting } from '../providers/model-discovery.js';
import { Config } from './config.js';

vi.mock('../core/contentGenerator.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../core/contentGenerator.js')>();
  return {
    ...actual,
    createContentGenerator: vi.fn().mockResolvedValue({
      generateContent: vi.fn(),
      generateContentStream: vi.fn(),
      countTokens: vi.fn(),
      embedContent: vi.fn(),
    }),
  };
});

async function startMockServer(
  handler: http.RequestListener,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe('Config.refreshAuth local OpenAI-compatible context window probing (#13415)', () => {
  let activeClose: (() => Promise<void>) | undefined;

  afterEach(async () => {
    vi.useRealTimers();
    resetServerContextWindowProbeCacheForTesting();
    if (activeClose) {
      await activeClose();
      activeClose = undefined;
    }
  });

  const vllmConfig = (
    sessionId: string,
    baseUrl: string,
    apiKey = 'local-key',
  ) =>
    new Config({
      sessionId,
      targetDir: process.cwd(),
      cwd: process.cwd(),
      debugMode: false,
      model: 'Qwen/Qwen3.5-9B',
      authType: AuthType.USE_OPENAI,
      generationConfig: { apiKey, baseUrl },
      generationConfigSources: {
        model: { kind: 'cli', detail: '--model' },
        apiKey: { kind: 'env', envKey: 'OPENAI_API_KEY' },
        baseUrl: { kind: 'env', envKey: 'OPENAI_BASE_URL' },
      },
    });

  it('adopts llama.cpp /props n_ctx over /v1/models meta.n_ctx_train and inferred limits', async () => {
    const requests: string[] = [];
    const server = await startMockServer((req, res) => {
      requests.push(req.url ?? '');
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/v1/models') {
        res.end(
          JSON.stringify({
            data: [
              {
                id: 'Qwen/Qwen3.6-35B-A3B-Q4_K_M',
                meta: { n_ctx_train: 262_144 },
              },
            ],
          }),
        );
        return;
      }
      if (req.url === '/props') {
        res.end(
          JSON.stringify({
            default_generation_settings: { n_ctx: 65_536 },
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    activeClose = server.close;

    const config = new Config({
      sessionId: 'local-probe-llama-cpp',
      targetDir: process.cwd(),
      cwd: process.cwd(),
      debugMode: false,
      model: 'Qwen/Qwen3.6-35B-A3B-Q4_K_M',
      authType: AuthType.USE_OPENAI,
      generationConfig: {
        apiKey: 'local-key',
        baseUrl: server.baseUrl,
      },
      generationConfigSources: {
        model: { kind: 'cli', detail: '--model' },
        apiKey: { kind: 'env', envKey: 'OPENAI_API_KEY' },
        baseUrl: { kind: 'env', envKey: 'OPENAI_BASE_URL' },
      },
    });

    await config.refreshAuth(AuthType.USE_OPENAI);

    expect(requests).toEqual(['/v1/models', '/props']);
    expect(config.getContentGeneratorConfig().contextWindowSize).toBe(65_536);
    expect(config.getModelContextWindowSize()).toBe(65_536);
    expect(
      config.getContentGeneratorConfigSources()['contextWindowSize'],
    ).toEqual({
      kind: 'computed',
      detail: 'probed from server',
    });
  });

  it('adopts vLLM /v1/models max_model_len without requesting /props', async () => {
    const requests: string[] = [];
    const server = await startMockServer((req, res) => {
      requests.push(req.url ?? '');
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/v1/models') {
        res.end(
          JSON.stringify({
            data: [{ id: 'Qwen/Qwen3.5-9B', max_model_len: 131_072 }],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    activeClose = server.close;

    const config = new Config({
      sessionId: 'local-probe-vllm',
      targetDir: process.cwd(),
      cwd: process.cwd(),
      debugMode: false,
      model: 'Qwen/Qwen3.5-9B',
      authType: AuthType.USE_OPENAI,
      generationConfig: {
        apiKey: 'local-key',
        baseUrl: server.baseUrl,
      },
      generationConfigSources: {
        model: { kind: 'cli', detail: '--model' },
        apiKey: { kind: 'env', envKey: 'OPENAI_API_KEY' },
        baseUrl: { kind: 'env', envKey: 'OPENAI_BASE_URL' },
      },
    });

    await config.refreshAuth(AuthType.USE_OPENAI);

    expect(requests).toEqual(['/v1/models']);
    expect(config.getContentGeneratorConfig().contextWindowSize).toBe(131_072);
  });

  it('preserves an explicit user contextWindowSize without probing the server', async () => {
    const requests: string[] = [];
    const server = await startMockServer((req, res) => {
      requests.push(req.url ?? '');
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          data: [{ id: 'Qwen/Qwen3.6-35B-A3B-Q4_K_M', max_model_len: 131_072 }],
        }),
      );
    });
    activeClose = server.close;

    const config = new Config({
      sessionId: 'local-probe-explicit-override',
      targetDir: process.cwd(),
      cwd: process.cwd(),
      debugMode: false,
      model: 'Qwen/Qwen3.6-35B-A3B-Q4_K_M',
      authType: AuthType.USE_OPENAI,
      generationConfig: {
        apiKey: 'local-key',
        baseUrl: server.baseUrl,
        contextWindowSize: 32_768,
      },
      generationConfigSources: {
        model: { kind: 'cli', detail: '--model' },
        apiKey: { kind: 'env', envKey: 'OPENAI_API_KEY' },
        baseUrl: { kind: 'env', envKey: 'OPENAI_BASE_URL' },
        contextWindowSize: {
          kind: 'settings',
          settingsPath: 'model.generationConfig.contextWindowSize',
        },
      },
    });

    await config.refreshAuth(AuthType.USE_OPENAI);

    expect(requests).toEqual([]);
    expect(config.getContentGeneratorConfig().contextWindowSize).toBe(32_768);
  });

  it('preserves a supplied contextWindowSize that carries no source metadata', async () => {
    const requests: string[] = [];
    const server = await startMockServer((req, res) => {
      requests.push(req.url ?? '');
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          data: [{ id: 'Qwen/Qwen3.6-35B-A3B-Q4_K_M', max_model_len: 131_072 }],
        }),
      );
    });
    activeClose = server.close;

    const config = new Config({
      sessionId: 'local-probe-unlabeled-override',
      targetDir: process.cwd(),
      cwd: process.cwd(),
      debugMode: false,
      model: 'Qwen/Qwen3.6-35B-A3B-Q4_K_M',
      authType: AuthType.USE_OPENAI,
      generationConfig: {
        apiKey: 'local-key',
        baseUrl: server.baseUrl,
        contextWindowSize: 32_768,
      },
      generationConfigSources: {
        model: { kind: 'cli', detail: '--model' },
        apiKey: { kind: 'env', envKey: 'OPENAI_API_KEY' },
        baseUrl: { kind: 'env', envKey: 'OPENAI_BASE_URL' },
      },
    });

    await config.refreshAuth(AuthType.USE_OPENAI);

    expect(requests).toEqual([]);
    expect(config.getContentGeneratorConfig().contextWindowSize).toBe(32_768);
  });

  it('reuses a server answer across auth refreshes for a minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const requests: string[] = [];
    const server = await startMockServer((req, res) => {
      requests.push(req.url ?? '');
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          data: [{ id: 'Qwen/Qwen3.5-9B', max_model_len: 131_072 }],
        }),
      );
    });
    activeClose = server.close;

    const first = vllmConfig('local-probe-cache-a', server.baseUrl);
    const second = vllmConfig('local-probe-cache-b', server.baseUrl);
    await Promise.all([
      first.refreshAuth(AuthType.USE_OPENAI),
      second.refreshAuth(AuthType.USE_OPENAI),
    ]);
    vi.advanceTimersByTime(59_000);
    const third = vllmConfig('local-probe-cache-c', server.baseUrl);
    await third.refreshAuth(AuthType.USE_OPENAI);

    expect(requests).toEqual(['/v1/models']);
    for (const config of [first, second, third]) {
      expect(config.getContentGeneratorConfig().contextWindowSize).toBe(
        131_072,
      );
    }

    vi.advanceTimersByTime(2_000);
    await vllmConfig('local-probe-cache-d', server.baseUrl).refreshAuth(
      AuthType.USE_OPENAI,
    );
    expect(requests).toEqual(['/v1/models', '/v1/models']);
  });

  it('probes again after a probe that never reached the server', async () => {
    const requests: string[] = [];
    const handler: http.RequestListener = (req, res) => {
      requests.push(req.url ?? '');
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          data: [{ id: 'Qwen/Qwen3.5-9B', max_model_len: 131_072 }],
        }),
      );
    };
    const stopped = await startMockServer(handler);
    await stopped.close();

    const before = vllmConfig('local-probe-down', stopped.baseUrl);
    await before.refreshAuth(AuthType.USE_OPENAI);
    expect(before.getContentGeneratorConfig().contextWindowSize).not.toBe(
      131_072,
    );

    const server = http.createServer(handler);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(Number(new URL(stopped.baseUrl).port), '127.0.0.1', () =>
        resolve(),
      );
    });
    activeClose = () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });

    const after = vllmConfig('local-probe-up', stopped.baseUrl);
    await after.refreshAuth(AuthType.USE_OPENAI);
    expect(requests).toEqual(['/v1/models']);
    expect(after.getContentGeneratorConfig().contextWindowSize).toBe(131_072);
  });

  const transientAnswers: Array<[string, (res: http.ServerResponse) => void]> =
    [
      ['a server error', (res) => res.writeHead(503).end('{}')],
      ['a rate limit', (res) => res.writeHead(429).end('{}')],
      [
        'a redirect to another host',
        (res) =>
          res.writeHead(302, { Location: 'http://example.invalid/' }).end(),
      ],
    ];

  it.each(transientAnswers)(
    'probes again after %s',
    async (_answer, transient) => {
      const requests: string[] = [];
      let ready = false;
      const server = await startMockServer((req, res) => {
        requests.push(req.url ?? '');
        if (!ready) return transient(res);
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            data: [{ id: 'Qwen/Qwen3.5-9B', max_model_len: 131_072 }],
          }),
        );
      });
      activeClose = server.close;

      await vllmConfig('local-probe-transient', server.baseUrl).refreshAuth(
        AuthType.USE_OPENAI,
      );
      ready = true;
      const after = vllmConfig('local-probe-recovered', server.baseUrl);
      await after.refreshAuth(AuthType.USE_OPENAI);

      expect(requests).toEqual(['/v1/models', '/props', '/v1/models']);
      expect(after.getContentGeneratorConfig().contextWindowSize).toBe(131_072);
    },
  );

  it('keeps answers for different API keys apart', async () => {
    const keys: Array<string | undefined> = [];
    const server = await startMockServer((req, res) => {
      keys.push(req.headers.authorization);
      const window =
        req.headers.authorization === 'Bearer key-a' ? 131_072 : 65_536;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          data: [{ id: 'Qwen/Qwen3.5-9B', max_model_len: window }],
        }),
      );
    });
    activeClose = server.close;

    const first = vllmConfig('local-probe-key-a', server.baseUrl, 'key-a');
    const second = vllmConfig('local-probe-key-b', server.baseUrl, 'key-b');
    await first.refreshAuth(AuthType.USE_OPENAI);
    await second.refreshAuth(AuthType.USE_OPENAI);

    expect(keys).toEqual(['Bearer key-a', 'Bearer key-b']);
    expect(first.getContentGeneratorConfig().contextWindowSize).toBe(131_072);
    expect(second.getContentGeneratorConfig().contextWindowSize).toBe(65_536);
  });

  it('falls back to 256K instead of commercial 1M when local server exposes no context metadata', async () => {
    const server = await startMockServer((_req, res) => {
      res.statusCode = 404;
      res.end('{}');
    });
    activeClose = server.close;

    const config = new Config({
      sessionId: 'local-probe-fallback',
      targetDir: process.cwd(),
      cwd: process.cwd(),
      debugMode: false,
      model: 'Qwen/Qwen3.6-35B-A3B-Q4_K_M',
      authType: AuthType.USE_OPENAI,
      generationConfig: {
        apiKey: 'local-key',
        baseUrl: server.baseUrl,
      },
      generationConfigSources: {
        model: { kind: 'cli', detail: '--model' },
        apiKey: { kind: 'env', envKey: 'OPENAI_API_KEY' },
        baseUrl: { kind: 'env', envKey: 'OPENAI_BASE_URL' },
      },
    });

    await config.refreshAuth(AuthType.USE_OPENAI);

    expect(config.getModelContextWindowSize()).toBe(262_144);
  });
});
