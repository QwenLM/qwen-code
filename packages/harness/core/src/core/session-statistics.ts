/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

let cliSessionTaskCount = 0;

let cliSessionCommandCount = 0;

let cliSessionToolCallCount = 0;

let cliSessionInputTokens = 0;

let cliSessionOutputTokens = 0;

export function incrementCliSessionTaskCount(): void {
  cliSessionTaskCount++;
}

export function recordCliCommandInvocation(): void {
  cliSessionCommandCount++;
}

export function recordCliTaskTotals(params: {
  tool_call_count: number;
  total_input_tokens: number;
  total_output_tokens: number;
}): void {
  cliSessionToolCallCount += params.tool_call_count;
  cliSessionInputTokens += params.total_input_tokens;
  cliSessionOutputTokens += params.total_output_tokens;
}

export function getCliSessionTelemetryCounts(): {
  task_count: number;
  command_count: number;
  total_tool_calls: number;
  total_input_tokens: number;
  total_output_tokens: number;
} {
  return {
    task_count: cliSessionTaskCount,
    command_count: cliSessionCommandCount,
    total_tool_calls: cliSessionToolCallCount,
    total_input_tokens: cliSessionInputTokens,
    total_output_tokens: cliSessionOutputTokens,
  };
}
