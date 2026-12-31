/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '../config/approval-mode.js';
import type { Config } from '../config/config.js';
import type { AutoModeDecision } from '../permissions/autoMode.js';
import { isAutoDeniedCall } from '../permissions/classifier-transcript.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { MockTool } from '../test-utils/mock-tool.js';
import { ToolCallTool } from '../tools/tool-call.js';
import { ToolNames } from '../tools/tool-names.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import { Kind, ToolConfirmationOutcome } from '../tools/tools.js';
import { CoreToolScheduler } from './coreToolScheduler.js';

const { evaluateAutoMode, requireReview } = vi.hoisted(() => ({
  evaluateAutoMode: vi.fn(),
  requireReview: vi.fn(),
}));
vi.mock('../permissions/autoMode.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../permissions/autoMode.js')>()),
  evaluateAutoMode,
  shouldRequireAutoModeReviewForAllow: requireReview,
}));

const BLOCKED: AutoModeDecision = {
  via: 'classifier',
  reason: 'test block',
  stage: 'fast',
  durationMs: 1,
  shouldBlock: true,
  unavailable: false,
};

/** A write waiting for approval, after which the session turns to AUTO. */
async function waitingWrite() {
  const call = { id: 'call-1', name: 'write_file', args: { path: '/tmp/a' } };
  let permission: 'ask' | 'allow' = 'ask';
  const execute = vi
    .fn()
    .mockResolvedValue({ llmContent: 'ok', returnDisplay: 'ok' });
  const tool = new MockTool({
    name: call.name,
    kind: Kind.Edit,
    getDefaultPermission: async () => permission,
    getConfirmationDetails: async () => ({
      type: 'info',
      title: 'Write',
      prompt: 'write',
      onConfirm: vi.fn(),
    }),
    execute,
  });
  const config = makeFakeConfig({
    cwd: '/repo',
    targetDir: '/repo',
    approvalMode: ApprovalMode.DEFAULT,
    interactive: true,
    disableAllHooks: false,
    chatRecording: false,
    usageStatisticsEnabled: false,
  });
  config.getMessageBus = () =>
    undefined as unknown as ReturnType<Config['getMessageBus']>;
  config.getLlmClient = () =>
    ({
      getHistoryTail: () => [],
      getChat: () => ({
        getHistoryTailShallow: () => [
          { role: 'model', parts: [{ functionCall: call }] },
        ],
      }),
    }) as unknown as ReturnType<Config['getLlmClient']>;
  const firePermissionDeniedEvent = vi.fn();
  config.getHookSystem = () =>
    ({ firePermissionDeniedEvent }) as unknown as ReturnType<
      Config['getHookSystem']
    >;
  config.getToolRegistry = () =>
    ({
      getTool: () => tool,
      ensureTool: async () => tool,
      getAllTools: () => [tool],
    }) as unknown as ToolRegistry;
  const signal = new AbortController().signal;
  const onAllToolCallsComplete = vi.fn();
  const onToolCallsUpdate = vi.fn();
  const scheduler = new CoreToolScheduler({
    config,
    onAllToolCallsComplete,
    onToolCallsUpdate,
    getPreferredEditor: () => 'vscode',
    onEditorClose: vi.fn(),
  });
  void scheduler.schedule(
    [
      {
        callId: call.id,
        name: call.name,
        args: call.args,
        isClientInitiated: false,
        prompt_id: 'prompt-1',
      },
    ],
    signal,
  );
  await vi.waitFor(() =>
    expect(onToolCallsUpdate.mock.lastCall?.[0][0]?.status).toBe(
      'awaiting_approval',
    ),
  );
  config.getApprovalMode = () => ApprovalMode.AUTO;
  return {
    execute,
    firePermissionDeniedEvent,
    onAllToolCallsComplete,
    allowByRule: () => (permission = 'allow'),
    confirm: (updatedInput?: Record<string, unknown>) =>
      scheduler.handleConfirmationResponse(
        call.id,
        vi.fn(),
        ToolConfirmationOutcome.ProceedOnce,
        signal,
        updatedInput && { updatedInput },
      ),
    /** The pass that follows an "always allow" answer to a sibling call. */
    approveSiblings: async () => {
      const internals = scheduler as unknown as {
        autoApproveCompatiblePendingTools: (
          signal: AbortSignal,
          triggeringCallId: string,
          isActive: () => boolean,
        ) => Promise<void>;
        attemptExecutionOfScheduledCalls: (
          signal: AbortSignal,
        ) => Promise<void>;
      };
      await internals.autoApproveCompatiblePendingTools(
        signal,
        'sibling',
        () => true,
      );
      await internals.attemptExecutionOfScheduledCalls(signal);
    },
    marked: () => isAutoDeniedCall(config, call),
  };
}

