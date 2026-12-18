/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { logUserFeedback } from '@qwen-code/qwen-code-core/telemetry/loggers.js';
import { StreamingState } from '../types.js';
import {
  meetsMinimumSessionRequirements,
  useFeedbackDialog,
  type UseFeedbackDialogProps,
} from './useFeedbackDialog.js';
import type {
  SessionStatsState,
  SessionMetrics,
} from '../contexts/SessionContext.js';

const statsWith = (overrides: {
  userPromptCount: number;
  promptCount: number;
  toolCalls?: number;
}): SessionStatsState =>
  ({
    sessionId: 'feedback-gate',
    sessionStartTime: new Date(),
    lastPromptTokenCount: 0,
    promptCount: overrides.promptCount,
    userPromptCount: overrides.userPromptCount,
    metrics: {
      tools: { totalCalls: overrides.toolCalls ?? 0 },
    } as unknown as SessionMetrics,
  }) as unknown as SessionStatsState;

vi.mock('@qwen-code/qwen-code-core/telemetry/loggers.js', () => ({
  logUserFeedback: vi.fn(),
}));

it('accepts only the first rating in an input burst and resets on reopen', () => {
  const setValue = vi.fn();
  const props = {
    config: { getModel: () => 'test', getApprovalMode: () => 'default' },
    settings: { merged: {}, setValue },
    streamingState: StreamingState.Idle,
    history: [],
    sessionStats: statsWith({ userPromptCount: 6, promptCount: 6 }),
  } as unknown as UseFeedbackDialogProps;
  const { result } = renderHook(() => useFeedbackDialog(props));
  act(() => result.current.openFeedbackDialog());
  act(() => {
    result.current.submitFeedback(1);
    result.current.submitFeedback(2);
  });
  expect(logUserFeedback).toHaveBeenCalledExactlyOnceWith(
    props.config,
    expect.objectContaining({ rating: 1 }),
  );
  expect(setValue).toHaveBeenCalledTimes(1);
  act(() => result.current.openFeedbackDialog());
  act(() => result.current.submitFeedback(2));
  expect(logUserFeedback).toHaveBeenCalledTimes(2);
});

describe('meetsMinimumSessionRequirements', () => {
  it('reads the user-visible userPromptCount, not the mint counter promptCount', () => {
    // Background mints pushed promptCount far past the user-turn count. The
    // gate must key on userPromptCount: 3 user turns stays below the threshold
    // even though the mint counter reads 100.
    expect(
      meetsMinimumSessionRequirements(
        statsWith({ userPromptCount: 3, promptCount: 100 }),
      ),
    ).toBe(false);
    // 6 user turns crosses the threshold regardless of the mint counter.
    expect(
      meetsMinimumSessionRequirements(
        statsWith({ userPromptCount: 6, promptCount: 6 }),
      ),
    ).toBe(true);
  });

  it('pins the user-message threshold boundary (5 excluded, 6 admitted) (R16)', () => {
    // The gate is userPromptCount > 5: exactly 5 stays below, 6 crosses.
    expect(
      meetsMinimumSessionRequirements(
        statsWith({ userPromptCount: 5, promptCount: 5 }),
      ),
    ).toBe(false);
    expect(
      meetsMinimumSessionRequirements(
        statsWith({ userPromptCount: 6, promptCount: 6 }),
      ),
    ).toBe(true);
  });

  it('still admits a session on tool calls alone', () => {
    expect(
      meetsMinimumSessionRequirements(
        statsWith({ userPromptCount: 0, promptCount: 0, toolCalls: 11 }),
      ),
    ).toBe(true);
    expect(
      meetsMinimumSessionRequirements(
        statsWith({ userPromptCount: 0, promptCount: 0, toolCalls: 10 }),
      ),
    ).toBe(false);
  });
});
