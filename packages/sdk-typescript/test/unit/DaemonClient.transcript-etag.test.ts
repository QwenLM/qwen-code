/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  DaemonClient,
  type DaemonSessionTranscriptPage,
  type DaemonSessionTurnIndexPage,
} from '../../src/daemon/index.js';
import {
  DEFAULT_ETAG_CACHE_MAX_BYTES,
  DEFAULT_ETAG_CACHE_MAX_ENTRIES,
  DEFAULT_ETAG_CACHE_MAX_ENTRY_BYTES,
  DaemonEtagCache,
} from '../../src/daemon/etag-cache.js';

const fail = async (res: Response) => new Error(`HTTP ${res.status}`);

function jsonResponse(body: unknown, etag?: string, status = 200): Response {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  if (etag !== undefined) headers['ETag'] = etag;
  return new Response(JSON.stringify(body), { status, headers });
}

function notModifiedResponse(etag?: string): Response {
  const headers: Record<string, string> = {};
  if (etag !== undefined) headers['ETag'] = etag;
  return new Response(null, { status: 304, headers });
}

function sampleTranscriptPage(
  sessionId: string,
  text: string,
): DaemonSessionTranscriptPage {
  return {
    v: 1,
    sessionId,
    events: [
      {
        v: 1,
        type: 'user_message_chunk',
        data: { recordId: 'rec-1', content: { type: 'text', text } },
      },
    ],
    hasMore: false,
  };
}

function sampleTurnIndexPage(
  sessionId: string,
  turnIds: string[],
): DaemonSessionTurnIndexPage {
  return {
    v: 1,
    sessionId,
    snapshot: `snap-${turnIds.length}`,
    totalTurns: turnIds.length,
    start: 0,
    turns: turnIds.map((turnId, ordinal) => ({
      ordinal,
      turnId,
      kind: 'prompt',
      label: turnId,
      promptId: `prompt-${turnId}`,
    })),
  };
}

