/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';

/**
 * End-state snapshot of the most recent user-prompt turn in a session, used to
 * correlate the next `input_prompt` event with what happened at the end of the
 * previous one (terminal reason, permission denials, time gap). Enables
 * offline metrics such as the post-denial restatement rate.
 */
export interface LastTurnEpilogue {
  promptId: string;
  taskId: string;
  /** Epoch milliseconds when the previous turn's terminal telemetry fired. */
  endedAt: number;
  terminalReason: string;
  businessStateFinal: 'complete' | 'error' | 'abort';
  deniedToolNames: string[];
}

const MAX_SESSIONS_PER_CONFIG = 200;

let epiloguesByConfig = new WeakMap<object, Map<string, LastTurnEpilogue>>();

function getSessionStates(config: Config): Map<string, LastTurnEpilogue> {
  let states = epiloguesByConfig.get(config);
  if (!states) {
    states = new Map();
    epiloguesByConfig.set(config, states);
  }
  return states;
}

/**
 * Records the epilogue of the latest user-prompt turn for a session.
 * Callers must only invoke this for main-loop user-prompt turns: subagent and
 * continuation queries share the session id space with the main loop, so
 * writing from them would overwrite the main turn's snapshot.
 */
export function recordTurnEpilogue(
  config: Config,
  sessionId: string,
  epilogue: LastTurnEpilogue,
): void {
  const states = getSessionStates(config);
  // Refresh insertion order so the map behaves as an LRU: an update to an
  // existing session must not count as space for eviction, but should keep
  // that session recent.
  if (states.has(sessionId)) {
    states.delete(sessionId);
  } else {
    while (states.size >= MAX_SESSIONS_PER_CONFIG) {
      const oldestKey = states.keys().next().value as string | undefined;
      if (!oldestKey) return;
      states.delete(oldestKey);
    }
  }
  states.set(sessionId, epilogue);
}

/**
 * Reads the latest epilogue for a session. The entry is kept (not consumed):
 * an aborted follow-up turn that never reaches its own terminal report must
 * not erase the previous turn's snapshot for the next successful turn.
 */
export function getTurnEpilogue(
  config: Config,
  sessionId: string,
): LastTurnEpilogue | undefined {
  return epiloguesByConfig.get(config)?.get(sessionId);
}

export function resetTurnEpilogueStoreForTesting(): void {
  epiloguesByConfig = new WeakMap<object, Map<string, LastTurnEpilogue>>();
}
