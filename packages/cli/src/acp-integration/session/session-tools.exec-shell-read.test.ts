/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { ToolMode } from '@qwen-code/qwen-code-core/tools/code-mode.js';
import { getToolCallRuntime } from '@qwen-code/qwen-code-core/code-mode/tool-call-runtime.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import {
  getExecShellReadKey,
  getToolOutputProvenance,
} from '@qwen-code/qwen-code-core/tools/tool-output-size.js';
import { Kind } from '@qwen-code/qwen-code-core/tools/tools.js';
import type { ShellResultDisplay } from '@qwen-code/qwen-code-core/utils/shell-result.js';
import {
  mockConfig,
  mockToolRegistry,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';

describe('ACP Session exec shellReadKey provenance', () => {
  setupSessionTests();

  const completedRead = (output: string): ShellResultDisplay => ({
    type: 'shell_result',
    version: 1,
    text: output,
    output,
    directory: '/tmp',
    exitCode: 0,
    signal: null,
    pid: 42,
    error: null,
    outcome: 'completed',
    notices: [],
    truncated: false,
    outputFiles: [],
  });

  function setupExecAndShell(command: string) {
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
    mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
    mockConfig.getToolMode = vi.fn().mockReturnValue(ToolMode.CodeModeOnly);

    const shellTool = {
      name: ToolNames.SHELL,
      kind: Kind.Execute,
      displayName: 'Shell',
      description: 'Shell',
      build: vi.fn().mockImplementation((params: { command: string }) => ({
        params,
        getDefaultPermission: vi.fn().mockResolvedValue('allow'),
        getDescription: vi.fn().mockReturnValue('Shell'),
        toolLocations: vi.fn().mockReturnValue([]),
        execute: vi.fn().mockResolvedValue({
          llmContent: 'ready',
          returnDisplay: completedRead('ready'),
        }),
      })),
      canUpdateOutput: false,
      isOutputMarkdown: false,
    };

    const execTool = {
      name: ToolNames.EXEC,
      kind: Kind.Other,
      displayName: 'Exec',
      description: 'Exec',
      build: vi.fn().mockReturnValue({
        params: { source: command },
        getDefaultPermission: vi.fn().mockResolvedValue('allow'),
        getDescription: vi.fn().mockReturnValue('Exec'),
        toolLocations: vi.fn().mockReturnValue([]),
        execute: vi.fn().mockImplementation(async (signal: AbortSignal) => {
          let nestedKey: string | undefined;
          let nestedDurationMs: number | undefined;
          let nestedCallId = '';
          await getToolCallRuntime()!.dispatch(
            ToolNames.SHELL,
            { command },
            signal,
            (response) => {
              const part = response.responseParts.find(
                (item) => item.functionResponse,
              );
              nestedCallId = response.callId;
              nestedKey = part && getToolOutputProvenance(part)?.shellReadKey;
              nestedDurationMs =
                part && getToolOutputProvenance(part)?.shellReadDurationMs;
            },
          );
          return {
            llmContent: [{ text: 'ready' }],
            returnDisplay: 'ready',
            ...(nestedKey
              ? {
                  shellReadKey: getExecShellReadKey(
                    [{ callId: nestedCallId, key: nestedKey }],
                    'ready',
                  ),
                  ...(nestedDurationMs !== undefined
                    ? { shellReadDurationMs: nestedDurationMs }
                    : {}),
                }
              : {}),
          };
        }),
      }),
      canUpdateOutput: false,
      isOutputMarkdown: false,
    };

    mockToolRegistry.getTool.mockImplementation((name: string) =>
      name === ToolNames.EXEC ? execTool : shellTool,
    );
  }

  it('propagates shellReadKey for verified nested read-only shell reads and omits it for writes', async () => {
    setupExecAndShell('cat fixture.txt');
    const readResult = await session['runToolCalls'](
      new AbortController().signal,
      'prompt-exec-read',
      [{ id: 'exec-read-1', name: ToolNames.EXEC, args: { source: 'read' } }],
    );
    expect(getToolOutputProvenance(readResult.parts[0]!)).toMatchObject({
      toolName: ToolNames.EXEC,
      truncated: false,
      shellReadKey: expect.any(String),
      shellReadDurationMs: expect.any(Number),
    });

    setupExecAndShell('cat fixture.txt >> log');
    const writeResult = await session['runToolCalls'](
      new AbortController().signal,
      'prompt-exec-write',
      [{ id: 'exec-write-1', name: ToolNames.EXEC, args: { source: 'write' } }],
    );
    expect(
      getToolOutputProvenance(writeResult.parts[0]!)?.shellReadKey,
    ).toBeUndefined();
    expect(
      getToolOutputProvenance(writeResult.parts[0]!)?.shellReadDurationMs,
    ).toBeUndefined();

    setupExecAndShell('cat fixture.txt');
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
    mockConfig.getMessageBus = vi.fn().mockReturnValue({
      request: vi
        .fn()
        .mockImplementation(
          async (request: {
            eventName: string;
            input?: { tool_name?: string };
          }) => ({
            success: true,
            output:
              request.eventName === 'PostToolUse' &&
              request.input?.tool_name === ToolNames.EXEC
                ? {
                    hookSpecificOutput: {
                      hookEventName: 'PostToolUse',
                      updatedToolOutput: { llmContent: 'replaced' },
                    },
                  }
                : {},
          }),
        ),
    });
    const replacedResult = await session['runToolCalls'](
      new AbortController().signal,
      'prompt-exec-replaced',
      [
        {
          id: 'exec-replaced-1',
          name: ToolNames.EXEC,
          args: { source: 'replaced' },
        },
      ],
    );
    expect(
      getToolOutputProvenance(replacedResult.parts[0]!)?.shellReadKey,
    ).toBeUndefined();
    expect(
      getToolOutputProvenance(replacedResult.parts[0]!)?.shellReadDurationMs,
    ).toBeUndefined();
  });
});
