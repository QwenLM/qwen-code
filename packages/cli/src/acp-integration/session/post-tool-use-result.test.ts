/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Part } from '@google/genai';
import { convertToFunctionResponse } from '@qwen-code/qwen-code-core/core/coreToolScheduler.js';
import { getToolOutputRecovery } from '@qwen-code/qwen-code-core/tools/tool-output-recovery.js';
import { applyPostToolUseResult } from './post-tool-use-result.js';

const call = {
  toolName: 'read_file',
  modelFacingToolName: 'read_file',
  callId: 'call-1',
};
const original = convertToFunctionResponse(
  call.modelFacingToolName,
  call.callId,
  'API_KEY=secret',
  {
    persistedOutputFiles: ['/tmp/full-output.txt'],
    recoveryText: 'Stopped early',
  },
);
const texts = (parts: Part[]) =>
  parts.map((part) => part.functionResponse?.response?.['output'] ?? part.text);

describe('applyPostToolUseResult', () => {
  it('gives the model the replacement, then the context', async () => {
    const client = { extNotification: vi.fn() };
    const parts = await applyPostToolUseResult(
      client,
      'session-1',
      call,
      original,
      {
        shouldStop: false,
        additionalContext: 'note',
        updatedToolOutput: [{ text: 'API_KEY=[redacted]' }],
      },
    );

    expect(texts(parts)).toEqual(['API_KEY=[redacted]', 'note']);
    expect(parts[0].functionResponse).toMatchObject({
      id: call.callId,
      name: call.modelFacingToolName,
    });
    // The recovery of the original output does not carry over.
    expect(getToolOutputRecovery(parts[0])).toEqual({});
    expect(client.extNotification).not.toHaveBeenCalled();
  });

  it('keeps the tool output and reports artifacts without a replacement', async () => {
    const client = { extNotification: vi.fn().mockResolvedValue(undefined) };
    const parts = await applyPostToolUseResult(
      client,
      'session-1',
      call,
      original,
      {
        shouldStop: false,
        artifacts: [{ title: 'Report', workspacePath: 'report.md' }],
      },
    );

    expect(parts).toBe(original);
    expect(client.extNotification).toHaveBeenCalledWith(
      'qwen/notify/session/artifact-event',
      expect.objectContaining({ sessionId: 'session-1' }),
    );
  });
});
