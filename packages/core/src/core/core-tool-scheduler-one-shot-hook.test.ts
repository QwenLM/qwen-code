/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '../config/approval-mode.js';
import type { Config } from '../config/config.js';
import {
  MessageBusType,
  type HookExecutionRequest,
  type HookExecutionResponse,
} from '../confirmation-bus/types.js';
import type { AutoModeDecision } from '../permissions/autoMode.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { MockTool } from '../test-utils/mock-tool.js';
import { ToolNames } from '../tools/tool-names.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import { Kind } from '../tools/tools.js';
import {
  CoreToolScheduler,
  type CompletedToolCall,
} from './coreToolScheduler.js';
import { createSessionPermissionManager } from './permissionFlow.js';

const evaluateAutoMode = vi.hoisted(() => vi.fn());
vi.mock('../permissions/autoMode.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../permissions/autoMode.js')>()),
  evaluateAutoMode,
}));

const WRITE = { name: ToolNames.WRITE_FILE, args: { file_path: '/repo/a' } };
const TOUCH = { name: ToolNames.SHELL, args: { command: 'touch x.txt' } };
const FETCH = {
  name: ToolNames.WEB_FETCH,
  args: { url: 'https://example.com/' },
};
const DETAILS = {
  [ToolNames.WRITE_FILE]: 'edit',
  [ToolNames.SHELL]: 'exec',
  [ToolNames.WEB_FETCH]: 'info',
} as const;

const ALLOW = { behavior: 'allow' };
const classifier = (unavailable: boolean): AutoModeDecision => ({
  via: 'classifier',
  shouldBlock: true,
  reason: 'blocked by test',
  unavailable,
  stage: 'fast',
  durationMs: 1,
});

/** Runs one call in a one-shot run whose hook answers with `decision`. */
async function runOnce(
  { name, args }: { name: string; args: Record<string, unknown> },
  options: {
    mode?: ApprovalMode;
    decision?: Record<string, unknown>;
    preToolUse?: 'allow' | 'ask';
    auto?: AutoModeDecision;
    disableAllHooks?: boolean;
    allow?: string[];
    deny?: string[];
  } = {},
) {
  if (options.auto) evaluateAutoMode.mockResolvedValueOnce(options.auto);
  const executed: unknown[] = [];
  const tool = new MockTool({
    name,
    kind: Kind.Other,
    getDefaultPermission: async () => 'ask',
    getConfirmationDetails: async () =>
      ({
        type: DETAILS[name as keyof typeof DETAILS],
        title: 'Confirm',
        onConfirm: vi.fn(),
      }) as never,
    execute: async (params) => {
      executed.push(params);
      return { llmContent: 'ok', returnDisplay: 'ok' };
    },
  });
  const request = vi.fn(
    async ({
      eventName,
    }: HookExecutionRequest): Promise<HookExecutionResponse> => ({
      type: MessageBusType.HOOK_EXECUTION_RESPONSE,
      correlationId: eventName,
      success: true,
      output:
        eventName === 'PermissionRequest' && options.decision
          ? { hookSpecificOutput: { decision: options.decision } }
          : eventName === 'PreToolUse' && options.preToolUse
            ? {
                hookSpecificOutput: { permissionDecision: options.preToolUse },
              }
            : {},
    }),
  );
  const config = makeFakeConfig({
    cwd: '/repo',
    targetDir: '/repo',
    approvalMode: options.mode ?? ApprovalMode.DEFAULT,
    interactive: false,
    disableAllHooks: options.disableAllHooks ?? false,
    chatRecording: false,
    usageStatisticsEnabled: false,
    permissions: {
      allow: options.allow,
      deny: options.deny,
      allowOnly: [ToolNames.EDIT, ToolNames.WRITE_FILE],
    },
  });
  const permissions = createSessionPermissionManager(config);
  permissions.initialize();
  config.getPermissionManager = () => permissions;
  config.getMessageBus = () =>
    ({ request }) as unknown as ReturnType<Config['getMessageBus']>;
  config.hasHooksForEvent = () => true;
  config.getLlmClient = () =>
    ({ getHistoryTail: () => [] }) as unknown as ReturnType<
      Config['getLlmClient']
    >;
  config.getToolRegistry = () =>
    ({
      getTool: () => tool,
      ensureTool: async () => tool,
      getToolByName: () => tool,
      getToolByDisplayName: () => tool,
      getFunctionDeclarations: () => [],
      getTools: () => [tool],
      getAllTools: () => [tool],
    }) as unknown as ToolRegistry;
  const onAllToolCallsComplete = vi.fn();
  const scheduler = new CoreToolScheduler({
    config,
    onAllToolCallsComplete,
    onToolCallsUpdate: vi.fn(),
    getPreferredEditor: () => undefined,
    onEditorClose: vi.fn(),
  });
  await scheduler.schedule(
    [
      {
        callId: 'call-1',
        name,
        args,
        isClientInitiated: false,
        prompt_id: 'prompt-1',
      },
    ],
    new AbortController().signal,
  );
  await vi.waitFor(() => expect(onAllToolCallsComplete).toHaveBeenCalled());
  const [call] = onAllToolCallsComplete.mock.calls[0][0] as CompletedToolCall[];
  return {
    executed,
    error: call.response.error?.message ?? '',
    approvalRequired: call.response.approvalRequired,
    asked: request.mock.calls.filter(
      ([{ eventName }]) => eventName === 'PermissionRequest',
    ).length,
    classified: evaluateAutoMode.mock.calls.length,
  };
}

