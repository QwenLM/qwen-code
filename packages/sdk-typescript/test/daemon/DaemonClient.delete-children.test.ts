/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { SERVE_CAPABILITY_REGISTRY } from '../../src/daemon/capabilities.js';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';

describe('DaemonClient.deleteSessionsData includeChildren', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('advertises session_delete_include_children in the capability registry', () => {
    expect(SERVE_CAPABILITY_REGISTRY).toHaveProperty(
      'session_delete_include_children',
    );
  });

  it('serializes includeChildren only when explicitly provided on root and workspace-scoped clients', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const body =
        typeof init?.body === 'string'
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      calls.push({ url, body });
      return new Response(
        JSON.stringify({ removed: ['s1'], notFound: [], errors: [] }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      );
    });

    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:4170',
      fetch: fetchImpl,
    });

    await client.deleteSessionsData(['s1']);
    await client.deleteSessionsData(['s1'], { includeChildren: true });
    await client
      .workspaceByCwd('/tmp/repo')
      .deleteSessionsData(['s1'], { requireIdle: true, includeChildren: true });

    expect(calls[0]?.body).toEqual({ sessionIds: ['s1'] });
    expect(calls[1]?.body).toEqual({
      sessionIds: ['s1'],
      includeChildren: true,
    });
    expect(calls[2]?.body).toEqual({
      sessionIds: ['s1'],
      requireIdle: true,
      includeChildren: true,
    });
  });
});
