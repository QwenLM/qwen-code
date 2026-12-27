/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  batch,
  host,
  read,
  requestPermission,
  runOnKernel,
  recordToolResult,
} from './__tests__/acp-tool-batch.fixture.js';
import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { AgentEventType } from '@qwen-code/qwen-code-core/agents/runtime/agent-events.js';
import { makeFakeConfig } from '@qwen-code/qwen-code-core/test-utils/config.js';
import { MockTool } from '@qwen-code/qwen-code-core/test-utils/mock-tool.js';
import { ToolRegistry } from '@qwen-code/qwen-code-core/tools/tool-registry.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { ExecTool } from '@qwen-code/qwen-code-core/tools/exec.js';
import { Kind } from '@qwen-code/qwen-code-core/tools/tools.js';

function setup(codeModeOnly = false) {
  batch.useRealExecutor = true;
  const config = makeFakeConfig({
    codeModeOnly,
    approvalMode: ApprovalMode.DEFAULT,
    chatRecording: false,
    interactive: true,
    cwd: process.cwd(),
    targetDir: process.cwd(),
  });
  const registry = new ToolRegistry(config);
  vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
  vi.spyOn(config, 'getChatRecordingService').mockReturnValue(
    host.ctx.config.getChatRecordingService(),
  );
  Object.assign(host.ctx, { config });
  return { config, registry };
}

it.each([
  [
    'timeout',
    'Permission request timed out. Stop and await further instructions; do not retry.',
  ],
  [
    'session_closed',
    'The session closed during permission approval. Stop and do not retry.',
  ],
  [
    undefined,
    'User intentionally cancelled. Stop and await further instructions; do not retry.',
  ],
] as const)(
  'preserves the completed sibling and cancellation cause (%s)',
  checkCompletedSibling,
);

async function checkCompletedSibling(
  cause: string | undefined,
  expected: string,
) {
  const { registry } = setup();
  const tool = new MockTool({ name: ToolNames.AGENT });
  const build = tool.build.bind(tool);
  let finishWork!: () => void;
  const done = new Promise<void>((resolve) => {
    finishWork = resolve;
  });
  vi.spyOn(tool, 'build').mockImplementation((args) => {
    const eventEmitter = new EventEmitter();
    return Object.assign(build(args), {
      eventEmitter,
      execute: async (signal: AbortSignal) => {
        if (args['description'] === 'owner') {
          await done;
          eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, {
            subagentId: 'child',
            round: 1,
            callId: 'nested_call',
            name: ToolNames.SHELL,
            description: 'Shell permission',
            args: {},
            confirmationDetails: {
              type: 'info',
              title: 'Shell',
              prompt: 'Allow?',
            },
            respond: async () => {},
            timestamp: Date.now(),
          });
        } else {
          // The work is done. Hold the return until the cancellation arrives.
          finishWork();
        }
        if (!signal.aborted) {
          await new Promise<void>((resolve) =>
            signal.addEventListener('abort', () => resolve(), { once: true }),
          );
        }
        return { llmContent: 'work finished', returnDisplay: 'work finished' };
      },
    });
  });
  registry.registerTool(tool);
  requestPermission.mockResolvedValue({
    outcome: { outcome: 'cancelled' },
    _meta: cause ? { 'qwen.daemon.permissionCancelReason': cause } : {},
  });
  const calls = ['owner', 'sibling'].map((description) => ({
    ...read,
    callId: description,
    name: ToolNames.AGENT,
    args: { description, subagent_type: 'explore' },
  }));
  const result = await runOnKernel(calls, new AbortController().signal);
  expect(requestPermission).toHaveBeenCalledOnce();
  expect(result.stopAfterPermissionCancel).toBe(true);
  const sibling = result.parts.find(
    (p) => p.functionResponse?.id === 'sibling',
  );
  expect(sibling?.functionResponse?.response?.['error']).toBe(
    '[Operation Cancelled] Reason: The tool had already completed; its output was discarded. ' +
      expected,
  );
}

it('keeps the nested refusal on the model-facing exec result', async () => {
  const { config, registry } = setup(true);
  registry.registerTool(new ExecTool(config));
  const execute = vi
    .fn()
    .mockResolvedValue({ llmContent: 'done', returnDisplay: 'done' });
  registry.registerTool(
    new MockTool({
      name: 'approval_probe',
      kind: Kind.Other,
      params: { type: 'object' },
      getDefaultPermission: async () => 'ask',
      getConfirmationDetails: async () => ({
        type: 'info',
        title: 'Approve nested tool',
        prompt: 'Continue?',
        onConfirm: async () => {},
      }),
      execute,
    }),
  );
  const reason = 'Use read-only operations. probe-19816';
  requestPermission.mockResolvedValue({
    outcome: { outcome: 'cancelled' },
    _meta: { 'qwen-code/rejectionReason': reason },
  });
  const result = await runOnKernel(
    [
      {
        ...read,
        callId: 'outer',
        name: 'exec',
        args: { source: 'await tools.approval_probe({})' },
      },
    ],
    new AbortController().signal,
  );
  expect(requestPermission).toHaveBeenCalledOnce();
  expect(execute).not.toHaveBeenCalled();
  expect(result.stopAfterPermissionCancel).toBe(true);
  const outer = result.parts.find((p) => p.functionResponse?.id === 'outer');
  expect.soft(JSON.stringify(outer)).toContain(reason);
  const recorded = recordToolResult.mock.calls.flatMap(([parts]) => parts);
  expect(
    JSON.stringify(recorded.find((p) => p.functionResponse?.id === 'outer')),
  ).toContain(reason);
});
