/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../../config/config.js';
import { fnResponse } from '../../test-utils/model-fixtures.js';
import { MockTool } from '../../test-utils/mock-tool.js';
import { ToolNames } from '../../tools/tool-names.js';
import type { ToolOutputReferenceResolver } from '../../tools/tool-response-finalizer.js';
import type { SuccessfulToolCall } from '../coreToolScheduler.js';
import { applyBatchOutputBudget } from './batch-output.js';

function completedCall(callId: string): SuccessfulToolCall {
  const name = ToolNames.SHELL;
  const tool = new MockTool({ name });
  return {
    status: 'success',
    tool,
    invocation: tool.build({}),
    request: {
      callId,
      name,
      args: {},
      prompt_id: 'prompt',
      isClientInitiated: false,
    },
    response: {
      callId,
      responseParts: [
        fnResponse(name, { output: callId.repeat(2400) }, callId),
      ],
      resultDisplay: undefined,
      error: undefined,
      errorType: undefined,
    },
  };
}

const budget = 1000;

function config(resolveReference: ToolOutputReferenceResolver): Config {
  return {
    getToolOutputBatchBudget: () => budget,
    getToolOutputReferenceResolver: () => resolveReference,
  } as Config;
}

describe('applyBatchOutputBudget', () => {
  it('applies the shared budget in call order and keeps each output with its call', async () => {
    const calls = [completedCall('z'), completedCall('a')];
    const resolveReference = vi.fn<ToolOutputReferenceResolver>(
      async ({ functionCallId }) => `/output/${functionCallId}.txt`,
    );
    const result = await applyBatchOutputBudget(
      config(resolveReference),
      calls,
    );

    expect(
      resolveReference.mock.calls.map(([input]) => input.functionCallId),
    ).toEqual(['z', 'a']);
    expect(
      result.map(({ request, response }) => [
        request.callId,
        response.responseParts[0].functionResponse?.id,
        response.persistedOutputFiles,
      ]),
    ).toEqual([
      ['z', 'z', ['/output/z.txt']],
      ['a', 'a', ['/output/a.txt']],
    ]);
    const lengths = result.map(({ response }) => {
      const output = response.responseParts[0].functionResponse?.response?.[
        'output'
      ] as string;
      expect(response.contentLength).toBe(output.length);
      return output.length;
    });
    expect(lengths[0] + lengths[1]).toBeLessThanOrEqual(budget);
  });

  it('keeps the original batch when the host finishes during persistence', async () => {
    const calls = [completedCall('z'), completedCall('a')];
    let finished = false;
    const resolveReference = vi.fn<ToolOutputReferenceResolver>(async () => {
      finished = true;
      return '/output/z.txt';
    });
    await expect(
      applyBatchOutputBudget(config(resolveReference), calls, () => finished),
    ).resolves.toBe(calls);
    expect(resolveReference).toHaveBeenCalledOnce();
  });
});
