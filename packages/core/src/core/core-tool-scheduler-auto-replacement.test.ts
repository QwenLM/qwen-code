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
import { isAutoDeniedCall } from '../permissions/classifier-transcript.js';
import type { AutoModeDenialState } from '../permissions/denialTracking.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { MockTool } from '../test-utils/mock-tool.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import { Kind } from '../tools/tools.js';
import {
  CoreToolScheduler,
  type CompletedToolCall,
  type ToolCall,
} from './coreToolScheduler.js';

const evaluateAutoMode = vi.hoisted(() => vi.fn());
vi.mock('../permissions/autoMode.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../permissions/autoMode.js')>()),
  evaluateAutoMode,
}));

const ORIGINAL = { path: '/tmp/a.txt' };
const REPLACEMENT = { path: '/tmp/c.txt' };

const classifierDecision = (
  verdict: { shouldBlock: boolean; unavailable: boolean },
  reason = 'test decision',
): AutoModeDecision => ({
  via: 'classifier',
  reason,
  stage: 'fast',
  durationMs: 1,
  ...verdict,
});

const denialState = (
  overrides: Partial<AutoModeDenialState> = {},
): AutoModeDenialState => ({
  consecutiveBlock: 0,
  consecutiveUnavailable: 0,
  totalBlock: 0,
  totalUnavailable: 0,
  ...overrides,
});

/**
 * Runs an AUTO-mode write of the original path whose PermissionRequest hook
 * allows it with the replacement path, the classifier answering `decisions`
 * in turn.
 */
async function runReplacedWrite(
  decisions: AutoModeDecision[],
  options: {
    denials?: AutoModeDenialState;
    ruleUpdates?: boolean;
    preToolUse?: boolean;
  } = {},
) {
  for (const decision of decisions) {
    evaluateAutoMode.mockResolvedValueOnce(decision);
  }
  const executed: unknown[] = [];
  const tool = new MockTool({
    name: 'write_file',
    kind: Kind.Edit,
    getDefaultPermission: async () => 'ask',
    getConfirmationDetails: async () => ({
      type: 'info',
      title: 'Write',
      prompt: 'write',
      onConfirm: vi.fn(),
    }),
    execute: async (params) => {
      executed.push(params['path']);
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
        eventName === 'PermissionRequest'
          ? {
              hookSpecificOutput: {
                decision: {
                  behavior: 'allow',
                  updatedInput: REPLACEMENT,
                  ...(options.ruleUpdates && {
                    updatedPermissions: [
                      {
                        type: 'addRules',
                        rules: [{ toolName: 'Bash', ruleContent: 'npm test' }],
                        behavior: 'allow',
                        destination: 'userSettings',
                      },
                    ],
                  }),
                },
              },
            }
          : options.preToolUse && eventName === 'PreToolUse'
            ? { hookSpecificOutput: { updatedInput: REPLACEMENT } }
            : {},
    }),
  );
  const functionCall = { id: 'call-r', name: tool.name, args: ORIGINAL };
  const persistRule = vi.fn().mockResolvedValue(undefined);
  const config = makeFakeConfig({
    cwd: '/repo',
    targetDir: '/repo',
    approvalMode: ApprovalMode.AUTO,
    interactive: true,
    disableAllHooks: false,
    chatRecording: false,
    usageStatisticsEnabled: false,
  });
  config.setAutoModeDenialState(options.denials ?? denialState());
  config.getMessageBus = () =>
    ({ request }) as unknown as ReturnType<Config['getMessageBus']>;
  config.hasHooksForEvent = () => true;
  config.getLlmClient = () =>
    ({
      getHistoryTail: () => [],
      getChat: () => ({
        getHistoryTailShallow: () => [
          { role: 'model', parts: [{ functionCall }] },
        ],
      }),
    }) as unknown as ReturnType<Config['getLlmClient']>;
  config.getOnPersistPermissionRule = () => persistRule;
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
  const onToolCallsUpdate = vi.fn();
  const scheduler = new CoreToolScheduler({
    config,
    onAllToolCallsComplete,
    onToolCallsUpdate,
    getPreferredEditor: () => 'vscode',
    onEditorClose: vi.fn(),
  });
  await scheduler.schedule(
    [
      {
        callId: 'call-r',
        name: tool.name,
        args: ORIGINAL,
        isClientInitiated: false,
        prompt_id: 'prompt-r',
      },
    ],
    new AbortController().signal,
  );
  await vi.waitFor(() => expect(onAllToolCallsComplete).toHaveBeenCalled());
  const [call] = onAllToolCallsComplete.mock.calls[0][0] as CompletedToolCall[];
  return {
    call,
    executed,
    persistRule,
    markedOriginal: isAutoDeniedCall(config, functionCall),
    denials: config.getAutoModeDenialState(),
    classified: evaluateAutoMode.mock.calls.map(([input]) => input.toolParams),
    hookEvents: request.mock.calls.map(([{ eventName }]) => eventName),
    prompted: onToolCallsUpdate.mock.calls.some(([calls]) =>
      (calls as ToolCall[]).some((c) => c.status === 'awaiting_approval'),
    ),
  };
}

