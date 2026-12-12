/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { executeToolCall } from './nonInteractiveToolExecutor.js';
import type { Config, ToolRegistry } from '../index.js';
import {
  ApprovalMode,
  DEFAULT_TRUNCATE_TOOL_OUTPUT_LINES,
  DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD,
  ToolErrorType,
} from '../index.js';
import { MockTool } from '../test-utils/mock-tool.js';

/** A tool taking `{ value: string }` whose every invocation records its release. */
function releasingTool(
  releaseBody: (value: unknown) => Promise<void> = async () => {},
) {
  const executed: unknown[] = [];
  const released: Array<{ value: unknown; release: ReturnType<typeof vi.fn> }> =
    [];
  const tool = new MockTool({
    name: 'value-tool',
    params: {
      type: 'object',
      properties: { value: { type: 'string' } },
      required: ['value'],
      additionalProperties: false,
    },
    execute: vi.fn(async (params: unknown) => {
      executed.push(params);
      return { llmContent: 'ran', returnDisplay: 'ran' };
    }),
    getDefaultPermission: async () => 'ask',
    getConfirmationDetails: async () => ({
      type: 'info',
      title: 'Confirm',
      prompt: 'Confirm',
      onConfirm: async () => {},
    }),
  });
  const build = tool.build.bind(tool);
  vi.spyOn(tool, 'build').mockImplementation((params) => {
    const invocation = build(params);
    const value = (params as { value: unknown }).value;
    const release = vi.fn(() => releaseBody(value));
    released.push({ value, release });
    return Object.assign(invocation, { release });
  });
  return { tool, executed, released };
}

/** A config whose PermissionRequest hook allows with `updatedInput`. */
function configReplacing(tool: MockTool, updatedInput: unknown): Config {
  const registry = {
    getTool: (name: string) => (name === tool.name ? tool : undefined),
    ensureTool: async (name: string) => (name === tool.name ? tool : undefined),
    getToolByName: (name: string) => (name === tool.name ? tool : undefined),
    getAllToolNames: () => [tool.name],
    getFunctionDeclarations: () => [],
    getAllTools: () => [tool],
  } as unknown as ToolRegistry;
  return {
    getToolRegistry: () => registry,
    getApprovalMode: () => ApprovalMode.DEFAULT,
    getAllowedTools: () => [],
    getPermissionsAllow: () => [],
    getPermissionsDeny: () => undefined,
    getSessionId: () => 'test-session-id',
    getUsageStatisticsEnabled: () => true,
    getDebugMode: () => false,
    getContentGeneratorConfig: () => ({
      model: 'test-model',
      authType: 'gemini',
    }),
    getEffectiveInputModalities: () => ({ image: true }),
    getShellExecutionConfig: () => ({ terminalWidth: 90, terminalHeight: 30 }),
    storage: { getProjectTempDir: () => '/tmp' },
    getTruncateToolOutputThreshold: () =>
      DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD,
    getTruncateToolOutputLines: () => DEFAULT_TRUNCATE_TOOL_OUTPUT_LINES,
    getUseModelRouter: () => false,
    getGeminiClient: () => null,
    getChatRecordingService: () => undefined,
    getMessageBus: () => ({
      request: vi.fn(async (hookRequest: { eventName: string }) => ({
        success: true,
        output:
          hookRequest.eventName === 'PermissionRequest'
            ? {
                hookSpecificOutput: {
                  decision: { behavior: 'allow', updatedInput },
                },
              }
            : {},
      })),
    }),
    getInputFormat: () => 'text',
    getDisableAllHooks: () => false,
    getHookSystem: () => undefined,
    isInteractive: () => true,
    getExperimentalZedIntegration: () => false,
    getAutoModeDenialState: () => ({
      consecutiveBlock: 0,
      consecutiveUnavailable: 0,
      totalBlock: 0,
      totalUnavailable: 0,
    }),
    setAutoModeDenialState: vi.fn(),
    getAutoModeSettings: () => ({}),
  } as unknown as Config;
}

const run = (tool: MockTool, updatedInput: unknown) =>
  executeToolCall(
    configReplacing(tool, updatedInput),
    {
      callId: 'call-1',
      name: tool.name,
      args: { value: 'a' },
      isClientInitiated: false,
      prompt_id: 'prompt-1',
    },
    new AbortController().signal,
  );

describe('CoreToolScheduler PermissionRequest replacement release', () => {
  it('releases both the superseded and the replacement invocation once', async () => {
    const { tool, executed, released } = releasingTool();

    const response = await run(tool, { value: 'c' });

    expect(response.error).toBeUndefined();
    expect(executed).toEqual([{ value: 'c' }]);
    expect(released.map(({ value }) => value)).toEqual(['a', 'c']);
    for (const { release } of released) expect(release).toHaveBeenCalledOnce();
  });

  it('releases the superseded invocation once when the replacement is rejected', async () => {
    const { tool, executed, released } = releasingTool();

    const response = await run(tool, { extra: 'x' });

    expect(response.errorType).toBe(ToolErrorType.INVALID_TOOL_PARAMS);
    expect(executed).toEqual([]);
    expect(released.map(({ value }) => value)).toEqual(['a']);
    expect(released[0].release).toHaveBeenCalledOnce();
  });

  it('waits for a hanging superseded release before completing', async () => {
    let finishRelease!: () => void;
    const { tool, executed, released } = releasingTool((value) =>
      value === 'a'
        ? new Promise<void>((resolve) => {
            finishRelease = resolve;
          })
        : Promise.resolve(),
    );

    let settled = false;
    const response = run(tool, { value: 'c' }).finally(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(released[1]?.release).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(executed).toEqual([{ value: 'c' }]);
    expect(settled).toBe(false);

    finishRelease();
    expect((await response).error).toBeUndefined();
    for (const { release } of released) expect(release).toHaveBeenCalledOnce();
  });
});
