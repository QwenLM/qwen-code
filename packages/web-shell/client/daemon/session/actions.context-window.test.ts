/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  contextStatus,
  createActionsHarness,
  createMockSession,
} from '../../test/daemon-session-actions';

describe('model context window refresh', () => {
  it.each([65_536, undefined])(
    'updates contextWindow from setModel context when available (%s)',
    async (contextLimit) => {
      const session = createMockSession('session-a');
      session.context.mockResolvedValue({
        ...contextStatus('session-a'),
        state: {
          models: {
            currentModelId: 'model-b',
            availableModels: [{ modelId: 'model-b', _meta: { contextLimit } }],
          },
        },
      });
      const h = createActionsHarness({
        session,
        connection: {
          status: 'connected',
          sessionId: 'session-a',
          currentModel: 'model-a',
          contextWindow: 32_768,
          tokenCount: 1_000,
        },
      });
      await h.actions.setModel('model-b');
      expect(h.getConnection()).toMatchObject({
        currentModel: 'model-b',
        contextWindow: contextLimit ?? 32_768,
        tokenCount: 1_000,
      });
    },
  );

  it('hydrates contextWindow in setModel from known models when context omits limit', async () => {
    const session = createMockSession('session-a');
    session.context.mockResolvedValue({
      ...contextStatus('session-a'),
      state: {
        models: {
          currentModelId: 'model-b',
          availableModels: [{ modelId: 'model-b' }],
        },
      },
    });
    const h = createActionsHarness({
      session,
      connection: {
        status: 'connected',
        sessionId: 'session-a',
        currentModel: 'model-a',
        models: [
          { id: 'model-a', label: 'Model A' },
          { id: 'model-b', label: 'Model B', contextWindow: 131_072 },
        ],
        contextWindow: undefined,
      },
    });
    await h.actions.setModel('model-b');
    expect(h.getConnection()).toMatchObject({
      currentModel: 'model-b',
      contextWindow: 131_072,
    });
  });

  it('ignores contextWindow from a mismatched model in setModel context response', async () => {
    const session = createMockSession('session-a');
    session.context.mockResolvedValue({
      ...contextStatus('session-a'),
      state: {
        models: {
          currentModelId: 'model-other',
          availableModels: [
            { modelId: 'model-other', _meta: { contextLimit: 200_000 } },
          ],
        },
      },
    });
    const h = createActionsHarness({
      session,
      connection: {
        status: 'connected',
        sessionId: 'session-a',
        currentModel: 'model-a',
        contextWindow: 32_768,
      },
    });
    await h.actions.setModel('model-b');
    expect(h.getConnection()).toMatchObject({
      currentModel: 'model-b',
      contextWindow: 32_768,
    });
  });

  it('updates contextWindow from getContext when model catalog is unchanged', async () => {
    const session = createMockSession('session-a');
    session.context.mockResolvedValue({
      ...contextStatus('session-a'),
      state: {
        models: {
          currentModelId: 'model-b',
          availableModels: [
            { modelId: 'model-b', _meta: { contextLimit: 262_144 } },
          ],
        },
      },
    });
    const models = [{ id: 'model-a', label: 'Model A', contextWindow: 65_536 }];
    const h = createActionsHarness({
      session,
      connection: {
        status: 'connected',
        sessionId: 'session-a',
        currentModel: 'model-a',
        models,
        contextWindow: 65_536,
      },
    });
    await h.actions.getContext();
    expect(h.getConnection()).toMatchObject({
      currentModel: 'model-b',
      contextWindow: 262_144,
    });
  });

  it('does not overwrite contextWindow in getContext when model catalog changed in flight', async () => {
    const session = createMockSession('session-a');
    let resolveContext!: (value: ReturnType<typeof contextStatus>) => void;
    session.context.mockReturnValue(
      new Promise<ReturnType<typeof contextStatus>>((resolve) => {
        resolveContext = resolve;
      }),
    );
    const initialModels = [
      { id: 'model-a', label: 'Model A', contextWindow: 65_536 },
    ];
    const refreshedModels = [
      { id: 'model-c', label: 'Model C', contextWindow: 1_000_000 },
    ];
    const h = createActionsHarness({
      session,
      connection: {
        status: 'connected',
        sessionId: 'session-a',
        currentModel: 'model-a',
        models: initialModels,
        contextWindow: 65_536,
      },
    });
    const pending = h.actions.getContext();
    h.replaceConnection({
      ...h.getConnection(),
      currentModel: 'model-c',
      models: refreshedModels,
      contextWindow: 1_000_000,
    });
    resolveContext({
      ...contextStatus('session-a'),
      state: {
        models: {
          currentModelId: 'model-b',
          availableModels: [
            { modelId: 'model-b', _meta: { contextLimit: 32_768 } },
          ],
        },
      },
    });
    await pending;
    expect(h.getConnection()).toMatchObject({
      currentModel: 'model-c',
      contextWindow: 1_000_000,
    });
  });

  it('hydrates and protects contextWindow on selection setModel', async () => {
    const session = createMockSession('session-a');
    Object.assign(session.client, {
      setSessionModel: vi.fn().mockResolvedValue({}),
    });
    session.context.mockResolvedValue({
      ...contextStatus('session-a'),
      state: {
        models: {
          currentModelId: 'model-b',
          availableModels: [{ modelId: 'model-b' }],
        },
      },
    });
    const catalog = createActionsHarness({
      session,
      connection: {
        status: 'connected',
        sessionId: 'session-a',
        currentModel: 'model-a',
        models: [
          { id: 'model-a', label: 'Model A' },
          { id: 'model-b', label: 'Model B', contextWindow: 131_072 },
        ],
        contextWindow: undefined,
      },
    });
    await catalog.actions.setModel('model-b', {});
    expect(catalog.getConnection()).toMatchObject({
      currentModel: 'model-b',
      contextWindow: 131_072,
    });

    const raceSession = createMockSession('session-a');
    Object.assign(raceSession.client, {
      setSessionModel: vi.fn().mockResolvedValue({}),
    });
    let resolveContext!: (value: ReturnType<typeof contextStatus>) => void;
    raceSession.context.mockReturnValue(
      new Promise<ReturnType<typeof contextStatus>>((resolve) => {
        resolveContext = resolve;
      }),
    );
    const race = createActionsHarness({
      session: raceSession,
      connection: {
        status: 'connected',
        sessionId: 'session-a',
        currentModel: 'model-a',
        contextWindow: 32_768,
      },
    });
    const pending = race.actions.setModel('model-b', {});
    await vi.waitFor(() => {
      expect(raceSession.context).toHaveBeenCalledOnce();
    });
    race.replaceConnection({
      ...race.getConnection(),
      contextWindow: 512_000,
    });
    resolveContext({
      ...contextStatus('session-a'),
      state: {
        models: {
          currentModelId: 'model-b',
          availableModels: [
            { modelId: 'model-b', _meta: { contextLimit: 65_536 } },
          ],
        },
      },
    });
    await pending;
    expect(race.getConnection()).toMatchObject({
      currentModel: 'model-b',
      contextWindow: 512_000,
    });
  });

  it('preserves a live contextWindow on same-model setModel and in-flight usage_update', async () => {
    const sameModelSession = createMockSession('session-a');
    sameModelSession.context.mockResolvedValue({
      ...contextStatus('session-a'),
      state: {
        models: {
          currentModelId: 'model-a',
          availableModels: [
            { modelId: 'model-a', _meta: { contextLimit: 65_536 } },
          ],
        },
      },
    });
    const sameModel = createActionsHarness({
      session: sameModelSession,
      connection: {
        status: 'connected',
        sessionId: 'session-a',
        currentModel: 'model-a',
        models: [{ id: 'model-a', label: 'Model A', contextWindow: 65_536 }],
        contextWindow: 512_000,
      },
    });
    await sameModel.actions.setModel('model-a');
    expect(sameModel.getConnection().contextWindow).toBe(512_000);

    const raceSession = createMockSession('session-a');
    let resolveContext!: (value: ReturnType<typeof contextStatus>) => void;
    raceSession.context.mockReturnValue(
      new Promise<ReturnType<typeof contextStatus>>((resolve) => {
        resolveContext = resolve;
      }),
    );
    const race = createActionsHarness({
      session: raceSession,
      connection: {
        status: 'connected',
        sessionId: 'session-a',
        currentModel: 'model-a',
        contextWindow: 32_768,
      },
    });
    const pendingSetModel = race.actions.setModel('model-b');
    await vi.waitFor(() => {
      expect(raceSession.context).toHaveBeenCalledOnce();
    });
    race.replaceConnection({
      ...race.getConnection(),
      contextWindow: 512_000,
    });
    resolveContext({
      ...contextStatus('session-a'),
      state: {
        models: {
          currentModelId: 'model-b',
          availableModels: [
            { modelId: 'model-b', _meta: { contextLimit: 65_536 } },
          ],
        },
      },
    });
    await pendingSetModel;
    expect(race.getConnection()).toMatchObject({
      currentModel: 'model-b',
      contextWindow: 512_000,
    });
  });

  it('preserves a live contextWindow in getContext on same model or in-flight update', async () => {
    const sameModelSession = createMockSession('session-a');
    sameModelSession.context.mockResolvedValue({
      ...contextStatus('session-a'),
      state: {
        models: {
          currentModelId: 'model-a',
          availableModels: [
            { modelId: 'model-a', _meta: { contextLimit: 65_536 } },
          ],
        },
      },
    });
    const sameModel = createActionsHarness({
      session: sameModelSession,
      connection: {
        status: 'connected',
        sessionId: 'session-a',
        currentModel: 'model-a',
        models: [{ id: 'model-a', label: 'Model A', contextWindow: 65_536 }],
        contextWindow: 512_000,
      },
    });
    await sameModel.actions.getContext();
    expect(sameModel.getConnection().contextWindow).toBe(512_000);

    const raceSession = createMockSession('session-a');
    let resolveContext!: (value: ReturnType<typeof contextStatus>) => void;
    raceSession.context.mockReturnValue(
      new Promise<ReturnType<typeof contextStatus>>((resolve) => {
        resolveContext = resolve;
      }),
    );
    const race = createActionsHarness({
      session: raceSession,
      connection: {
        status: 'connected',
        sessionId: 'session-a',
        currentModel: 'model-a',
        models: [{ id: 'model-a', label: 'Model A', contextWindow: 65_536 }],
        contextWindow: 65_536,
      },
    });
    const pendingGetContext = race.actions.getContext();
    race.replaceConnection({
      ...race.getConnection(),
      contextWindow: 512_000,
    });
    resolveContext({
      ...contextStatus('session-a'),
      state: {
        models: {
          currentModelId: 'model-b',
          availableModels: [
            { modelId: 'model-b', _meta: { contextLimit: 131_072 } },
          ],
        },
      },
    });
    await pendingGetContext;
    expect(race.getConnection()).toMatchObject({
      currentModel: 'model-b',
      contextWindow: 512_000,
    });
  });
});
