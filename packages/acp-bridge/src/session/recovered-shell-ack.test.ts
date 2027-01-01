/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type { ClientSideConnection } from '@agentclientprotocol/sdk';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import { describe, expect, it, vi } from 'vitest';
import type { BridgeEvent } from '../eventBus.js';
import {
  ackDeferredShells,
  ackLoadedShells,
  ackShellsOnSubscribe,
  includeRecoveredShellNotices,
} from './recovered-shell-ack.js';
const ackMethod = SERVE_CONTROL_EXT_METHODS.sessionRecoveredShellsDelivered;
function notice(id: number, taskId: string, flat = false): BridgeEvent {
  const update = {
    sessionUpdate: 'agent_message_chunk' as const,
    content: { type: 'text' as const, text: taskId },
    _meta: {
      source: 'background_task_completed',
      backgroundTask: { taskId, displayOnly: true },
    },
  };
  return {
    id,
    v: 1,
    type: 'session_update',
    data: flat ? update : { update },
  } satisfies BridgeEvent;
}
function fakeEntry(
  overrides: {
    connection?: ClientSideConnection;
    sessionId?: string;
    resumeFromZero?: boolean;
    events?: { canReplayFrom: () => boolean; epoch: string };
  } = {},
) {
  const extMethod = vi.fn(async () => ({}));
  const entry = {
    connection: { extMethod } as unknown as ClientSideConnection,
    sessionId: 'sess-1',
    resumeFromZero: false,
    events: { canReplayFrom: () => true, epoch: 'epoch-1' },
    ...overrides,
  };
  return { entry, extMethod };
}
describe('recovered shell ack helpers', () => {
  it('clears a previous deferred ack when a later load returns no notices', async () => {
    const { entry, extMethod } = fakeEntry();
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
    const modLog: BridgeEvent = { id: 9, v: 1, type: 'mod_log', data: {} };
    expect(
      includeRecoveredShellNotices(
        [notice(4, 'bg_recorded'), notice(8, 'bg_bbbb0002'), modLog],
        [notice(2, 'bg_recorded')],
        [notice(3, 'bg_bbbb0001')],
      ).map((event) => event.id),
    ).toEqual([3, 8, 9]);
  });
  it('recognizes flat persisted notices and acks their task ids', async () => {
    const { entry, extMethod } = fakeEntry();
    const page = notice(2, 'bg_aaaa0001', true);
    expect(
      includeRecoveredShellNotices([notice(1, 'bg_aaaa0001')], [page], []),
    ).toEqual([]);
    await ackLoadedShells(entry, 'load', { compactedReplay: [page] }, false);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(extMethod).toHaveBeenCalledWith(ackMethod, {
      sessionId: 'sess-1',
      taskIds: ['bg_aaaa0001'],
    });
  });
  it('clears impossible cursor-0 replay and uses the resuming connection', async () => {
    const blocked = fakeEntry({
      resumeFromZero: true,
      events: { canReplayFrom: () => false, epoch: 'epoch-1' },
    });
    ackShellsOnSubscribe(
      blocked.entry,
      { lastEventId: 0 },
      (async function* () {})(),
    );
    expect(blocked.entry.resumeFromZero).toBe(false);
    expect(blocked.extMethod).not.toHaveBeenCalled();
    const resumeExt = vi.fn(async () => ({}));
    const resumeConnection = {
      extMethod: resumeExt,
    } as unknown as ClientSideConnection;
    const { entry } = fakeEntry({ resumeFromZero: true });
    await ackLoadedShells(entry, 'resume', {}, false, resumeConnection);
    const armed = ackShellsOnSubscribe(
      entry,
      { lastEventId: 0 },
      (async function* () {
        yield notice(1, 'bg_aaaa0001');
        yield {
          v: 1,
          type: 'replay_complete',
          data: {},
        } satisfies BridgeEvent;
      })(),
    );
    const iterator = armed[Symbol.asyncIterator]();
    await iterator.next();
    expect(resumeExt).not.toHaveBeenCalled();
    await iterator.next();
    await vi.waitFor(() =>
      expect(resumeExt).toHaveBeenCalledWith(ackMethod, {
        sessionId: 'sess-1',
        taskIds: ['bg_aaaa0001'],
      }),
    );
  });

  it('clears resumeFromZero without acknowledging on state_resync_required', async () => {
    const { entry, extMethod } = fakeEntry({ resumeFromZero: true });
    const armed = ackShellsOnSubscribe(
      entry,
      { lastEventId: 0 },
      (async function* () {
        yield notice(1, 'bg_aaaa0001');
        yield {
          v: 1,
          type: 'state_resync_required',
          data: {},
        } satisfies BridgeEvent;
        yield {
          v: 1,
          type: 'replay_complete',
          data: {},
        } satisfies BridgeEvent;
      })(),
    );
    const seen: string[] = [];
    for await (const event of armed) {
      seen.push(event.type);
    }
    expect(seen).toEqual([
      'session_update',
      'state_resync_required',
      'replay_complete',
    ]);
    expect(entry.resumeFromZero).toBe(false);
    expect(extMethod).not.toHaveBeenCalled();
  });
});
