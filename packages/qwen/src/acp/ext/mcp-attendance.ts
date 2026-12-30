/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import {
  isChannelAttendanceKeys,
  readChannelAttendance,
} from '@qwen-code/acp-protocol/child/channel-attendance.js';
import {
  CHANNEL_ATTENDANCE_META_KEY,
  CHANNEL_PROMPT_META_KEY,
  DAEMON_MODEL_PROMPT_META_KEY,
  DAEMON_PROMPT_SOURCE_META_KEY,
  DAEMON_RESTORE_ASK_USER_QUESTION_META_KEY,
  DAEMON_USER_PROMPT_META_KEY,
  INVOCATION_CONTEXT_META_KEY,
  META_KEYS,
} from '@qwen-code/acp-protocol/child/meta-keys.js';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import { normalizeSessionId } from '../session-id.js';

/** Unattended MCP event notices allowed per session before auto-pausing. */
export const MAX_UNATTENDED_MCP_NOTICES = 20;

const MAX_RECENT_ATTENDANCE_KEYS = 5_000;

export interface PromptAttendanceDecision {
  readonly attended: boolean;
  readonly keys?: readonly string[];
}

export interface McpNoticeDeliveryDecision {
  readonly allowed: boolean;
  readonly pausedNow: boolean;
  readonly count: number;
}

export interface McpAttendanceHost {
  isTrustedParent(): boolean;
  isLive(sessionId: string): boolean;
  onSessionResumed?(sessionId: string): void;
}

export interface McpAttendanceController {
  handlers(): Array<
    [string, (params: Record<string, unknown>) => Record<string, unknown>]
  >;
  handleUserMessageAccepted(
    params: Record<string, unknown>,
  ): Record<string, unknown>;
  recordAttendance(sessionId: string, keys?: readonly string[]): boolean;
  recordPromptAttendance(
    sessionId: string,
    meta: Record<string, unknown> | null | undefined,
  ): boolean;
  tryDeliverMcpNotice(sessionId: string): McpNoticeDeliveryDecision;
  isPaused(sessionId: string): boolean;
  getUnattendedCount(sessionId: string): number;
  cleanupSession(sessionId: string): void;
  dispose(): void;
}

interface SessionAttendanceState {
  unattendedNotices: number;
  acceptedKeys?: Set<string>;
}

export function classifyPromptAttendance(
  meta: Record<string, unknown> | null | undefined,
  options: { readonly isTrustedParent: boolean },
): PromptAttendanceDecision {
  if (!meta) {
    return { attended: true };
  }
  if (
    meta[META_KEYS.continueLastTurn] === true ||
    meta[META_KEYS.retry] === true
  ) {
    return { attended: false };
  }
  if (!options.isTrustedParent) {
    return { attended: true };
  }
  // Daemon-dispatched prompts carry invocation context; the daemon bridge
  // reports human acceptance via qwen/control/session/user_message_accepted
  // before queueing/dispatching so automated or already-recorded prompts do
  // not reset attendance a second time here.
  if (meta[INVOCATION_CONTEXT_META_KEY] !== undefined) {
    return { attended: false };
  }
  if (
    meta[DAEMON_RESTORE_ASK_USER_QUESTION_META_KEY] === true ||
    meta[DAEMON_MODEL_PROMPT_META_KEY] !== undefined ||
    meta[DAEMON_PROMPT_SOURCE_META_KEY] !== undefined
  ) {
    return { attended: false };
  }
  if (meta[CHANNEL_PROMPT_META_KEY] === true) {
    const attendance = readChannelAttendance(meta[CHANNEL_ATTENDANCE_META_KEY]);
    if (!attendance) {
      return { attended: false };
    }
    return attendance === 'human'
      ? { attended: true }
      : { attended: true, keys: attendance };
  }
  if (meta[DAEMON_USER_PROMPT_META_KEY] === false) {
    return { attended: false };
  }
  return { attended: true };
}

