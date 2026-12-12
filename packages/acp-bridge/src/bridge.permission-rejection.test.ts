/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';

it.each([
  {
    label: 'Unicode line breaks',
    metadata: { rejectionReason: 'a\u000bb\u000cc\u0085d\u2028e\u2029f' },
    expected: 'a b c d e f',
  },
  {
    label: '1024 code points in more than 1024 UTF-16 units',
    metadata: { rejectionReason: '😀'.repeat(1024) },
    expected: '😀'.repeat(1024),
  },
  {
    label: 'bidi controls',
    metadata: { rejectionReason: '\u202eRead\u202c \u2066only\u2069' },
    expected: 'Read only',
  },
  {
    label: 'legacy field',
    metadata: { rejectionReason: '  Use a read-only operation.  ' },
    expected: 'Use a read-only operation.',
  },
  {
    label: 'namespaced field',
    metadata: {
      'qwen-code/rejectionReason': 'Use the namespaced reason.',
      rejectionReason: 'Ignore this legacy reason.',
    },
    expected: 'Use the namespaced reason.',
  },
  {
    label: 'overlong Unicode reason',
    metadata: {
      'qwen-code/rejectionReason': `${'x'.repeat(1023)}😀 extra`,
    },
    expected: `${'x'.repeat(1023)}😀`,
  },
  {
    label: 'control characters',
    metadata: {
      rejectionReason:
        '  \u001b[31mUse read-only mode.\u001b[0m\r\nNo writes.  ',
    },
    expected: 'Use read-only mode. No writes.',
  },
  {
    label: 'explicit Reject option',
    optionId: 'cancel',
    metadata: { 'qwen-code/rejectionReason': 'Use read-only mode.' },
    expected: 'Use read-only mode.',
  },
  {
    label: 'approval option ignores the reason',
    optionId: 'allow',
    metadata: { 'qwen-code/rejectionReason': 'Use read-only mode.' },
    expected: undefined,
  },
  { label: 'missing field', metadata: undefined, expected: undefined },
  {
    label: 'non-string field',
    metadata: { rejectionReason: 42 },
    expected: undefined,
  },
])(
  'round-trips optional rejection reasons on cancellation ($label)',
  async ({ metadata, expected, optionId }) => {
    const handle = makeChannel();
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const conn = handle.agentConnection;
    const signal = new AbortController();
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const events = bridge.subscribeEvents(session.sessionId, {
        signal: signal.signal,
      });
      const pending = conn.requestPermission({
        sessionId: session.sessionId,
        toolCall: { toolCallId: 'tool-rejection', title: 'Write a file' },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
        ],
      });
      const event = (await events[Symbol.asyncIterator]().next()).value!;
      expect(event.type).toBe('permission_request');
      const { requestId } = event.data as { requestId: string };
      const outcome = optionId
        ? ({ outcome: 'selected', optionId } as const)
        : ({ outcome: 'cancelled' } as const);
      expect(
        bridge.respondToSessionPermission(session.sessionId, requestId, {
          outcome,
          ...(metadata !== undefined
            ? {
                _meta: {
                  ...metadata,
                  'qwen.daemon.permissionCancelReason': 'timeout',
                },
              }
            : {}),
        }),
      ).toBe(true);
      await expect(pending).resolves.toEqual({
        outcome,
        ...(!optionId || expected !== undefined
          ? {
              _meta: {
                ...(!optionId
                  ? {
                      'qwen.daemon.permissionCancelReason': 'agent_cancelled',
                    }
                  : {}),
                ...(expected !== undefined
                  ? { 'qwen-code/rejectionReason': expected }
                  : {}),
              },
            }
          : {}),
      });
    } finally {
      signal.abort();
      await bridge.shutdown();
    }
  },
);
