/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';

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
});
