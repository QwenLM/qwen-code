/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  INVOCATION_CONTEXT_META_KEY,
  parseInvocationContext,
} from '@qwen-code/qwen-code-core/utils/invocation-context.js';
import type { BridgeOptions } from '../bridgeOptions.js';
import { deferred } from '../internal/bridge-test-helpers.js';
import { makeBridge, makeChannel, WS_A } from '../internal/testUtils.js';
import { SERVE_CONTROL_EXT_METHODS } from '../status.js';

async function startTurn() {
  const done = deferred<void>();
  const handle = makeChannel({
    promptImpl: async () => {
      await done.promise;
      return { stopReason: 'end_turn' };
    },
  });
  const read = vi.fn<NonNullable<BridgeOptions['onSessionReference']>>();
  const bridge = makeBridge({
    channelFactory: async () => handle.channel,
    onSessionReference: read,
  });
  const { sessionId, clientId } = await bridge.spawnOrAttach({
    workspaceCwd: WS_A,
  });
  const turn = bridge.sendPrompt(
    sessionId,
    { sessionId, prompt: [{ type: 'text', text: 'work' }] },
    undefined,
    { clientId },
  );
  onTestFinished(async () => {
    done.resolve();
    await turn;
    await bridge.shutdown();
  });
  await vi.waitFor(() => expect(handle.agent.promptCalls).toHaveLength(1));
  const context = parseInvocationContext(
    handle.agent.promptCalls[0]!._meta?.[INVOCATION_CONTEXT_META_KEY],
  );
  const { sessionReference } = SERVE_CONTROL_EXT_METHODS;
  const request = (params: Record<string, unknown> = {}) =>
    handle.agentConnection.extMethod(sessionReference, {
      callerSessionId: sessionId,
      promptId: context?.promptId,
      sessionId: 'source',
      ...params,
    });
  return { request, read, sessionId, done, turn };
}

describe('session reference requests over ACP', () => {
  const source = { workspaceGeneration: 'generation' };
  const page = { text: 'excerpt', truncated: true, nextCursor: 'older' };

  it('probes without returning text and reads pages for the selected generation', async () => {
    const { request, read } = await startTurn();
    read.mockResolvedValueOnce(source).mockResolvedValue(page);
    await expect(request()).resolves.toEqual(source);
    expect(read).toHaveBeenCalledWith({ sessionId: 'source' });
    await expect(request(source)).resolves.toEqual(page);
    await expect(request({ ...source, cursor: 'next' })).resolves.toEqual(page);
    expect(read).toHaveBeenLastCalledWith({
      sessionId: 'source',
      ...source,
      cursor: 'next',
    });
    await expect(request()).resolves.toEqual({});
    read.mockResolvedValueOnce(undefined);
    await expect(request(source)).resolves.toEqual({});
    read.mockRejectedValueOnce(new Error('private path'));
    await expect(request(source)).resolves.toEqual({});
  });

  it('rejects other callers, self references and cursors without a generation', async () => {
    const { request, read, sessionId } = await startTurn();
    for (const params of [
      { callerSessionId: 'foreign' },
      { sessionId },
      { cursor: 'older' },
      { workspaceGeneration: 1 },
    ]) {
      await expect(request(params)).rejects.toMatchObject({ code: -32602 });
    }
    await expect(request({ promptId: 'stale' })).resolves.toEqual({});
    expect(read).not.toHaveBeenCalled();
  });

  it('discards a page when the initiating turn has settled', async () => {
    const { request, read, done, turn } = await startTurn();
    const pending = deferred<typeof page>();
    read.mockReturnValue(pending.promise);
    const result = request(source);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    done.resolve();
    await turn;
    pending.resolve(page);
    await expect(result).resolves.toEqual({});
  });
});