export function createMcpAttendanceController(
  host: McpAttendanceHost,
): McpAttendanceController {
  const states = new Map<string, SessionAttendanceState>();

  const isLiveSession = (sessionId: string): boolean => {
    const normalized = normalizeSessionId(sessionId);
    return host.isLive(sessionId) || host.isLive(normalized);
  };

  const stateFor = (sessionKey: string): SessionAttendanceState => {
    let state = states.get(sessionKey);
    if (!state) {
      state = { unattendedNotices: 0 };
      states.set(sessionKey, state);
    }
    return state;
  };

  const recordAttendance = (
    sessionId: string,
    keys?: readonly string[],
  ): boolean => {
    const sessionKey = normalizeSessionId(sessionId);
    const state = stateFor(sessionKey);
    if (keys && keys.length > 0) {
      let seen = state.acceptedKeys;
      if (!seen) {
        seen = new Set<string>();
        state.acceptedKeys = seen;
      }
      let fresh = false;
      for (const key of keys) {
        if (seen.has(key)) continue;
        fresh = true;
        seen.add(key);
        if (seen.size > MAX_RECENT_ATTENDANCE_KEYS) {
          const oldest = seen.values().next().value;
          if (oldest !== undefined) seen.delete(oldest);
        }
      }
      if (!fresh) return false;
    }
    const wasPaused = state.unattendedNotices >= MAX_UNATTENDED_MCP_NOTICES;
    state.unattendedNotices = 0;
    if (wasPaused) {
      host.onSessionResumed?.(sessionId);
    }
    return true;
  };

  const handleUserMessageAccepted = (
    params: Record<string, unknown>,
  ): Record<string, unknown> => {
    if (!host.isTrustedParent()) {
      throw RequestError.invalidParams(
        undefined,
        'This operation requires a trusted private ACP parent',
      );
    }
    const rawSessionId = params['sessionId'];
    if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid or missing sessionId',
      );
    }
    const sessionId = normalizeSessionId(rawSessionId);
    if (!host.isLive(sessionId) && !host.isLive(rawSessionId)) {
      throw RequestError.invalidParams(
        undefined,
        `Unknown session ${rawSessionId}`,
      );
    }
    const keys = params['attendanceKeys'];
    if (keys !== undefined && !isChannelAttendanceKeys(keys)) {
      throw RequestError.invalidParams(undefined, 'Invalid event IDs');
    }
    recordAttendance(sessionId, keys);
    return {};
  };

  return {
    handlers: () => [
      [
        SERVE_CONTROL_EXT_METHODS.sessionUserMessageAccepted,
        handleUserMessageAccepted,
      ],
    ],
    handleUserMessageAccepted,
    recordAttendance,
    recordPromptAttendance(sessionId, meta) {
      if (!isLiveSession(sessionId)) return false;
      const decision = classifyPromptAttendance(meta, {
        isTrustedParent: host.isTrustedParent(),
      });
      if (!decision.attended) return false;
      return recordAttendance(sessionId, decision.keys);
    },
    tryDeliverMcpNotice(sessionId) {
      if (!isLiveSession(sessionId)) {
        return { allowed: true, pausedNow: false, count: 0 };
      }
      const state = stateFor(normalizeSessionId(sessionId));
      if (state.unattendedNotices >= MAX_UNATTENDED_MCP_NOTICES) {
        return {
          allowed: false,
          pausedNow: false,
          count: state.unattendedNotices,
        };
      }
      state.unattendedNotices += 1;
      return {
        allowed: true,
        pausedNow: state.unattendedNotices === MAX_UNATTENDED_MCP_NOTICES,
        count: state.unattendedNotices,
      };
    },
    isPaused(sessionId) {
      const state = states.get(normalizeSessionId(sessionId));
      return (
        state !== undefined &&
        state.unattendedNotices >= MAX_UNATTENDED_MCP_NOTICES
      );
    },
    getUnattendedCount(sessionId) {
      return states.get(normalizeSessionId(sessionId))?.unattendedNotices ?? 0;
    },
    cleanupSession(sessionId) {
      states.delete(normalizeSessionId(sessionId));
    },
    dispose() {
      states.clear();
    },
  };
}