describe('CoreToolScheduler AUTO review of a PermissionRequest replacement', () => {
  afterEach(() => evaluateAutoMode.mockReset());

  it.each([
    ['blocked', { shouldBlock: true, unavailable: false }, [], 0],
    ['approved', { shouldBlock: false, unavailable: false }, ['/tmp/c.txt'], 0],
    [
      'unavailable',
      { shouldBlock: true, unavailable: true },
      ['/tmp/c.txt'],
      1,
    ],
  ])(
    'classifies a replacement (%s) before its one-time allow',
    async (_label, verdict, expectedExecuted, expectedWrites) => {
      const result = await runReplacedWrite(
        [
          classifierDecision({ shouldBlock: true, unavailable: true }),
          classifierDecision(verdict),
        ],
        { ruleUpdates: true },
      );

      expect(result.classified).toEqual([ORIGINAL, REPLACEMENT]);
      expect(result.prompted).toBe(false);
      expect(
        result.hookEvents.filter((e) => e === 'PermissionRequest'),
      ).toHaveLength(1);
      expect(result.hookEvents.filter((e) => e === 'PreToolUse')).toHaveLength(
        1,
      );
      expect(result.executed).toEqual(expectedExecuted);
      expect(result.persistRule).toHaveBeenCalledTimes(expectedWrites);
      if (expectedExecuted.length === 0) {
        expect(result.call.status).toBe('error');
        expect(result.call.response.error?.message).toContain('test decision');
      }
      // The history lists the original input, which was never denied.
      expect(result.markedOriginal).toBe(false);
    },
  );

  it('does not mark the original input when a PreToolUse replacement is denied', async () => {
    const result = await runReplacedWrite(
      [classifierDecision({ shouldBlock: true, unavailable: false })],
      { preToolUse: true },
    );

    expect(result.classified).toEqual([REPLACEMENT]);
    expect(result.executed).toEqual([]);
    expect(result.markedOriginal).toBe(false);
  });

  it('marks the original input when it is itself denied', async () => {
    const result = await runReplacedWrite([
      classifierDecision({ shouldBlock: true, unavailable: false }),
    ]);

    expect(result.classified).toEqual([ORIGINAL]);
    expect(result.markedOriginal).toBe(true);
  });

  it("resets AUTO recovery from the replacement's fallback once it is approved", async () => {
    const result = await runReplacedWrite(
      [
        // The original input needs an ask-rule confirmation...
        { via: 'fallback', reason: 'ask_rule' },
        // ...while the replacement meets an unavailable classifier.
        classifierDecision(
          { shouldBlock: true, unavailable: true },
          'classifier timeout',
        ),
      ],
      {
        denials: denialState({
          consecutiveUnavailable: 1,
          totalUnavailable: 1,
        }),
      },
    );

    expect(result.classified).toEqual([ORIGINAL, REPLACEMENT]);
    expect(result.prompted).toBe(false);
    expect(
      result.hookEvents.filter((e) => e === 'PermissionRequest'),
    ).toHaveLength(1);
    expect(result.executed).toEqual(['/tmp/c.txt']);
    expect(result.denials.consecutiveUnavailable).toBe(0);
  });
});
