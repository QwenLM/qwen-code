/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { SESSION_STARTUP_SUBSCRIPTION_MODEL_META_KEY } from './bridgeTypes.js';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';

it.each(['default', 'vscode', 'channel'])(
  'scopes subscription startup metadata for %s sessions',
  async (sourceType) => {
    const handle = makeChannel();
    const modelServiceId = 'qwen3.8-max(qwen-subscription)';
    vi.spyOn(handle.agent, 'setSessionConfigOption').mockResolvedValue({
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          type: 'select',
          currentValue: modelServiceId,
          options: [{ name: 'Qwen', value: modelServiceId }],
        },
      ],
    });
    const bridge = makeBridge({
      sessionScope: 'thread',
      channelFactory: async () => handle.channel,
    });
    try {
      const result = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sourceType,
        startupConfig: { modelServiceId },
      });
      expect(result.startupConfigApplied).toEqual({ modelServiceId });
      const meta = handle.agent.newSessionCalls[0]!._meta;
      expect(meta?.[SESSION_STARTUP_SUBSCRIPTION_MODEL_META_KEY]).toBe(
        sourceType === 'channel' ? undefined : 'qwen3.8-max',
      );
    } finally {
      await bridge.shutdown();
    }
  },
);
