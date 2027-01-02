/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '../config/approval-mode.js';
import type { ModToolCheck } from '../mods/tool-events.js';
import { InputFormat } from '../output/types.js';
import type { AutoModeDecision } from '../permissions/autoMode.js';
import { PermissionManager } from '../permissions/permission-manager.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { MockTool } from '../test-utils/mock-tool.js';
import { StructuredToolError, ToolErrorType } from '../tools/tool-error.js';
import { ToolNames } from '../tools/tool-names.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import { uiTelemetryService } from '../telemetry/uiTelemetry.js';
import { Kind, ToolConfirmationOutcome } from '../tools/tools.js';
import {
  CoreToolScheduler,
  type CompletedToolCall,
  type ToolCall,
  type WaitingToolCall,
} from './coreToolScheduler.js';

const evaluateAutoMode = vi.hoisted(() => vi.fn());
vi.mock('../permissions/autoMode.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../permissions/autoMode.js')>()),
  evaluateAutoMode,
}));

async function runWithHostInput(
  updatedInput: Record<string, unknown>,
  options: {
    approvalMode?: ApprovalMode;
    modToolCheck?: ModToolCheck;
    replacementConfirmationType?: 'info' | 'exec';
    reviewAllowedReplacement?: boolean;
    sessionAllowRules?: readonly string[];
    sessionDenyRules?: readonly string[];
    sibling?: MockTool;
    /** Runs while the tool prepares the confirmation of the new input. */
    onRecheck?: (abort: AbortController) => void;
  } = {},
) {
  const config = makeFakeConfig({
    approvalMode: options.approvalMode ?? ApprovalMode.DEFAULT,
    chatRecording: false,
    disableAllHooks: true,
    inputFormat: InputFormat.STREAM_JSON,
    sdkMode: true,
    targetDir: '/tmp',
    cwd: '/tmp',
  });
  vi.spyOn(config.getLlmClient(), 'getHistoryTail').mockReturnValue([]);
  const abort = new AbortController();
  const executed: unknown[] = [];
  const confirmed: unknown[] = [];
  const shellTool =
    !options.approvalMode ||
    options.sessionAllowRules !== undefined ||
    options.sessionDenyRules !== undefined;
  const toolName = shellTool ? ToolNames.SHELL : 'mock_tool';
  const original = shellTool ? 'touch a' : 'original';
  const tool = new MockTool({
    name: toolName,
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
      getDefaultPermission: async () =>
        options.reviewAllowedReplacement && params['command'] !== original
          ? 'allow'
          : 'ask',
      requiresAutoReviewOnAllow: () =>
        options.reviewAllowedReplacement === true &&
        params['command'] !== original,
      getConfirmationDetails: async () => {
        const { command } = params as { command: string };
        if (command !== original) options.onRecheck?.(abort);
        const onConfirm = async (outcome: ToolConfirmationOutcome) =>
          void confirmed.push([command, outcome]);
        if (
          options.approvalMode === ApprovalMode.PLAN &&
          (command === original ||
            options.replacementConfirmationType === 'info')
        ) {
          return { type: 'info', title: 'Mock', prompt: command, onConfirm };
        }
        return {
          type: 'exec',
          title: 'Run',
          command,
          rootCommand: 'touch',
          onConfirm,
        };
      },
    }),
  );
  const registry = new ToolRegistry(config);
  registry.registerTool(tool);
  if (options.sibling) registry.registerTool(options.sibling);
  vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
  const permissions = new PermissionManager(config);
  permissions.addSessionDenyRule('Bash(touch denied)');
  for (const rule of options.sessionAllowRules ?? []) {
    permissions.addSessionAllowRule(rule);
  }
  for (const rule of options.sessionDenyRules ?? []) {
    permissions.addSessionDenyRule(rule);
  }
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
  const requests = [
    {
      callId: 'host-input',
      name: toolName,
      args: { command: original },
      isClientInitiated: false,
      prompt_id: 'host-input',
    },
  ];
  if (options.sibling) {
    requests.push({
      ...requests[0],
      callId: 'sibling',
      name: options.sibling.name,
    });
  }
  await scheduler.schedule(requests, abort.signal);
  expect(calls[0]?.status).toBe('awaiting_approval');
  const originalApproval = (
    calls[0] as WaitingToolCall & {
      autoApproval?: {
        id: string;
        source: string;
        result: string;
        reasonCode?: string;
      };
    }
  ).autoApproval;
  if (options.sibling) expect(calls[1].status).toBe('scheduled');
  await (calls[0] as WaitingToolCall).confirmationDetails.onConfirm(
    ToolConfirmationOutcome.ProceedOnce,
    { updatedInput },
  );
  await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());
  const [call, sibling] = completed.mock.calls[0][0];
  return { call, sibling, executed, confirmed, config, originalApproval };
}

