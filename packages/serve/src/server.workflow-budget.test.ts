/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import {
  baseOpts,
  createServeApp,
  fakeBridge,
  request,
  WS_BOUND,
} from './__tests__/server-test-fixture.js';
import { ConnectionRegistry } from './acp-http/connection-registry.js';
import { AcpDispatcher } from './acp-http/dispatch.js';

const budget = { maxAgents: 2 };
const invalid = [
  ...[
    'run-saved',
    'run-script',
    'save-copy',
    'preview-run',
    'save-run',
    'pause',
    'resume',
    'retry',
    'rerun',
    'delete-history',
  ].map((action) => ({ action, budget })),
  { action: 'run-saved', budget: null },
  { action: 'run-saved-with-budget' },
  { action: 'run-saved-with-budget', budget: null },
  { action: 'run-saved-with-budget', budget: {} },
  { action: 'run-saved-with-budget', budget: [1] },
  { action: 'run-saved-with-budget', budget: 'invalid' },
];
const valid = { action: 'run-saved-with-budget', budget, args: null };

it('rejects mismatched REST workflow budgets before calling the bridge', async () => {
  const bridge = fakeBridge({});
  const app = createServeApp(
    { ...baseOpts, workspace: WS_BOUND, token: 'secret' },
    undefined,
    { bridge, primaryWorkspaceTrusted: true },
  );
  const post = (body: object) =>
    request(app)
      .post('/session/s-1/tasks/deep-review/workflow-action')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Authorization', 'Bearer secret')
      .send(body);
  for (const body of invalid) {
    const response = await post(body).expect(400);
    expect(response.body.code).toBe('workflow_invalid_params');
  }
  expect(bridge.controlSessionWorkflowTaskCalls).toEqual([]);
  await post(valid).expect(200);
  await post({
    action: 'save-copy',
    script: 'return 2',
    overwrite: true,
    scope: 'user',
  }).expect(200);
  expect(bridge.controlSessionWorkflowTaskCalls[1]?.input).toEqual({
    script: 'return 2',
  });
  expect(bridge.controlSessionWorkflowTaskCalls).toMatchObject([
    { action: valid.action, input: { budget, args: null } },
    { action: 'save-copy', taskId: 'deep-review' },
  ]);
});

it('rejects mismatched ACP HTTP/WS workflow budgets before calling the bridge', async () => {
  const bridge = fakeBridge({});
  const registry = new ConnectionRegistry();
  const dispatcher = new AcpDispatcher(
    bridge,
    WS_BOUND,
    () => ({}),
    {} as never,
    {} as never,
    {} as never,
  );
  const conn = registry.create(true)!;
  conn.ownedSessions.add('s-1');
  conn.getOrCreateSession('s-1').clientId = 'client-1';
  const send = vi.spyOn(conn, 'sendConn');
  const dispatch = (body: object) =>
    dispatcher.handle(conn, {
      jsonrpc: '2.0',
      id: 1,
      method: '_qwen/session/tasks/workflow_action',
      params: { sessionId: 's-1', taskId: 'deep-review', ...body },
    });
  try {
    for (const body of invalid) {
      send.mockClear();
      await dispatch(body);
      expect(send.mock.calls[0]?.[0]).toMatchObject({
        error: {
          code: -32602,
          data: { errorKind: 'workflow_invalid_params', httpStatus: 400 },
        },
      });
    }
    expect(bridge.controlSessionWorkflowTaskCalls).toEqual([]);
    await dispatch(valid);
    await dispatch({ action: 'save-copy', script: 'return 3' });
    expect(bridge.controlSessionWorkflowTaskCalls).toMatchObject([
      { action: valid.action, input: { budget, args: null } },
      {
        action: 'save-copy',
        taskId: 'deep-review',
        input: { script: 'return 3' },
      },
    ]);
  } finally {
    registry.dispose();
  }
});
