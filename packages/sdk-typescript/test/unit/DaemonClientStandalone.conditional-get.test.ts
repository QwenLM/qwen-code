/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import {
  type DaemonTransport,
  DaemonTransportClosedError,
} from '../../src/daemon/DaemonTransport.js';
import { DaemonStandaloneProtocolError } from '../../src/daemon/standalone-sessions.js';
import {
  SESSION_ID,
  capabilityResponse,
  jsonResponse,
  recordingFetch,
  standaloneSummary,
} from './daemon-standalone-test-helpers.js';

describe('conditional GET ETag / 304 caching', () => {
  const SECOND_SESSION_ID = '660e8400-e29b-41d4-a716-446655440001';

  function etagJsonResponse(body: unknown, etag: string): Response {
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'cache-control': 'private, no-cache',
        etag,
      },
    });
  }

  it('sends If-None-Match and returns fresh cloned payloads on 304 for listStandaloneSessionsPage and listStandaloneSessions', async () => {
    const pageBody = {
      sessions: [standaloneSummary(SESSION_ID)],
      nextCursor: 'cursor-1',
    };
    const { fetch, calls } = recordingFetch((request) => {
      const pathname = new URL(request.url).pathname;
      if (pathname === '/capabilities') return capabilityResponse();
      if (request.headers['if-none-match'] === 'W/"sl-page-1"') {
        return new Response(null, {
          status: 304,
          headers: {
            'cache-control': 'private, no-cache',
            etag: 'W/"sl-page-1"',
          },
        });
      }
      return etagJsonResponse(pageBody, 'W/"sl-page-1"');
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const first = await client.listStandaloneSessionsPage();
    expect(first).toEqual(pageBody);
    first.sessions.push(standaloneSummary(SECOND_SESSION_ID));
    first.sessions[0]!.displayName = 'mutated-after-200';

    const second = await client.listStandaloneSessionsPage();
    expect(second).toEqual(pageBody);
    second.sessions[0]!.displayName = 'mutated-after-304';

    const thirdSessions = await client.listStandaloneSessions();
    expect(thirdSessions).toEqual(pageBody.sessions);

    const listCalls = calls.filter(
      (call) => new URL(call.url).pathname === '/standalone/sessions',
    );
    expect(listCalls).toHaveLength(3);
    expect(listCalls[0]!.headers['if-none-match']).toBeUndefined();
    expect(listCalls[1]!.headers['if-none-match']).toBe('W/"sl-page-1"');
    expect(listCalls[2]!.headers['if-none-match']).toBe('W/"sl-page-1"');
  });

  it('updates cached payload on 200 with a new ETag and isolates cache keys by query parameters', async () => {
    const pagesByQuery = new Map<
      string,
      { etag: string; body: { sessions: unknown[]; nextCursor?: string } }
    >([
      [
        '?size=20&archiveState=active',
        {
          etag: 'W/"sl-active-v1"',
          body: {
            sessions: [standaloneSummary(SESSION_ID)],
            nextCursor: 'c2',
          },
        },
      ],
      [
        '?size=20&archiveState=archived',
        {
          etag: 'W/"sl-archived-v1"',
          body: {
            sessions: [
              {
                ...standaloneSummary(SECOND_SESSION_ID),
                displayName: 'Archived',
              },
            ],
          },
        },
      ],
      [
        '?cursor=c2&size=20&archiveState=active',
        {
          etag: 'W/"sl-active-p2"',
          body: {
            sessions: [
              {
                ...standaloneSummary(SECOND_SESSION_ID),
                displayName: 'Page 2',
              },
            ],
          },
        },
      ],
      [
        '?size=50&archiveState=active',
        {
          etag: 'W/"sl-active-50"',
          body: {
            sessions: [
              standaloneSummary(SESSION_ID),
              standaloneSummary(SECOND_SESSION_ID),
            ],
          },
        },
      ],
      [
        '?sortBy=createdAt&size=20&archiveState=active',
        {
          etag: 'W/"sl-created-v1"',
          body: {
            sessions: [
              {
                ...standaloneSummary(SESSION_ID),
                displayName: 'Created order',
              },
            ],
          },
        },
      ],
    ]);

    const { fetch, calls } = recordingFetch((request) => {
      const url = new URL(request.url);
      if (url.pathname === '/capabilities') {
        return jsonResponse(200, {
          v: 1,
          mode: 'serve',
          features: ['standalone_sessions_v1', 'session_created_at_sort'],
        });
      }
      const entry = pagesByQuery.get(url.search);
      if (!entry) return jsonResponse(404, { error: 'unexpected query' });
      if (request.headers['if-none-match'] === entry.etag) {
        return new Response(null, {
          status: 304,
          headers: { etag: entry.etag },
        });
      }
      return etagJsonResponse(entry.body, entry.etag);
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const active = await client.listStandaloneSessionsPage({
      pageSize: 20,
      archiveState: 'active',
    });
    const archived = await client.listStandaloneSessionsPage({
      pageSize: 20,
      archiveState: 'archived',
    });
    const page2 = await client.listStandaloneSessionsPage({
      pageSize: 20,
      cursor: 'c2',
      archiveState: 'active',
    });
    const size50 = await client.listStandaloneSessionsPage({
      pageSize: 50,
      archiveState: 'active',
    });
    const created = await client.listStandaloneSessionsPage({
      pageSize: 20,
      archiveState: 'active',
      sortBy: 'createdAt',
    });

    expect(active.nextCursor).toBe('c2');
    expect(archived.sessions[0]!.displayName).toBe('Archived');
    expect(page2.sessions[0]!.displayName).toBe('Page 2');
    expect(size50.sessions).toHaveLength(2);
    expect(created.sessions[0]!.displayName).toBe('Created order');

    // Re-fetching each distinct query sends only its own ETag and reuses 304.
    expect(
      await client.listStandaloneSessionsPage({
        pageSize: 20,
        archiveState: 'archived',
      }),
    ).toEqual(archived);
    expect(
      await client.listStandaloneSessionsPage({
        pageSize: 20,
        cursor: 'c2',
        archiveState: 'active',
      }),
    ).toEqual(page2);
    expect(
      await client.listStandaloneSessionsPage({
        pageSize: 50,
        archiveState: 'active',
      }),
    ).toEqual(size50);
    expect(
      await client.listStandaloneSessionsPage({
        pageSize: 20,
        archiveState: 'active',
        sortBy: 'createdAt',
      }),
    ).toEqual(created);

    // Mutating active page 1 updates ETag and returns 200, then 304 with new ETag.
    const updatedActive = {
      sessions: [
        {
          ...standaloneSummary(SESSION_ID),
          displayName: 'Renamed',
        },
      ],
    };
    pagesByQuery.set('?size=20&archiveState=active', {
      etag: 'W/"sl-active-v2"',
      body: updatedActive,
    });
    expect(
      await client.listStandaloneSessionsPage({
        pageSize: 20,
        archiveState: 'active',
      }),
    ).toEqual(updatedActive);
    expect(
      await client.listStandaloneSessionsPage({
        pageSize: 20,
        archiveState: 'active',
      }),
    ).toEqual(updatedActive);

    const listCalls = calls.filter(
      (call) => new URL(call.url).pathname === '/standalone/sessions',
    );
    expect(
      listCalls.map((call) => ({
        search: new URL(call.url).search,
        inm: call.headers['if-none-match'],
      })),
    ).toEqual([
      { search: '?size=20&archiveState=active', inm: undefined },
      { search: '?size=20&archiveState=archived', inm: undefined },
      { search: '?cursor=c2&size=20&archiveState=active', inm: undefined },
      { search: '?size=50&archiveState=active', inm: undefined },
      {
        search: '?sortBy=createdAt&size=20&archiveState=active',
        inm: undefined,
      },
      {
        search: '?size=20&archiveState=archived',
        inm: 'W/"sl-archived-v1"',
      },
      {
        search: '?cursor=c2&size=20&archiveState=active',
        inm: 'W/"sl-active-p2"',
      },
      { search: '?size=50&archiveState=active', inm: 'W/"sl-active-50"' },
      {
        search: '?sortBy=createdAt&size=20&archiveState=active',
        inm: 'W/"sl-created-v1"',
      },
      {
        search: '?size=20&archiveState=active',
        inm: 'W/"sl-active-v1"',
      },
      {
        search: '?size=20&archiveState=active',
        inm: 'W/"sl-active-v2"',
      },
    ]);
  });

  it('rejects malformed 200 payloads without caching their ETag, drops validators on errors or untagged 200s, and rejects unsolicited 304s', async () => {
    let step = 0;
    const { fetch, calls } = recordingFetch((request) => {
      if (new URL(request.url).pathname === '/capabilities') {
        return capabilityResponse();
      }
      step += 1;
      if (step === 1) {
        return etagJsonResponse(
          { sessions: [standaloneSummary(SESSION_ID)] },
          'W/"sl-good-1"',
        );
      }
      if (step === 2) {
        // Valid JSON with an ETag, but invalid standalone schema.
        return etagJsonResponse(
          {
            sessions: [
              { ...standaloneSummary(SESSION_ID), sourceType: 'workspace' },
            ],
          },
          'W/"sl-bad"',
        );
      }
      if (step === 3) {
        return etagJsonResponse(
          { sessions: [standaloneSummary(SECOND_SESSION_ID)] },
          'W/"sl-good-2"',
        );
      }
      if (step === 4) {
        return jsonResponse(503, { error: 'daemon busy' });
      }
      if (step === 5) {
        return etagJsonResponse(
          { sessions: [standaloneSummary(SESSION_ID)] },
          'W/"sl-good-3"',
        );
      }
      if (step === 6) {
        // 200 without ETag clears the retained validator.
        return jsonResponse(200, {
          sessions: [standaloneSummary(SECOND_SESSION_ID)],
        });
      }
      // Unsolicited 304 when no cached entry exists.
      return new Response(null, { status: 304 });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    expect((await client.listStandaloneSessionsPage()).sessions).toHaveLength(
      1,
    );
    await expect(client.listStandaloneSessionsPage()).rejects.toBeInstanceOf(
      DaemonStandaloneProtocolError,
    );
    // Malformed 200 must evict W/"sl-good-1" and never cache W/"sl-bad".
    expect(
      (await client.listStandaloneSessionsPage()).sessions[0]!.sessionId,
    ).toBe(SECOND_SESSION_ID);
    await expect(client.listStandaloneSessionsPage()).rejects.toMatchObject({
      status: 503,
    });
    // 503 must evict W/"sl-good-2".
    expect(
      (await client.listStandaloneSessionsPage()).sessions[0]!.sessionId,
    ).toBe(SESSION_ID);
    // Untagged 200 must clear W/"sl-good-3".
    expect(
      (await client.listStandaloneSessionsPage()).sessions[0]!.sessionId,
    ).toBe(SECOND_SESSION_ID);
    await expect(client.listStandaloneSessionsPage()).rejects.toMatchObject({
      status: 304,
    });

    const listCalls = calls.filter(
      (call) => new URL(call.url).pathname === '/standalone/sessions',
    );
    expect(listCalls.map((call) => call.headers['if-none-match'])).toEqual([
      undefined,
      'W/"sl-good-1"',
      undefined,
      'W/"sl-good-2"',
      undefined,
      'W/"sl-good-3"',
      undefined,
    ]);
  });

  it('preserves cache across aborted requests, isolates clients, clears on dispose, enforces REST mode, and leaves non-list standalone routes uncached', async () => {
    let resolvePending!: (response: Response) => void;
    const pendingResponse = new Promise<Response>((resolve) => {
      resolvePending = resolve;
    });
    let listAttempt = 0;
    const { fetch: sharedFetch, calls } = recordingFetch((request) => {
      const pathname = new URL(request.url).pathname;
      if (pathname === '/capabilities') return capabilityResponse();
      if (pathname === '/standalone/sessions' && request.method === 'GET') {
        if (request.signal?.aborted) {
          return Promise.reject(
            Object.assign(new Error('Aborted'), { name: 'AbortError' }),
          );
        }
        listAttempt += 1;
        if (listAttempt === 3) return pendingResponse;
        if (request.headers['if-none-match'] === 'W/"sl-shared"') {
          return new Response(null, {
            status: 304,
            headers: { etag: 'W/"sl-shared"' },
          });
        }
        return etagJsonResponse(
          { sessions: [standaloneSummary(SESSION_ID)] },
          'W/"sl-shared"',
        );
      }
      if (pathname === `/standalone/sessions/${SESSION_ID}`) {
        return etagJsonResponse(
          standaloneSummary(SESSION_ID),
          'W/"lookup-ignored"',
        );
      }
      if (pathname.endsWith('/metadata')) {
        return jsonResponse(200, {
          sessionId: SESSION_ID,
          displayName: 'Renamed',
        });
      }
      return jsonResponse(404, { error: 'not found' });
    });

    const transportFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (new URL(url).pathname === '/capabilities') {
        return capabilityResponse();
      }
      throw new Error('Standalone routes must always use REST transport');
    });
    const transport: DaemonTransport = {
      type: 'acp-http',
      supportsReplay: true,
      connected: true,
      fetch: transportFetch,
      restFetch: sharedFetch,
      async *subscribeEvents() {},
      dispose() {},
    };
    const clientA = new DaemonClient({
      baseUrl: 'http://daemon',
      transport,
    });
    const clientB = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: sharedFetch,
    });

    // Prime clientA, confirm clientB does not share clientA's validator.
    await clientA.listStandaloneSessionsPage();
    await clientB.listStandaloneSessionsPage();

    // Aborted conditional GET must not evict clientA's cached validator.
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      clientA.listStandaloneSessionsPage({}, { signal: aborted.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    // Start an in-flight call on clientA, then dispose before it settles.
    const inFlight = clientA.listStandaloneSessionsPage();
    await vi.waitFor(() => expect(listAttempt).toBe(3));
    const entries = clientA['etagCache']['entries'];
    expect(entries.size).toBe(1);
    clientA.dispose();
    expect(entries.size).toBe(0);
    resolvePending(
      etagJsonResponse(
        { sessions: [standaloneSummary(SECOND_SESSION_ID)] },
        'W/"sl-late-after-dispose"',
      ),
    );
    expect((await inFlight).sessions[0]!.sessionId).toBe(SECOND_SESSION_ID);

    // The late response can resolve, but must not repopulate the cache.
    expect(entries.size).toBe(0);
    await expect(clientA.listStandaloneSessionsPage()).rejects.toBeInstanceOf(
      DaemonTransportClosedError,
    );

    // Non-list standalone GET and mutation routes must never send If-None-Match.
    await clientB.getStandaloneSession(SESSION_ID);
    await clientB.getStandaloneSession(SESSION_ID);
    await clientB.renameStandaloneSession(SESSION_ID, 'Renamed');

    expect(
      transportFetch.mock.calls.some(([input]) =>
        String(input).includes('/standalone/'),
      ),
    ).toBe(false);

    const listCalls = calls.filter(
      (call) =>
        new URL(call.url).pathname === '/standalone/sessions' &&
        call.method === 'GET',
    );
    expect(listCalls.map((call) => call.headers['if-none-match'])).toEqual([
      undefined, // clientA prime
      undefined, // clientB isolated prime
      'W/"sl-shared"', // clientA aborted call
      'W/"sl-shared"', // clientA in-flight call after aborted call preserved validator
    ]);

    const lookupCalls = calls.filter(
      (call) =>
        new URL(call.url).pathname === `/standalone/sessions/${SESSION_ID}`,
    );
    expect(lookupCalls).toHaveLength(2);
    expect(lookupCalls[0]!.headers['if-none-match']).toBeUndefined();
    expect(lookupCalls[1]!.headers['if-none-match']).toBeUndefined();

    const renameCall = calls.find((call) => call.url.endsWith('/metadata'));
    expect(renameCall?.headers['if-none-match']).toBeUndefined();
  });
});
