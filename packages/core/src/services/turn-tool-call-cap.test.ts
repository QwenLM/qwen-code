/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { Config } from '../config/config.js';
import { DEFAULT_MAX_TOOL_CALLS_PER_TURN } from '../config/config-constants.js';
import { LlmEventType, type ServerLlmStreamEvent } from '../core/turn.js';
import { logLoopDetected } from '../telemetry/loggers.js';
import { LoopReason, LoopType } from '../telemetry/types.js';
import {
  formatTurnToolCallBudgetWarning,
  formatTurnToolCallCapWindDownNotice,
  formatTurnToolCallCapWindDownRequest,
  getTurnToolCallBudgetThresholds,
  isTurnToolCallCapWindDown,
  resolveTurnToolCallCapReason,
  TurnToolCallCap,
  TurnToolCallBudgetWarnings,
  TurnToolCallStats,
} from './turn-tool-call-cap.js';

vi.mock('../telemetry/loggers.js', () => ({ logLoopDetected: vi.fn() }));

const call = (
  id: string,
  name = 'read_file',
  args: Record<string, unknown> = {},
) =>
  ({
    type: LlmEventType.ToolCallRequest,
    value: { callId: id, name, args },
  }) as ServerLlmStreamEvent;
const finished = { type: LlmEventType.Finished } as ServerLlmStreamEvent;
const retry = { type: LlmEventType.Retry } as ServerLlmStreamEvent;

function cap(limit: number, explicit?: boolean) {
  const config = {
    getMaxToolCallsPerTurn: () => limit,
    ...(explicit !== undefined
      ? { isMaxToolCallsPerTurnExplicit: () => explicit }
      : {}),
  } as unknown as Config;
  const counter = new TurnToolCallCap(config);
  counter.reset('prompt');
  return counter;
}