describe('DaemonEtagCache byte-budget limits', () => {
  it('exposes 16 MiB total and 4 MiB per-entry default budgets', () => {
    expect(DEFAULT_ETAG_CACHE_MAX_ENTRIES).toBe(64);
    expect(DEFAULT_ETAG_CACHE_MAX_BYTES).toBe(16 * 1024 * 1024);
    expect(DEFAULT_ETAG_CACHE_MAX_ENTRY_BYTES).toBe(4 * 1024 * 1024);
  });

  it('evicts least-recently-used entries when total bytes exceed maxBytes and respects 304 touches', async () => {
    // Each payload (~200 chars -> ~550 bytes with overhead) fits individually,
    // two fit inside maxBytes = 1400, three force LRU eviction.
    const cache = new DaemonEtagCache({
      maxEntries: 64,
      maxBytes: 1400,
      maxEntryBytes: 1000,
    });
    const payload = (tag: string) => ({ tag, data: 'x'.repeat(180) });

    await cache.handleResponse(
      jsonResponse(payload('a'), '"ea"'),
      cache.prepare('a'),
      fail,
    );
    await cache.handleResponse(
      jsonResponse(payload('b'), '"eb"'),
      cache.prepare('b'),
      fail,
    );
    expect(cache.size).toBe(2);
    expect(cache.totalBytes).toBeLessThanOrEqual(1400);

    // Touch 'a' via 304 so 'b' becomes the oldest entry.
    const touched = await cache.handleResponse<{ tag: string }>(
      notModifiedResponse(),
      cache.prepare('a'),
      fail,
    );
    expect(touched.tag).toBe('a');

    await cache.handleResponse(
      jsonResponse(payload('c'), '"ec"'),
      cache.prepare('c'),
      fail,
    );

    expect(cache.size).toBe(2);
    expect(cache.totalBytes).toBeLessThanOrEqual(1400);
    expect(cache.prepare('b').extraHeaders).toBeUndefined();
    expect(cache.prepare('a').extraHeaders).toEqual({
      'If-None-Match': '"ea"',
    });
    expect(cache.prepare('c').extraHeaders).toEqual({
      'If-None-Match': '"ec"',
    });
  });

  it('skips caching entries above maxEntryBytes without evicting unrelated cached entries', async () => {
    const cache = new DaemonEtagCache({
      maxEntries: 16,
      maxBytes: 4000,
      maxEntryBytes: 600,
    });

    await cache.handleResponse(
      jsonResponse({ id: 'small' }, '"s1"'),
      cache.prepare('small'),
      fail,
    );
    const bytesAfterSmall = cache.totalBytes;
    expect(cache.size).toBe(1);

    const bigBody = { id: 'big', text: 'z'.repeat(1000) };
    const result = await cache.handleResponse<typeof bigBody>(
      jsonResponse(bigBody, '"b1"'),
      cache.prepare('big'),
      fail,
    );

    expect(result).toEqual(bigBody);
    expect(cache.size).toBe(1);
    expect(cache.totalBytes).toBe(bytesAfterSmall);
    expect(cache.prepare('big').extraHeaders).toBeUndefined();
    expect(cache.prepare('small').extraHeaders).toEqual({
      'If-None-Match': '"s1"',
    });
  });

  it('evicts the stale cached entry for the same key when a replacement response exceeds maxEntryBytes', async () => {
    const cache = new DaemonEtagCache({
      maxEntries: 16,
      maxBytes: 4000,
      maxEntryBytes: 600,
    });

    await cache.handleResponse(
      jsonResponse({ version: 1 }, '"v1"'),
      cache.prepare('k1'),
      fail,
    );
    expect(cache.prepare('k1').extraHeaders).toEqual({
      'If-None-Match': '"v1"',
    });

    // Server returns 200 with a new ETag and an oversized body.
    const largeReplacement = { version: 2, blob: 'a'.repeat(1000) };
    const updated = await cache.handleResponse<typeof largeReplacement>(
      jsonResponse(largeReplacement, '"v2"'),
      cache.prepare('k1'),
      fail,
    );
    expect(updated).toEqual(largeReplacement);

    // Must NOT keep stale "v1" entry for 'k1', and byte accounting drops to 0.
    expect(cache.prepare('k1').extraHeaders).toBeUndefined();
    expect(cache.size).toBe(0);
    expect(cache.totalBytes).toBe(0);
  });

  it('keeps totalBytes exact across errors, missing ETags, refreshed 304 ETags, and clear()', async () => {
    const cache = new DaemonEtagCache({
      maxEntries: 8,
      maxBytes: 1200,
      maxEntryBytes: 700,
    });

    await cache.handleResponse(
      jsonResponse({ ok: 1 }, '"e1"'),
      cache.prepare('k1'),
      fail,
    );
    expect(cache.totalBytes).toBeGreaterThan(0);

    // Refreshed ETag on 304 that stays within budget updates cleanly.
    const refreshed = await cache.handleResponse<{ ok: number }>(
      notModifiedResponse('"e1-refreshed"'),
      cache.prepare('k1'),
      fail,
    );
    expect(refreshed).toEqual({ ok: 1 });
    expect(cache.prepare('k1').extraHeaders).toEqual({
      'If-None-Match': '"e1-refreshed"',
    });

    // Refreshed ETag on 304 that pushes entry over maxEntryBytes drops entry cleanly.
    const hugeEtag = `"${'e'.repeat(400)}"`;
    await cache.handleResponse(
      notModifiedResponse(hugeEtag),
      cache.prepare('k1'),
      fail,
    );
    expect(cache.size).toBe(0);
    expect(cache.totalBytes).toBe(0);

    // Re-seed, then evict via 500 error.
    await cache.handleResponse(
      jsonResponse({ ok: 2 }, '"e2"'),
      cache.prepare('k2'),
      fail,
    );
    expect(cache.size).toBe(1);
    await expect(
      cache.handleResponse(
        new Response('err', { status: 500 }),
        cache.prepare('k2'),
        fail,
      ),
    ).rejects.toThrow('HTTP 500');
    expect(cache.size).toBe(0);
    expect(cache.totalBytes).toBe(0);

    // Re-seed, then drop via 200 without ETag.
    await cache.handleResponse(
      jsonResponse({ ok: 3 }, '"e3"'),
      cache.prepare('k3'),
      fail,
    );
    await cache.handleResponse(
      jsonResponse({ ok: 4 }),
      cache.prepare('k3'),
      fail,
    );
    expect(cache.size).toBe(0);
    expect(cache.totalBytes).toBe(0);

    // Re-seed and clear().
    await cache.handleResponse(
      jsonResponse({ ok: 5 }, '"e5"'),
      cache.prepare('k5'),
      fail,
    );
    expect(cache.totalBytes).toBeGreaterThan(0);
    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.totalBytes).toBe(0);
  });

  it('disables caching when maxBytes or maxEntryBytes is 0', async () => {
    const zeroBytes = new DaemonEtagCache({ maxBytes: 0 });
    await zeroBytes.handleResponse(
      jsonResponse({ ok: true }, '"z1"'),
      zeroBytes.prepare('z'),
      fail,
    );
    expect(zeroBytes.size).toBe(0);
    expect(zeroBytes.totalBytes).toBe(0);
    expect(zeroBytes.prepare('z').extraHeaders).toBeUndefined();
  });
});

