/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../../config/config.js';

const MAX_RECENT_ATTENDANCE_KEYS = 5_000;

interface AttendanceState {
  listener?: () => void;
  accepted?: { sessionId: string; keys: Set<string> };
}

const states = new WeakMap<Config, AttendanceState>();

function getState(config: Config): AttendanceState {
  let state = states.get(config);
  if (!state) {
    state = {};
    states.set(config, state);
  }
  return state;
}

export function onMcpEventAttendance(
  config: Config,
  listener: () => void,
): void {
  getState(config).listener = listener;
}

export function recordMcpEventAttendance(
  config: Config,
  keys?: readonly string[],
): void {
  const state =
    keys && config.mcpEvents ? getState(config) : states.get(config);
  if (!state) return;
  if (keys) {
    const sessionId = config.getSessionId();
    if (state.accepted?.sessionId !== sessionId) {
      state.accepted = { sessionId, keys: new Set() };
    }
    const seen = state.accepted.keys;
    let fresh = false;
    for (const key of keys) {
      if (seen.has(key)) continue;
      fresh = true;
      seen.add(key);
      if (seen.size > MAX_RECENT_ATTENDANCE_KEYS) {
        seen.delete(seen.values().next().value!);
      }
    }
    if (!fresh) return;
  }
  state.listener?.();
}
