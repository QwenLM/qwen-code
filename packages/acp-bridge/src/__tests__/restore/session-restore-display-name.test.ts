/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { makeBridge, makeChannel, WS_A } from '../../internal/testUtils.js';

describe('AcpSessionBridge restore/attach displayName propagation', () => {
  it('returns the live displayName when attaching to an already-loaded renamed session', async () => {
    const handle = makeChannel({
      loadSessionImpl: () => ({ configOptions: [] }),
      resumeSessionImpl: () => ({ configOptions: [] }),
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
    });
    try {
      const initial = await bridge.loadSession({
        sessionId: 'sess-live-title',
        workspaceCwd: WS_A,
        clientId: 'client-1',
      });
      expect(initial.displayName).toBeUndefined();

      await bridge.updateSessionMetadata(
        'sess-live-title',
        { displayName: 'Renamed live title' },
        { clientId: initial.clientId },
      );

      const attachedLoad = await bridge.loadSession({
        sessionId: 'sess-live-title',
        workspaceCwd: WS_A,
        clientId: 'client-2',
      });
      expect(attachedLoad.attached).toBe(true);
      expect(attachedLoad.displayName).toBe('Renamed live title');

      const attachedResume = await bridge.resumeSession({
        sessionId: 'sess-live-title',
        workspaceCwd: WS_A,
        clientId: 'client-3',
      });
      expect(attachedResume.attached).toBe(true);
      expect(attachedResume.displayName).toBe('Renamed live title');
    } finally {
      await bridge.shutdown();
    }
  });
});
