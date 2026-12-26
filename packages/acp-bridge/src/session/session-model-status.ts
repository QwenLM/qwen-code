/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ServeSessionContextStatus } from '../status.js';
import { SessionNotFoundError } from '../bridgeErrors.js';

interface ConfirmedStatusEntry {
  events: object;
  modelChangeQueue: Promise<void>;
  modelRoundtripInFlight?: boolean;
  modelPublishGeneration: number;
  currentModelId?: string;
}

export async function readConfirmedSessionContextStatus<
  E extends ConfirmedStatusEntry,
>(
  sessionId: string,
  deps: {
    getEntry(sessionId: string): E | undefined;
    readContext(sessionId: string): Promise<ServeSessionContextStatus>;
    invalidateContext(entry: E): void;
  },
): Promise<ServeSessionContextStatus> {
  const entry = deps.getEntry(sessionId);
  if (!entry) throw new SessionNotFoundError(sessionId);
  for (let attempt = 0; attempt < 5; attempt++) {
    const queue = entry.modelChangeQueue;
    await queue;
    if (deps.getEntry(sessionId) !== entry) {
      throw new SessionNotFoundError(sessionId);
    }
    if (entry.modelChangeQueue !== queue || entry.modelRoundtripInFlight) {
      continue;
    }
    const generation = entry.modelPublishGeneration;
    const expected = entry.currentModelId;
    if (!expected) {
      throw new Error(
        'Cannot confirm the session model. Retry the delegation.',
      );
    }
    const status = await deps.readContext(sessionId);
    const actual = (
      status.state?.models as { currentModelId?: unknown } | undefined
    )?.currentModelId;
    if (
      entry.modelChangeQueue === queue &&
      !entry.modelRoundtripInFlight &&
      entry.modelPublishGeneration === generation &&
      actual === expected
    ) {
      return status;
    }
    deps.invalidateContext(entry);
  }
  throw new Error(
    'The session model changed during delegation. Retry the launch.',
  );
}