describe('TurnToolCallCap', () => {
  it('never stops without a cap', () => {
    const counter = cap(Number.POSITIVE_INFINITY);
    for (let i = 0; i < 2000; i++) {
      expect(counter.check(call(`c${i}`))).toBe(false);
    }
    expect(counter.getStop()).toBeUndefined();
  });

  it('stops on the first call past the cap and stays stopped', () => {
    const counter = cap(2, true);
    expect(counter.check(call('a'))).toBe(false);
    expect(counter.check(call('b'))).toBe(false);
    expect(counter.check(call('c'))).toBe(true);
    expect(counter.check(finished)).toBe(true);
    expect(counter.getStop()).toEqual({
      loopReason: LoopReason.EXPLICIT_CAP,
      toolCallCount: 3,
      toolCallLimit: 2,
      toolCallSummary: 'read_file ×3, 0 writes',
    });
    expect(vi.mocked(logLoopDetected)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        loop_type: LoopType.TURN_TOOL_CALL_CAP,
        loop_reason: LoopReason.EXPLICIT_CAP,
      }),
    );
  });

  it('reports default_cap with toolCallSummary when cap is not explicitly configured', () => {
    const counter = cap(DEFAULT_MAX_TOOL_CALLS_PER_TURN, false);
    counter.reset('prompt', DEFAULT_MAX_TOOL_CALLS_PER_TURN - 2);
    expect(
      counter.check(
        call('a', 'read_file', { file_path: '/repo/src/autofix-pr.ts' }),
      ),
    ).toBe(false);
    expect(
      counter.check(
        call('b', 'read_file', { file_path: '/repo/src/autofix-pr.ts' }),
      ),
    ).toBe(false);
    expect(
      counter.check(
        call('c', 'read_file', { file_path: '/repo/src/autofix-pr.ts' }),
      ),
    ).toBe(true);
    expect(counter.getStop()).toEqual({
      loopReason: LoopReason.DEFAULT_CAP,
      toolCallCount: DEFAULT_MAX_TOOL_CALLS_PER_TURN + 1,
      toolCallLimit: DEFAULT_MAX_TOOL_CALLS_PER_TURN,
      toolCallSummary:
        'read_file ×3, 0 writes, repeated read: autofix-pr.ts ×3',
    });
    expect(vi.mocked(logLoopDetected)).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        loop_type: LoopType.TURN_TOOL_CALL_CAP,
        loop_reason: LoopReason.DEFAULT_CAP,
      }),
    );
  });

  it('reports explicit_cap when 1000 is explicitly configured', () => {
    const counter = cap(DEFAULT_MAX_TOOL_CALLS_PER_TURN, true);
    counter.reset('prompt', DEFAULT_MAX_TOOL_CALLS_PER_TURN);
    expect(counter.check(call('a', 'grep_search'))).toBe(true);
    expect(counter.getStop()).toEqual({
      loopReason: LoopReason.EXPLICIT_CAP,
      toolCallCount: DEFAULT_MAX_TOOL_CALLS_PER_TURN + 1,
      toolCallLimit: DEFAULT_MAX_TOOL_CALLS_PER_TURN,
      toolCallSummary: 'grep_search ×1, 0 writes',
    });
  });

  it('rolls a retry back to the last finished response and drops failed attempt stats', () => {
    const counter = cap(3, true);
    counter.check(call('a', 'grep_search'));
    counter.check(finished);
    counter.check(call('b', 'edit'));
    counter.check(call('c', 'write_file'));
    counter.check(retry);
    expect(counter.check(call('b', 'read_file'))).toBe(false);
    expect(counter.check(call('c', 'read_file'))).toBe(false);
    expect(counter.check(call('d', 'read_file'))).toBe(true);
    expect(counter.getStop()).toEqual({
      loopReason: LoopReason.EXPLICIT_CAP,
      toolCallCount: 4,
      toolCallLimit: 3,
      toolCallSummary: 'read_file ×3, grep_search ×1, 0 writes',
    });
  });

  it('starts a fresh count on reset', () => {
    const counter = cap(1, true);
    counter.check(call('a'));
    expect(counter.check(call('b'))).toBe(true);
    counter.reset('next');
    expect(counter.check(call('c'))).toBe(false);
    expect(counter.getStop()).toBeUndefined();
  });

  it('preserves the restored count across a failed attempt', () => {
    const counter = cap(3, true);
    counter.reset('restored', 2);
    expect(counter.check(call('first-attempt'))).toBe(false);
    counter.check(retry);
    expect(counter.check(call('replayed'))).toBe(false);
    expect(counter.check(call('over-cap'))).toBe(true);
    expect(counter.getStop()).toMatchObject({ toolCallCount: 4 });
  });

  it.each([
    [0, []],
    [1, []],
    [2, [1]],
    [3, [2]],
    [4, [3]],
    [5, [4]],
    [10, [8, 9]],
    [20, [17, 19]],
    [1000, [850, 950]],
    [Number.POSITIVE_INFINITY, []],
  ])(
    'derives distinct in-range soft warning thresholds for limit %s',
    (limit, expected) => {
      expect(getTurnToolCallBudgetThresholds(limit)).toEqual(expected);
    },
  );

  it('delivers one soft budget reminder per threshold with used and remaining counts', () => {
    const counter = cap(100, true);
    counter.reset('prompt', 84);
    counter.check(call('a'));
    const first = counter.takeBudgetWarning();
    expect(first).toBe(formatTurnToolCallBudgetWarning(85, 100));
    expect(first).toContain('<system-reminder>');
    expect(first).toContain('85 / 100 used (15 remaining)');
    expect(counter.takeBudgetWarning()).toBeUndefined();
    counter.check(finished);
    for (let i = 0; i < 10; i++) counter.check(call(`b${i}`));
    counter.check(finished);
    const second = counter.takeBudgetWarning();
    expect(second).toContain('95 / 100 used (5 remaining)');
    expect(counter.takeBudgetWarning()).toBeUndefined();

    counter.reset('next-prompt', 84);
    counter.check(call('c'));
    expect(counter.takeBudgetWarning()).toContain(
      '85 / 100 used (15 remaining)',
    );
  });

  it('collapses thresholds crossed in one batch and does not double-warn for tiny caps', () => {
    const counter = cap(10, true);
    for (let i = 0; i < 9; i++) counter.check(call(`a${i}`));
    expect(counter.takeBudgetWarning()).toContain('9 / 10 used (1 remaining)');
    expect(counter.takeBudgetWarning()).toBeUndefined();

    const tiny = cap(5, true);
    for (let i = 0; i < 4; i++) tiny.check(call(`b${i}`));
    expect(tiny.takeBudgetWarning()).toContain('4 / 5 used (1 remaining)');
    expect(tiny.takeBudgetWarning()).toBeUndefined();
  });

  it('never warns without a finite cap or after the cap already stopped the turn', () => {
    for (const limit of [0, Number.POSITIVE_INFINITY]) {
      const unlimited = cap(limit);
      for (let i = 0; i < 5; i++) unlimited.check(call(`a${i}`));
      expect(unlimited.takeBudgetWarning()).toBeUndefined();
    }
    const stopped = cap(2, true);
    stopped.reset('prompt', 1);
    stopped.check(call('a'));
    expect(stopped.check(call('b'))).toBe(true);
    expect(stopped.takeBudgetWarning()).toBeUndefined();
  });

  it('rolls uncommitted soft warnings back with a retry and keeps committed warnings delivered', () => {
    const counter = cap(100, true);
    counter.reset('prompt', 84);
    counter.check(call('a'));
    expect(counter.takeBudgetWarning()).toContain(
      '85 / 100 used (15 remaining)',
    );
    counter.check(retry);
    expect(counter.takeBudgetWarning()).toBeUndefined();
    counter.check(call('b'));
    expect(counter.takeBudgetWarning()).toContain(
      '85 / 100 used (15 remaining)',
    );
    counter.check(finished);
    counter.check(retry);
    expect(counter.takeBudgetWarning()).toBeUndefined();
  });

  it('formats wind-down request/notice and detects the graceful marker', () => {
    const stop = {
      loopType: LoopType.TURN_TOOL_CALL_CAP,
      loopReason: LoopReason.EXPLICIT_CAP,
      toolCallCount: 3,
      toolCallLimit: 2,
      toolCallSummary: 'read_file ×3, 0 writes',
    };
    expect(formatTurnToolCallCapWindDownRequest(stop)).toContain(
      'Do not call any tools.',
    );
    expect(formatTurnToolCallCapWindDownRequest(stop)).toContain(
      '3 / 2 tool calls',
    );
    expect(formatTurnToolCallCapWindDownNotice(stop)).toBe(
      'Reached the per-turn tool-call limit (2 tool calls, stopped at 3). The turn is paused after a wind-down summary; send a new instruction to continue.',
    );
    expect(isTurnToolCallCapWindDown(stop)).toBe(false);
    expect(
      isTurnToolCallCapWindDown({ ...stop, turnToolCallCapWindDown: true }),
    ).toBe(true);
    expect(
      isTurnToolCallCapWindDown({
        loopType: LoopType.STALLED_TOOL_CALLS,
        turnToolCallCapWindDown: true,
      }),
    ).toBe(false);
  });

  it('tracks warned thresholds per tracker instance', () => {
    const warnings = new TurnToolCallBudgetWarnings();
    warnings.reset();
    expect(warnings.take(85, 100)).toContain('85 / 100 used');
    expect(warnings.take(85, 100)).toBeUndefined();
    warnings.reset();
    expect(warnings.take(85, 100)).toContain('85 / 100 used');
  });
});

