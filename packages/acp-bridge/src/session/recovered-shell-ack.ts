/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ClientSideConnection } from '@agentclientprotocol/sdk';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import type { BridgeEvent } from '../eventBus.js';
import { withTimeout } from '../utils/with-timeout.js';

const RECOVERED_SHELL_ACK_TIMEOUT_MS = 1000;
const restoreAckConnections = new WeakMap<object, ClientSideConnection>();
const deferredLoadAcks = new WeakMap<
  object,
  { connection: ClientSideConnection; taskIds?: readonly string[] }
>();

interface AckEntry {
  connection: ClientSideConnection;
  sessionId: string;
  resumeFromZero?: boolean;
  events: {
    canReplayFrom(lastEventId: number): boolean;
    epoch: string;
    subscriberCount?: number;
  };
}

type RecoveredShellNoticeMeta = {
  source?: unknown;
  backgroundTask?: { displayOnly?: unknown; taskId?: unknown };
};

function recoveredShellNoticeMeta(event: {
  data?: unknown;
}): { taskId?: string } | undefined {
  const data = event.data as
    | {
        update?: { _meta?: RecoveredShellNoticeMeta };
        _meta?: RecoveredShellNoticeMeta;
      }
    | undefined;
  const meta = data?.update?._meta ?? data?._meta;
  if (
    meta?.source !== 'background_task_completed' ||
    meta.backgroundTask?.displayOnly !== true
  ) {
    return undefined;
  }
  return {
    ...(typeof meta.backgroundTask.taskId === 'string'
      ? { taskId: meta.backgroundTask.taskId }
      : {}),
  };
}

export function isRecoveredShellNotice(event: { data?: unknown }): boolean {
  return recoveredShellNoticeMeta(event) !== undefined;
}

export function recoveredShellNoticeTaskId(event: {
  data?: unknown;
}): string | undefined {
  return recoveredShellNoticeMeta(event)?.taskId;
}

export function includeRecoveredShellNotices(
  live: readonly BridgeEvent[] | undefined,
  recorded: readonly BridgeEvent[],
  compactedTurns: readonly BridgeEvent[] = [],
): BridgeEvent[] {
  if (!live?.length && compactedTurns.length === 0) return [];
  const recordedIds = new Set<string>();
  for (const event of recorded) {
    const taskId = recoveredShellNoticeTaskId(event);
    if (taskId !== undefined) recordedIds.add(taskId);
  }
  const ordered: Array<{ event: BridgeEvent; index: number }> = [];
  const seen = new Set<string>();
  const includeNotice = (event: BridgeEvent) => {
    const taskId = recoveredShellNoticeTaskId(event);
    if (taskId === undefined || recordedIds.has(taskId) || seen.has(taskId)) {
      return;
    }
    seen.add(taskId);
    ordered.push({ event, index: ordered.length });
  };
  for (const event of live ?? []) {
    if (event.type === 'mod_log') {
      ordered.push({ event, index: ordered.length });
    } else {
      includeNotice(event);
    }
  }
  for (const event of compactedTurns) includeNotice(event);
  return ordered
    .sort(
      (a, b) =>
        (a.event.id ?? Number.MAX_SAFE_INTEGER) -
          (b.event.id ?? Number.MAX_SAFE_INTEGER) || a.index - b.index,
    )
    .map(({ event }) => event);
}

function deliveredShellReportTaskIds(replay: {
  compactedReplay?: readonly BridgeEvent[];
  liveJournal?: readonly BridgeEvent[];
}): string[] {
  const taskIds = new Set<string>();
  for (const event of [
    ...(replay.compactedReplay ?? []),
    ...(replay.liveJournal ?? []),
  ]) {
    const taskId = recoveredShellNoticeTaskId(event);
    if (taskId !== undefined) taskIds.add(taskId);
  }
  return [...taskIds];
}

