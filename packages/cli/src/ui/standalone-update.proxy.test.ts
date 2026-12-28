/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performStandaloneUpdate } from './standalone-update.js';

const mockFetch = vi.hoisted(() => vi.fn());
const createdAgents = vi.hoisted(
  () =>
    [] as Array<{
      options: Record<string, unknown>;
      close: ReturnType<typeof vi.fn>;
    }>,
);

const FakeEnvHttpProxyAgent = vi.hoisted(
  () =>
    class FakeEnvHttpProxyAgent {
      readonly options: Record<string, unknown>;
      readonly close = vi.fn().mockResolvedValue(undefined);
      constructor(options: Record<string, unknown>) {
        this.options = options;
        createdAgents.push(this);
      }
    },
);

const undiciShape = vi.hoisted(() => ({ hasEnvHttpProxyAgent: true }));

vi.mock('@qwen-code/serve/support/utils/load-undici.js', () => ({
  loadUndici: async () => ({
    fetch: mockFetch,
    ...(undiciShape.hasEnvHttpProxyAgent
      ? { EnvHttpProxyAgent: FakeEnvHttpProxyAgent }
      : {}),
  }),
}));

describe('standalone-update proxy environment support', () => {
  let testRoot: string;
  let standaloneDir: string;

  beforeEach(() => {
    testRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-update-proxy-test-'),
    );
    standaloneDir = path.join(testRoot, 'installed');
    fs.mkdirSync(standaloneDir, { recursive: true });
    fs.writeFileSync(
      path.join(standaloneDir, 'manifest.json'),
      JSON.stringify({
        runtime: 'bun',
        flavor: 'bun-aot-preview',
        target: 'linux-arm64',
        version: '0.30.8',
      }),
    );
    vi.stubEnv('HOME', testRoot);
    vi.stubEnv('QWEN_UPDATE_BASE_URL', undefined);
    vi.stubEnv('QWEN_REQUIRE_SIGNATURE', undefined);
    vi.stubEnv('HTTP_PROXY', undefined);
    vi.stubEnv('http_proxy', undefined);
    vi.stubEnv('HTTPS_PROXY', undefined);
    vi.stubEnv('https_proxy', undefined);
    vi.stubEnv('NO_PROXY', undefined);
    vi.stubEnv('no_proxy', undefined);
    mockFetch.mockReset();
    createdAgents.length = 0;
    undiciShape.hasEnvHttpProxyAgent = true;
  });

  afterEach(() => {
    fs.rmSync(testRoot, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it('omits dispatcher when no proxy environment variables are set', async () => {
    mockFetch.mockImplementation(async () => new Response('', { status: 404 }));

    await expect(
      performStandaloneUpdate(standaloneDir, '0.31.1'),
    ).rejects.toThrow('HTTP 404');

    expect(createdAgents).toHaveLength(0);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    const [, init] = mockFetch.mock.calls[0] as [
      string,
      Record<string, unknown>,
    ];
    expect(init).not.toHaveProperty('dispatcher');
  });

  it('routes downloads through a normalized EnvHttpProxyAgent when HTTPS_PROXY and NO_PROXY are set', async () => {
    vi.stubEnv('HTTPS_PROXY', '127.0.0.1:7890');
    vi.stubEnv('NO_PROXY', 'localhost,127.0.0.1');
    mockFetch.mockImplementation(async () => new Response('', { status: 503 }));

    await expect(
      performStandaloneUpdate(standaloneDir, '0.31.1'),
    ).rejects.toThrow('HTTP 503');
    await expect(
      performStandaloneUpdate(standaloneDir, '0.31.1'),
    ).rejects.toThrow('HTTP 503');

    // Reuses the cached dispatcher while proxy env vars remain unchanged.
    expect(createdAgents).toHaveLength(1);
    expect(createdAgents[0]?.options).toEqual({
      httpProxy: 'http://127.0.0.1:7890',
      httpsProxy: 'http://127.0.0.1:7890',
      noProxy: 'localhost,127.0.0.1',
      headersTimeout: 0,
      bodyTimeout: 0,
    });
    expect(mockFetch).toHaveBeenCalledTimes(4);
    for (const [, init] of mockFetch.mock.calls) {
      expect(init).toMatchObject({ dispatcher: createdAgents[0] });
    }
  });

  it('falls back to HTTP_PROXY for HTTPS requests and closes the previous dispatcher on env change', async () => {
    vi.stubEnv('HTTP_PROXY', 'http://proxy-a.local:8080');
    mockFetch.mockImplementation(async () => new Response('', { status: 502 }));

    await expect(
      performStandaloneUpdate(standaloneDir, '0.31.1'),
    ).rejects.toThrow('HTTP 502');

    const firstAgent = createdAgents[0];
    expect(firstAgent?.options).toEqual({
      httpProxy: 'http://proxy-a.local:8080',
      httpsProxy: 'http://proxy-a.local:8080',
      headersTimeout: 0,
      bodyTimeout: 0,
    });

    vi.stubEnv('HTTP_PROXY', 'http://proxy-b.local:8080');
    await expect(
      performStandaloneUpdate(standaloneDir, '0.31.1'),
    ).rejects.toThrow('HTTP 502');

    expect(createdAgents).toHaveLength(2);
    expect(firstAgent?.close).toHaveBeenCalledTimes(1);
    expect(createdAgents[1]?.options).toEqual({
      httpProxy: 'http://proxy-b.local:8080',
      httpsProxy: 'http://proxy-b.local:8080',
      headersTimeout: 0,
      bodyTimeout: 0,
    });
  });

  it('surfaces a clear error for unsupported SOCKS proxy URLs without calling fetch', async () => {
    vi.stubEnv('HTTPS_PROXY', 'socks5://127.0.0.1:1080');

    await expect(
      performStandaloneUpdate(standaloneDir, '0.31.1'),
    ).rejects.toThrow(/SOCKS proxy is not supported/i);

    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('downloads directly when NO_PROXY excludes the target, even for a SOCKS proxy', async () => {
    vi.stubEnv('HTTPS_PROXY', 'socks5://127.0.0.1:1080');
    vi.stubEnv('NO_PROXY', '*');
    mockFetch.mockImplementation(async () => new Response('', { status: 404 }));

    await expect(
      performStandaloneUpdate(standaloneDir, '0.31.1'),
    ).rejects.toThrow('HTTP 404');

    expect(createdAgents).toHaveLength(0);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    const [, init] = mockFetch.mock.calls[0] as [
      string,
      Record<string, unknown>,
    ];
    expect(init).not.toHaveProperty('dispatcher');
  });

  it('ignores an unused SOCKS HTTP_PROXY when a valid HTTPS_PROXY is set', async () => {
    vi.stubEnv('HTTP_PROXY', 'socks5://127.0.0.1:1080');
    vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:3128');
    mockFetch.mockImplementation(async () => new Response('', { status: 404 }));

    await expect(
      performStandaloneUpdate(standaloneDir, '0.31.1'),
    ).rejects.toThrow('HTTP 404');

    expect(createdAgents).toHaveLength(1);
    // Both keys carry the resolved proxy so the agent never falls back to the
    // rejected SOCKS value in the environment.
    expect(createdAgents[0]?.options).toEqual({
      httpProxy: 'http://127.0.0.1:3128',
      httpsProxy: 'http://127.0.0.1:3128',
      headersTimeout: 0,
      bodyTimeout: 0,
    });
    expect(mockFetch.mock.calls[0]?.[1]).toMatchObject({
      dispatcher: createdAgents[0],
    });
  });

  it('closes the previous dispatcher when only NO_PROXY changes', async () => {
    vi.stubEnv('HTTPS_PROXY', '127.0.0.1:7890');
    vi.stubEnv('NO_PROXY', 'localhost');
    mockFetch.mockImplementation(async () => new Response('', { status: 503 }));

    await expect(
      performStandaloneUpdate(standaloneDir, '0.31.1'),
    ).rejects.toThrow('HTTP 503');

    const firstAgent = createdAgents[0];
    vi.stubEnv('NO_PROXY', 'example.com');
    await expect(
      performStandaloneUpdate(standaloneDir, '0.31.1'),
    ).rejects.toThrow('HTTP 503');

    expect(createdAgents).toHaveLength(2);
    expect(firstAgent?.close).toHaveBeenCalledTimes(1);
    expect(createdAgents[1]?.options).toMatchObject({
      httpsProxy: 'http://127.0.0.1:7890',
      noProxy: 'example.com',
    });
  });

  it('downloads directly when EnvHttpProxyAgent is unavailable', async () => {
    vi.stubEnv('HTTPS_PROXY', '127.0.0.1:7890');
    undiciShape.hasEnvHttpProxyAgent = false;
    mockFetch.mockImplementation(async () => new Response('', { status: 404 }));

    await expect(
      performStandaloneUpdate(standaloneDir, '0.31.1'),
    ).rejects.toThrow('HTTP 404');

    expect(createdAgents).toHaveLength(0);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    const [, init] = mockFetch.mock.calls[0] as [
      string,
      Record<string, unknown>,
    ];
    expect(init).not.toHaveProperty('dispatcher');
  });
});
