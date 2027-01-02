/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, onTestFinished } from 'vitest';
import { RequestError } from '@agentclientprotocol/sdk';
import { makeBridge, makeChannel, WS_A } from '../internal/testUtils.js';

describe('acp-bridge turn_error loopReason and toolCallSummary propagation', () => {
  it('publishes default_cap and toolCallSummary on turn_error events from ACP RequestError data', async () => {
    const summary =
      'read_file ×759, grep_search ×217, 0 writes, repeated read: autofix-pr.ts ×161';
    const handle = makeChannel({
      promptImpl: () => {
        throw new RequestError(
          -32603,
          `Loop detection halted the run (turn_tool_call_cap: the turn reached the default per-turn safety limit (1000 tool calls)). Tool calls: ${summary}.`,
          {
            code: 'LOOP_DETECTED',
            errorKind: 'loop_detected',
            loopType: 'turn_tool_call_cap',
            loopReason: 'default_cap',
            toolCallCount: 1001,
            toolCallLimit: 1000,
            toolCallSummary: summary,
          },
        );
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    onTestFinished(async () => {
      await bridge.shutdown();
    });

    const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const abort = new AbortController();
    const seen: Array<{ type: string; data: unknown }> = [];
    const reader = (async () => {
      for await (const event of bridge.subscribeEvents(session.sessionId, {
        signal: abort.signal,
      })) {
        seen.push({ type: event.type, data: event.data });
        if (event.type === 'turn_error') {
          abort.abort();
          break;
        }
      }
    })();

    await expect(
      bridge.sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'do work' }],
        },
        undefined,
        { clientId: session.clientId },
      ),
    ).rejects.toThrow(/default per-turn safety limit/);

    await reader;

    const turnError = seen.find((event) => event.type === 'turn_error');
    expect(turnError?.data).toMatchObject({
      code: 'LOOP_DETECTED',
      errorKind: 'loop_detected',
      loopType: 'turn_tool_call_cap',
      loopReason: 'default_cap',
      toolCallCount: 1001,
      toolCallLimit: 1000,
      toolCallSummary: summary,
    });
  });
});
