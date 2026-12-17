/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { DaemonSessionClient } from '../../src/daemon/DaemonSessionClient.js';

describe('DaemonClient POST /session initial displayName', () => {
  it('forwards displayName and titleSource on POST /session and exposes echoed displayName on DaemonSessionClient', async () => {
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(
          JSON.stringify({
            sessionId: 'sess-1',
            workspaceCwd: '/workspace',
            attached: false,
            displayName: 'Fix nav bar',
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          },
        ),
    );
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      token: 'secret',
      fetch,
    });

    const session = await client.createOrAttachSession({
      workspaceCwd: '/workspace',
      displayName: 'Fix nav bar',
      titleSource: 'manual',
    });

    expect(fetch).toHaveBeenCalledOnce();
    const init = fetch.mock.calls[0]?.[1];
    expect(JSON.parse(String(init?.body))).toEqual({
      cwd: '/workspace',
      displayName: 'Fix nav bar',
      titleSource: 'manual',
    });
    expect(session.displayName).toBe('Fix nav bar');

    const sessionClient = new DaemonSessionClient({ client, session });
    expect(sessionClient.displayName).toBe('Fix nav bar');
  });

  it('omits displayName and titleSource when not supplied and tolerates older daemon responses without displayName', async () => {
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(
          JSON.stringify({
            sessionId: 'sess-legacy',
            workspaceCwd: '/workspace',
            attached: false,
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          },
        ),
    );
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      token: 'secret',
      fetch,
    });

    const session = await client.createOrAttachSession({
      workspaceCwd: '/workspace',
    });

    const init = fetch.mock.calls[0]?.[1];
    expect(JSON.parse(String(init?.body))).toEqual({
      cwd: '/workspace',
    });
    expect(session.displayName).toBeUndefined();

    const sessionClient = new DaemonSessionClient({ client, session });
    expect(sessionClient.displayName).toBeUndefined();
  });
});