describe('PermissionRequest hook in a one-shot run', () => {
  afterEach(() => evaluateAutoMode.mockReset());

  const MODES = [
    ApprovalMode.DEFAULT,
    ApprovalMode.AUTO_EDIT,
    ApprovalMode.YOLO,
  ];
  const TOUCH_RULE = { allow: [`${ToolNames.SHELL}(touch *)`] };

  // A subagent can run in any of these modes under a default-mode run.
  describe.each(MODES)('in %s', (mode) => {
    it.each([
      ['a file write', WRITE, {}],
      ['a write inside an allowed command', TOUCH, TOUCH_RULE],
    ])('decides about %s', async (_name, call, rules) => {
      const undecided = await runOnce(call, { mode, ...rules });
      expect(undecided.asked).toBe(1);
      expect(undecided.executed).toEqual([]);
      expect(undecided.error).toContain('was not run: it needs the user');
      expect(undecided.approvalRequired).toBeUndefined();

      const approved = await runOnce(call, {
        mode,
        decision: ALLOW,
        ...rules,
      });
      expect(approved.executed).toEqual([call.args]);
    });
  });

  it('decides about any other call that would ask', async () => {
    const undecided = await runOnce(FETCH);
    expect(undecided.asked).toBe(1);
    expect(undecided.executed).toEqual([]);
    expect(undecided.approvalRequired).toBe(true);

    const approved = await runOnce(FETCH, { decision: ALLOW });
    expect(approved.executed).toEqual([FETCH.args]);
  });

  it('can deny the call and replace its input', async () => {
    const denied = await runOnce(WRITE, {
      decision: { behavior: 'deny', message: 'not on Fridays' },
    });
    expect(denied.executed).toEqual([]);
    expect(denied.error).toContain('not on Fridays');

    const updatedInput = { file_path: '/repo/b' };
    const replaced = await runOnce(WRITE, {
      decision: { ...ALLOW, updatedInput },
    });
    expect(replaced.executed).toEqual([updatedInput]);
    expect(replaced.asked).toBe(1);
  });

  // The classifier neither sees writes there nor judges every call.
  it.each([
    ['a file write', WRITE, undefined, 0],
    ['a write inside an allowed command', TOUCH, undefined, 0],
    ['a blocked call', FETCH, classifier(false), 1],
    ['a call the classifier could not judge', FETCH, classifier(true), 1],
    [
      'a call after repeated blocks',
      FETCH,
      { via: 'fallback', reason: 'consecutive_block' },
      1,
    ],
    [
      'an amend',
      { name: ToolNames.SHELL, args: { command: 'git commit --amend' } },
      { via: 'fallback', reason: 'safety_check', requiresHumanDecision: true },
      1,
    ],
  ] as Array<
    [string, typeof FETCH | typeof WRITE, AutoModeDecision | undefined, number]
  >)('is not asked in AUTO about %s', async (_name, call, auto, classified) => {
    const run = await runOnce(call, {
      mode: ApprovalMode.AUTO,
      decision: ALLOW,
      auto,
      ...TOUCH_RULE,
    });
    expect(run.asked).toBe(0);
    expect(run.executed).toEqual([]);
    expect(run.classified).toBe(classified);
  });

  it('cannot approve what a PreToolUse hook wants a person to confirm', async () => {
    const run = await runOnce(FETCH, { decision: ALLOW, preToolUse: 'ask' });
    expect(run.executed).toEqual([]);
  });

  it('is the only hook that approves', async () => {
    const run = await runOnce(WRITE, { preToolUse: 'allow' });
    expect(run.executed).toEqual([]);
  });

  it.each([
    ['a deny rule', { deny: [`${ToolNames.SHELL}(touch *)`] }],
    ['disabled hooks', { disableAllHooks: true }],
  ])('is not asked with %s', async (_name, options) => {
    const run = await runOnce(TOUCH, { decision: ALLOW, ...options });
    expect(run.asked).toBe(0);
    expect(run.executed).toEqual([]);
  });

  it.each([
    ['a file write', WRITE, 'blocked by plan mode'],
    ['a write inside an allowed command', TOUCH, 'Matching deny rule'],
    [
      'an allowed command that may write',
      { name: ToolNames.SHELL, args: { command: 'node -p 42' } },
      'could not determine whether this shell command is read-only',
    ],
  ])('is not asked in Plan mode about %s', async (_name, call, reason) => {
    const run = await runOnce(call, {
      mode: ApprovalMode.PLAN,
      decision: ALLOW,
      allow: [`${ToolNames.SHELL}(touch *)`, `${ToolNames.SHELL}(node *)`],
    });
    expect(run.asked).toBe(0);
    expect(run.executed).toEqual([]);
    expect(run.error).toContain(reason);
  });
});
