/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import { expect, it } from 'vitest';
import { AcpDispatcher } from './acp-http/dispatch.js';
import { ConnectionRegistry } from './acp-http/connection-registry.js';
import {
  baseOpts,
  createServeApp,
  fakeBridge,
  request,
  WS_BOUND,
} from './__tests__/server-test-fixture.js';

it('binds ACP HTTP/WS capture to the connection and strips start inputs', async () => {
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
  const capture = { name: 'report', digest: 'abcd' };
  try {
    for (const action of ['preview-run', 'save-run', 'save-copy']) {
      await dispatcher.handle(conn, {
        jsonrpc: '2.0',
        id: 1,
        method: '_qwen/session/tasks/workflow_action',
        params: {
          sessionId: 's-1',
          taskId: 'wf_abc',
          clientId: 'ignored',
          action,
          capture: { ...capture, script: 'private' },
          args: 'private',
          script: 'ignored',
        },
      });
    }
    expect(bridge.controlSessionWorkflowTaskCalls).toMatchObject([
      { action: 'preview-run', context: { clientId: 'client-1' } },
      { action: 'save-run', context: { clientId: 'client-1' } },
      { action: 'save-copy', context: { clientId: 'client-1' } },
    ]);
    expect(
      bridge.controlSessionWorkflowTaskCalls.map((call) => call.input),
    ).toEqual([undefined, { capture }, { script: 'ignored' }]);
  } finally {
    registry.dispose();
  }
});

it.each(['preview-run', 'save-run'])(
  'maps a missing client id for %s to 403',
  async (action) => {
    const bridge = fakeBridge({
      controlSessionWorkflowTaskImpl: async () => {
        throw RequestError.invalidParams(
          { errorKind: 'client_id_required' },
          'A session-bound client id is required',
        );
      },
    });
    const app = createServeApp(
      { ...baseOpts, workspace: WS_BOUND, token: 'secret' },
      undefined,
      { bridge, primaryWorkspaceTrusted: true },
    );
    const { body } = await request(app)
      .post('/session/s-1/tasks/wf_abc/workflow-action')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Authorization', 'Bearer secret')
      .send({ action })
      .expect(403);
    expect(body).toMatchObject({
      code: 'client_id_required',
      errorKind: 'client_id_required',
    });
  },
);

it.each([true, false])(
  'gates run capture on workspace trust (%s)',
  async (trusted) => {
    const bridge = fakeBridge({});
    const app = createServeApp(
      { ...baseOpts, workspace: WS_BOUND, token: 'secret' },
      undefined,
      { bridge, primaryWorkspaceTrusted: trusted },
    );
    const capture = { name: 'report', digest: 'abcd' };
    for (const action of ['preview-run', 'save-run', 'save-copy']) {
      await request(app)
        .post('/session/s-1/tasks/wf_abc/workflow-action')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ action, capture, script: 'ignored', args: 'private' })
        .expect(200);
    }
    if (!trusted) expect(bridge.controlSessionWorkflowTaskCalls).toEqual([]);
    else {
      expect(
        bridge.controlSessionWorkflowTaskCalls.map(
          ({ taskId, action, input, context }) => [
            taskId,
            action,
            input,
            context?.clientId,
          ],
        ),
      ).toEqual([
        ['wf_abc', 'preview-run', undefined, 'client-1'],
        ['wf_abc', 'save-run', { capture }, 'client-1'],
        ['wf_abc', 'save-copy', { script: 'ignored' }, 'client-1'],
      ]);
    }
  },
);
