/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/index.js';
import { daemonStatusQuerySuffix } from '../../src/daemon/query-suffixes.js';

describe('daemonStatusQuerySuffix workspace selection', () => {
  it('appends workspace only for detail=full and only when provided', () => {
    expect(daemonStatusQuerySuffix('full')).toBe('?detail=full');
    expect(daemonStatusQuerySuffix('full', { workspace: 'ws-secondary' })).toBe(
      '?detail=full&workspace=ws-secondary',
    );
    expect(
      daemonStatusQuerySuffix('full', {
        includeMetrics: false,
        workspace: '/work/sec space',
      }),
    ).toBe('?detail=full&metrics=0&workspace=%2Fwork%2Fsec+space');
    expect(
      daemonStatusQuerySuffix('summary', { workspace: 'ws-secondary' }),
    ).toBe('');
    expect(
      daemonStatusQuerySuffix('health', { workspace: 'ws-secondary' }),
    ).toBe('?detail=health');
    expect(daemonStatusQuerySuffix('full', { workspace: '' })).toBe(
      '?detail=full',
    );
  });
});

describe('DaemonClient.daemonStatus workspace option', () => {
  it('forwards workspace for full reports and omits it for default reads', async () => {
    const urls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(
        JSON.stringify({
          v: 1,
          detail: 'full',
          generatedAt: '2026-12-14T00:00:00.000Z',
          status: 'ok',
          issues: [],
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );
    });
    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:4170',
      fetch: fetchMock as typeof fetch,
    });
    await client.daemonStatus('full');
    await client.daemonStatus('full', { workspace: 'ws-secondary' });
    expect(urls).toEqual([
      'http://127.0.0.1:4170/daemon/status?detail=full',
      'http://127.0.0.1:4170/daemon/status?detail=full&workspace=ws-secondary',
    ]);
  });
});
