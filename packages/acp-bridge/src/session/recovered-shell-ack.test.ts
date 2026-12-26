/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ClientSideConnection } from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';
import type { BridgeEvent } from '../eventBus.js';
import {
  ackDeferredShells,
  ackLoadedShells,
  includeRecoveredShellNotices,
} from './recovered-shell-ack.js';

function notice(id: number, taskId: string): BridgeEvent {
  return {
    id,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: taskId },
        _meta: {
          source: 'background_task_completed',
          backgroundTask: {
            taskId,
            kind: 'shell',
            status: 'cancelled',
            displayOnly: true,
          },
        },
      },
    },
  } satisfies BridgeEvent;
}

describe('recovered shell ack helpers', () => {
  it('clears a previous deferred ack when a later load returns no notices', async () => {
    const extMethod = vi.fn(async () => ({}));
    const entry = {
      connection: { extMethod } as unknown as ClientSideConnection,
      sessionId: 'sess-1',
      events: { canReplayFrom: () => true, epoch: 'epoch-1' },
    };

    await ackLoadedShells(
      entry,
      'load',
      { liveJournal: [notice(1, 'bg_aaaa0001')] },
      true,
    );
    await ackLoadedShells(entry, 'load', {}, true);
    await ackDeferredShells(entry);

    expect(extMethod).not.toHaveBeenCalled();
  });

  it('orders folded notices before newer live events', () => {
    const modLog = {
      id: 9,
      v: 1,
      type: 'mod_log',
      data: {},
    } satisfies BridgeEvent;
    const liveNotice = notice(8, 'bg_bbbb0002');
    const foldedNotice = notice(3, 'bg_bbbb0001');

    expect(
      includeRecoveredShellNotices(
        [liveNotice, modLog],
        [],
        [foldedNotice],
      ).map((event) => event.id),
    ).toEqual([3, 8, 9]);
  });
});