describe('DaemonClient transcript & turn-index conditional GET', () => {
  it('caches getSessionTranscriptPage with ETag, reuses cloned body on 304 without parsing JSON, and isolates mutations', async () => {
    const requests: Array<{ url: string; ifNoneMatch: string | null }> = [];
    const jsonSpy = vi.fn();
    const fetchImpl = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const headers = new Headers(init?.headers);
        const ifNoneMatch = headers.get('if-none-match');
        requests.push({ url, ifNoneMatch });
        if (ifNoneMatch === 'W/"tr-1"') {
          const res = notModifiedResponse('W/"tr-1"');
          res.json = jsonSpy;
          return res;
        }
        return jsonResponse(
          sampleTranscriptPage('sess-1', 'hello world'),
          'W/"tr-1"',
        );
      },
    );

    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:4170',
      token: 'tok-a',
      fetch: fetchImpl as unknown as typeof fetch,
    });

    const first = await client.getSessionTranscriptPage('sess-1', {
      limit: 50,
      beforeRecordId: 'rec-9',
    });
    expect(first.events).toHaveLength(1);
    expect(requests[0]?.ifNoneMatch).toBeNull();
    expect(requests[0]?.url).toContain(
      '/session/sess-1/transcript?beforeRecordId=rec-9&limit=50',
    );

    // Mutate returned payload to confirm cached entry isolation.
    first.events.push({ v: 1, type: 'mutated', data: {} });

    const second = await client.getSessionTranscriptPage('sess-1', {
      limit: 50,
      beforeRecordId: 'rec-9',
    });
    expect(requests[1]?.ifNoneMatch).toBe('W/"tr-1"');
    expect(jsonSpy).not.toHaveBeenCalled();
    expect(second.events).toHaveLength(1);
    expect(second.sessionId).toBe('sess-1');
  });

  it('caches getSessionTurnIndexPage with ETag and invalidates when server emits a new ETag', async () => {
    const ifNoneMatches: Array<string | null> = [];
    let version = 1;
    const fetchImpl = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit) => {
        const ifNoneMatch = new Headers(init?.headers).get('if-none-match');
        ifNoneMatches.push(ifNoneMatch);
        const currentTag = `W/"ti-${version}"`;
        if (ifNoneMatch === currentTag) {
          return notModifiedResponse(currentTag);
        }
        return jsonResponse(
          sampleTurnIndexPage('sess-1', version === 1 ? ['t1'] : ['t1', 't2']),
          currentTag,
        );
      },
    );

    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:4170',
      token: 'tok-a',
      fetch: fetchImpl as unknown as typeof fetch,
    });

    const first = await client.getSessionTurnIndexPage('sess-1', {
      limit: 200,
      includeBookmarks: true,
    });
    expect(first.totalTurns).toBe(1);

    const cached = await client.getSessionTurnIndexPage('sess-1', {
      limit: 200,
      includeBookmarks: true,
    });
    expect(cached.totalTurns).toBe(1);
    expect(ifNoneMatches).toEqual([null, 'W/"ti-1"']);

    // Server advances turn index ETag -> 200 replaces cache -> next call hits 304 on v2.
    version = 2;
    const updated = await client.getSessionTurnIndexPage('sess-1', {
      limit: 200,
      includeBookmarks: true,
    });
    expect(updated.totalTurns).toBe(2);

    const cachedV2 = await client.getSessionTurnIndexPage('sess-1', {
      limit: 200,
      includeBookmarks: true,
    });
    expect(cachedV2.totalTurns).toBe(2);
    expect(ifNoneMatches).toEqual([null, 'W/"ti-1"', 'W/"ti-1"', 'W/"ti-2"']);
  });

  it('isolates cache keys across query parameters, workspace selectors, and auth clients', async () => {
    const observedHeaders = new Map<string, Array<string | null>>();
    const fetchImpl = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const headers = new Headers(init?.headers);
        const token = headers.get('authorization') ?? '';
        const ifNoneMatch = headers.get('if-none-match');
        const bucket = `${token}|${url}`;
        const list = observedHeaders.get(bucket) ?? [];
        list.push(ifNoneMatch);
        observedHeaders.set(bucket, list);

        const expectedTag = `W/"${bucket}"`;
        if (ifNoneMatch === expectedTag) {
          return notModifiedResponse(expectedTag);
        }
        if (url.includes('/turn-index')) {
          return jsonResponse(sampleTurnIndexPage('s1', [bucket]), expectedTag);
        }
        return jsonResponse(sampleTranscriptPage('s1', bucket), expectedTag);
      },
    );

    const clientA = new DaemonClient({
      baseUrl: 'http://127.0.0.1:4170',
      token: 'tok-a',
      fetch: fetchImpl as unknown as typeof fetch,
    });
    const clientB = new DaemonClient({
      baseUrl: 'http://127.0.0.1:4170',
      token: 'tok-b',
      fetch: fetchImpl as unknown as typeof fetch,
    });

    // Distinct query parameters on root client
    await clientA.getSessionTranscriptPage('s1', { limit: 20 });
    await clientA.getSessionTranscriptPage('s1', { limit: 50 });
    await clientA.getSessionTranscriptPage('s1', { limit: 20 });

    // Workspace-scoped clients on same sessionId must NOT collide with root or each other
    const ws1 = clientA.workspaceById('ws-one');
    const ws2 = clientA.workspaceById('ws-two');
    await ws1.getSessionTranscriptPage('s1', { limit: 20 });
    await ws2.getSessionTranscriptPage('s1', { limit: 20 });
    await ws1.getSessionTranscriptPage('s1', { limit: 20 });

    await ws1.getSessionTurnIndexPage('s1', { limit: 100 });
    await ws2.getSessionTurnIndexPage('s1', { limit: 100 });
    await ws1.getSessionTurnIndexPage('s1', { limit: 100 });

    // Separate client with different auth token must NOT reuse clientA's cache
    await clientB.getSessionTranscriptPage('s1', { limit: 20 });

    const root20A =
      'Bearer tok-a|http://127.0.0.1:4170/session/s1/transcript?limit=20';
    const root50A =
      'Bearer tok-a|http://127.0.0.1:4170/session/s1/transcript?limit=50';
    const ws1Tr =
      'Bearer tok-a|http://127.0.0.1:4170/workspaces/ws-one/session/s1/transcript?limit=20';
    const ws2Tr =
      'Bearer tok-a|http://127.0.0.1:4170/workspaces/ws-two/session/s1/transcript?limit=20';
    const ws1Ti =
      'Bearer tok-a|http://127.0.0.1:4170/workspaces/ws-one/session/s1/turn-index?limit=100';
    const root20B =
      'Bearer tok-b|http://127.0.0.1:4170/session/s1/transcript?limit=20';

    expect(observedHeaders.get(root20A)).toEqual([null, `W/"${root20A}"`]);
    expect(observedHeaders.get(root50A)).toEqual([null]);
    expect(observedHeaders.get(ws1Tr)).toEqual([null, `W/"${ws1Tr}"`]);
    expect(observedHeaders.get(ws2Tr)).toEqual([null]);
    expect(observedHeaders.get(ws1Ti)).toEqual([null, `W/"${ws1Ti}"`]);
    expect(observedHeaders.get(root20B)).toEqual([null]);
  });
});
