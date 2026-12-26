/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import {
  asKnownDaemonEvent,
  createDaemonSessionViewState,
  DAEMON_KNOWN_EVENT_TYPE_VALUES,
  reduceDaemonSessionEvent,
} from '../../src/daemon/events.js';
import type { DaemonEvent } from '../../src/daemon/types.js';
import { normalizeDaemonEvent } from '../../src/daemon/ui/normalizer.js';

it('recognizes model pending snapshots without counting them as unrecognized', () => {
  const event: DaemonEvent = {
    v: 1,
    type: 'model_pending_changed',
    data: {
      sessionId: 'session',
      epoch: 'epoch',
      revision: 2,
      id: 'intent',
      modelId: 'next-model',
    },
  };
  expect(DAEMON_KNOWN_EVENT_TYPE_VALUES).toContain('model_pending_changed');
  expect(asKnownDaemonEvent(event)).toBe(event);
  const state = reduceDaemonSessionEvent(createDaemonSessionViewState(), event);
  expect(state.unrecognizedKnownEventCount).toBe(0);
  expect(state.lastModelBoundary).toEqual(event.data);
  expect(normalizeDaemonEvent(event)).toMatchObject([
    {
      type: 'model.pending',
      sessionId: 'session',
      epoch: 'epoch',
      revision: 2,
      id: 'intent',
      modelId: 'next-model',
    },
  ]);
  expect(
    asKnownDaemonEvent({ ...event, data: { ...event.data, id: '' } }),
  ).toBeUndefined();
  expect(
    asKnownDaemonEvent({ ...event, data: { ...event.data, revision: -1 } }),
  ).toBeUndefined();
  for (const data of [
    { ...event.data, revision: -1 },
    { ...event.data, revision: 1.5 },
    { ...event.data, revision: Number.MAX_SAFE_INTEGER + 1 },
    { ...event.data, id: '' },
  ]) {
    expect(normalizeDaemonEvent({ ...event, data })).toEqual([]);
  }
});