describe('input that the host approves in place of the original', () => {
  afterEach(() => {
    evaluateAutoMode.mockReset();
    vi.restoreAllMocks();
  });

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

  it.each([
    ['info', 'success'],
    ['exec', 'error'],
  ] as const)(
    'applies Plan mode to a replacement with %s confirmation',
    async (replacementConfirmationType, status) => {
      const { call, executed, confirmed } = await runWithHostInput(
        { command: 'replacement' },
        { approvalMode: ApprovalMode.PLAN, replacementConfirmationType },
      );

      expect(call.status).toBe(status);
      if (status === 'error') {
        expect(call.response.errorType).toBe(ToolErrorType.EXECUTION_DENIED);
        expect(executed).toEqual([]);
        expect(confirmed).not.toContainEqual([
          'replacement',
          ToolConfirmationOutcome.ProceedOnce,
        ]);
      } else {
        expect(executed).toEqual([{ command: 'replacement' }]);
      }
    },
  );

  it.each([
    {
      label: 'a replacement that the classifier rejects',
      decision: {
        via: 'classifier',
        shouldBlock: true,
        unavailable: false,
        reason: 'Mock rejection',
        stage: 'fast',
        durationMs: 1,
      },
      reviewAllowedReplacement: true,
      status: 'error',
    },
    {
      label: 'a replacement that requires a person',
      decision: {
        via: 'fallback',
        reason: 'safety_check',
        requiresHumanDecision: true,
        message: 'Mock requires a person',
      },
      status: 'error',
    },
    {
      label: 'a replacement with an ordinary confirmation',
      decision: { via: 'fallback', reason: 'ask_rule' },
      status: 'success',
    },
  ] satisfies Array<{
    label: string;
    decision: AutoModeDecision;
    reviewAllowedReplacement?: boolean;
    status: 'success' | 'error';
  }>)(
    'applies AUTO mode to $label',
    async ({ decision, reviewAllowedReplacement, status }) => {
      evaluateAutoMode
        .mockResolvedValueOnce({ via: 'fallback', reason: 'ask_rule' })
        .mockResolvedValueOnce(decision);
      const { call, executed } = await runWithHostInput(
        { command: 'replacement' },
        { approvalMode: ApprovalMode.AUTO, reviewAllowedReplacement },
      );

      expect(
        evaluateAutoMode.mock.calls.map(([args]) => args.toolParams),
      ).toEqual([{ command: 'original' }, { command: 'replacement' }]);
      expect(call.status).toBe(status);
      if (status === 'error') {
        expect(call.response.errorType).toBe(ToolErrorType.EXECUTION_DENIED);
        expect(executed).toEqual([]);
      } else {
        expect(executed).toEqual([{ command: 'replacement' }]);
      }
    },
  );

  it('resumes scheduled siblings after replacement confirmation fails', async () => {
    const siblingTool = new MockTool({ name: 'scheduled_sibling' });
    const executeSibling = vi.spyOn(siblingTool, 'execute');
    const { call, sibling, executed } = await runWithHostInput(
      { command: 'replacement' },
      {
        sibling: siblingTool,
        onRecheck: () => {
          throw new StructuredToolError(
            'Mock confirmation failed',
            ToolErrorType.EDIT_REQUIRES_PRIOR_READ,
          );
        },
      },
    );

    expect(call).toMatchObject({
      status: 'error',
      response: {
        errorType: ToolErrorType.EDIT_REQUIRES_PRIOR_READ,
        executionStatus: 'not_started',
      },
    });
    expect(call.response.error?.message).toBe('Mock confirmation failed');
    expect(executed).toEqual([]);
    expect(sibling.status).toBe('success');
    expect(executeSibling).toHaveBeenCalledOnce();
  });

  it('does not run when the turn ends during the check', async () => {
    const { call, executed } = await runWithHostInput(
      { command: 'touch b' },
      { onRecheck: (abort) => abort.abort() },
    );

    expect(call.status).toBe('cancelled');
    expect(executed).toEqual([]);
  });

  it.each([
    {
      label: 'allow',
      replacement: 'echo after',
      sessionAllowRules: ['Bash(echo after)'],
      source: 'allow-rule',
      result: 'approved',
      status: 'success',
    },
    {
      label: 'deny',
      replacement: 'echo denied',
      sessionDenyRules: ['Bash(echo denied)'],
      source: 'policy',
      result: 'blocked',
      status: 'error',
    },
  ] as const)(
    'records a fresh direct policy decision for an AUTO replacement matching an explicit $label rule',
    async ({
      replacement,
      sessionAllowRules,
      sessionDenyRules,
      source,
      result,
      status,
    }) => {
      evaluateAutoMode.mockResolvedValueOnce({
        via: 'fallback',
        reason: 'ask_rule',
      });
      const { call, executed, config, originalApproval } =
        await runWithHostInput(
          { command: replacement },
          {
            approvalMode: ApprovalMode.AUTO,
            ...(sessionAllowRules && { sessionAllowRules }),
            ...(sessionDenyRules && { sessionDenyRules }),
          },
        );
      const sessionId = config.getSessionId();
      try {
        expect(evaluateAutoMode).toHaveBeenCalledOnce();
        expect(originalApproval).toMatchObject({
          source: 'fallback',
          result: 'fallback',
          reasonCode: 'ask_rule',
        });
        expect(call.status).toBe(status);
        expect(call.autoApproval?.id).not.toBe(originalApproval?.id);
        expect(call.autoApproval).toMatchObject({ source, result });
        expect(executed).toEqual(
          status === 'success' ? [{ command: replacement }] : [],
        );
        expect(
          uiTelemetryService.getAutoApprovalStatsForSession(sessionId),
        ).toMatchObject({
          reviewCount: 2,
          fallbackCount: 1,
          ...(result === 'approved'
            ? { approvedCount: 1 }
            : { blockedCount: 1 }),
        });
      } finally {
        uiTelemetryService.removeSession(sessionId);
      }
    },
  );
});
