/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { WEB_SHELL_LANGUAGES } from '../../i18n-language';
import {
  MANAGED_COMPONENT_TIMINGS_ROUTE,
  ManagedComponentTimingsHttpError,
  ManagedComponentTimingsIdentityError,
  createManagedComponentTimingsReader,
  queryManagedComponentTimings,
  sanitizeSafeTraceUrl,
  validateManagedComponentTimingsSnapshot,
} from './managed-component-timings-client';
import {
  MANAGED_COMPONENT_TIMINGS_MESSAGES,
  getManagedComponentTimingsMessage,
  type ManagedComponentTimingsMessageKey,
} from './managed-component-timings-messages';
import type { ManagedComponentTimingsSnapshot } from './managed-component-timings-types';

function makeValidSnapshot(
  overrides: Partial<ManagedComponentTimingsSnapshot> = {},
): ManagedComponentTimingsSnapshot {
  return {
    schemaVersion: 1,
    sessionId: 'sess-1',
    availability: 'available',
    scope: 'process_memory',
    capturedSince: 1_700_000_000_000,
    updatedAt: 1_700_000_050_000,
    truncated: false,
    groups: [
      {
        id: 'harness',
        count: 4,
        errorCount: 1,
        totalMs: 420,
        maxMs: 200,
        phases: [
          { key: 'queue_wait_ms', count: 4, totalMs: 120, maxMs: 50 },
          { key: 'execution_ms', count: 4, totalMs: 300, maxMs: 150 },
        ],
      },
    ],
    slowCalls: [
      {
        spanName: 'harness.run_turn',
        groupId: 'harness',
        route: '/api/harness/turns',
        startedAt: 1_700_000_040_000,
        durationMs: 200,
        outcome: 'ok',
        traceId: 'trace-abc-123',
        turnId: 'turn-1',
        phasesMs: { queue_wait_ms: 50, execution_ms: 150 },
      },
    ],
    recentTurns: [
      {
        turnId: 'turn-1',
        status: 'completed',
        createdAt: 1_700_000_010_000,
        completedAt: 1_700_000_012_500,
        traceId: 'trace-abc-123',
        traceUrl: 'https://traces.example.test/trace/trace-abc-123',
      },
    ],
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('sanitizeSafeTraceUrl', () => {
  it('accepts absolute http and https URLs', () => {
    expect(
      sanitizeSafeTraceUrl('https://trace.example.test/t/123?tab=spans'),
    ).toBe('https://trace.example.test/t/123?tab=spans');
    expect(sanitizeSafeTraceUrl('  http://localhost:16686/trace/abc  ')).toBe(
      'http://localhost:16686/trace/abc',
    );
  });

  it('rejects dangerous schemes, relative paths, and control characters', () => {
    for (const unsafe of [
      null,
      undefined,
      '',
      '   ',
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'java\tscript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      '//evil.example.test/trace/1',
      '/relative/trace/1',
      'https://user:pass@trace.example.test/t/1',
      'https://trace.example.test/bad\nline',
    ]) {
      expect(
        sanitizeSafeTraceUrl(unsafe),
        `expected rejection: ${String(unsafe)}`,
      ).toBeNull();
    }
  });
});

describe('validateManagedComponentTimingsSnapshot', () => {
  it('accepts a valid schemaVersion 1 snapshot for the matching sessionId', () => {
    const valid = makeValidSnapshot();
    expect(validateManagedComponentTimingsSnapshot(valid, 'sess-1')).toEqual(
      valid,
    );
  });

  it('throws ManagedComponentTimingsIdentityError on foreign sessionId or unsupported schemaVersion', () => {
    expect(() =>
      validateManagedComponentTimingsSnapshot(
        makeValidSnapshot({ sessionId: 'sess-other' }),
        'sess-1',
      ),
    ).toThrow(ManagedComponentTimingsIdentityError);

    expect(() =>
      validateManagedComponentTimingsSnapshot(
        { ...makeValidSnapshot(), schemaVersion: 2 },
        'sess-1',
      ),
    ).toThrow(ManagedComponentTimingsIdentityError);

    expect(() =>
      validateManagedComponentTimingsSnapshot(
        { ...makeValidSnapshot(), scope: 'persisted' },
        'sess-1',
      ),
    ).toThrow(ManagedComponentTimingsIdentityError);

    expect(() =>
      validateManagedComponentTimingsSnapshot(
        { ...makeValidSnapshot(), availability: 'corrupt' },
        'sess-1',
      ),
    ).toThrow(ManagedComponentTimingsIdentityError);

    expect(() =>
      validateManagedComponentTimingsSnapshot(
        { ...makeValidSnapshot(), groups: null },
        'sess-1',
      ),
    ).toThrow(ManagedComponentTimingsIdentityError);
  });

  it('sanitizes abnormal numbers, unknown groups, prototype keys, and unsafe traceUrls', () => {
    const raw = {
      schemaVersion: 1,
      sessionId: 'sess-1',
      availability: 'available',
      scope: 'process_memory',
      capturedSince: Number.NaN,
      updatedAt: -100,
      truncated: true,
      groups: [
        {
          id: 'harness',
          count: -5,
          errorCount: Number.POSITIVE_INFINITY,
          totalMs: Number.NaN,
          maxMs: -12,
          phases: [
            { key: 'dns_ms', count: 2.9, totalMs: -1, maxMs: Number.NaN },
            { key: '   ', count: 1, totalMs: 10, maxMs: 10 },
          ],
        },
        {
          id: 'harness',
          count: 99,
          errorCount: 0,
          totalMs: 999,
          maxMs: 999,
          phases: [],
        },
        {
          id: 'unknown_group',
          count: 1,
          errorCount: 0,
          totalMs: 10,
          maxMs: 10,
          phases: [],
        },
      ],
      slowCalls: [
        {
          spanName: 'client_files.read',
          groupId: 'client_files',
          route: '   ',
          startedAt: -1,
          durationMs: Number.POSITIVE_INFINITY,
          outcome: '',
          traceId: 't-1',
          turnId: null,
          phasesMs: Object.assign(
            JSON.parse(
              '{"dns_ms":12,"__proto__":999,"constructor":888,"prototype":777}',
            ) as Record<string, unknown>,
            {
              bad_nan: Number.NaN,
              bad_neg: -3,
              bad_inf: Number.POSITIVE_INFINITY,
              bad_huge: 1e308,
            },
          ),
        },
        {
          spanName: 'dropped_bad_group',
          groupId: 'invalid_group',
          route: null,
          startedAt: 1000,
          durationMs: 10,
          outcome: 'ok',
          traceId: null,
          turnId: null,
          phasesMs: {},
        },
      ],
      recentTurns: [
        {
          turnId: 'turn-x',
          status: 'failed',
          createdAt: 1_700_000_000_000,
          completedAt: Number.NaN,
          traceId: 'trace-x',
          traceUrl: 'javascript:alert(1)',
        },
      ],
    };

    const parsed = validateManagedComponentTimingsSnapshot(raw, 'sess-1');
    expect(parsed.capturedSince).toBeNull();
    expect(parsed.updatedAt).toBeNull();
    expect(parsed.groups).toEqual([
      {
        id: 'harness',
        count: 0,
        errorCount: 0,
        totalMs: 0,
        maxMs: 0,
        phases: [{ key: 'dns_ms', count: 2, totalMs: 0, maxMs: 0 }],
      },
    ]);
    expect(parsed.slowCalls).toHaveLength(1);
    expect(parsed.slowCalls[0]).toMatchObject({
      spanName: 'client_files.read',
      groupId: 'client_files',
      route: null,
      startedAt: 0,
      durationMs: 0,
      outcome: 'unknown',
    });
    expect(Object.keys(parsed.slowCalls[0]!.phasesMs)).toEqual(['dns_ms']);
    expect(parsed.slowCalls[0]!.phasesMs['dns_ms']).toBe(12);
    expect(parsed.recentTurns).toEqual([
      {
        turnId: 'turn-x',
        status: 'failed',
        createdAt: 1_700_000_000_000,
        completedAt: null,
        traceId: 'trace-x',
        traceUrl: null,
      },
    ]);
  });
});

describe('queryManagedComponentTimings', () => {
  it('posts to the S2 route with normalized baseUrl, auth headers, credentials, and signal', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse(makeValidSnapshot()));
    const controller = new AbortController();

    const reader = createManagedComponentTimingsReader({
      baseUrl: 'https://managed.example.test/prefix/?ignored=1#hash',
      getHeaders: async () => ({ authorization: 'Bearer tok-1' }),
      credentials: 'same-origin',
      fetch: fetchMock as unknown as typeof fetch,
    });

    const snapshot = await reader('sess-1', { signal: controller.signal });

    expect(snapshot.sessionId).toBe('sess-1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      `https://managed.example.test/prefix${MANAGED_COMPONENT_TIMINGS_ROUTE}`,
    );
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('same-origin');
    expect(init.signal).toBe(controller.signal);
    expect(init.body).toBe(JSON.stringify({ sessionId: 'sess-1' }));
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer tok-1');
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('accept')).toBe('application/json');
  });

  it('throws ManagedComponentTimingsHttpError on non-2xx responses', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse(
        {
          error: {
            code: 'backend_unavailable',
            message: 'Timing store down',
          },
        },
        503,
      ),
    );

    await expect(
      queryManagedComponentTimings(
        {
          baseUrl: 'https://managed.example.test',
          fetch: fetchMock as unknown as typeof fetch,
        },
        'sess-1',
      ),
    ).rejects.toMatchObject({
      name: ManagedComponentTimingsHttpError.name,
      status: 503,
      code: 'backend_unavailable',
      message: 'Timing store down',
    });
  });

  it('fails closed with ManagedComponentTimingsIdentityError on invalid JSON bodies', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response('not-json', { status: 200 }));

    await expect(
      queryManagedComponentTimings(
        {
          baseUrl: 'https://managed.example.test',
          fetch: fetchMock as unknown as typeof fetch,
        },
        'sess-1',
      ),
    ).rejects.toThrow(ManagedComponentTimingsIdentityError);
  });
});

describe('managed-component-timings-messages completeness', () => {
  it('provides non-empty translations for all 5 Web Shell languages across every key', () => {
    const keys = Object.keys(
      MANAGED_COMPONENT_TIMINGS_MESSAGES,
    ) as ManagedComponentTimingsMessageKey[];
    expect(keys.length).toBeGreaterThan(20);
    for (const key of keys) {
      for (const language of WEB_SHELL_LANGUAGES) {
        const text = getManagedComponentTimingsMessage(language, key);
        expect(
          text.trim().length,
          `Missing translation for ${key} in ${language}`,
        ).toBeGreaterThan(0);
      }
    }
  });
});
