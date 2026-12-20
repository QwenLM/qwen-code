/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const refreshMemoryInstructionMock = vi.hoisted(() => vi.fn());

vi.mock('@qwen-code/qwen-code-core/memory/refresh.js', () => ({
  refreshMemoryInstruction: refreshMemoryInstructionMock,
}));

import { dreamCommand } from './dreamCommand.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';

describe('dreamCommand', () => {
  beforeEach(() => {
    refreshMemoryInstructionMock.mockReset();
    refreshMemoryInstructionMock.mockResolvedValue(undefined);
  });

  it('declares acp in supportedModes', () => {
    expect(dreamCommand.supportedModes).toEqual(['interactive', 'acp']);
  });

  it('returns error when config is not loaded', async () => {
    const context = createMockCommandContext({ services: { config: null } });
    const result = await dreamCommand.action?.(context, '');
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('Config'),
    });
  });

  it('runs the runtime-managed dream in legacy interactive mode and refreshes memory instructions on changes', async () => {
    const projectRoot = path.join('tmp', 'dream-project');
    const buildConsolidationPrompt = vi.fn().mockReturnValue('dream prompt');
    const writeDreamManualRun = vi.fn();
    const runManualDream = vi.fn().mockResolvedValue({
      touchedTopics: ['project'],
      createdEntries: 0,
      updatedEntries: 1,
      deletedEntries: 0,
      dedupedEntries: 0,
      splitEntries: 0,
      keywordBackfilled: 0,
      systemMessage: 'Managed auto-memory dream (agent): consolidated',
    });
    const abortController = new AbortController();
    const context = createMockCommandContext({
      abortSignal: abortController.signal,
      services: {
        config: {
          getProjectRoot: vi.fn().mockReturnValue(projectRoot),
          getMemoryRecallMode: vi.fn().mockReturnValue('legacy'),
          getMemoryManager: vi.fn().mockReturnValue({
            buildConsolidationPrompt,
            writeDreamManualRun,
            runManualDream,
          }),
          getSessionId: vi.fn().mockReturnValue('session-1'),
        },
      },
    });

    const result = await dreamCommand.action?.(context, '');

    expect(runManualDream).toHaveBeenCalledWith(
      projectRoot,
      context.services.config,
      'session-1',
      undefined,
      abortController.signal,
    );
    expect(buildConsolidationPrompt).not.toHaveBeenCalled();
    expect(writeDreamManualRun).not.toHaveBeenCalled();
    expect(refreshMemoryInstructionMock).toHaveBeenCalledWith(
      context.services.config,
      { logContext: 'manual dream' },
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Managed auto-memory dream (agent): consolidated',
    });
  });

  it('runs the runtime-managed dream in structured mode and skips refresh when nothing changed', async () => {
    const projectRoot = path.join('tmp', 'dream-project');
    const buildConsolidationPrompt = vi.fn().mockReturnValue('dream prompt');
    const runManualDream = vi.fn().mockResolvedValue({
      touchedTopics: [],
      createdEntries: 0,
      updatedEntries: 0,
      deletedEntries: 0,
      dedupedEntries: 0,
      splitEntries: 0,
      keywordBackfilled: 0,
      systemMessage: undefined,
    });
    const context = createMockCommandContext({
      services: {
        config: {
          getProjectRoot: vi.fn().mockReturnValue(projectRoot),
          getMemoryRecallMode: vi.fn().mockReturnValue('structured'),
          getMemoryManager: vi.fn().mockReturnValue({
            buildConsolidationPrompt,
            runManualDream,
          }),
          getSessionId: vi.fn().mockReturnValue('session-1'),
        },
      },
    });

    const result = await dreamCommand.action?.(context, '');

    expect(runManualDream).toHaveBeenCalledWith(
      projectRoot,
      context.services.config,
      'session-1',
      undefined,
      undefined,
    );
    expect(buildConsolidationPrompt).not.toHaveBeenCalled();
    expect(refreshMemoryInstructionMock).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Dream completed.',
    });
  });

  it('runs the runtime-managed dream in ACP mode and refreshes on filesystem-only changes', async () => {
    const projectRoot = path.join('tmp', 'dream-project');
    const runManualDream = vi.fn().mockResolvedValue({
      touchedTopics: [],
      createdEntries: 0,
      updatedEntries: 0,
      deletedEntries: 0,
      dedupedEntries: 0,
      splitEntries: 0,
      keywordBackfilled: 0,
      hasFilesystemChanges: true,
      systemMessage: 'Managed auto-memory dream (agent): updated 1 file(s)',
    });
    const context = createMockCommandContext({
      executionMode: 'acp',
      services: {
        config: {
          getProjectRoot: vi.fn().mockReturnValue(projectRoot),
          getMemoryManager: vi.fn().mockReturnValue({
            runManualDream,
          }),
          getSessionId: vi.fn().mockReturnValue('session-1'),
        },
      },
    });

    const result = await dreamCommand.action?.(context, '');

    expect(runManualDream).toHaveBeenCalledWith(
      projectRoot,
      context.services.config,
      'session-1',
      undefined,
      undefined,
    );
    expect(refreshMemoryInstructionMock).toHaveBeenCalledWith(
      context.services.config,
      { logContext: 'manual dream' },
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Managed auto-memory dream (agent): updated 1 file(s)',
    });
  });

  it('skips refreshing memory instructions when aborted before completion', async () => {
    const projectRoot = path.join('tmp', 'dream-project');
    const abortController = new AbortController();
    const runManualDream = vi.fn().mockImplementation(async () => {
      abortController.abort();
      return {
        touchedTopics: ['project'],
        createdEntries: 1,
        updatedEntries: 0,
        deletedEntries: 0,
        dedupedEntries: 0,
        splitEntries: 0,
        keywordBackfilled: 0,
        systemMessage: 'partial',
      };
    });
    const context = createMockCommandContext({
      abortSignal: abortController.signal,
      services: {
        config: {
          getProjectRoot: vi.fn().mockReturnValue(projectRoot),
          getMemoryManager: vi.fn().mockReturnValue({
            runManualDream,
          }),
          getSessionId: vi.fn().mockReturnValue('session-1'),
        },
      },
    });

    await dreamCommand.action?.(context, '');
    expect(refreshMemoryInstructionMock).not.toHaveBeenCalled();
  });

  it('returns an error message when runManualDream fails', async () => {
    const projectRoot = path.join('tmp', 'dream-project');
    const runManualDream = vi.fn().mockRejectedValue(new Error('disk full'));
    const context = createMockCommandContext({
      services: {
        config: {
          getProjectRoot: vi.fn().mockReturnValue(projectRoot),
          getMemoryManager: vi.fn().mockReturnValue({
            runManualDream,
          }),
          getSessionId: vi.fn().mockReturnValue('session-1'),
        },
      },
    });

    const result = await dreamCommand.action?.(context, '');

    expect(refreshMemoryInstructionMock).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Failed to process /dream: disk full',
    });
  });
});
