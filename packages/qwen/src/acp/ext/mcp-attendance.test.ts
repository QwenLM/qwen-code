/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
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
import {
  classifyPromptAttendance,
  createMcpAttendanceController,
  MAX_UNATTENDED_MCP_NOTICES,
} from './mcp-attendance.js';

const SID = '11111111-1111-4111-8111-111111111111';
const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);

describe('classifyPromptAttendance', () => {
  it('treats standalone prompts as human except continue and retry', () => {
    expect(
      classifyPromptAttendance(undefined, { isTrustedParent: false }),
    ).toEqual({ attended: true });
    expect(
      classifyPromptAttendance(
        { [DAEMON_USER_PROMPT_META_KEY]: false },
        { isTrustedParent: false },
      ),
    ).toEqual({ attended: true });
    expect(
      classifyPromptAttendance(
        { [META_KEYS.continueLastTurn]: true },
        { isTrustedParent: false },
      ),
    ).toEqual({ attended: false });
    expect(
      classifyPromptAttendance(
        { [META_KEYS.retry]: true },
        { isTrustedParent: false },
      ),
    ).toEqual({ attended: false });
  });

  it('skips prompts carrying daemon invocation context because the bridge reports acceptance out of band', () => {
    expect(
      classifyPromptAttendance(
        {
          [INVOCATION_CONTEXT_META_KEY]: {
            version: 1,
            sessionId: SID,
            promptId: 'p1',
          },
          [CHANNEL_PROMPT_META_KEY]: true,
          [CHANNEL_ATTENDANCE_META_KEY]: 'human',
        },
        { isTrustedParent: true },
      ),
    ).toEqual({ attended: false });
  });

  it('classifies trusted channel prompts using qwen.channel.attendance', () => {
    expect(
      classifyPromptAttendance(
        {
          [CHANNEL_PROMPT_META_KEY]: true,
          [CHANNEL_ATTENDANCE_META_KEY]: 'human',
        },
        { isTrustedParent: true },
      ),
    ).toEqual({ attended: true });

    expect(
      classifyPromptAttendance(
        {
          [CHANNEL_PROMPT_META_KEY]: true,
          [CHANNEL_ATTENDANCE_META_KEY]: [KEY_A, KEY_B],
        },
        { isTrustedParent: true },
      ),
    ).toEqual({ attended: true, keys: [KEY_A, KEY_B] });

    // Automated channel prompt without attendance metadata.
    expect(
      classifyPromptAttendance(
        { [CHANNEL_PROMPT_META_KEY]: true },
        { isTrustedParent: true },
      ),
    ).toEqual({ attended: false });

    // Malformed attendance keys are rejected.
    expect(
      classifyPromptAttendance(
        {
          [CHANNEL_PROMPT_META_KEY]: true,
          [CHANNEL_ATTENDANCE_META_KEY]: ['not-a-sha256'],
        },
        { isTrustedParent: true },
      ),
    ).toEqual({ attended: false });
  });

  it('rejects non-human trusted daemon prompt sources', () => {
    for (const meta of [
      { [DAEMON_USER_PROMPT_META_KEY]: false },
      { [DAEMON_PROMPT_SOURCE_META_KEY]: 'scheduled-task' },
      { [DAEMON_MODEL_PROMPT_META_KEY]: 'internal prompt' },
      { [DAEMON_RESTORE_ASK_USER_QUESTION_META_KEY]: true },
    ]) {
      expect(classifyPromptAttendance(meta, { isTrustedParent: true })).toEqual(
        { attended: false },
      );
    }
  });
});