describe('CoreToolScheduler AUTO denial of a call that runs after all', () => {
  afterEach(() => {
    evaluateAutoMode.mockReset();
    requireReview.mockReset();
  });

  it('drops the denial when the user approves while the PermissionDenied hook runs', async () => {
    const write = await waitingWrite();
    write.allowByRule();
    requireReview.mockResolvedValue(true);
    evaluateAutoMode.mockResolvedValue(BLOCKED);
    let markedInHook = false;
    write.firePermissionDeniedEvent.mockImplementation(async () => {
      markedInHook = write.marked();
      await write.confirm();
    });

    await write.approveSiblings();

    expect(markedInHook).toBe(true);
    expect(write.execute).toHaveBeenCalledOnce();
    expect(write.marked()).toBe(false);
  });

  it('records no denial from a review that ends after the call ran', async () => {
    const write = await waitingWrite();
    requireReview.mockResolvedValue(false);
    evaluateAutoMode.mockImplementation(async () => {
      write.allowByRule();
      await write.approveSiblings();
      return BLOCKED;
    });

    await write.confirm({ path: '/tmp/a' });

    expect(evaluateAutoMode).toHaveBeenCalledOnce();
    expect(write.execute).toHaveBeenCalledOnce();
    expect(write.marked()).toBe(false);
  });

  it.each([
    ['another input', '/tmp/b', false],
    ['the same input', '/tmp/a', true],
  ])(
    'judges the mark by the input when the host supplies %s and it is denied',
    async (_label, path, marked) => {
      const write = await waitingWrite();
      evaluateAutoMode.mockResolvedValue(BLOCKED);

      await write.confirm({ path });

      expect(evaluateAutoMode).toHaveBeenCalledOnce();
      expect(write.execute).not.toHaveBeenCalled();
      expect(write.marked()).toBe(marked);
    },
  );
});

describe('CoreToolScheduler AUTO denial of an input it normalized', () => {
  afterEach(() => evaluateAutoMode.mockReset());

  const rawArgs = { count: '3', note: ' x ' };

  it.each([
    ['a direct call', { name: 'mock_tool', args: rawArgs }],
    [
      'a call made through tool_call',
      {
        name: ToolNames.TOOL_CALL,
        args: { name: 'mock_tool', arguments: rawArgs },
      },
    ],
  ])('marks %s', async (_label, sent) => {
    const call = { id: 'call-1', ...sent };
    const history = [{ role: 'model', parts: [{ functionCall: call }] }];
    const config = makeFakeConfig({
      cwd: '/repo',
      targetDir: '/repo',
      approvalMode: ApprovalMode.AUTO,
      interactive: true,
      disableAllHooks: true,
      chatRecording: false,
      usageStatisticsEnabled: false,
    });
    config.getLlmClient = () =>
      ({
        getHistoryTail: () => history,
        getChat: () => ({ getHistoryTailShallow: () => history }),
      }) as unknown as ReturnType<Config['getLlmClient']>;
    const registry = new ToolRegistry(config);
    registry.registerTool(new ToolCallTool(registry));
    registry.registerTool(new MockTool({ name: ToolNames.TOOL_SEARCH }));
    const tool = new MockTool({
      name: 'mock_tool',
      shouldDefer: true,
      params: {
        type: 'object',
        properties: { count: { type: 'number' }, note: { type: 'string' } },
      },
      getDefaultPermission: async () => 'ask',
    });
    registry.registerTool(tool);
    registry.recordReviewedDeclaration(tool);
    config.getToolRegistry = () => registry;
    evaluateAutoMode.mockResolvedValue(BLOCKED);
    const onAllToolCallsComplete = vi.fn();
    const scheduler = new CoreToolScheduler({
      config,
      onAllToolCallsComplete,
      getPreferredEditor: () => undefined,
      onEditorClose: vi.fn(),
    });

    await scheduler.schedule(
      {
        callId: call.id,
        name: call.name,
        args: call.args,
        isClientInitiated: false,
        prompt_id: 'prompt-1',
      },
      new AbortController().signal,
    );
    await vi.waitFor(() => expect(onAllToolCallsComplete).toHaveBeenCalled());

    // The reviewed input was coerced, so it is not the one in the history.
    expect(evaluateAutoMode.mock.lastCall?.[0].toolParams).toMatchObject({
      count: 3,
    });
    expect(isAutoDeniedCall(config, call)).toBe(true);
  });
});
