/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import * as interactiveMods from '../../services/interactive-mod-session.js';
import { InteractiveModToolScheduler } from '../../services/interactive-mod-tool-scheduler.js';
import { getToolCallRuntime } from '@qwen-code/qwen-code-core/code-mode/tool-call-runtime.js';
import { getHookExecutionOwner } from '@qwen-code/qwen-code-core/hooks/hook-execution-context.js';
import * as loggers from '@qwen-code/qwen-code-core/telemetry/loggers.js';
import { ToolRegistry } from '@qwen-code/qwen-code-core/tools/tool-registry.js';
import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import type { InteractiveToolCall } from '../../services/interactive-mod-tool-scheduler.js';
import type { Part } from '@google/genai';
import type { Config, ToolResult } from '@qwen-code/qwen-code-core';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { CoreToolScheduler } from '@qwen-code/qwen-code-core/core/coreToolScheduler.js';
import { makeFakeConfig } from '@qwen-code/qwen-code-core/test-utils/config.js';
import { MockTool } from '@qwen-code/qwen-code-core/test-utils/mock-tool.js';
import {
  mapToDisplay,
  type TrackedToolCall,
  useReactToolScheduler,
} from './useReactToolScheduler.js';
import { MAX_INLINE_IMAGES_PER_ITEM } from '../utils/inline-image-parts.js';

// Build a minimal successful tracked tool call with the fields mapToDisplay's
// success branch reads. `displayName` drives the collapsible gate.
const makeCompleted = (
  status: 'success' | 'error' | 'cancelled',
  displayName: string,
  responseMedia: Part[] = [],
): TrackedToolCall =>
  ({
    status,
    request: { callId: 'call-1', name: 'read_file', args: {} },
    tool: { displayName, isOutputMarkdown: false },
    invocation: { getDescription: () => 'reading' },
    response: {
      resultDisplay: 'Read 1 file',
      responseParts: [
        {
          functionResponse: {
            id: 'call-1',
            name: 'read_file',
            response: { output: 'FULL FILE CONTENT' },
            ...(responseMedia.length > 0 ? { parts: responseMedia } : {}),
          },
        },
      ],
    },
  }) as unknown as TrackedToolCall;

const makeSuccess = (
  displayName: string,
  responseMedia: Part[] = [],
): TrackedToolCall => makeCompleted('success', displayName, responseMedia);

it('mapToDisplay preserves the review independently of execution failure', () => {
  const call = makeCompleted('error', 'Read File');
  call.autoApproval = {
    id: 'review',
    source: 'policy',
    result: 'approved',
    stages: [],
  };
  expect(mapToDisplay(call).tools[0].autoApproval).toEqual(call.autoApproval);
});

describe('mapToDisplay — Advisor errors', () => {
  it('retains the advisor model and failure result after the usage limit', () => {
    const call = {
      status: 'error',
      request: { callId: 'advisor-1', name: 'advisor', args: {} },
      tool: { displayName: 'Advisor', isOutputMarkdown: true },
      invocation: { getDescription: () => 'advisor-model' },
      response: {
        resultDisplay: 'Advisor usage limit reached',
        responseParts: [],
      },
    } as unknown as TrackedToolCall;

    expect(mapToDisplay(call).tools[0]).toMatchObject({
      name: 'Advisor',
      description: 'advisor-model',
      resultDisplay: 'Advisor usage limit reached',
    });
    expect(
      mapToDisplay(makeCompleted('error', 'Read File')).tools[0].description,
    ).toBe('{}');
  });
});

