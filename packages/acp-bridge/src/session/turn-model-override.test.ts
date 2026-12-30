/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { DAEMON_TURN_MODEL_OVERRIDE_META_KEY } from '../bridgeTypes.js';
import { makeBridge, makeChannel, WS_A } from '../internal/testUtils.js';

describe('sendPrompt turnModelOverride metadata trust boundary', () => {
  it('strips untrusted caller-supplied turnModelOverride and injects only trusted SendPromptContext.turnModelOverride', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({
      boundWorkspace: WS_A,
      sessionScope: 'thread',
      channelFactory: async () => handle.channel,
    });

    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

      // 1. Caller attempts to smuggle turnModelOverride in _meta without trusted context -> stripped.
      await bridge.sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'spoofed' }],
          _meta: {
            [DAEMON_TURN_MODEL_OVERRIDE_META_KEY]: {
              modelServiceId: 'forged-model(openai)',
              reasoningEffort: 'max',
            },
          },
        },
        undefined,
        { clientId: session.clientId, promptId: 'p-spoof' },
      );

      expect(
        handle.agent.promptCalls[0]?._meta?.[
          DAEMON_TURN_MODEL_OVERRIDE_META_KEY
        ],
      ).toBeUndefined();

      // 2. Trusted daemon context supplies turnModelOverride -> overrides any forged _meta.
      await bridge.sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'maintenance' }],
          _meta: {
            [DAEMON_TURN_MODEL_OVERRIDE_META_KEY]: {
              modelServiceId: 'forged-model(openai)',
              reasoningEffort: 'max',
            },
          },
        },
        undefined,
        {
          clientId: session.clientId,
          promptId: 'p-trusted',
          turnModelOverride: {
            modelServiceId: 'qwen-route:v1:flash-a',
            reasoningEffort: 'low',
          },
        },
      );

      expect(
        handle.agent.promptCalls[1]?._meta?.[
          DAEMON_TURN_MODEL_OVERRIDE_META_KEY
        ],
      ).toEqual({
        modelServiceId: 'qwen-route:v1:flash-a',
        reasoningEffort: 'low',
      });
    } finally {
      await bridge.shutdown();
    }
  });
});
