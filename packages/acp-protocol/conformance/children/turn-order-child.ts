/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { REQUESTED_SESSION_ID_META_KEY } from '../../src/child/meta-keys.js';
import {
  CHILD_NOTIFICATIONS,
  SERVE_CONTROL_EXT_METHODS,
  START_TURN_METHOD,
} from '../../src/child/methods.js';
import type { ChildUnderTest } from '../child-under-test.js';

const program = String.raw`
  const { createInterface } = require('node:readline');
  const { startTurn, endTurn, goalControl, requestedSessionId, reversed } =
    JSON.parse(process.argv[1]);
  let pendingEnd;
  let pendingGoalEnd;

  function send(...messages) {
    const lines = messages.map((message) =>
      JSON.stringify({ jsonrpc: '2.0', ...message })
    );
    process.stdout.write(lines.join('\n') + '\n');
  }

  createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, method, params, result } = JSON.parse(line);
    if (method === 'initialize') {
      send({ id, result: { protocolVersion: params.protocolVersion, agentCapabilities: {} } });
    } else if (method === 'session/new') {
      send({ id, result: { sessionId: params._meta[requestedSessionId] } });
    } else if (method === goalControl) {
      const turn = { sessionId: params.sessionId, turnId: 'goal-turn', source: 'goal' };
      const start = { id: 'goal-admit', method: startTurn, params: turn };
      const end = {
        method: endTurn,
        params: { ...turn, reason: 'end_turn', promptId: 'goal-prompt' },
      };
      if (reversed) {
        send(end, start, { id, result: {} });
      } else {
        pendingGoalEnd = end;
        send(start, { id, result: {} });
      }
    } else if (method === 'session/prompt') {
      const turn = {
        sessionId: params.sessionId,
        turnId: 'background-turn',
        source: 'background_notification',
      };
      const start = {
        id: 'admit',
        method: startTurn,
        params: { ...turn, taskId: 'background-task', kind: 'shell', startedAt: Date.now() },
      };
      const end = { method: endTurn, params: { ...turn, reason: 'end_turn' } };
      const response = { id, result: { stopReason: 'end_turn' } };
      if (reversed) {
        send(end, start, response);
      } else {
        pendingEnd = end;
        send(response, start);
      }
    } else if (id === 'admit' && result?.accepted && pendingEnd) {
      send(pendingEnd);
      pendingEnd = undefined;
    } else if (id === 'goal-admit' && result?.accepted && pendingGoalEnd) {
      send(pendingGoalEnd);
      pendingGoalEnd = undefined;
    }
  });
`;

/** Sends reversed messages together so both can be buffered before lookup. */
const child: ChildUnderTest = {
  name: 'turn-order-child',
  launch: ({ env }) => ({
    command: process.execPath,
    args: [
      '-e',
      program,
      JSON.stringify({
        startTurn: START_TURN_METHOD,
        endTurn: CHILD_NOTIFICATIONS.endTurn,
        goalControl: SERVE_CONTROL_EXT_METHODS.sessionGoalControl,
        requestedSessionId: REQUESTED_SESSION_ID_META_KEY,
        reversed: process.env['TURN_ORDER_FIXTURE'] === 'reversed',
      }),
    ],
    env,
  }),
  toolCalls: {
    runInBackground: (input) => ({ name: 'background', input }),
  },
  unsupported: {},
  waitMs: 1000,
};

export default child;