describe('mapToDisplay — raw args (ui.showToolCallArgs)', () => {
  it('carries the request args through to the display object', () => {
    const call = {
      status: 'success',
      request: {
        callId: 'call-1',
        name: 'edit',
        args: { file_path: 'a.ts', old_string: 'x', new_string: 'y' },
      },
      tool: { displayName: 'Edit', isOutputMarkdown: false },
      invocation: { getDescription: () => 'a.ts' },
      response: { resultDisplay: 'ok', responseParts: [] },
    } as unknown as TrackedToolCall;

    // `description` summarizes the args away (Edit shows only the filename);
    // the raw args are what the setting renders instead.
    expect(mapToDisplay(call).tools[0].args).toEqual({
      file_path: 'a.ts',
      old_string: 'x',
      new_string: 'y',
    });
  });

  it('carries args through the error branch too', () => {
    const call = {
      status: 'error',
      request: { callId: 'call-2', name: 'broken', args: { a: 1 } },
      response: { resultDisplay: 'boom', responseParts: [] },
    } as unknown as TrackedToolCall;

    expect(mapToDisplay(call).tools[0].args).toEqual({ a: 1 });
  });
});

describe('mapToDisplay — detailedDisplay (§4.9 live path)', () => {
  it('extracts detailedDisplay for a collapsible (read/search/list) tool', () => {
    const group = mapToDisplay(makeSuccess('Read File'));
    const tool = group.tools[0];
    // Summary stays the compact resultDisplay; full detail is derived from the
    // persisted functionResponse for the Ctrl+O transcript.
    expect(tool.resultDisplay).toBe('Read 1 file');
    expect(tool.detailedDisplay).toBe('FULL FILE CONTENT');
  });

  it('leaves detailedDisplay undefined for a non-collapsible tool', () => {
    // 'Edit' → 'edit' category → not collapsible, so the extraction is skipped
    // (the transcript never reads it for edit/write/command/agent tools).
    const group = mapToDisplay(makeSuccess('Edit'));
    expect(group.tools[0].detailedDisplay).toBeUndefined();
  });

  it.each(['success', 'error', 'cancelled'] as const)(
    'extracts nested inline images from %s tool response parts',
    (status) => {
      const group = mapToDisplay(
        makeCompleted(status, 'Read File', [
          {
            inlineData: {
              data: 'dG9vbC1pbWFnZQ==',
              mimeType: 'image/png',
              displayName: 'result.png',
            },
          },
        ]),
      );

      expect(group.tools[0].images).toEqual([
        {
          data: 'dG9vbC1pbWFnZQ==',
          mimeType: 'image/png',
        },
      ]);
    },
  );

  it('caps tool images and reports the overflow count', () => {
    const images = Array.from(
      { length: MAX_INLINE_IMAGES_PER_ITEM + 2 },
      (_, index) => ({
        inlineData: {
          data: Buffer.from(`tool-image-${index}`).toString('base64'),
          mimeType: 'image/png',
        },
      }),
    );

    const tool = mapToDisplay(makeCompleted('success', 'Read File', images))
      .tools[0];

    expect(tool.images).toEqual(
      images
        .slice(0, MAX_INLINE_IMAGES_PER_ITEM)
        .map((part) => part.inlineData),
    );
    expect(tool.omittedImageCount).toBe(2);
  });
});

