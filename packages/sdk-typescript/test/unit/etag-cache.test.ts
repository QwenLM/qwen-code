/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { DaemonEtagCache } from '../../src/daemon/etag-cache.js';

function failOnError(res: Response): Promise<Error> {
  return Promise.resolve(new Error(`HTTP ${res.status}`));
}

describe('DaemonEtagCache', () => {
  it('discards in-flight writes that settle after clear()', async () => {
    const cache = new DaemonEtagCache(4);
    const prepared = cache.prepare('rest:http://daemon/capabilities');
    cache.clear();

    const value = await cache.handleResponse<{ v: number }>(
      new Response(JSON.stringify({ v: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"e1"' },
      }),
      prepared,
      failOnError,
    );
    expect(value).toEqual({ v: 1 });
    expect(
      cache.prepare('rest:http://daemon/capabilities').extraHeaders,
    ).toBeUndefined();
  });

  it('refreshes the stored validator when a 304 response carries a new ETag without clobbering newer concurrent writes', async () => {
    const cache = new DaemonEtagCache(4);
    const key = 'rest:http://daemon/capabilities';
    await cache.handleResponse(
      new Response(JSON.stringify({ v: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"e1"' },
      }),
      cache.prepare(key),
      failOnError,
    );

    const p1 = cache.prepare(key);
    expect(p1.extraHeaders).toEqual({ 'If-None-Match': '"e1"' });

    const r1 = await cache.handleResponse<{ v: number }>(
      new Response(null, { status: 304, headers: { ETag: '"e1-retagged"' } }),
      p1,
      failOnError,
    );
    expect(r1).toEqual({ v: 1 });
    expect(cache.prepare(key).extraHeaders).toEqual({
      'If-None-Match': '"e1-retagged"',
    });

    // Simulate a slow conditional request that started before a newer 200 landed.
    const slowPrepared = cache.prepare(key);
    await cache.handleResponse(
      new Response(JSON.stringify({ v: 2 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"e2"' },
      }),
      cache.prepare(key),
      failOnError,
    );

    const slowValue = await cache.handleResponse<{ v: number }>(
      new Response(null, { status: 304, headers: { ETag: '"stale-tag"' } }),
      slowPrepared,
      failOnError,
    );
    expect(slowValue).toEqual({ v: 1 });
    expect(cache.prepare(key).extraHeaders).toEqual({
      'If-None-Match': '"e2"',
    });
  });

  it('runs the caller validator on both 200 and 304 responses and does not cache rejected payloads', async () => {
    const cache = new DaemonEtagCache(4);
    const key = 'rest:http://daemon/capabilities';
    const requireFeatures = (value: unknown) => {
      if (
        !value ||
        typeof value !== 'object' ||
        !('features' in value) ||
        !Array.isArray((value as { features: unknown }).features)
      ) {
        throw new Error('invalid features');
      }
      return value as { features: string[] };
    };

    await expect(
      cache.handleResponse(
        new Response(JSON.stringify({ features: 'bad' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', ETag: '"bad"' },
        }),
        cache.prepare(key),
        failOnError,
        requireFeatures,
      ),
    ).rejects.toThrow('invalid features');
    expect(cache.prepare(key).extraHeaders).toBeUndefined();

    // Seed an entry without validation, then confirm 304 still invokes the validator.
    await cache.handleResponse(
      new Response(JSON.stringify({ features: 'still-bad' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"raw"' },
      }),
      cache.prepare(key),
      failOnError,
    );
    await expect(
      cache.handleResponse(
        new Response(null, { status: 304 }),
        cache.prepare(key),
        failOnError,
        requireFeatures,
      ),
    ).rejects.toThrow('invalid features');
  });

  it('evicts the least-recently-used entry when capacity is exceeded', async () => {
    const cache = new DaemonEtagCache(2);
    for (const [key, etag, val] of [
      ['k1', '"e1"', { id: 1 }],
      ['k2', '"e2"', { id: 2 }],
    ] as const) {
      await cache.handleResponse(
        new Response(JSON.stringify(val), {
          status: 200,
          headers: { 'Content-Type': 'application/json', ETag: etag },
        }),
        cache.prepare(key),
        failOnError,
      );
    }

    // Touch k1 via 304 so k2 becomes least-recently-used.
    await cache.handleResponse(
      new Response(null, { status: 304 }),
      cache.prepare('k1'),
      failOnError,
    );

    await cache.handleResponse(
      new Response(JSON.stringify({ id: 3 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"e3"' },
      }),
      cache.prepare('k3'),
      failOnError,
    );

    expect(cache.prepare('k1').extraHeaders).toEqual({
      'If-None-Match': '"e1"',
    });
    expect(cache.prepare('k2').extraHeaders).toBeUndefined();
    expect(cache.prepare('k3').extraHeaders).toEqual({
      'If-None-Match': '"e3"',
    });
  });
});
