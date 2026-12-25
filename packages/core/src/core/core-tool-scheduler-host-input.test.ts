/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '../config/approval-mode.js';
import type { ModToolCheck } from '../mods/tool-events.js';
import { InputFormat } from '../output/types.js';
import { PermissionManager } from '../permissions/permission-manager.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { MockTool } from '../test-utils/mock-tool.js';
import { ToolErrorType } from '../tools/tool-error.js';
import { ToolNames } from '../tools/tool-names.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import { Kind, ToolConfirmationOutcome } from '../tools/tools.js';
import {
  CoreToolScheduler,
  type CompletedToolCall,
  type ToolCall,
  type WaitingToolCall,
} from './coreToolScheduler.js';

/** Asks about `touch a` and answers with the input that the host changed. */
async function runWithHostInput(
  updatedInput: Record<string, unknown>,
  options: {
    modToolCheck?: ModToolCheck;
    /** Runs while the tool prepares the confirmation of the new input. */
    onRecheck?: (abort: AbortController) => void;
  } = {},
) {
  const config = makeFakeConfig({
    approvalMode: ApprovalMode.DEFAULT,
    chatRecording: false,
    disableAllHooks: true,
    inputFormat: InputFormat.STREAM_JSON,
    sdkMode: true,
    targetDir: '/tmp',
    cwd: '/tmp',
  });
  const abort = new AbortController();
  const executed: unknown[] = [];
  const confirmed: unknown[] = [];
  const tool = new MockTool({
    name: ToolNames.SHELL,
    kind: Kind.Execute,
    params: {
      type: 'object',
      properties: { command: { type: 'string' } },
      required: ['command'],
      additionalProperties: false,
    },
    execute: async (params) => {
      executed.push(params);
      return { llmContent: 'ok', returnDisplay: 'ok' };
    },
  });
  const build = tool.build.bind(tool);
  vi.spyOn(tool, 'build').mockImplementation((params) =>
    Object.assign(build(params), {
      getDefaultPermission: async () => 'ask',
      getConfirmationDetails: async () => {
        const { command } = params as { command: string };
        if (command !== 'touch a') options.onRecheck?.(abort);
        return {
          type: 'exec',
          title: 'Run',
          command,
          rootCommand: 'touch',
          onConfirm: async (outcome: ToolConfirmationOutcome) =>
            void confirmed.push([command, outcome]),
        };
      },
    }),
  );
  const registry = new ToolRegistry(config);
  registry.registerTool(tool);
  vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
  const permissions = new PermissionManager(config);
  permissions.addSessionDenyRule('Bash(touch denied)');
  vi.spyOn(config, 'getPermissionManager').mockReturnValue(permissions);

  let calls: ToolCall[] = [];
  const completed = vi.fn<(done: CompletedToolCall[]) => void>();
  const scheduler = new CoreToolScheduler({
    config,
    modToolCheck: options.modToolCheck,
    onAllToolCallsComplete: async (done) => completed(done),
    onToolCallsUpdate: (update) => (calls = update),
    getPreferredEditor: () => undefined,
    onEditorClose: () => {},
  });
  await scheduler.schedule(
    {
      callId: 'host-input',
      name: ToolNames.SHELL,
      args: { command: 'touch a' },
      isClientInitiated: false,
      prompt_id: 'host-input',
    },
    abort.signal,
  );
  expect(calls[0].status).toBe('awaiting_approval');
  await (calls[0] as WaitingToolCall).confirmationDetails.onConfirm(
    ToolConfirmationOutcome.ProceedOnce,
    { updatedInput },
  );
  await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());
  return { call: completed.mock.calls[0][0][0], executed, confirmed };
}

describe('input that the host approves in place of the original', () => {
  afterEach(() => vi.restoreAllMocks());

  it('runs once, confirmed and reported as the input of the call', async () => {
    const { call, executed, confirmed } = await runWithHostInput({
      command: 'touch b',
    });

    expect(call.status).toBe('success');
    expect(executed).toEqual([{ command: 'touch b' }]);
    expect(call.request.args).toEqual({ command: 'touch b' });
    expect(confirmed).toContainEqual([
      'touch b',
      ToolConfirmationOutcome.ProceedOnce,
    ]);
  });

  it.each([
    ['has no required field', { directory: '/tmp' }],
    ['has a field of the wrong type', { command: { run: 'touch b' } }],
  ])('fails the call when it %s', async (_label, updatedInput) => {
    const { call, executed } = await runWithHostInput(updatedInput);

    expect(call).toMatchObject({
      status: 'error',
      response: { errorType: ToolErrorType.INVALID_TOOL_PARAMS },
    });
    expect(executed).toEqual([]);
  });

  it('does not run what a permission rule denies', async () => {
    const { call, executed } = await runWithHostInput({
      command: 'touch denied',
    });

    expect(call).toMatchObject({
      status: 'error',
      response: { errorType: ToolErrorType.EXECUTION_DENIED },
    });
    expect(call.response.error?.message).toContain('Bash(touch denied)');
    expect(executed).toEqual([]);
  });

  it('does not run what a Mod denies', async () => {
    const modToolCheck = vi.fn<ModToolCheck>(async ({ input }, verdict) =>
      (input as { command: string }).command === 'touch a'
        ? verdict
        : { decision: 'deny', reason: 'Only a.' },
    );
    const { call, executed } = await runWithHostInput(
      { command: 'touch b' },
      { modToolCheck },
    );

    expect(modToolCheck).toHaveBeenCalledTimes(2);
    expect(call).toMatchObject({
      status: 'error',
      response: { errorType: ToolErrorType.EXECUTION_DENIED },
    });
    expect(call.response.error?.message).toBe('Only a.');
    expect(executed).toEqual([]);
  });

  it('does not run when the turn ends during the check', async () => {
    const { call, executed } = await runWithHostInput(
      { command: 'touch b' },
      { onRecheck: (abort) => abort.abort() },
    );

    expect(call.status).toBe('cancelled');
    expect(executed).toEqual([]);
  });
});
