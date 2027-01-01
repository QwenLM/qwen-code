/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  asKnownDaemonEvent,
  createDaemonSessionViewState,
  DAEMON_KNOWN_EVENT_TYPE_VALUES,
  reduceDaemonSessionEvent,
  SWARM_UPDATED_EVENT,
} from '../../src/daemon/events.js';
import type { DaemonEvent } from '../../src/daemon/types.js';

describe('SWARM_UPDATED_EVENT', () => {
  it('recognizes swarm_updated events and rejects malformed payloads', () => {
    const valid: DaemonEvent = {
      id: 20,
      v: 1,
      type: SWARM_UPDATED_EVENT,
      data: { sessionId: 's-1', swarmId: 'sw-1', head: 3, revision: 4 },
    };
    expect(asKnownDaemonEvent(valid)).toBe(valid);
    expect(DAEMON_KNOWN_EVENT_TYPE_VALUES).toContain(SWARM_UPDATED_EVENT);

    const initial = createDaemonSessionViewState({ sessionId: 's-1' });
    const reduced = reduceDaemonSessionEvent(initial, valid);
    expect(reduced.lastEventId).toBe(20);

    expect(
      asKnownDaemonEvent({
        id: 21,
        v: 1,
        type: SWARM_UPDATED_EVENT,
        data: { sessionId: 's-1', swarmId: '', head: 1, revision: 1 },
      }),
    ).toBeUndefined();
    expect(
      asKnownDaemonEvent({
        id: 22,
        v: 1,
        type: SWARM_UPDATED_EVENT,
        data: { sessionId: 's-1', swarmId: 'sw-1', head: -1, revision: 1 },
      }),
    ).toBeUndefined();
  });
});