describe('createMcpAttendanceController', () => {
  it('pauses after 20 unattended notices and resumes on user_message_accepted', () => {
    const onSessionResumed = vi.fn();
    const controller = createMcpAttendanceController({
      isTrustedParent: () => true,
      isLive: (id) => id === SID,
      onSessionResumed,
    });

    for (let i = 1; i <= MAX_UNATTENDED_MCP_NOTICES; i++) {
      const decision = controller.tryDeliverMcpNotice(SID);
      expect(decision).toEqual({
        allowed: true,
        pausedNow: i === MAX_UNATTENDED_MCP_NOTICES,
        count: i,
      });
    }
    expect(controller.isPaused(SID)).toBe(true);
    expect(controller.tryDeliverMcpNotice(SID)).toEqual({
      allowed: false,
      pausedNow: false,
      count: MAX_UNATTENDED_MCP_NOTICES,
    });

    const result = controller.handleUserMessageAccepted({ sessionId: SID });
    expect(result).toEqual({});
    expect(onSessionResumed).toHaveBeenCalledExactlyOnceWith(SID);
    expect(controller.isPaused(SID)).toBe(false);
    expect(controller.getUnattendedCount(SID)).toBe(0);

    // Next delivery starts counting from 1 again.
    expect(controller.tryDeliverMcpNotice(SID)).toEqual({
      allowed: true,
      pausedNow: false,
      count: 1,
    });

    // Human message before the limit resets without calling onSessionResumed.
    controller.handleUserMessageAccepted({ sessionId: SID });
    expect(onSessionResumed).toHaveBeenCalledTimes(1);
    expect(controller.getUnattendedCount(SID)).toBe(0);
  });

  it('deduplicates attendanceKeys so retried channel deliveries do not reset twice', () => {
    const onSessionResumed = vi.fn();
    const controller = createMcpAttendanceController({
      isTrustedParent: () => true,
      isLive: (id) => id === SID,
      onSessionResumed,
    });

    // First acceptance records KEY_A.
    expect(
      controller.handleUserMessageAccepted({
        sessionId: SID,
        attendanceKeys: [KEY_A],
      }),
    ).toEqual({});

    for (let i = 0; i < MAX_UNATTENDED_MCP_NOTICES; i++) {
      controller.tryDeliverMcpNotice(SID);
    }
    expect(controller.isPaused(SID)).toBe(true);

    // Replaying the same KEY_A via prompt metadata or extMethod leaves it paused.
    expect(
      controller.recordPromptAttendance(SID, {
        [CHANNEL_PROMPT_META_KEY]: true,
        [CHANNEL_ATTENDANCE_META_KEY]: [KEY_A],
      }),
    ).toBe(false);
    expect(controller.isPaused(SID)).toBe(true);

    controller.handleUserMessageAccepted({
      sessionId: SID,
      attendanceKeys: [KEY_A],
    });
    expect(controller.isPaused(SID)).toBe(true);
    expect(onSessionResumed).not.toHaveBeenCalled();

    // A fresh key resumes the paused session.
    controller.handleUserMessageAccepted({
      sessionId: SID,
      attendanceKeys: [KEY_A, KEY_B],
    });
    expect(controller.isPaused(SID)).toBe(false);
    expect(onSessionResumed).toHaveBeenCalledExactlyOnceWith(SID);
  });

  it('validates trusted parent, sessionId, live session, and attendanceKeys', () => {
    let trusted = false;
    const controller = createMcpAttendanceController({
      isTrustedParent: () => trusted,
      isLive: (id) => id === SID,
    });

    expect(() =>
      controller.handleUserMessageAccepted({ sessionId: SID }),
    ).toThrow('trusted private ACP parent');

    trusted = true;
    expect(() => controller.handleUserMessageAccepted({})).toThrow('sessionId');
    expect(() =>
      controller.handleUserMessageAccepted({ sessionId: 'missing' }),
    ).toThrow('Unknown session');
    for (const badKeys of [[], 'not-an-array', ['short'], [123]]) {
      expect(() =>
        controller.handleUserMessageAccepted({
          sessionId: SID,
          attendanceKeys: badKeys,
        }),
      ).toThrow('Invalid event IDs');
    }

    const handlers = new Map(controller.handlers());
    expect(
      handlers.has(SERVE_CONTROL_EXT_METHODS.sessionUserMessageAccepted),
    ).toBe(true);
  });

  it('clears per-session state on cleanupSession and dispose', () => {
    const controller = createMcpAttendanceController({
      isTrustedParent: () => true,
      isLive: () => true,
    });
    for (let i = 0; i < MAX_UNATTENDED_MCP_NOTICES; i++) {
      controller.tryDeliverMcpNotice(SID);
    }
    expect(controller.isPaused(SID)).toBe(true);

    controller.cleanupSession(SID);
    expect(controller.isPaused(SID)).toBe(false);
    expect(controller.getUnattendedCount(SID)).toBe(0);

    controller.tryDeliverMcpNotice(SID);
    controller.dispose();
    expect(controller.getUnattendedCount(SID)).toBe(0);
  });

  it('ignores non-live sessions in recordPromptAttendance and tryDeliverMcpNotice', () => {
    const controller = createMcpAttendanceController({
      isTrustedParent: () => false,
      isLive: (id) => id === SID,
    });
    expect(
      controller.recordPromptAttendance('unknown-session', undefined),
    ).toBe(false);
    expect(controller.tryDeliverMcpNotice('unknown-session')).toEqual({
      allowed: true,
      pausedNow: false,
      count: 0,
    });
    expect(controller.getUnattendedCount('unknown-session')).toBe(0);
  });
});
