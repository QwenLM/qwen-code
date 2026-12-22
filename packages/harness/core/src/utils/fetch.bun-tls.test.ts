/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _resetBunRuntimeCacheForTesting,
  clearGlobalProxy,
  proxiedFetch,
  setGlobalProxy,
  withFetchTimeouts,
} from './fetch.js';

vi.mock('./certificate-store.js', () => ({
  getCertificateAuthorities: () => ['bundled-ca', 'system-ca'],
}));

describe('Bun native fetch TLS', () => {
  const nativeFetch = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.stubGlobal('Bun', {});
    _resetBunRuntimeCacheForTesting();
    vi.stubEnv('NO_PROXY', '');
    vi.stubEnv('no_proxy', '');
    vi.stubGlobal('fetch', nativeFetch.mockResolvedValue(new Response('ok')));
  });

  afterEach(() => {
    clearGlobalProxy();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    _resetBunRuntimeCacheForTesting();
  });

  it('forwards resolved CA authorities into Bun native direct and proxied fetch', async () => {
    await proxiedFetch('https://example.com/direct', { method: 'GET' });
    expect(nativeFetch).toHaveBeenLastCalledWith('https://example.com/direct', {
      method: 'GET',
      tls: { ca: ['bundled-ca', 'system-ca'] },
    });

    setGlobalProxy('http://proxy.example.com:8080');
    await proxiedFetch('https://example.com/proxied', { method: 'POST' });
    expect(nativeFetch).toHaveBeenLastCalledWith(
      'https://example.com/proxied',
      {
        method: 'POST',
        proxy: 'http://proxy.example.com:8080',
        tls: { ca: ['bundled-ca', 'system-ca'] },
      },
    );
  });

  it('preserves caller-provided tls options and explicit tls.ca on Bun native fetch', async () => {
    await proxiedFetch('https://example.com/merge', {
      tls: { rejectUnauthorized: false },
    } as RequestInit);
    expect(nativeFetch).toHaveBeenLastCalledWith('https://example.com/merge', {
      tls: {
        rejectUnauthorized: false,
        ca: ['bundled-ca', 'system-ca'],
      },
    });

    await proxiedFetch('https://example.com/override', {
      tls: { ca: ['caller-pinned-ca'] },
    } as RequestInit);
    expect(nativeFetch).toHaveBeenLastCalledWith(
      'https://example.com/override',
      {
        tls: { ca: ['caller-pinned-ca'] },
      },
    );
  });

  it('forwards resolved CA authorities on timeout-armed Bun native fetch requests', async () => {
    await proxiedFetch(
      'https://example.com/timed',
      withFetchTimeouts(
        { method: 'POST' },
        { requestTimeoutMs: 5_000, bodyIdleTimeoutMs: 5_000 },
      ),
    );

    expect(nativeFetch).toHaveBeenLastCalledWith(
      'https://example.com/timed',
      expect.objectContaining({
        method: 'POST',
        timeout: false,
        signal: expect.any(AbortSignal),
        tls: { ca: ['bundled-ca', 'system-ca'] },
      }),
    );
  });
});