async function sendRecoveredShellAck(
  connection: ClientSideConnection,
  sessionId: string,
  taskIds?: readonly string[],
): Promise<void> {
  try {
    await withTimeout(
      connection.extMethod(
        SERVE_CONTROL_EXT_METHODS.sessionRecoveredShellsDelivered,
        {
          sessionId,
          ...(taskIds !== undefined ? { taskIds } : {}),
        },
      ),
      RECOVERED_SHELL_ACK_TIMEOUT_MS,
      'recovered shell report ack',
    );
  } catch {
    // Keep reports unacknowledged so a later restore can deliver them again.
  }
}

export async function ackShells(
  entry: AckEntry,
  connection: ClientSideConnection | undefined,
  action: 'load' | 'resume',
  defer = false,
  taskIds?: readonly string[],
): Promise<void> {
  if (!connection) return;
  if (action === 'resume') {
    if ((entry.events.subscriberCount ?? 0) > 0) {
      deferredLoadAcks.set(entry, { connection });
    } else {
      restoreAckConnections.set(entry, connection);
    }
    return;
  }
  if (defer) {
    deferredLoadAcks.set(entry, { connection, taskIds });
    return;
  }
  await sendRecoveredShellAck(connection, entry.sessionId, taskIds);
}

export function ackDeferredShells(entry: AckEntry | undefined): Promise<void> {
  if (!entry) return Promise.resolve();
  const deferred = deferredLoadAcks.get(entry);
  if (!deferred) return Promise.resolve();
  deferredLoadAcks.delete(entry);
  return sendRecoveredShellAck(
    deferred.connection,
    entry.sessionId,
    deferred.taskIds,
  );
}

export async function ackLoadedShells(
  entry: AckEntry,
  action: 'load' | 'resume',
  replay: {
    compactedReplay?: readonly BridgeEvent[];
    liveJournal?: readonly BridgeEvent[];
  },
  defer: boolean | { deferShellAck?: boolean } = false,
  connection: ClientSideConnection | undefined = entry.connection,
): Promise<void> {
  if (action === 'resume') {
    await ackShells(entry, connection, 'resume');
    return;
  }
  deferredLoadAcks.delete(entry);
  const taskIds = deliveredShellReportTaskIds(replay);
  if (taskIds.length === 0) return;
  const deferAck =
    typeof defer === 'boolean' ? defer : defer.deferShellAck === true;
  if (deferAck) {
    await ackShells(entry, connection, 'load', true, taskIds);
    return;
  }
  setImmediate(() => {
    void sendRecoveredShellAck(connection, entry.sessionId, taskIds);
  });
}

export function ackShellsOnSubscribe(
  entry: AckEntry,
  options:
    | { lastEventId?: number; epoch?: string; signal?: AbortSignal }
    | undefined,
  raw: AsyncIterable<BridgeEvent>,
): AsyncIterable<BridgeEvent> {
  if (options?.lastEventId !== 0 || entry.resumeFromZero !== true) return raw;
  if (options.signal?.aborted) return raw;
  if (!entry.events.canReplayFrom(0)) {
    entry.resumeFromZero = false;
    return raw;
  }
  if (options.epoch !== undefined && options.epoch !== entry.events.epoch) {
    return raw;
  }
  let armed = true;
  const deliveredTaskIds = new Set<string>();
  async function* ackOnReplayComplete(): AsyncIterableIterator<BridgeEvent> {
    for await (const event of raw) {
      if (armed) {
        if (event.type === 'state_resync_required') {
          armed = false;
          entry.resumeFromZero = false;
          restoreAckConnections.delete(entry);
        } else if (event.type === 'replay_complete') {
          armed = false;
          if (entry.resumeFromZero === true) {
            entry.resumeFromZero = false;
            const connection =
              restoreAckConnections.get(entry) ?? entry.connection;
            restoreAckConnections.delete(entry);
            if (deliveredTaskIds.size > 0) {
              void sendRecoveredShellAck(connection, entry.sessionId, [
                ...deliveredTaskIds,
              ]);
            }
          }
        } else {
          const taskId = recoveredShellNoticeTaskId(event);
          if (taskId) deliveredTaskIds.add(taskId);
        }
      }
      yield event;
    }
  }
  return { [Symbol.asyncIterator]: ackOnReplayComplete };
}
