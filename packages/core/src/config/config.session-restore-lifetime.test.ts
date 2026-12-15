/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { SessionRestoreProjection } from '../services/session-transcript-reader.js';
import { makeFakeConfig } from '../test-utils/config.js';

/** A restore projection with no Goal records: enough to arm the restore path. */
const projection = (): SessionRestoreProjection => ({
  sessionId: 'resumed-session',
  filePath: '/tmp/resumed-session.jsonl',
  startTime: new Date(0).toISOString(),
  lastUpdated: new Date(0).toISOString(),
  runtime: {
    apiHistory: [],
    hasStartupContext: false,
    uiTelemetryEvents: [],
    recording: { lastCompletedUuid: 'u-1', turnParentUuids: [] },
    goalRecords: [],
    initialTurn: 0,
    backgroundNotificationTaskIds: [],
  },
});

describe('Config restore-source lifetime', () => {
  it('releases the restore source at finalization but keeps the projection consumable', () => {
    const pending = projection();
    const source = vi.fn(async () => pending);
    const config = makeFakeConfig({
      sessionRestoreProjection: pending,
      sessionRestoreProjectionSource: source,
    });

    config.finalizeSessionRestore();

    expect(config).toHaveProperty('sessionRestoreProjectionSource', undefined);
    expect(config.consumeSessionRestoreProjection()).toEqual(pending);
  });

  it('releases the restore source when the restore is abandoned', () => {
    const source = vi.fn(async () => projection());
    const config = makeFakeConfig({ sessionRestoreProjectionSource: source });
    expect(config).toHaveProperty('sessionRestoreProjectionSource', source);

    config.startNewSession('replacement-session');

    expect(config).toHaveProperty('sessionRestoreProjectionSource', undefined);
  });
});
