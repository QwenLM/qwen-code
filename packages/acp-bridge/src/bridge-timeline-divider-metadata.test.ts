/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { SESSION_LOAD_UPDATES_METHOD } from '@qwen-code/acp-protocol/child/methods.js';

import type { BridgeEvent } from './eventBus.js';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from './status.js';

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
  it('marks startup selections but not changes after the first prompt', async () => {
    const handle = makeChannel({
      newSessionImpl: () => ({ sessionId: 'fresh', models }),
    });
    vi.spyOn(handle.agent, 'setSessionConfigOption')
      .mockResolvedValueOnce({
        configOptions: [modelOption('model-b'), effortOption('medium')],
      })
      .mockResolvedValueOnce({
        configOptions: [modelOption('model-b'), effortOption('high')],
        _meta: { traceId: 'setup', qwenInitialSelection: false },
      })
      .mockResolvedValueOnce({
        configOptions: [effortOption('low')],
        _meta: { traceId: 'after', qwenInitialSelection: true },
      })
      .mockResolvedValueOnce({ configOptions: [modelOption('model-a')] });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      const { sessionId } = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        startupConfig: { modelServiceId: 'model-b', reasoningEffort: 'high' },
      });
      const journal = () =>
        bridge.getSessionReplaySnapshot(sessionId)!.liveJournal;
      const [model, effort] = journal();
      expect(model?.type).toBe('model_switched');
      expect(model?.data).toMatchObject({
        previousModelId: 'model-a',
        modelId: 'model-b',
        initialSelection: true,
      });
      expect(effort?.data).toHaveProperty('update._meta', {
        traceId: 'setup',
        qwenInitialSelection: true,
        qwenReasoningEffortChange: { previous: 'medium', next: 'high' },
      });
      await handle.agentConnection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: [modelOption('model-b')],
          _meta: { source: 'child', qwenInitialSelection: true },
        },
      });
      await vi.waitFor(() => {
        expect(journal()).toHaveLength(3);
      });
      expect(journal().at(-1)?.data).toHaveProperty('update._meta', {
        source: 'child',
      });
      expect(journal().at(-1)?.data).not.toHaveProperty(
        'update._meta.qwenInitialSelection',
      );
      await handle.agentConnection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: [effortOption('medium')],
          _meta: {
            source: 'child',
            qwenInitialSelection: false,
            qwenReasoningEffortChange: { previous: 'high', next: 'medium' },
          },
        },
      });
      await vi.waitFor(() => {
        expect(journal().at(-1)?.data).toHaveProperty('update._meta', {
          source: 'child',
          qwenInitialSelection: true,
          qwenReasoningEffortChange: { previous: 'high', next: 'medium' },
        });
      });

      await bridge.sendPrompt(sessionId, {
        sessionId,
        prompt: [{ type: 'text', text: 'hello' }],
      });
      await bridge.setSessionConfigOption(sessionId, {
        sessionId,
        configId: 'reasoning_effort',
        value: 'low',
      });
      await bridge.setSessionConfigOption(sessionId, {
        sessionId,
        configId: 'model',
        value: 'model-a',
      });
      const changes = journal();
      expect(changes[0]?.data).toHaveProperty('update._meta', {
        traceId: 'after',
        qwenReasoningEffortChange: { previous: 'medium', next: 'low' },
      });
      expect(changes[0]?.data).not.toHaveProperty(
        'update._meta.qwenInitialSelection',
      );
      expect(changes[1]?.data).toMatchObject({
        previousModelId: 'model-b',
        modelId: 'model-a',
      });
      expect(changes[1]?.data).not.toHaveProperty('initialSelection');
      await handle.agentConnection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: [effortOption('high')],
          _meta: {
            qwenReasoningEffortChange: { previous: 'low', next: 'high' },
          },
        },
      });
      await vi.waitFor(() => {
        expect(journal()).toHaveLength(3);
      });
      expect(journal().at(-1)?.data).toHaveProperty('update._meta', {
        qwenReasoningEffortChange: { previous: 'low', next: 'high' },
      });
      expect(journal().at(-1)?.data).not.toHaveProperty(
        'update._meta.qwenInitialSelection',
      );
    } finally {
      await bridge.shutdown();
    }
  });

  it('marks a live effort change but not its replay after message deletion before the first prompt', async () => {
    const update = {
      sessionUpdate: 'config_option_update' as const,
      configOptions: [effortOption('high')],
      _meta: {
        qwenReasoningEffortChange: { previous: 'medium', next: 'high' },
      },
    };
    const { handle, bridge, sessionId } = await startSpawnedSession({
      extMethodImpl: (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionMessagesDelete) {
          return { deletedGroupIds: ['group'], deletedPromptIds: [] };
        }
        if (method === SESSION_LOAD_UPDATES_METHOD) {
          return {
            updates: [
              {
                ...update,
                _meta: { ...update._meta, qwenInitialSelection: true },
              },
            ],
          };
        }
        return {};
      },
    });
    try {
      await handle.agentConnection.sessionUpdate({ sessionId, update });
      await vi.waitFor(() => {
        const live = bridge.getSessionReplaySnapshot(sessionId)!.liveJournal;
        expect(live[0]?.data).toHaveProperty(
          'update._meta.qwenInitialSelection',
          true,
        );
      });
      await bridge.deleteMessageGroups(sessionId, {
        snapshot: 'v1',
        groupIds: ['group'],
      });
      const replay = bridge.getSessionReplaySnapshot(sessionId)!.compactedTurns;
      expect(replay[0]?.data).toStrictEqual({ sessionId, update });
    } finally {
      await bridge.shutdown();
    }
  });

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
      expect(
        events.find((event) => event.type === 'session_update')?.data,
      ).toHaveProperty('update._meta.qwenInitialSelection', true);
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
          initialSelection: true,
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
          initialSelection: true,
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

