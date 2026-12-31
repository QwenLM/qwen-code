/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { DaemonSessionClient } from '../../src/daemon/DaemonSessionClient.js';

it.each([false, null])(
  'sends the dedicated budget action with args %j',
  async (args) => {
    const bodies: unknown[] = [];
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: async (_, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({ changed: true });
      },
    });
    const budget = { maxAgents: 1, defaultModel: 'test:small' };
    await client.sessionWorkflowTaskAction(
      'a',
      'audit',
      'run-saved-with-budget',
      'client',
      { args, budget },
    );
    await client.sessionWorkflowTaskAction(
      'a',
      'audit',
      'run-saved',
      'client',
      { args },
    );
    await client.sessionWorkflowTaskAction('a', 'audit', 'run-saved');
    expect(bodies).toEqual([
      { action: 'run-saved-with-budget', args, budget },
      { action: 'run-saved', args },
      { action: 'run-saved' },
    ]);
  },
);

it('sends a budget-only session start without adding args', async () => {
  const bodies: unknown[] = [];
  const client = new DaemonClient({
    baseUrl: 'http://daemon',
    fetch: async (_, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ changed: true });
    },
  });
  const session = new DaemonSessionClient({
    client,
    session: {
      sessionId: 'a',
      workspaceCwd: '/work',
      attached: true,
      clientId: 'client',
    },
  });
  const budget = { concurrency: 2, maxOutputTokens: 80 };
  await session.controlWorkflowTask('audit', 'run-saved-with-budget', {
    budget,
  });
  expect(bodies).toStrictEqual([{ action: 'run-saved-with-budget', budget }]);
});

it('rejects a dedicated start without budget before sending', async () => {
  const fetch = vi.fn();
  const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
  await expect(
    client.sessionWorkflowTaskAction('a', 'audit', 'run-saved-with-budget'),
  ).rejects.toThrow(/budget is required/);
  expect(fetch).not.toHaveBeenCalled();
});
