/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/index.js';
import type { DaemonGitConflictPreflightResult } from '../../src/daemon/index.js';

describe('WorkspaceDaemonClient.getGitConflictPreflight', () => {
  it('requests GET /workspaces/:workspace/git/conflict-preflight with optional sessionId and baseRef', async () => {
    const payload: DaemonGitConflictPreflightResult = {
      v: 1,
      status: 'conflicting',
      baseRef: 'origin/main',
      baseSha: '111111111111',
      headRef: 'feat/test',
      headSha: '222222222222',
      behindCount: 404,
      aheadCount: 1,
      isShallow: false,
      conflictedFiles: ['packages/web-shell/client/App.tsx'],
      totalConflictedFiles: 1,
      truncated: false,
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(payload));
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      token: 'tok',
      fetch,
    });

    const controller = new AbortController();
    const result = await client
      .workspaceByCwd('/repo/qwen-code')
      .getGitConflictPreflight({
        sessionId: 'sess-1',
        baseRef: 'origin/main',
        signal: controller.signal,
      });

    expect(result).toEqual(payload);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(
      'http://daemon/workspaces/%2Frepo%2Fqwen-code/git/conflict-preflight?sessionId=sess-1&baseRef=origin%2Fmain',
    );
    expect(init?.method).toBe('GET');
    client.dispose();
  });

  it('does not turn explicitly empty values into a workspace-default probe', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json({ code: 'invalid_session_id' }, { status: 400 }),
      );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await expect(
      client
        .workspaceByCwd('ws')
        .getGitConflictPreflight({ sessionId: '', baseRef: '' }),
    ).rejects.toMatchObject({ status: 400 });
    expect(fetch.mock.calls[0]?.[0]).toBe(
      'http://daemon/workspaces/ws/git/conflict-preflight?sessionId=&baseRef=',
    );
    client.dispose();
  });

  it('omits query parameters when called without options', async () => {
    const payload: DaemonGitConflictPreflightResult = {
      v: 1,
      status: 'unavailable',
      reason: 'shallow_unrelated_histories',
      isShallow: true,
      partialCloneFilter: 'blob:none',
      conflictedFiles: [],
      truncated: false,
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(payload));
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch,
    });

    const result = await client
      .workspaceByCwd('ws-main')
      .getGitConflictPreflight();

    expect(result).toEqual(payload);
    expect(fetch.mock.calls[0]![0]).toBe(
      'http://daemon/workspaces/ws-main/git/conflict-preflight',
    );
    client.dispose();
  });
});
