/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import type {
  DaemonSessionPrInfo,
  DaemonSessionPrRole,
} from '../../src/daemon/index.js';

describe('DaemonClient session catalog conditional requests', () => {
  it('forwards per-workspace validators and preserves notModified members', async () => {
    const payload = {
      workspaces: [
        {
          workspace: 'ws-a',
          workspaceId: 'ws-a',
          cwd: '/ws-a',
          ok: true,
          status: 304,
          notModified: true,
          etag: 'W/"sl-member-a"',
        },
      ],
    };
    const requests: RequestInit[] = [];
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      requests.push(init!);
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const result = await client.listSessionsCatalog({
      workspaces: [
        {
          workspace: 'ws-a',
          cursor: 'cursor-a',
          etag: 'W/"sl-member-a"',
        },
      ],
      options: { pageSize: 20, archiveState: 'active' },
    });
    expect(result).toEqual(payload);
    expect(JSON.parse(requests[0]!.body as string)).toEqual({
      workspaces: [
        {
          workspace: 'ws-a',
          cursor: 'cursor-a',
          etag: 'W/"sl-member-a"',
        },
      ],
      options: { size: 20, archiveState: 'active' },
    });
  });

  it('preserves PR binding role, source, and activity on full catalog members', async () => {
    const role: DaemonSessionPrRole = 'review';
    const pr: DaemonSessionPrInfo = {
      number: 19993,
      url: 'https://github.com/QwenLM/qwen-code/pull/19993',
      state: 'open',
      source: 'review',
      role,
      activity: { observedAt: '2026-12-12T00:00:00Z' },
    };
    const payload = {
      workspaces: [
        {
          workspace: 'ws-a',
          workspaceId: 'ws-a',
          cwd: '/ws-a',
          sessions: [
            {
              sessionId: 's1',
              workspaceCwd: '/ws-a',
              createdAt: '2026-12-12T00:00:00Z',
              clientCount: 0,
              hasActivePrompt: false,
              prs: [pr],
            },
          ],
          etag: 'W/"sl-member-a"',
        },
      ],
    };
    const fetch: typeof globalThis.fetch = async () =>
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const result = await client.listSessionsCatalog({
      workspaces: [{ workspace: 'ws-a' }],
    });
    const member = result.workspaces[0]!;
    if (!('sessions' in member)) throw new Error('expected full member');
    expect(member.sessions[0]!.prs).toEqual([pr]);
  });
});
