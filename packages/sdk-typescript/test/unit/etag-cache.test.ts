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

  it('isolates retained payloads from caller mutations on both 200 writes and 304 replays', async () => {
    const cache = new DaemonEtagCache(4);
    const key = 'rest:http://daemon/capabilities';

    const first = await cache.handleResponse<{ items: string[] }>(
      new Response(JSON.stringify({ items: ['a'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"e1"' },
      }),
      cache.prepare(key),
      failOnError,
    );
    // Mutating the 200-returned object must not poison the stored entry.
    first.items.push('mutated-after-200');

    const second = await cache.handleResponse<{ items: string[] }>(
      new Response(null, { status: 304 }),
      cache.prepare(key),
      failOnError,
    );
    expect(second).toEqual({ items: ['a'] });

    // Mutating the 304-returned object must not poison subsequent 304 replays.
    second.items.push('mutated-after-304');
    const third = await cache.handleResponse<{ items: string[] }>(
      new Response(null, { status: 304 }),
      cache.prepare(key),
      failOnError,
    );
    expect(third).toEqual({ items: ['a'] });
  });

  it('evicts the cached validator on non-ok errors, untagged 200s, and rejects unsolicited 304 without clobbering newer entries', async () => {
    const cache = new DaemonEtagCache(4);
    const key = 'rest:http://daemon/capabilities';

    // Unsolicited 304 with no cached entry rejects through failOnError.
    await expect(
      cache.handleResponse(
        new Response(null, { status: 304 }),
        cache.prepare(key),
        failOnError,
      ),
    ).rejects.toThrow('HTTP 304');

    // Prime an entry, then confirm a non-ok response clears its validator.
    await cache.handleResponse(
      new Response(JSON.stringify({ v: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"e1"' },
      }),
      cache.prepare(key),
      failOnError,
    );
    const preparedBeforeErr = cache.prepare(key);
    expect(preparedBeforeErr.extraHeaders).toEqual({
      'If-None-Match': '"e1"',
    });

    await expect(
      cache.handleResponse(
        new Response('unavailable', { status: 503 }),
        preparedBeforeErr,
        failOnError,
      ),
    ).rejects.toThrow('HTTP 503');
    expect(cache.prepare(key).extraHeaders).toBeUndefined();

    // A stale in-flight error must NOT evict a newer 200 entry that landed meanwhile.
    await cache.handleResponse(
      new Response(JSON.stringify({ v: 2 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"e2"' },
      }),
      cache.prepare(key),
      failOnError,
    );
    const stalePrepared = cache.prepare(key);
    await cache.handleResponse(
      new Response(JSON.stringify({ v: 3 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"e3"' },
      }),
      cache.prepare(key),
      failOnError,
    );
    await expect(
      cache.handleResponse(
        new Response('stale failure', { status: 500 }),
        stalePrepared,
        failOnError,
      ),
    ).rejects.toThrow('HTTP 500');
    expect(cache.prepare(key).extraHeaders).toEqual({
      'If-None-Match': '"e3"',
    });

    // A 200 response with no ETag clears the retained validator.
    await cache.handleResponse(
      new Response(JSON.stringify({ v: 4 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
      cache.prepare(key),
      failOnError,
    );
    expect(cache.prepare(key).extraHeaders).toBeUndefined();

    // A 200 with malformed JSON or a failing validator clears the stale validator
    // (the server already answered 200, not 304) without clobbering newer entries.
    await cache.handleResponse(
      new Response(JSON.stringify({ v: 5 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"e5"' },
      }),
      cache.prepare(key),
      failOnError,
    );
    await expect(
      cache.handleResponse(
        new Response('<html>not json</html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html', ETag: '"e-html"' },
        }),
        cache.prepare(key),
        failOnError,
      ),
    ).rejects.toThrow();
    expect(cache.prepare(key).extraHeaders).toBeUndefined();

    await cache.handleResponse(
      new Response(JSON.stringify({ v: 6 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"e6"' },
      }),
      cache.prepare(key),
      failOnError,
    );
    await expect(
      cache.handleResponse(
        new Response(JSON.stringify({ v: 7 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', ETag: '"e7"' },
        }),
        cache.prepare(key),
        failOnError,
        () => {
          throw new Error('schema mismatch');
        },
      ),
    ).rejects.toThrow('schema mismatch');
    expect(cache.prepare(key).extraHeaders).toBeUndefined();

    // Concurrent protection: a stale in-flight malformed-JSON or failing-validator
    // 200 must NOT evict a newer 200 entry that landed meanwhile.
    await cache.handleResponse(
      new Response(JSON.stringify({ v: 8 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"e8"' },
      }),
      cache.prepare(key),
      failOnError,
    );
    const staleParsePrepared = cache.prepare(key);
    const staleValidatePrepared = cache.prepare(key);
    await cache.handleResponse(
      new Response(JSON.stringify({ v: 9 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"e9"' },
      }),
      cache.prepare(key),
      failOnError,
    );
    await expect(
      cache.handleResponse(
        new Response('<html>stale bad json</html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        }),
        staleParsePrepared,
        failOnError,
      ),
    ).rejects.toThrow();
    expect(cache.prepare(key).extraHeaders).toEqual({
      'If-None-Match': '"e9"',
    });

    await expect(
      cache.handleResponse(
        new Response(JSON.stringify({ v: 10 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', ETag: '"e10"' },
        }),
        staleValidatePrepared,
        failOnError,
        () => {
          throw new Error('stale schema mismatch');
        },
      ),
    ).rejects.toThrow('stale schema mismatch');
    expect(cache.prepare(key).extraHeaders).toEqual({
      'If-None-Match': '"e9"',
    });
  });

  it('does not let a late overlapping 200 overwrite or delete a newer cached ETag entry', async () => {
    const cache = new DaemonEtagCache(4);
    const key = 'rest:http://daemon/workspaces/a/sessions?size=20';

    // Case 1: both prepared against empty cache; request 2 lands first with "e2",
    // then request 1 lands late with untagged 200 -> must NOT delete "e2".
    const first = cache.prepare(key);
    const second = cache.prepare(key);
    await cache.handleResponse(
      new Response(JSON.stringify({ v: 2 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"e2"' },
      }),
      second,
      failOnError,
    );
    await cache.handleResponse(
      new Response(JSON.stringify({ v: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
      first,
      failOnError,
    );
    expect(cache.prepare(key).extraHeaders).toEqual({
      'If-None-Match': '"e2"',
    });

    // Case 2: both prepared against "e2"; request 4 lands first with "e3",
    // then request 3 lands late with older "e1" -> must NOT overwrite "e3".
    const third = cache.prepare(key);
    const fourth = cache.prepare(key);
    await cache.handleResponse(
      new Response(JSON.stringify({ v: 3 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"e3"' },
      }),
      fourth,
      failOnError,
    );
    await cache.handleResponse(
      new Response(JSON.stringify({ v: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: '"e1"' },
      }),
      third,
      failOnError,
    );
    expect(cache.prepare(key).extraHeaders).toEqual({
      'If-None-Match': '"e3"',
    });
  });
});
