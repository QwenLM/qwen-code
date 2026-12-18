/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  mockBackgroundShellRegistry,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';

describe('Session running command samples', () => {
  setupSessionTests();

  it('samples live registry commands and stops after dispose', () => {
    mockBackgroundShellRegistry.getAll.mockReturnValue([
      { id: 'shell-1', status: 'running', startTime: Date.now() - 1200 },
    ]);
    const samples = session.sampleRunningCommands();
    expect(samples).toEqual([
      { kind: 'background', runtimeMs: expect.any(Number) },
    ]);
    expect(samples?.[0]?.runtimeMs).toBeGreaterThanOrEqual(1100);
    session.dispose();
    expect(session.sampleRunningCommands()).toBeUndefined();
  });
});