describe('timeline divider metadata on a restored session', () => {
  it('strips daemon-only divider flags from child replay and refreshed history pages', async () => {
    const sessionId = 'replayed';
    const update = {
      sessionUpdate: 'config_option_update',
      configOptions: [effortOption('high')],
      _meta: {
        source: 'child',
        qwenReasoningEffortChange: { previous: 'medium', next: 'high' },
      },
    };
    const childUpdate = {
      ...update,
      _meta: { ...update._meta, qwenInitialSelection: true },
    };
    const switched = {
      sessionId,
      previousModelId: 'model-a',
      modelId: 'model-b',
      modelLabel: 'Model B',
    };
    const switchedBack = {
      sessionId,
      previousModelId: 'model-b',
      modelId: 'model-a',
    };
    const signedOut = { sessionId, modelId: '', subscriptionSignedOut: true };
    const handle = makeChannel({
      loadSessionImpl: () => ({
        _meta: {
          'qwen.session.loadReplay': { v: 1, updates: [childUpdate] },
        },
      }),
      extMethodImpl: (method) => {
        if (method !== SERVE_STATUS_EXT_METHODS.sessionTranscript) return {};
        return {
          v: 1,
          sessionId,
          events: [
            { v: 1, type: 'session_update', data: childUpdate },
            {
              v: 1,
              type: 'session_update',
              data: { sessionId, update: childUpdate },
            },
            {
              v: 1,
              type: 'model_switched',
              data: { ...switched, initialSelection: true },
            },
            {
              v: 1,
              type: 'model_switched',
              data: { ...switchedBack, reconciled: true },
            },
            { v: 1, type: 'model_switched', data: signedOut },
          ],
          hasMore: false,
        };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const request = {
      sessionId,
      workspaceCwd: WS_A,
      historyReplay: 'response' as const,
    };
    try {
      const loaded = await bridge.loadSession(request);
      const refreshed = await bridge.loadSession({
        ...request,
        historyPageSize: 10,
      });
      expect(loaded.compactedReplay?.[0]?.data).toStrictEqual({
        sessionId,
        update,
      });
      expect(
        refreshed.compactedReplay?.map((event) => event.data),
      ).toStrictEqual([
        update,
        { sessionId, update },
        switched,
        switchedBack,
        signedOut,
      ]);
    } finally {
      await bridge.shutdown();
    }
  });

  it('does not mark selections or keep a child-supplied initial flag', async () => {
    const handle = makeChannel({
      loadSessionImpl: () => ({
        models,
        configOptions: [effortOption('medium'), modelOption('model-a')],
      }),
    });
    vi.spyOn(handle.agent, 'setSessionConfigOption').mockResolvedValueOnce({
      configOptions: [effortOption('high')],
    });
    (
      handle.agent as unknown as {
        unstable_setSessionModel: () => Promise<Record<string, unknown>>;
      }
    ).unstable_setSessionModel = vi.fn(async () => ({}));
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      const loaded = await bridge.loadSession({
        sessionId: 'restored',
        workspaceCwd: WS_A,
      });
      const journal = () =>
        bridge.getSessionReplaySnapshot(loaded.sessionId)!.liveJournal;

      await bridge.setSessionModel(loaded.sessionId, {
        sessionId: loaded.sessionId,
        modelId: 'model-b',
      });
      await bridge.setSessionConfigOption(loaded.sessionId, {
        sessionId: loaded.sessionId,
        configId: 'reasoning_effort',
        value: 'high',
      });
      await handle.agentConnection.sessionUpdate({
        sessionId: loaded.sessionId,
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: [effortOption('low')],
          _meta: {
            qwenReasoningEffortChange: { previous: 'high', next: 'low' },
          },
        },
      });
      await handle.agentConnection.sessionUpdate({
        sessionId: loaded.sessionId,
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: [effortOption('medium')],
          _meta: {
            qwenInitialSelection: true,
            qwenReasoningEffortChange: { previous: 'low', next: 'medium' },
          },
        },
      });
      await vi.waitFor(() => {
        expect(journal()).toHaveLength(5);
      });

      const [
        model,
        settingsChanged,
        responseEffort,
        pushedEffort,
        childFlaggedEffort,
      ] = journal();
      expect(settingsChanged?.type).toBe('settings_changed');
      expect(model?.type).toBe('model_switched');
      expect(model?.data).toMatchObject({
        previousModelId: 'model-a',
        modelId: 'model-b',
      });
      expect(model?.data).not.toHaveProperty('initialSelection');
      expect(responseEffort?.data).toMatchObject({
        update: {
          _meta: {
            qwenReasoningEffortChange: { previous: 'medium', next: 'high' },
          },
        },
      });
      expect(responseEffort?.data).not.toHaveProperty(
        'update._meta.qwenInitialSelection',
      );
      expect(pushedEffort?.data).toMatchObject({
        update: {
          _meta: {
            qwenReasoningEffortChange: { previous: 'high', next: 'low' },
          },
        },
      });
      expect(pushedEffort?.data).not.toHaveProperty(
        'update._meta.qwenInitialSelection',
      );
      expect(childFlaggedEffort?.data).toHaveProperty('update._meta', {
        qwenReasoningEffortChange: { previous: 'low', next: 'medium' },
      });
      expect(childFlaggedEffort?.data).not.toHaveProperty(
        'update._meta.qwenInitialSelection',
      );
    } finally {
      await bridge.shutdown();
    }
  });

  it('strips a child-supplied initial flag while a restore is in flight', async () => {
    let releaseLoad!: () => void;
    const loadGate = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    });
    const handle = makeChannel({
      loadSessionImpl: async () => {
        await loadGate;
        return {
          models,
          configOptions: [effortOption('medium'), modelOption('model-a')],
        };
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      const loadPromise = bridge.loadSession({
        sessionId: 'restoring',
        workspaceCwd: WS_A,
      });
      await vi.waitFor(() => {
        expect(handle.agent.loadSessionCalls).toHaveLength(1);
      });
      await handle.agentConnection.sessionUpdate({
        sessionId: 'restoring',
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: [effortOption('high')],
          _meta: {
            qwenInitialSelection: true,
            qwenReasoningEffortChange: { previous: 'medium', next: 'high' },
          },
        },
      });
      releaseLoad();
      const loaded = await loadPromise;
      const journal = () =>
        bridge.getSessionReplaySnapshot(loaded.sessionId)!.liveJournal;
      await vi.waitFor(() => {
        expect(journal()).toHaveLength(1);
      });
      expect(journal()[0]?.data).toHaveProperty('update._meta', {
        qwenReasoningEffortChange: { previous: 'medium', next: 'high' },
      });
      expect(journal()[0]?.data).not.toHaveProperty(
        'update._meta.qwenInitialSelection',
      );
    } finally {
      await bridge.shutdown();
    }
  });
});
