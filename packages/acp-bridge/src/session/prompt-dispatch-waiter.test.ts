/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  AgentSideConnection,
  PROTOCOL_VERSION,
  type Agent,
} from '@agentclientprotocol/sdk';
import { CHILD_NOTIFICATIONS } from '@qwen-code/acp-protocol/child/methods.js';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { createHttpAcpBridge } from '../bridge.js';
import { BridgeClient } from '../bridgeClient.js';
import { createInMemoryChannel } from '../channel/inMemoryChannel.js';
import { EventBus } from '../eventBus.js';
import {
  canSkipSuppressedSpawnRpc,
  handleLlmRequestDispatchedNotification,
  matchesNewSessionActiveModel,
  PromptDispatchWaiter,
} from './prompt-dispatch-waiter.js';

describe('PromptDispatchWaiter', () => {
  it('resolves immediately when dispatch was recorded before waiting', async () => {
    const waiter = new PromptDispatchWaiter();
    waiter.recordDispatch('s1', 'p1', 1766000000123);
    waiter.recordDispatch('s1', 'p1', 1766000000999);
    await expect(waiter.waitForDispatch('s1', 'p1', 500)).resolves.toBe(
      1766000000123,
    );
  });

  it('resolves a pending wait when dispatch arrives later', async () => {
    const waiter = new PromptDispatchWaiter();
    const pending = waiter.waitForDispatch('s1', 'p2', 2_000);
    waiter.recordDispatch('s1', 'p2', 1766000000456);
    await expect(pending).resolves.toBe(1766000000456);
  });

  it('preserves recorded dispatch even if the prompt settles before wait starts', async () => {
    const waiter = new PromptDispatchWaiter();
    waiter.recordDispatch('s1', 'p3', 1766000000789);
    waiter.recordSettled('s1', 'p3');
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      waiter.waitForDispatch('s1', 'p3', 500, aborted.signal),
    ).resolves.toBe(1766000000789);
  });

  it('resolves undefined immediately when prompt settles before dispatch', async () => {
    const waiter = new PromptDispatchWaiter();
    const pending = waiter.waitForDispatch('s1', 'p4', 10_000);
    waiter.recordSettled('s1', 'p4');
    await expect(pending).resolves.toBeUndefined();
    await expect(
      waiter.waitForDispatch('s1', 'p4', 10_000),
    ).resolves.toBeUndefined();
  });

  it('resolves undefined on abort, timeout, and dispose', async () => {
    const waiter = new PromptDispatchWaiter();
    const ac = new AbortController();
    const abortedWait = waiter.waitForDispatch('s1', 'p5', 10_000, ac.signal);
    ac.abort();
    await expect(abortedWait).resolves.toBeUndefined();

    await expect(
      waiter.waitForDispatch('s1', 'p6', 5),
    ).resolves.toBeUndefined();

    const disposedWait = waiter.waitForDispatch('s1', 'p7', 10_000);
    waiter.dispose();
    await expect(disposedWait).resolves.toBeUndefined();
  });

  it('validates notification payloads and ignores malformed frames', () => {
    const onDispatch = vi.fn();
    handleLlmRequestDispatchedNotification(
      { sessionId: 's1', promptId: 'p1', dispatchedAtMs: 1766000000100 },
      onDispatch,
    );
    expect(onDispatch).toHaveBeenCalledWith('s1', 'p1', 1766000000100);

    onDispatch.mockClear();
    for (const bad of [
      { sessionId: '', promptId: 'p1', dispatchedAtMs: 100 },
      { sessionId: 's1', promptId: '', dispatchedAtMs: 100 },
      { sessionId: 's1', promptId: 'p1', dispatchedAtMs: 0 },
      { sessionId: 's1', promptId: 'p1', dispatchedAtMs: -5 },
      { sessionId: 's1', promptId: 'p1', dispatchedAtMs: 12.5 },
      { sessionId: 's1', promptId: 'p1', dispatchedAtMs: '100' },
    ]) {
      handleLlmRequestDispatchedNotification(bad, onDispatch);
    }
    expect(onDispatch).not.toHaveBeenCalled();
  });

  it('delivers llmRequestDispatched via BridgeClient without publishing onto EventBus', async () => {
    const events = new EventBus();
    const waiter = new PromptDispatchWaiter();
    const clientArgs = new Array(37).fill(undefined) as ConstructorParameters<
      typeof BridgeClient
    >;
    clientArgs[0] = () => ({ events }) as never;
    clientArgs[36] = waiter.bindChannel((s) => s === 's1');
    const client = new BridgeClient(...clientArgs);

    const pending = waiter.waitForDispatch('s1', 'bp-1', 1_000);
    await client.extNotification(CHILD_NOTIFICATIONS.llmRequestDispatched, {
      sessionId: 's1',
      promptId: 'bp-1',
      dispatchedAtMs: 1766000000321,
    });
    await expect(pending).resolves.toBe(1766000000321);
    expect(events.lastEventId).toBe(0);
  });

  it('suppresses startup EventBus publishes while keeping post-startup publishes live', () => {
    const bus = new EventBus();
    bus.setPublishSuppressed(true);
    expect(bus.publish({ type: 'model_switched', data: {} })).toBeUndefined();
    expect(bus.lastEventId).toBe(0);
    bus.setPublishSuppressed(false);
    expect(bus.publish({ type: 'user_message_chunk', data: {} })?.id).toBe(1);
    expect(bus.lastEventId).toBe(1);
  });

  it('keeps suppressStartupEvents active across spawnOrAttach until sendPrompt admission', async () => {
    let agentConn: AgentSideConnection | undefined;
    const bridge = createHttpAcpBridge({
      boundWorkspace: '/tmp/ws-suppress-test',
      channelFactory: async () => {
        const { clientStream, agentStream } = createInMemoryChannel();
        const agent = {
          initialize: async () => ({
            protocolVersion: PROTOCOL_VERSION,
            agentCapabilities: {},
          }),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: 'sess-suppress-1' }),
          unstable_setSessionModel: async () => ({}),
          extMethod: async (method: string) => {
            if (method.endsWith('approval_mode')) {
              return { previous: 'default', current: 'yolo' };
            }
            return { persisted: true };
          },
          prompt: async () => {
            await agentConn?.extNotification(
              CHILD_NOTIFICATIONS.llmRequestDispatched,
              {
                sessionId: 'sess-suppress-1',
                promptId: 'bp-real-1',
                dispatchedAtMs: 1766000000555,
              },
            );
            return { stopReason: 'end_turn' as const };
          },
          cancel: async () => {},
        };
        agentConn = new AgentSideConnection(
          () => agent as unknown as Agent,
          agentStream,
        );
        return {
          stream: clientStream,
          exited: new Promise(() => {}),
          kill: async () => {},
          killSync: () => {},
        };
      },
    });

    try {
      const session = await bridge.spawnOrAttach({
        workspaceCwd: '/tmp/ws-suppress-test',
        sessionScope: 'thread',
        modelServiceId: 'qwen3-coder-plus',
        approvalMode: ApprovalMode.YOLO,
        sourceType: 'default',
        suppressStartupEvents: true,
      });

      // Late startup updates arriving AFTER spawnOrAttach returns must still be suppressed.
      await agentConn?.sessionUpdate({
        sessionId: session.sessionId,
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [],
        },
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(bridge.getSessionLastEventId(session.sessionId)).toBe(0);

      // Admission clears suppression immediately and publishes turn frames + t4 IPC.
      const promptDone = bridge.sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'hi' }],
        },
        undefined,
        { promptId: 'bp-real-1', clientId: session.clientId, userPrompt: true },
      );
      const t4 = await bridge.waitForPromptLlmDispatch!(
        session.sessionId,
        'bp-real-1',
        2_000,
      );
      await promptDone;
      expect(t4).toBe(1766000000555);
      expect(bridge.getSessionLastEventId(session.sessionId)).toBeGreaterThan(
        0,
      );
    } finally {
      await bridge.shutdown();
    }
  });

  it('skips redundant model/approval RPCs only for suppressed startup spawns when session/new already matches', () => {
    const m = (modelId: string, baseModelId: string) => ({
      modelId,
      _meta: { baseModelId },
    });
    const cur = 'qwen3-coder-plus(openai)';
    const resp = {
      models: {
        currentModelId: cur,
        availableModels: [
          m(cur, 'qwen3-coder-plus'),
          m('qwen-max(openai)', 'qwen-max'),
        ],
      },
    };
    const ambig = {
      currentModelId: cur,
      availableModels: [
        m(cur, 'qwen3-coder-plus'),
        m('qwen3-coder-plus(dashscope)', 'qwen3-coder-plus'),
      ],
    };
    expect([
      matchesNewSessionActiveModel(cur, resp.models, cur),
      matchesNewSessionActiveModel(cur, resp.models, 'qwen3-coder-plus'),
      matchesNewSessionActiveModel(cur, resp.models, 'qwen-max'),
      matchesNewSessionActiveModel(cur, ambig, 'qwen3-coder-plus'),
    ]).toEqual([true, true, false, false]);
    const entry = { currentModelId: cur, currentApprovalMode: 'yolo' };
    expect([
      canSkipSuppressedSpawnRpc.model(true, entry, resp, 'qwen3-coder-plus'),
      canSkipSuppressedSpawnRpc.model(false, entry, resp, 'qwen3-coder-plus'),
      canSkipSuppressedSpawnRpc.approval(true, false, entry, 'yolo'),
      canSkipSuppressedSpawnRpc.approval(true, true, entry, 'yolo'),
      canSkipSuppressedSpawnRpc.approval(false, false, entry, 'yolo'),
    ]).toEqual([true, false, true, false, false]);
  });
});