describe('TurnToolCallStats', () => {
  it('formats top-2 tools, write count, and repeated read basename (>= 3)', () => {
    const stats = new TurnToolCallStats();
    for (let i = 0; i < 4; i++) {
      stats.record({
        name: 'read_file',
        args: { file_path: '/repo/packages/serve/src/autofix-pr.ts' },
      });
    }
    stats.record({ name: 'grep_search', args: { pattern: 'foo' } });
    stats.record({ name: 'grep_search', args: { pattern: 'bar' } });
    stats.record({ name: 'edit', args: { file_path: '/repo/a.ts' } });
    expect(stats.format()).toBe(
      'read_file ×4, grep_search ×2, 1 write, repeated read: autofix-pr.ts ×4',
    );
  });

  it('omits repeated read when no single path reaches 3 reads and separates distinct dirs with same basename', () => {
    const stats = new TurnToolCallStats();
    stats.record({
      name: 'read_file',
      args: { file_path: '/repo/a/index.ts' },
    });
    stats.record({
      name: 'read_file',
      args: { file_path: '/repo/a/index.ts' },
    });
    stats.record({
      name: 'read_file',
      args: { file_path: '/repo/b/index.ts' },
    });
    stats.record({
      name: 'read_file',
      args: { file_path: '/repo/b/index.ts' },
    });
    expect(stats.format()).toBe('read_file ×4, 0 writes');
  });

  it('handles Windows paths and write_file counts cleanly', () => {
    const stats = new TurnToolCallStats();
    for (let i = 0; i < 3; i++) {
      stats.record({
        name: 'read_file',
        args: { absolute_path: 'C:\\work\\pkg\\config.ts' },
      });
    }
    stats.record({ name: 'write_file', args: {} });
    stats.record({ name: 'edit', args: {} });
    expect(stats.format()).toBe(
      'read_file ×3, edit ×1, 2 writes, repeated read: config.ts ×3',
    );
  });

  it('returns undefined when no tool names were recorded', () => {
    const stats = new TurnToolCallStats();
    stats.record({});
    expect(stats.format()).toBeUndefined();
  });

  it('sanitizes control characters in tool names and avoids degenerate paths shadowing valid repeated reads', () => {
    const stats = new TurnToolCallStats();
    for (let i = 0; i < 4; i++) {
      stats.record({
        name: 'read_file',
        args: { file_path: '/repo/\u0000\u001b\u007f' },
      });
    }
    for (let i = 0; i < 3; i++) {
      stats.record({
        name: 'read_file',
        args: { file_path: '/repo/src/target.ts' },
      });
    }
    stats.record({ name: 'mcp_tool\n\rinjected', args: {} });
    expect(stats.format()).toBe(
      'read_file ×7, mcp_toolinjected ×1, 0 writes, repeated read: target.ts ×3',
    );
  });
});

