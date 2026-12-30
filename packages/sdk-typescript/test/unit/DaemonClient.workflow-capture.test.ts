/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { DaemonSessionClient } from '../../src/daemon/DaemonSessionClient.js';

it('sends only the run identity and explicit capture fields', async () => {
  const bodies: unknown[] = [];
  const client = new DaemonClient({
    baseUrl: 'http://daemon',
    fetch: async (url, init) => {
      expect(String(url)).toContain('/session/a/tasks/wf_abc/workflow-action');
      expect(new Headers(init?.headers).get('X-Qwen-Client-Id')).toBe('c');
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ changed: false });
    },
  });
  const capture = { name: 'report', digest: 'abcd' };
  const input = {
    capture: { ...capture, result: 'private' },
    args: 'secret',
    script: 'other',
  };
  const session = new DaemonSessionClient({
    client,
    session: {
      sessionId: 'a',
      workspaceCwd: '/workspace',
      attached: true,
      clientId: 'c',
    },
  });
  for (const action of ['preview-run', 'save-run', 'save-copy'] as const) {
    await session.controlWorkflowTask('wf_abc', action, input);
  }
  expect(bodies).toEqual([
    { action: 'preview-run' },
    { action: 'save-run', capture },
    { action: 'save-copy', script: 'other' },
  ]);
});
