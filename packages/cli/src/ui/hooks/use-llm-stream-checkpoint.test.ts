/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Config, LlmClient, Storage } from '@qwen-code/qwen-code-core';
import type { HistoryItem } from '../types.js';
import { ToolCallStatus } from '../types.js';
import { UI_COMPACT_CLEARED_MESSAGE } from './useHistoryManager.js';
import { useRestorableToolCallCheckpoints } from './use-llm-stream-checkpoint.js';
import type {
  TrackedToolCall,
  TrackedWaitingToolCall,
} from './useReactToolScheduler.js';

const EDIT_TOOL_NAMES = new Set(['edit', 'write_file']);

function makeWaitingEditCall(
  callId: string,
  filePath: string,
): TrackedWaitingToolCall {
  return {
    request: {
      callId,
      name: 'edit',
      args: { file_path: filePath },
      isClientInitiated: false,
      prompt_id: 'prompt-1',
    },
    status: 'awaiting_approval',
    responseSubmittedToLlm: false,
    tool: { name: 'edit', displayName: 'Edit' },
  } as unknown as TrackedWaitingToolCall;
}

describe('useRestorableToolCallCheckpoints', () => {
  let directory: string;
  let config: Config;
  let storage: Storage;
  let llmClient: LlmClient;
  let onDebugMessage: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(tmpdir(), 'ink-ckpt-hook-'));
    config = {
      getFileCheckpointingEnabled: () => true,
    } as unknown as Config;
    storage = {
      getProjectTempCheckpointsDir: () => directory,
    } as unknown as Storage;
    llmClient = {
      getHistoryShallow: () => [],
    } as unknown as LlmClient;
    onDebugMessage = vi.fn();
  });

  afterEach(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });

  it('writes one compacted checkpoint per awaiting-approval tool call even when history or sibling calls update', async () => {
    const filePath = path.join(directory, 'edited.txt');
    const largeHistory: HistoryItem[] = Array.from({ length: 25 }, (_, i) => ({
      id: i + 1,
      type: 'tool_group' as const,
      tools: [
        {
          callId: `old-${i}`,
          name: 'read_file',
          description: '',
          resultDisplay: `payload-${i}`,
          detailedDisplay: `detail-${i}`,
          status: ToolCallStatus.Success,
          confirmationDetails: undefined,
        },
      ],
    })) as unknown as HistoryItem[];

    const historyRef = { current: largeHistory };
    const firstCall = makeWaitingEditCall('call-1', filePath);

    const { rerender } = renderHook(
      ({ toolCalls }: { toolCalls: TrackedToolCall[] }) =>
        useRestorableToolCallCheckpoints({
          toolCalls,
          config,
          storage,
          llmClient,
          historyRef,
          editToolNames: EDIT_TOOL_NAMES,
          onDebugMessage,
        }),
      { initialProps: { toolCalls: [firstCall] as TrackedToolCall[] } },
    );

    await vi.waitFor(async () => {
      const files = (await fs.readdir(directory)).filter((name) =>
        name.endsWith('.json'),
      );
      expect(files).toHaveLength(1);
    });

    // Mutate historyRef and rerender with the same awaiting call (new array
    // identity, simulating sibling tool updates or unrelated history appends).
    historyRef.current = [
      ...largeHistory,
      { id: 99, type: 'info', text: 'unrelated notice' },
    ];
    rerender({ toolCalls: [firstCall] });
    await new Promise((resolve) => setTimeout(resolve, 25));

    const filesAfterRerender = (await fs.readdir(directory)).filter((name) =>
      name.endsWith('.json'),
    );
    expect(filesAfterRerender).toHaveLength(1);

    const saved = JSON.parse(
      await fs.readFile(path.join(directory, filesAfterRerender[0]!), 'utf8'),
    );
    expect(saved.toolCall.callId).toBe('call-1');
    expect(saved.history[0].tools[0].resultDisplay).toBe(
      UI_COMPACT_CLEARED_MESSAGE,
    );
    expect(saved.history[0].tools[0].detailedDisplay).toBeUndefined();
    expect(saved.history[24].tools[0].resultDisplay).toBe('payload-24');

    // A new awaiting_approval call writes a second checkpoint.
    const secondCall = makeWaitingEditCall('call-2', filePath);
    rerender({ toolCalls: [secondCall] });

    await vi.waitFor(async () => {
      const files = (await fs.readdir(directory)).filter((name) =>
        name.endsWith('.json'),
      );
      expect(files).toHaveLength(2);
    });
  });

  it('allows retry when checkpoint directory creation fails', async () => {
    const filePath = path.join(directory, 'edited.txt');
    const historyRef = { current: [] as HistoryItem[] };
    const call = makeWaitingEditCall('call-retry', filePath);

    const mkdirSpy = vi
      .spyOn(fs, 'mkdir')
      .mockRejectedValueOnce(new Error('temporary fs error'));

    const { rerender } = renderHook(
      ({ toolCalls }: { toolCalls: TrackedToolCall[] }) =>
        useRestorableToolCallCheckpoints({
          toolCalls,
          config,
          storage,
          llmClient,
          historyRef,
          editToolNames: EDIT_TOOL_NAMES,
          onDebugMessage,
        }),
      { initialProps: { toolCalls: [call] as TrackedToolCall[] } },
    );

    await vi.waitFor(() => {
      expect(onDebugMessage).toHaveBeenCalledWith(
        expect.stringContaining('Failed to create checkpoint directory'),
      );
    });
    mkdirSpy.mockRestore();

    // Next render with same callId retries and succeeds because failure
    // cleared the callId from the deduplication set.
    rerender({ toolCalls: [call] });

    await vi.waitFor(async () => {
      const files = (await fs.readdir(directory)).filter((name) =>
        name.endsWith('.json'),
      );
      expect(files).toHaveLength(1);
    });
  });

  it('saves the history snapshot taken before directory creation resolves', async () => {
    const filePath = path.join(directory, 'edited.txt');
    const historyAtRequest: HistoryItem[] = [
      { id: 1, type: 'user', text: 'the edit request' },
    ];
    const historyRef = { current: historyAtRequest };
    const call = makeWaitingEditCall('call-late-mkdir', filePath);

    let releaseMkdir: (() => void) | undefined;
    const mkdirSpy = vi.spyOn(fs, 'mkdir').mockImplementationOnce(
      (() =>
        new Promise<void>((resolve) => {
          releaseMkdir = resolve;
        })) as unknown as typeof fs.mkdir,
    );

    renderHook(() =>
      useRestorableToolCallCheckpoints({
        toolCalls: [call] as TrackedToolCall[],
        config,
        storage,
        llmClient,
        historyRef,
        editToolNames: EDIT_TOOL_NAMES,
        onDebugMessage,
      }),
    );
    expect(mkdirSpy).toHaveBeenCalledTimes(1);

    // History advances while mkdir is still in flight (an approval completing
    // or a session switch); the checkpoint must not absorb it.
    historyRef.current = [
      ...historyAtRequest,
      { id: 2, type: 'gemini', text: 'a later turn' },
    ];
    releaseMkdir!();

    await vi.waitFor(async () => {
      const files = (await fs.readdir(directory)).filter((name) =>
        name.endsWith('.json'),
      );
      expect(files).toHaveLength(1);
    });

    const files = (await fs.readdir(directory)).filter((name) =>
      name.endsWith('.json'),
    );
    const saved = JSON.parse(
      await fs.readFile(path.join(directory, files[0]!), 'utf8'),
    );
    expect(saved.toolCall.callId).toBe('call-late-mkdir');
    expect(saved.history).toHaveLength(1);
    expect(saved.history[0].text).toBe('the edit request');
    mkdirSpy.mockRestore();
  });
});
