/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { Config } from '../../config/config.js';
import { StreamEventType, type LlmChat } from '../../core/llm-chat.js';
import {
  fnCall,
  modelChunk,
  streamOf,
} from '../../test-utils/model-fixtures.js';
import { AgentEventEmitter, AgentEventType } from './agent-events.js';
import { AgentHeadless, ContextState } from './agent-headless.js';
import { AgentTerminateMode } from './agent-types.js';

async function createAgent(emitter: AgentEventEmitter, max_turns = 4) {
  const config = new Config({
    cwd: '/tmp',
    targetDir: '/tmp',
    debugMode: false,
    model: 'qwen3.8-flash',
    usageStatisticsEnabled: false,
    bareMode: true,
  });
  const registry = await config.createToolRegistry(undefined, {
    skipDiscovery: true,
  });
  vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
  const scope = await AgentHeadless.create(
    'shell-owner',
    config,
    { systemPrompt: 'Test agent' },
    { model: 'qwen3.8-flash' },
    { max_turns },
    { tools: [] },
    emitter,
  );
  const send = vi.fn();
  vi.spyOn(scope.getCore(), 'createChat').mockResolvedValue({
    addHistory: vi.fn(),
    getHistory: () => [],
    getHistoryToolCallFingerprints: () => new Map(),
    sendMessageStream: send,
  } as unknown as LlmChat);
  return { scope, send };
}
describe('AgentHeadless shell delivery window', () => {
  it.each([
    { maxTurns: 1, accepted: [false] },
    { maxTurns: 2, accepted: [true, false] },
    { maxTurns: 0, accepted: [true, true, true] },
  ])(
    'routes shell results only while a later round can consume them (maxTurns=$maxTurns)',
    async ({ maxTurns, accepted }) => {
      const emitter = new AgentEventEmitter();
      const { scope, send } = await createAgent(emitter, maxTurns);

      const observations: boolean[] = [];
      emitter.on(AgentEventType.ROUND_START, () =>
        observations.push(scope.isReasoning),
      );
      for (const resetStats of [true, false]) {
        send.mockReset();
        for (const part of [
          fnCall('missing_tool', {}, 'a'),
          fnCall('missing_tool', {}, 'b'),
          { text: 'stop' },
        ]) {
          send.mockReturnValueOnce(
            streamOf({
              type: StreamEventType.CHUNK,
              value: modelChunk([part]),
            }),
          );
        }
        await scope.execute(new ContextState(), undefined, {
          resetStats,
        });
      }
      expect(observations).toEqual([...accepted, ...accepted]);
    },
  );

  it('opens shell delivery only during reasoning, including continuations', async () => {
    const emitter = new AgentEventEmitter();
    const { scope } = await createAgent(emitter);
    const observations: boolean[] = [];
    emitter.on(AgentEventType.FINISH, () =>
      observations.push(scope.isReasoning),
    );
    vi.spyOn(scope.getCore(), 'runReasoningLoop').mockImplementation(
      async () => {
        observations.push(scope.isReasoning);
        return {
          text: '',
          terminateMode: AgentTerminateMode.MAX_TURNS,
          turnsUsed: 1,
          loopType: null,
        };
      },
    );
    await scope.execute(new ContextState());
    await scope.execute(new ContextState(), undefined, {
      resetStats: false,
    });
    expect(observations).toEqual([true, false, true, false]);
  });

  it('closes shell delivery before synchronous error listeners', async () => {
    const emitter = new AgentEventEmitter();
    const { scope } = await createAgent(emitter);
    const observations: boolean[] = [];
    emitter.on(AgentEventType.ERROR, () =>
      observations.push(scope.isReasoning),
    );
    vi.spyOn(scope.getCore(), 'runReasoningLoop').mockRejectedValue(
      new Error('failed turn'),
    );
    await expect(scope.execute(new ContextState())).rejects.toThrow(
      'failed turn',
    );
    expect(observations).toEqual([false]);
  });
});
