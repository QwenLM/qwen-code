/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { EventBus } from './eventBus.js';
import { TurnBoundaryCompactionEngine } from './replay/compactionEngine.js';

describe('EventBus retained events for reseed', () => {
  it('restores skill detail bodies when re-publishing retained events after seed', () => {
    const bus = new EventBus(
      100,
      undefined,
      new TurnBoundaryCompactionEngine(),
    );
    bus.publish({
      type: 'session_update',
      data: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [{ name: 'skill', description: 'A skill' }],
        _meta: {
          availableSkillDetails: [{ name: 'skill', body: 'detail body' }],
        },
      },
    });
    const pending = bus.retainedEventsForReseed();
    bus.seedReplayEvents([
      {
        type: 'session_update',
        data: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'seeded' },
        },
      },
    ]);
    for (const event of pending) bus.publish(event);
    expect(JSON.stringify(bus.snapshotReplay()?.liveJournal)).toContain(
      'detail body',
    );
    expect(
      bus.retentionSnapshot().availableCommandsSnapshotBytes,
    ).toBeGreaterThan(0);
    bus.close();
  });
});
