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
  // The clear helper has a single unconditional return, so a second assertion
  // with a different sessionId would re-test the same line. The load/switch and
  // create entry points are driven for real in
  // DaemonSessionProvider.transcript-too-large.test.tsx.
  it('clears transcriptTooLarge on the session-clear path', () => {
    const state = {
      status: 'disconnected',
      sessionId: 'big-1',
      transcriptTooLarge: INFO,
    } as DaemonConnectionState;
    expect(
      getConnectionAfterSessionClear(state, 'big-1').transcriptTooLarge,
    ).toBeUndefined();
  });
});
