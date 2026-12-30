/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Part } from '@google/genai';
import type { Config } from '../config/config.js';
import { getPlanModeSystemReminder } from '../core/prompts.js';
import { fnResponse } from '../test-utils/model-fixtures.js';
import {
  finalizeToolResponses,
  toolResponseRecoveryText,
  type ToolOutputReferenceResolver,
  type ToolResponseBudgetEntry,
} from './tool-response-finalizer.js';
import {
  PERSISTED_OUTPUT_ARTIFACT_PREFIX,
  persistAndTruncateToolResult,
} from './truncation.js';

vi.mock('./truncation.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./truncation.js')>();
  return {
    ...actual,
    persistAndTruncateToolResult: vi.fn(),
  };
});

const persist = vi.mocked(persistAndTruncateToolResult);

function makeConfig(
  budget: number,
  resolver?: ToolOutputReferenceResolver,
): Config {
  return {
    getToolOutputBatchBudget: () => budget,
    ...(resolver ? { getToolOutputReferenceResolver: () => resolver } : {}),
  } as Config;
}

describe('toolResponseFinalizer toolOutputReferenceResolver', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    persist.mockImplementation(async (callId, _toolName, content) => ({
      content,
      outputFile: `/tmp/${callId}.txt`,
      bytesWritten: Buffer.byteLength(content),
    }));
  });

  it('uses the resolver reference instead of writing to local disk', async () => {
    const output = `HEAD\n${'a'.repeat(4000)}\nTAIL`;
    const resolver = vi.fn<ToolOutputReferenceResolver>(
      async ({ functionCallId }) =>
        `tool-result://${functionCallId}/0123456789abcdef0123456789abcdef`,
    );
    const entries: ToolResponseBudgetEntry[] = [
      {
        callId: 'send-boundary-synthetic',
        toolName: 'tool-response-batch',
        responseParts: [
          fnResponse('run_shell_command', { output }, 'real-call-1'),
        ],
      },
    ];

    const finalized = await finalizeToolResponses(
      makeConfig(8192, resolver),
      entries,
      undefined,
      false,
      false,
      500,
      false,
      'send_guard',
      false,
    );

    expect(persist).not.toHaveBeenCalled();
    expect(resolver).toHaveBeenCalledWith({
      functionCallId: 'real-call-1',
      toolName: 'run_shell_command',
      content: output,
    });
    const text = finalized[0].responseParts[0].functionResponse?.response?.[
      'output'
    ] as string;
    expect(text).toContain(
      `${PERSISTED_OUTPUT_ARTIFACT_PREFIX}: tool-result://real-call-1/0123456789abcdef0123456789abcdef`,
    );
    expect(text).not.toContain('/tmp/');
    expect(text.length).toBeLessThanOrEqual(500);
  });

  it('fails closed without local persistence when the resolver returns undefined, blank, or throws', async () => {
    const output = 'x'.repeat(4000);
    const cases: ToolOutputReferenceResolver[] = [
      async () => undefined,
      async () => '   ',
      async () => {
        throw new Error('store unavailable');
      },
    ];

    for (const resolver of cases) {
      const finalized = await finalizeToolResponses(
        makeConfig(8192, resolver),
        [
          {
            callId: 'send-boundary-1',
            toolName: 'tool-response-batch',
            responseParts: [
              fnResponse('run_shell_command', { output }, 'call-fail-closed'),
            ],
          },
        ],
        undefined,
        false,
        false,
        500,
        false,
        'send_guard',
        false,
      );

      expect(persist).not.toHaveBeenCalled();
      expect(finalized[0].persistedOutputFiles).toEqual([]);
      const text = finalized[0].responseParts[0].functionResponse?.response?.[
        'output'
      ] as string;
      expect(text.startsWith('Tool output truncated.\n\n')).toBe(true);
      expect(text).not.toContain('Persisted tool-output artifact');
    }
  });

  it('passes undefined functionCallId when an entry mixes distinct response ids', async () => {
    const resolver = vi.fn<ToolOutputReferenceResolver>(async () => undefined);
    const entries: ToolResponseBudgetEntry[] = [
      {
        callId: 'batch-1',
        toolName: 'tool-response-batch',
        responseParts: [
          fnResponse('run_shell_command', { output: 'a'.repeat(3000) }, 'id-1'),
          fnResponse('run_shell_command', { output: 'b'.repeat(3000) }, 'id-2'),
        ],
      },
    ];

    await finalizeToolResponses(
      makeConfig(8192, resolver),
      entries,
      undefined,
      false,
      false,
      500,
      false,
      'send_guard',
      false,
    );

    expect(resolver).toHaveBeenCalledWith(
      expect.objectContaining({
        functionCallId: undefined,
      }),
    );
  });

  it('stops invoking the resolver once the owning loop finishes', async () => {
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const resolver = vi.fn<ToolOutputReferenceResolver>(async () => {
      await waiting;
      return 'tool-result://call-1/0123456789abcdef0123456789abcdef';
    });
    const entries: ToolResponseBudgetEntry[] = ['call-1', 'call-2'].map(
      (id) => ({
        callId: `send-boundary-${id}`,
        toolName: 'tool-response-batch',
        responseParts: [
          fnResponse('run_shell_command', { output: 'x'.repeat(5000) }, id),
        ],
      }),
    );
    let finished = false;
    const pending = finalizeToolResponses(
      makeConfig(1000, resolver),
      entries,
      undefined,
      false,
      false,
      1000,
      false,
      'send_guard',
      false,
      () => finished,
    );
    expect(resolver).toHaveBeenCalledOnce();
    finished = true;
    release();
    expect(await pending).toBe(entries);
    expect(resolver).toHaveBeenCalledOnce();
    expect(persist).not.toHaveBeenCalled();
  });

  it('keeps toolResponseRecoveryText aligned with the persisted content for output, error, and protected plan prefixes', async () => {
    const planPrefix = `${getPlanModeSystemReminder()}\n`;
    const parts: Part[] = [
      fnResponse('run_shell_command', { output: 'a'.repeat(2000) }, 'c1'),
      fnResponse('run_shell_command', { error: 'e'.repeat(2000) }, 'c2'),
      fnResponse(
        'run_shell_command',
        { output: 'o'.repeat(1500), error: 'r'.repeat(1500) },
        'c3',
      ),
      fnResponse(
        'exit_plan_mode',
        { output: `${planPrefix}${'p'.repeat(2000)}` },
        'c4',
      ),
    ];

    for (const part of parts) {
      const seen: string[] = [];
      const resolver: ToolOutputReferenceResolver = async ({ content }) => {
        seen.push(content);
        return undefined;
      };
      await finalizeToolResponses(
        makeConfig(8192, resolver),
        [
          {
            callId: 'send-boundary-check',
            toolName: 'tool-response-batch',
            responseParts: [part],
          },
        ],
        undefined,
        false,
        false,
        500,
        false,
        'send_guard',
        false,
      );
      expect(seen).toEqual([toolResponseRecoveryText(part)]);
    }
  });

  it('preserves local disk persistence when no resolver is configured', async () => {
    const output = 'z'.repeat(4000);
    const finalized = await finalizeToolResponses(
      makeConfig(8192),
      [
        {
          callId: 'local-call',
          toolName: 'shell',
          responseParts: [fnResponse('shell', { output }, 'local-call')],
        },
      ],
      undefined,
      false,
      false,
      500,
      false,
      'send_guard',
      false,
    );

    expect(persist).toHaveBeenCalledOnce();
    const text = finalized[0].responseParts[0].functionResponse?.response?.[
      'output'
    ] as string;
    expect(text).toContain('/tmp/local-call.txt');
  });
});
