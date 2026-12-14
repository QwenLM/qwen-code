/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonConnectionState } from './types.js';
import { getConnectionAfterSessionClear } from './actions.js';

const INFO = {
  sessionId: 'big-1',
  snapshotSize: 1358873327,
  maxBytes: 1073741824,
  message: 'too large',
};

describe('transcriptTooLarge session lifecycle', () => {
  it('clears transcriptTooLarge when a session is cleared or switched', () => {
    const state = {
      status: 'disconnected',
      sessionId: 'big-1',
      transcriptTooLarge: INFO,
    } as DaemonConnectionState;
    expect(
      getConnectionAfterSessionClear(state, 'big-1').transcriptTooLarge,
    ).toBeUndefined();
    expect(
      getConnectionAfterSessionClear({ ...state, sessionId: 'other' }, 'big-1')
        .transcriptTooLarge,
    ).toBeUndefined();
  });
});
