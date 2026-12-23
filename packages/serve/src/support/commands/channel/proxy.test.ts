/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  agentCtor: vi.fn(),
  destroy: vi.fn(async () => undefined),
}));

vi.mock('undici', () => ({
  EnvHttpProxyAgent: class {
    constructor(options: unknown) {
      mocks.agentCtor(options);
    }

    destroy(): Promise<void> {
      return mocks.destroy();
    }
  },
}));

import { createScopedProxyFetch } from './proxy.js';

describe('createScopedProxyFetch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('passes the scoped proxy dispatcher to fetch and destroys it after buffering the response', async () => {
    const fakeFetch = vi.fn(
      async () =>
        new Response('{"ok":true}', {
          status: 201,
          headers: {
            'content-type': 'application/json',
            'content-encoding': 'gzip',
            'content-length': '999',
          },
        }),
    );
    vi.stubGlobal('fetch', fakeFetch);
    const proxied = createScopedProxyFetch('http://proxy.internal:8080');
    const signal = new AbortController().signal;

    const response = await proxied('https://gitlab.example/api/v4/user', {
      method: 'POST',
      headers: { 'PRIVATE-TOKEN': 'glpat-secret' },
      body: 'payload',
      signal,
    });

    expect(mocks.agentCtor).toHaveBeenCalledWith({
      httpProxy: 'http://proxy.internal:8080',
      httpsProxy: 'http://proxy.internal:8080',
    });
    expect(fakeFetch).toHaveBeenCalledTimes(1);
    const [input, init] = fakeFetch.mock.calls[0] as unknown as [
      string,
      Record<string, unknown>,
    ];
    expect(input).toBe('https://gitlab.example/api/v4/user');
    expect(init).toMatchObject({
      method: 'POST',
      headers: { 'PRIVATE-TOKEN': 'glpat-secret' },
      body: 'payload',
      signal,
      redirect: 'error',
    });
    expect(init['dispatcher']).toBeDefined();
    expect(mocks.destroy).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(201);
    expect(response.headers.get('content-encoding')).toBeNull();
    expect(response.headers.get('content-length')).toBeNull();
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(await response.json()).toEqual({ ok: true });
  });

  it('destroys the dispatcher when fetch fails', async () => {
    const failure = new Error('network down');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw failure;
      }),
    );
    const proxied = createScopedProxyFetch('http://proxy.internal:8080');
    await expect(proxied('https://gitlab.example/api/v4/user')).rejects.toBe(
      failure,
    );
    expect(mocks.agentCtor).toHaveBeenCalledTimes(1);
    expect(mocks.destroy).toHaveBeenCalledTimes(1);
  });

  it('still returns a buffered response when dispatcher.destroy rejects', async () => {
    mocks.destroy.mockRejectedValueOnce(new Error('socket destroy failed'));
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{"ok":true}', { status: 201 })),
    );
    const proxied = createScopedProxyFetch('http://proxy.internal:8080');
    const response = await proxied('https://gitlab.example/api/v4/user');
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ ok: true });
    expect(mocks.destroy).toHaveBeenCalledTimes(1);
  });

  it('preserves null-body responses (204) without reading a body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    const proxied = createScopedProxyFetch('http://proxy.internal:8080');
    const response = await proxied('https://gitlab.example/api/v4/user');
    expect(response.status).toBe(204);
    expect(response.body).toBeNull();
    expect(await response.text()).toBe('');
    expect(mocks.destroy).toHaveBeenCalledTimes(1);
  });
});
