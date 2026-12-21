// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { describe, expect, it } from 'vitest';
import {
  flush,
  mockConnection,
  renderApp,
  testState,
} from './test/app-fixture';

describe('App composer task snapshot wiring', () => {
  it('passes snapshot receipt to the chips and clears it while disconnected', async () => {
    const { rerender } = renderApp();
    await flush();
    expect(typeof testState.latestBackgroundTasksOnSnapshotReceived).toBe(
      'function',
    );
    expect(testState.latestTaskChipsTaskSnapshotAt).toBe(0);
    act(() => {
      testState.latestBackgroundTasksOnSnapshotReceived?.(12_345);
    });
    expect(testState.latestTaskChipsTaskSnapshotAt).toBe(12_345);
    mockConnection.status = 'disconnected';
    rerender();
    expect(testState.latestTaskChipsTaskSnapshotAt).toBe(0);
    mockConnection.status = 'connected';
    rerender();
    expect(testState.latestTaskChipsTaskSnapshotAt).toBe(12_345);
  });
});