describe('Config.isMaxToolCallsPerTurnExplicit & resolveTurnToolCallCapReason', () => {
  const baseParams = {
    sessionId: 'test-session',
    targetDir: process.cwd(),
    debugMode: false,
    cwd: process.cwd(),
    model: 'qwen-test',
  };

  it('distinguishes unset/null from explicit maxToolCallsPerTurn values', () => {
    const unsetConfig = new Config(baseParams);
    expect(unsetConfig.getMaxToolCallsPerTurn()).toBe(
      DEFAULT_MAX_TOOL_CALLS_PER_TURN,
    );
    expect(unsetConfig.isMaxToolCallsPerTurnExplicit()).toBe(false);
    expect(
      resolveTurnToolCallCapReason(
        unsetConfig,
        DEFAULT_MAX_TOOL_CALLS_PER_TURN,
      ),
    ).toBe(LoopReason.DEFAULT_CAP);

    const nullConfig = new Config({
      ...baseParams,
      maxToolCallsPerTurn: null as unknown as number,
    });
    expect(nullConfig.isMaxToolCallsPerTurnExplicit()).toBe(false);

    const explicitDefaultConfig = new Config({
      ...baseParams,
      maxToolCallsPerTurn: DEFAULT_MAX_TOOL_CALLS_PER_TURN,
    });
    expect(explicitDefaultConfig.isMaxToolCallsPerTurnExplicit()).toBe(true);
    expect(
      resolveTurnToolCallCapReason(
        explicitDefaultConfig,
        DEFAULT_MAX_TOOL_CALLS_PER_TURN,
      ),
    ).toBe(LoopReason.EXPLICIT_CAP);

    const explicitCustomConfig = new Config({
      ...baseParams,
      maxToolCallsPerTurn: 50,
    });
    expect(explicitCustomConfig.isMaxToolCallsPerTurnExplicit()).toBe(true);
    expect(resolveTurnToolCallCapReason(explicitCustomConfig, 50)).toBe(
      LoopReason.EXPLICIT_CAP,
    );
  });
});