describe('useReactToolScheduler', () => {
  it('handles a queued tool cancellation at the fire-and-forget boundary', async () => {
    const scheduleSpy = vi
      .spyOn(CoreToolScheduler.prototype, 'schedule')
      .mockRejectedValueOnce(new Error('Tool call cancelled while in queue.'));
    const abortController = new AbortController();
    abortController.abort();
    const onComplete = vi.fn();

    const { result } = renderHook(() =>
      useReactToolScheduler(
        onComplete,
        { getToolRegistry: () => ({}) } as unknown as Config,
        () => undefined,
        vi.fn(),
      ),
    );

    act(() => {
      result.current[1](
        {
          callId: 'queued-call',
          name: 'read_file',
          args: {},
          isClientInitiated: false,
          prompt_id: 'queued-prompt',
        },
        abortController.signal,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(scheduleSpy).toHaveBeenCalledOnce();
    expect(onComplete).toHaveBeenCalledOnce();
    expect(onComplete).toHaveBeenCalledWith([
      expect.objectContaining({
        status: 'cancelled',
        request: expect.objectContaining({ callId: 'queued-call' }),
        response: expect.objectContaining({
          error: undefined,
          errorType: undefined,
          executionStatus: 'not_started',
        }),
      }),
    ]);
    scheduleSpy.mockRestore();
  });

  it.each([
    { abandon: false, outcome: 'settles' },
    { abandon: true, outcome: 'is abandoned' },
  ])('drains queued tools when a batch $outcome', async ({ abandon }) => {
    let resolveFirst: ((result: ToolResult) => void) | undefined;
    const execute = vi.fn(
      (params: { [key: string]: unknown }): Promise<ToolResult> => {
        if (params['which'] === 'first') {
          return new Promise<ToolResult>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve({
          llmContent: 'second',
          returnDisplay: 'second',
        });
      },
    );
    const mockTool = new MockTool({
      name: 'mockTool',
      displayName: 'Mock Tool',
      execute,
    });
    const mockToolRegistry = {
      getTool: vi.fn(() => mockTool),
      ensureTool: vi.fn(async () => mockTool),
      getAllToolNames: vi.fn(() => ['mockTool']),
    };
    const mockConfig = {
      getToolRegistry: () => mockToolRegistry,
      getApprovalMode: () => ApprovalMode.YOLO,
      getSessionId: () => 'test-session-id',
      getUsageStatisticsEnabled: () => true,
      getDebugMode: () => false,
      storage: { getProjectTempDir: () => '/tmp' },
      getTruncateToolOutputThreshold: () => 4_000_000,
      getTruncateToolOutputLines: () => 1000,
      getPermissionsAllow: () => [],
      getContentGeneratorConfig: () => ({
        model: 'test-model',
        authType: 'gemini',
      }),
      getBaseLlmClient: vi.fn(),
      getUseModelRouter: () => false,
      getLlmClient: () => null,
      getShellExecutionConfig: () => ({
        terminalWidth: 80,
        terminalHeight: 24,
      }),
      getChatRecordingService: () => undefined,
      getMessageBus: () => undefined,
      getDisableAllHooks: () => true,
      getHookSystem: () => undefined,
      getDebugLogger: () => ({
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      }),
    } as unknown as Config;

    type SchedulerProps = {
      onComplete: (tools: InteractiveToolCall[]) => Promise<void>;
      onEditorClose: () => void;
      onToolResultFullTurnModel?: (model: string) => boolean;
    };

    const firstOnComplete = vi.fn(async (_tools: InteractiveToolCall[]) => {});
    const { result, rerender } = renderHook<
      ReturnType<typeof useReactToolScheduler>,
      SchedulerProps
    >(
      ({ onComplete, onEditorClose, onToolResultFullTurnModel }) =>
        useReactToolScheduler(
          onComplete,
          mockConfig,
          () => undefined,
          onEditorClose,
          onToolResultFullTurnModel,
        ),
      {
        initialProps: {
          onComplete: firstOnComplete,
          onEditorClose: vi.fn(),
        },
      },
    );

    const firstBatch = new AbortController();
    const abandonment = new AbortController();
    const onAbandoned = vi.fn(async (_tools: InteractiveToolCall[]) => {});
    act(() => {
      result.current[1](
        {
          callId: 'call-1',
          name: 'mockTool',
          args: { which: 'first' },
          isClientInitiated: false,
          prompt_id: 'prompt-1',
        },
        firstBatch.signal,
        undefined,
        abandon ? onAbandoned : undefined,
        abandon ? abandonment.signal : undefined,
      );
    });

    await waitFor(() => {
      expect(execute).toHaveBeenCalledTimes(1);
    });
    expect(resolveFirst).toBeDefined();

    const latestOnComplete = vi.fn(async (_tools: InteractiveToolCall[]) => {});
    rerender({
      onComplete: latestOnComplete,
      onEditorClose: vi.fn(),
      onToolResultFullTurnModel: vi.fn(() => false),
    });

    act(() => {
      result.current[1](
        {
          callId: 'call-2',
          name: 'mockTool',
          args: { which: 'second' },
          isClientInitiated: false,
          prompt_id: 'prompt-2',
        },
        new AbortController().signal,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(execute).toHaveBeenCalledTimes(1);

    const releaseFirst = () =>
      act(async () => {
        resolveFirst!({ llmContent: 'first', returnDisplay: 'first' });
      });
    if (abandon) {
      await act(async () => {
        firstBatch.abort();
        abandonment.abort();
      });
      expect(onAbandoned).toHaveBeenCalledExactlyOnceWith([]);
    } else {
      await releaseFirst();
    }

    await waitFor(() => {
      expect(execute).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(latestOnComplete).toHaveBeenCalledTimes(abandon ? 1 : 2);
    });
    if (abandon) await releaseFirst();
    const reportedCallIds = latestOnComplete.mock.calls
      .flat(2)
      .map((call) => call.request.callId);
    expect(reportedCallIds).toEqual(
      abandon ? ['call-2'] : ['call-1', 'call-2'],
    );
    expect(result.current[0]).toEqual([]);
    expect(firstOnComplete).not.toHaveBeenCalled();
  });

  it('clears abandoned nested tools and excludes their late telemetry after a session switch', async () => {
    const config = makeFakeConfig({
      approvalMode: ApprovalMode.YOLO,
      interactive: true,
      targetDir: '/tmp',
      cwd: '/tmp',
    });
    const registry = new ToolRegistry(config);
    const sessionId = vi.spyOn(config, 'getSessionId').mockReturnValue('old');
    vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
    const turn = new AbortController();
    const abandonment = new AbortController();
    let releaseNested!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseNested = resolve;
    });
    registry.registerTool(
      new MockTool({
        name: 'exec',
        execute: async () => {
          await getToolCallRuntime()!.dispatch('read_file', {}, turn.signal);
          return { llmContent: 'old', returnDisplay: 'old' };
        },
      }),
    );
    registry.registerTool(
      new MockTool({
        name: 'read_file',
        execute: async (args) => {
          if (!args['fresh']) await held;
          return { llmContent: 'read', returnDisplay: 'read' };
        },
      }),
    );
    const completed = vi.fn(async (_calls: InteractiveToolCall[]) => {});
    const onAbandoned = vi.fn(async (_calls: InteractiveToolCall[]) => {});
    const schedule = vi.spyOn(CoreToolScheduler.prototype, 'schedule');
    const logToolCall = vi.spyOn(loggers, 'logToolCall');
    const { result } = renderHook(() =>
      useReactToolScheduler(completed, config, () => undefined, vi.fn()),
    );

    try {
      act(() => {
        result.current[1](
          {
            callId: 'outer',
            name: 'exec',
            args: {},
            prompt_id: 'old-prompt',
            isClientInitiated: false,
          },
          turn.signal,
          undefined,
          onAbandoned,
          abandonment.signal,
        );
      });
      await waitFor(() => {
        expect(result.current[0]).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              status: 'executing',
              request: expect.objectContaining({ parentCallId: 'outer' }),
            }),
          ]),
        );
      });
      await act(async () => {
        turn.abort();
        abandonment.abort();
      });
      expect(result.current[0]).toEqual([]);
      expect(onAbandoned).toHaveBeenCalledExactlyOnceWith([]);

      sessionId.mockReturnValue('new');
      act(() => {
        result.current[1](
          {
            callId: 'fresh',
            name: 'read_file',
            args: { fresh: true },
            prompt_id: 'new-prompt',
            isClientInitiated: false,
          },
          new AbortController().signal,
        );
      });
      await waitFor(() => expect(completed).toHaveBeenCalledOnce());
      await act(async () => {
        releaseNested();
        await Promise.all(schedule.mock.results.map(({ value }) => value));
      });
      expect(logToolCall.mock.calls.map(([, event]) => event.call_id)).toEqual([
        'fresh',
      ]);
    } finally {
      releaseNested();
      logToolCall.mockRestore();
      schedule.mockRestore();
    }
  });

  it('captures session and hook owner before asynchronous full-turn model resolution', async () => {
    let sessionId = 'old';
    const generation = new AbortController();
    let resolveModel!: (value: unknown) => void;
    const resolution = new Promise((resolve) => {
      resolveModel = resolve;
    });
    const config = {
      getSessionId: () => sessionId,
      getHookSystem: () => ({ runtimeId: 'runtime' }),
      getBaseLlmClient: () => ({ resolveForModel: () => resolution }),
    } as unknown as Config;
    const session = vi
      .spyOn(interactiveMods, 'getInteractiveModSession')
      .mockReturnValue({
        captureToolSignal: () => generation.signal,
      } as unknown as interactiveMods.InteractiveModSession);
    const schedule = vi
      .spyOn(InteractiveModToolScheduler.prototype, 'schedule')
      .mockImplementation(async (_request, active) => {
        expect(active.aborted).toBe(true);
        expect(getHookExecutionOwner()?.sessionId).toBe('old');
      });
    try {
      const { result } = renderHook(() =>
        useReactToolScheduler(
          async () => {},
          config,
          () => undefined,
          () => {},
        ),
      );
      act(() => {
        result.current[1](
          {
            callId: 'call',
            name: 'read_file',
            args: {},
            isClientInitiated: false,
            prompt_id: 'turn',
          },
          new AbortController().signal,
          'vision\0',
        );
      });
      expect(schedule).not.toHaveBeenCalled();
      generation.abort();
      sessionId = 'new';
      resolveModel({});
      await waitFor(() => expect(schedule).toHaveBeenCalledOnce());
    } finally {
      session.mockRestore();
      schedule.mockRestore();
    }
  });

  it('resolves the tool registry lazily so a scheduler created before initialize still runs tools', async () => {
    const execute = vi.fn(
      (): Promise<ToolResult> =>
        Promise.resolve({
          llmContent: 'ok',
          returnDisplay: 'ok',
        }),
    );
    const mockTool = new MockTool({
      name: 'mockTool',
      displayName: 'Mock Tool',
      execute,
    });
    const mockToolRegistry = {
      getTool: vi.fn(() => mockTool),
      ensureTool: vi.fn(async () => mockTool),
      getAllToolNames: vi.fn(() => ['mockTool']),
    };
    const getToolRegistry = vi.fn(
      (): typeof mockToolRegistry | undefined => undefined,
    );
    const mockConfig = {
      getToolRegistry,
      getApprovalMode: () => ApprovalMode.YOLO,
      getSessionId: () => 'test-session-id',
      getUsageStatisticsEnabled: () => true,
      getDebugMode: () => false,
      storage: { getProjectTempDir: () => '/tmp' },
      getTruncateToolOutputThreshold: () => 4_000_000,
      getTruncateToolOutputLines: () => 1000,
      getPermissionsAllow: () => [],
      getContentGeneratorConfig: () => ({
        model: 'test-model',
        authType: 'gemini',
      }),
      getBaseLlmClient: vi.fn(),
      getUseModelRouter: () => false,
      getLlmClient: () => null,
      getShellExecutionConfig: () => ({
        terminalWidth: 80,
        terminalHeight: 24,
      }),
      getChatRecordingService: () => undefined,
      getMessageBus: () => undefined,
      getDisableAllHooks: () => true,
      getHookSystem: () => undefined,
      getDebugLogger: () => ({
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      }),
    } as unknown as Config;

    const onComplete = vi.fn(async (_tools: InteractiveToolCall[]) => {});
    const { result, rerender } = renderHook(() =>
      useReactToolScheduler(onComplete, mockConfig, () => undefined, vi.fn()),
    );

    getToolRegistry.mockReturnValue(mockToolRegistry);
    rerender();

    act(() => {
      result.current[1](
        {
          callId: 'call-late-registry',
          name: 'mockTool',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-late-registry',
        },
        new AbortController().signal,
      );
    });

    await waitFor(() => {
      expect(execute).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(onComplete).toHaveBeenCalled();
    });
    const completedCalls = onComplete.mock.calls[0]?.[0];
    expect(completedCalls?.[0]?.status).toBe('success');
  });
});
