/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';

import type { BridgeEvent } from './eventBus.js';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';
import { SERVE_STATUS_EXT_METHODS } from './status.js';

const effortOption = (effort: string) => ({
  id: 'reasoning_effort',
  name: 'Thinking Effort',
  type: 'select' as const,
  currentValue: effort,
  options: [
    { name: 'Low', value: 'low' },
    { name: 'Medium', value: 'medium' },
    { name: 'High', value: 'high' },
  ],
});

const modelOption = (modelId: string) => ({
  id: 'model',
  name: 'Model',
  type: 'select' as const,
  currentValue: modelId,
  options: [
    { name: 'Model A', value: 'model-a' },
    { name: 'Model B', value: 'model-b' },
  ],
});

const models = {
  currentModelId: 'model-a',
  availableModels: [
    { modelId: 'model-a', name: 'Model A' },
    { modelId: 'model-b', name: 'Model B' },
  ],
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const effortChanges = (events: BridgeEvent[]): unknown[] =>
  events
    .filter((event) => event.type === 'session_update')
    .map(
      (event) =>
        event.data as {
          update?: {
            sessionUpdate?: string;
            _meta?: { qwenReasoningEffortChange?: unknown };
          };
        },
    )
    .filter((data) => data.update?.sessionUpdate === 'config_option_update')
    .map((data) => data.update?._meta?.qwenReasoningEffortChange);

/**
 * A spawned (never restored) session has no `restoreState`, so the divider
 * metadata has to come from what the agent advertised in its create response
 * and from each subsequent config-option response.
 */
const startSpawnedSession = async (
  opts?: Parameters<typeof makeChannel>[0],
) => {
  const handle = makeChannel({
    newSessionImpl: (params) => ({
      sessionId: `sess:${params.cwd}`,
      models,
      configOptions: [effortOption('medium'), modelOption('model-a')],
    }),
    ...opts,
  });
  const bridge = makeBridge({ channelFactory: async () => handle.channel });
  const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
  const events: BridgeEvent[] = [];
  const collecting = (async () => {
    for await (const event of bridge.subscribeEvents(session.sessionId)) {
      events.push(event);
    }
  })();
  collecting.catch(() => {});
  return { handle, bridge, sessionId: session.sessionId, events };
};

describe('timeline divider metadata on a spawned session', () => {
  it('carries the effort the agent advertised at create time as previous', async () => {
    const { handle, bridge, sessionId, events } = await startSpawnedSession();
    try {
      vi.spyOn(handle.agent, 'setSessionConfigOption').mockResolvedValue({
        configOptions: [effortOption('high')],
      });

      await bridge.setSessionConfigOption(sessionId, {
        sessionId,
        configId: 'reasoning_effort',
        value: 'high',
      });
      await settle();

      expect(effortChanges(events)).toEqual([
        { previous: 'medium', next: 'high' },
      ]);
    } finally {
      await bridge.shutdown();
    }
  });

  it('takes previous from the last response, not the create snapshot', async () => {
    const { handle, bridge, sessionId, events } = await startSpawnedSession();
    try {
      vi.spyOn(handle.agent, 'setSessionConfigOption')
        .mockResolvedValueOnce({ configOptions: [effortOption('high')] })
        .mockResolvedValueOnce({ configOptions: [effortOption('low')] });

      for (const value of ['high', 'low']) {
        await bridge.setSessionConfigOption(sessionId, {
          sessionId,
          configId: 'reasoning_effort',
          value,
        });
      }
      await settle();

      expect(effortChanges(events)).toEqual([
        { previous: 'medium', next: 'high' },
        { previous: 'high', next: 'low' },
      ]);
    } finally {
      await bridge.shutdown();
    }
  });

  it('resolves both model labels from the advertised model list', async () => {
    const { handle, bridge, sessionId, events } = await startSpawnedSession();
    try {
      vi.spyOn(handle.agent, 'setSessionConfigOption').mockResolvedValue({
        configOptions: [modelOption('model-b')],
      });

      await bridge.setSessionConfigOption(sessionId, {
        sessionId,
        configId: 'model',
        value: 'model-b',
      });
      await settle();

      const switched = events
        .filter((event) => event.type === 'model_switched')
        .map((event) => event.data);
      expect(switched).toEqual([
        {
          sessionId,
          modelId: 'model-b',
          previousModelId: 'model-a',
          modelLabel: 'Model B',
          previousModelLabel: 'Model A',
        },
      ]);
    } finally {
      await bridge.shutdown();
    }
  });

  it('refreshes advertised effort from a pushed config_option_update', async () => {
    const { handle, bridge, sessionId, events } = await startSpawnedSession();
    try {
      await handle.agentConnection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: [effortOption('low')],
        },
      });
      await settle();

      vi.spyOn(handle.agent, 'setSessionConfigOption').mockResolvedValue({
        configOptions: [effortOption('high')],
      });
      await bridge.setSessionConfigOption(sessionId, {
        sessionId,
        configId: 'reasoning_effort',
        value: 'high',
      });
      await settle();

      expect(effortChanges(events)).toEqual([
        undefined,
        { previous: 'low', next: 'high' },
      ]);
    } finally {
      await bridge.shutdown();
    }
  });

  it('refreshes advertised effort and model labels during post-switch reconcile', async () => {
    let reconcileResolve!: () => void;
    const reconciled = new Promise<void>((resolve) => {
      reconcileResolve = resolve;
    });
    const refreshedModels = {
      currentModelId: 'model-c',
      availableModels: [
        { modelId: 'model-a', name: 'Model A' },
        { modelId: 'model-b', name: 'Model B' },
        { modelId: 'model-c', name: 'Model C' },
      ],
    };
    const { handle, bridge, sessionId, events } = await startSpawnedSession({
      extMethodImpl: (method) => {
        if (method === SERVE_STATUS_EXT_METHODS.sessionContext) {
          reconcileResolve();
          return {
            state: {
              models: refreshedModels,
              configOptions: [effortOption('low'), modelOption('model-c')],
            },
          };
        }
        return {};
      },
    });
    try {
      (
        handle.agent as unknown as {
          unstable_setSessionModel: () => Promise<Record<string, unknown>>;
        }
      ).unstable_setSessionModel = vi.fn(async () => ({}));

      await bridge.setSessionModel(sessionId, {
        sessionId,
        modelId: 'model-b',
      });
      await reconciled;
      await settle();

      vi.spyOn(handle.agent, 'setSessionConfigOption').mockResolvedValue({
        configOptions: [effortOption('high')],
      });
      await bridge.setSessionConfigOption(sessionId, {
        sessionId,
        configId: 'reasoning_effort',
        value: 'high',
      });
      await settle();

      const switched = events
        .filter((event) => event.type === 'model_switched')
        .map((event) => event.data);
      expect(switched).toEqual([
        {
          sessionId,
          modelId: 'model-b',
          previousModelId: 'model-a',
          modelLabel: 'Model B',
          previousModelLabel: 'Model A',
        },
        {
          sessionId,
          modelId: 'model-c',
          previousModelId: 'model-b',
          modelLabel: 'Model C',
          previousModelLabel: 'Model B',
          reconciled: true,
        },
      ]);
      expect(effortChanges(events)).toEqual([
        { previous: 'low', next: 'high' },
      ]);
    } finally {
      await bridge.shutdown();
    }
  });
});
