/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { SESSION_MODEL_PERSIST_DEFAULT_META_KEY } from '../../bridgeTypes.js';
import { makeBridge, makeChannel, WS_A } from '../../internal/testUtils.js';

interface RecordedSetModelCall {
  sessionId: string;
  modelId: string;
  _meta?: Record<string, unknown> | null;
}

function setupSetModelBridge() {
  const setModelCalls: RecordedSetModelCall[] = [];
  const handle = makeChannel();
  (
    handle.agent as unknown as {
      unstable_setSessionModel: (
        params: RecordedSetModelCall,
      ) => Promise<Record<string, unknown>>;
    }
  ).unstable_setSessionModel = async (params) => {
    setModelCalls.push({
      sessionId: params.sessionId,
      modelId: params.modelId,
      _meta: params._meta,
    });
    return {};
  };
  const bridge = makeBridge({
    channelFactory: async () => handle.channel,
  });
  return { bridge, setModelCalls };
}

describe('bridge session/set_model persistDefault metadata', () => {
  it('sends explicit persistDefault: true when applying modelServiceId on spawnOrAttach', async () => {
    const { bridge, setModelCalls } = setupSetModelBridge();
    try {
      const session = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        modelServiceId: 'qwen-route:v1:abcdefghijklmnop',
      });
      expect(session.modelApplied).toBe(true);
      expect(setModelCalls).toEqual([
        {
          sessionId: session.sessionId,
          modelId: 'qwen-route:v1:abcdefghijklmnop',
          _meta: {
            [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: true,
          },
        },
      ]);
    } finally {
      await bridge.shutdown();
    }
  });

  it('defaults persistDefault to true on setSessionModel and honors explicit false', async () => {
    const { bridge, setModelCalls } = setupSetModelBridge();
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.setSessionModel(session.sessionId, {
        sessionId: session.sessionId,
        modelId: 'qwen3-coder',
      });
      await bridge.setSessionModel(session.sessionId, {
        sessionId: session.sessionId,
        modelId: 'qwen3-coder-transient',
        _meta: {
          [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
          source: 'override',
        },
      });
      expect(setModelCalls).toEqual([
        {
          sessionId: session.sessionId,
          modelId: 'qwen3-coder',
          _meta: {
            [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: true,
          },
        },
        {
          sessionId: session.sessionId,
          modelId: 'qwen3-coder-transient',
          _meta: {
            [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
            source: 'override',
          },
        },
      ]);
    } finally {
      await bridge.shutdown();
    }
  });
});
