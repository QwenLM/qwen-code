/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  MANAGED_TURN_TIMELINE_IDENTITY_MISMATCH,
  MANAGED_TURN_TIMELINE_QUERY_PATH,
  ManagedTurnTimelineHttpError,
  ManagedTurnTimelineIdentityError,
  createManagedTurnTimelineReader,
  queryManagedTurnTimeline,
  validateManagedTurnTimelineSnapshot,
} from './managed-usage-timeline-client';

function validPayload(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    sessionId: 'sess-1',
    availability: 'available',
    coverageReasons: [],
    truncated: false,
    spans: [
      {
        id: 'model:1',
        kind: 'model',
        category: 'model_call',
        label: 'qwen3-coder-plus',
        turnId: 'turn_1',
        startMs: 1_000,
        endMs: 2_500,
        inferred: false,
      },
    ],
    turns: [
      {
        turnId: 'turn_1',
        status: 'COMPLETED',
        createdAt: 800,
        completedAt: 2_600,
        wallMs: 1_800,
        setupWaitMs: 200,
        approvalWaitMs: 0,
        workMs: 1_500,
      },
    ],
    ...overrides,
  };
}

describe('validateManagedTurnTimelineSnapshot', () => {
  it('accepts a valid schemaVersion 1 payload matching the expected sessionId', () => {
    const validated = validateManagedTurnTimelineSnapshot(
      validPayload(),
      'sess-1',
    );
    expect(validated.schemaVersion).toBe(1);
    expect(validated.sessionId).toBe('sess-1');
    expect(validated.availability).toBe('available');
    expect(validated.spans).toHaveLength(1);
    expect(validated.turns).toHaveLength(1);
  });

  it('rejects mismatched sessionId, unsupported schemaVersion, or malformed fields', () => {
    const invalidCases: unknown[] = [
      null,
      'not-an-object',
      [],
      validPayload({ schemaVersion: 2 }),
      validPayload({ schemaVersion: '1' }),
      validPayload({ sessionId: 'sess-other' }),
      validPayload({ availability: 'unknown' }),
      validPayload({ coverageReasons: [123] }),
      validPayload({ truncated: 'false' }),
      validPayload({ spans: 'bad' }),
      validPayload({ turns: null }),
    ];

    for (const candidate of invalidCases) {
      expect(() =>
        validateManagedTurnTimelineSnapshot(candidate, 'sess-1'),
      ).toThrowError(ManagedTurnTimelineIdentityError);
      expect(() =>
        validateManagedTurnTimelineSnapshot(candidate, 'sess-1'),
      ).toThrowError(MANAGED_TURN_TIMELINE_IDENTITY_MISMATCH);
    }

    expect(() =>
      validateManagedTurnTimelineSnapshot(validPayload(), '   '),
    ).toThrowError(ManagedTurnTimelineIdentityError);
  });
});

describe('queryManagedTurnTimeline', () => {
  it('posts sessionId with auth headers and credentials, and returns the validated snapshot', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify(validPayload()), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'cache-control': 'no-store, private',
        },
      }),
    );

    const controller = new AbortController();
    const reader = createManagedTurnTimelineReader({
      baseUrl: 'https://managed.example.test///',
      getHeaders: async () => ({ Authorization: 'Bearer tok-1' }),
      credentials: 'same-origin',
      fetch: fetchMock,
    });

    const snapshot = await reader.getTurnTimeline('sess-1', controller.signal);
    expect(snapshot.sessionId).toBe('sess-1');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      `https://managed.example.test${MANAGED_TURN_TIMELINE_QUERY_PATH}`,
    );
    expect(init?.method).toBe('POST');
    expect(init?.credentials).toBe('same-origin');
    expect(init?.signal).toBe(controller.signal);
    expect(init?.body).toBe(JSON.stringify({ sessionId: 'sess-1' }));

    const headers = init?.headers as Headers;
    expect(headers.get('authorization')).toBe('Bearer tok-1');
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('accept')).toBe('application/json');
  });

  it('rejects cross-session responses before exposing any data', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify(validPayload({ sessionId: 'sess-other' })), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    await expect(
      queryManagedTurnTimeline(
        { baseUrl: 'https://managed.example.test', fetch: fetchMock },
        'sess-1',
      ),
    ).rejects.toThrowError(ManagedTurnTimelineIdentityError);
  });

  it('surfaces structured HTTP errors on non-2xx responses', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            code: 'session_not_found',
            message: 'Session not found',
          },
        }),
        { status: 404, headers: { 'content-type': 'application/json' } },
      ),
    );

    await expect(
      queryManagedTurnTimeline(
        { baseUrl: 'https://managed.example.test', fetch: fetchMock },
        'sess-missing',
      ),
    ).rejects.toMatchObject({
      name: ManagedTurnTimelineHttpError.name,
      status: 404,
      code: 'session_not_found',
      serverMessage: 'Session not found',
    });
  });

  it('rejects blank sessionId without calling fetch', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    await expect(
      queryManagedTurnTimeline(
        { baseUrl: 'https://managed.example.test', fetch: fetchMock },
        '  ',
      ),
    ).rejects.toThrowError(ManagedTurnTimelineIdentityError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
