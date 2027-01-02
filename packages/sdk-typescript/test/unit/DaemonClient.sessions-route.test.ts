/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';

describe('DaemonClient listWorkspaceSessionsPage route selection', () => {
  it('keeps the singular sessions route for untrusted workspaces even when qualified routing is advertised', async () => {
    const capsPayload = {
      v: 1,
      features: ['workspace_qualified_rest_core'],
      workspaces: [
        { id: 'a', cwd: '/work/a', primary: true, trusted: false },
        { id: 'b', cwd: '/work/b', primary: false, trusted: true },
      ],
    };
    const page = { sessions: [] };
    const urls: string[] = [];
    const fetch: typeof globalThis.fetch = async (input) => {
      const url = String(input);
      urls.push(url);
      if (url === 'http://daemon/capabilities') {
        return new Response(JSON.stringify(capsPayload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (
        url.startsWith('http://daemon/workspace/') ||
        url.startsWith('http://daemon/workspaces/')
      ) {
        return new Response(JSON.stringify(page), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: 'not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await client.capabilities();
    await client.listWorkspaceSessionsPage('/work/a');
    await client.listWorkspaceSessionsPage('/work/b');

    expect(urls[1]).toBe(
      'http://daemon/workspace/%2Fwork%2Fa/sessions?size=20',
    );
    expect(urls[2]).toBe(
      'http://daemon/workspaces/%2Fwork%2Fb/sessions?size=20',
    );
  });
});
