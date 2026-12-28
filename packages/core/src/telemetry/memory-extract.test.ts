/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { logs } from '@opentelemetry/api-logs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeFakeConfig } from '../test-utils/config.js';
import { EVENT_MEMORY_EXTRACT } from './constants.js';
import { logMemoryExtract } from './loggers.js';
import * as metrics from './metrics.js';
import * as sdk from './sdk.js';
import { MemoryExtractEvent } from './types.js';

describe('logMemoryExtract', () => {
  const mockLogger = {
    emit: vi.fn(),
    enabled: vi.fn().mockReturnValue(true),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(sdk, 'isTelemetrySdkInitialized').mockReturnValue(true);
    vi.spyOn(logs, 'getLogger').mockReturnValue(mockLogger);
    vi.spyOn(metrics, 'recordMemoryExtractMetrics');
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-20T00:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('emits trigger=flush and pending_entries on log attributes while keeping metrics low-cardinality', () => {
    const config = makeFakeConfig({ sessionId: 'test-session-id' });

    logMemoryExtract(
      config,
      new MemoryExtractEvent({
        trigger: 'flush',
        status: 'completed',
        patches_count: 1,
        touched_topics: ['user'],
        duration_ms: 42,
        pending_entries: 6,
      }),
    );

    expect(mockLogger.emit).toHaveBeenCalledWith({
      body: 'Memory extract: completed. Patches: 1. Topics: user.',
      attributes: {
        'session.id': 'test-session-id',
        'event.name': EVENT_MEMORY_EXTRACT,
        'event.timestamp': '2026-10-20T00:00:00.000Z',
        trigger: 'flush',
        status: 'completed',
        patches_count: 1,
        touched_topics: 'user',
        duration_ms: 42,
        pending_entries: 6,
      },
    });
    expect(metrics.recordMemoryExtractMetrics).toHaveBeenCalledWith(
      config,
      42,
      {
        trigger: 'flush',
        status: 'completed',
        patches_count: 1,
      },
    );
  });

  it('omits pending_entries when unset and preserves 0 when explicitly provided', () => {
    const config = makeFakeConfig({ sessionId: 'test-session-id' });

    logMemoryExtract(
      config,
      new MemoryExtractEvent({
        trigger: 'auto',
        status: 'completed',
        patches_count: 0,
        touched_topics: [],
        duration_ms: 10,
      }),
    );
    expect(mockLogger.emit.mock.lastCall?.[0].attributes).not.toHaveProperty(
      'pending_entries',
    );

    logMemoryExtract(
      config,
      new MemoryExtractEvent({
        trigger: 'auto',
        status: 'completed',
        patches_count: 0,
        touched_topics: [],
        duration_ms: 10,
        pending_entries: 0,
      }),
    );
    expect(mockLogger.emit.mock.lastCall?.[0].attributes).toMatchObject({
      pending_entries: 0,
    });
  });
});
