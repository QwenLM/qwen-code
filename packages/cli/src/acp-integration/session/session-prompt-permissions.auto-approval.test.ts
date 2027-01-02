/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  allowOutput,
  createStreamWithChunks,
  hookBus,
  mockChat,
  mockChatRecordingService,
  mockClient,
  mockConfig,
  mockLlmClient,
  mockToolRegistry,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';
import { describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core';
import * as core from '@qwen-code/qwen-code-core';
import * as autoMode from '@qwen-code/qwen-code-core/permissions/autoMode.js';

describe('Session AUTO policy snapshots', () => {
  setupSessionTests();

  it.each([
    ['approved', true, 'cat report.csv'],
    ['blocked', false, 'rm -rf /'],
  ] as const)(
    'records policy %s for an AUTO permission-request replacement',
    async (result, allowed, replacementCommand) => {
      const executed: string[] = [];
      const onConfirmSpy = vi.fn().mockResolvedValue(undefined);
      const tool = {
        name: core.ToolNames.SHELL,
        kind: core.Kind.Execute,
        build: vi.fn((params: Record<string, unknown>) => ({
          params,
          getDefaultPermission: vi
            .fn()
            .mockResolvedValue(
              params['command'] === replacementCommand
                ? allowed
                  ? 'allow'
                  : 'deny'
                : 'ask',
            ),
          getConfirmationDetails: vi.fn().mockResolvedValue({
            type: 'exec',
            title: 'Need permission',
            command: String(params['command']),
            rootCommand: 'sh',
            onConfirm: onConfirmSpy,
          }),
          getDescription: vi.fn().mockReturnValue('Run command'),
          toolLocations: vi.fn().mockReturnValue([]),
          execute: vi.fn(async () => {
            executed.push(String(params['command']));
            return { llmContent: 'ok', returnDisplay: 'ok' };
          }),
        })),
      };

      mockToolRegistry.getTool.mockReturnValue(tool);
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.AUTO);
      mockConfig.getCwd = vi.fn().mockReturnValue('/repo');
      mockConfig.getTargetDir = vi.fn().mockReturnValue('/repo');
      mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      mockConfig.getAutoModeDenialState = vi.fn().mockReturnValue({
        consecutiveBlock: 0,
        consecutiveUnavailable: 0,
        totalBlock: 0,
        totalUnavailable: 0,
      });
      mockConfig.setAutoModeDenialState = vi.fn();
      mockConfig.getAutoModeSettings = vi.fn().mockReturnValue({});
      mockConfig.getBaseLlmClient = vi.fn().mockReturnValue({
        generateJson: vi.fn().mockResolvedValue({ shouldBlock: false }),
      });
      vi.spyOn(autoMode, 'evaluateAutoMode').mockImplementation(
        async (input) => {
          const command =
            (input.toolParams as { command?: string }).command ?? '';
          if (command.startsWith('rm')) {
            return { via: 'fallback' as const, reason: 'ask_rule' as const };
          }
          input.review?.begin('fast', 'test-model', input.signal);
          return {
            via: 'classifier' as const,
            shouldBlock: false,
            reason: 'safe',
            unavailable: false,
            stage: 'fast' as const,
            durationMs: 0,
          };
        },
      );
      hookBus({
        PermissionRequest: allowOutput({
          updatedInput: { command: replacementCommand },
        }),
      });
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: 'call-auto-replacement',
                  name: core.ToolNames.SHELL,
                  args: { command: 'rm /tmp/example' },
                },
              ],
            },
          },
        ]),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'run tool' }],
      });

      const approvals = vi
        .mocked(mockClient.sessionUpdate)
        .mock.calls.flatMap(([{ update }]) =>
          update.sessionUpdate === 'tool_call_update' &&
          update.toolCallId === 'call-auto-replacement' &&
          update._meta?.['autoApproval']
            ? [update._meta['autoApproval']]
            : [],
        );
      expect(approvals.at(-1)).toMatchObject({
        source: 'policy',
        result,
        stages: [],
      });
      expect(mockClient.requestPermission).not.toHaveBeenCalled();
      if (allowed) {
        expect(executed).toEqual([replacementCommand]);
      } else {
        expect(executed).toEqual([]);
        expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            error: expect.objectContaining({
              message: expect.any(String),
            }),
          }),
        );
      }
    },
  );

  it('records policy blocked for a denied replacement when the hook switches to Plan AUTO execution', async () => {
    const replacementCommand = 'cat /etc/secret';
    let mode = ApprovalMode.AUTO;
    const permissionManager = {
      isToolEnabled: vi.fn().mockResolvedValue(true),
      hasRelevantRules: vi.fn().mockReturnValue(true),
      evaluate: vi.fn(async (ctx: { command?: string }) =>
        ctx.command === replacementCommand ? 'deny' : 'ask',
      ),
      hasMatchingAskRule: vi.fn().mockReturnValue(false),
      findMatchingDenyRule: vi.fn((ctx: { command?: string }) =>
        ctx.command === replacementCommand
          ? 'Bash(cat /etc/secret)'
          : undefined,
      ),
      hasMatchingAllowRule: vi.fn().mockResolvedValue(false),
    };
    const tool = {
      name: core.ToolNames.SHELL,
      kind: core.Kind.Execute,
      build: vi.fn((params: Record<string, unknown>) => ({
        params,
        getDefaultPermission: vi.fn().mockResolvedValue('ask'),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'exec',
          title: 'Need permission',
          command: String(params['command']),
          rootCommand: 'sh',
          onConfirm: vi.fn().mockResolvedValue(undefined),
        }),
        getDescription: vi.fn().mockReturnValue('Run command'),
        toolLocations: vi.fn().mockReturnValue([]),
        execute: vi.fn(),
      })),
    };
    mockToolRegistry.getTool.mockReturnValue(tool);
    mockConfig.getApprovalMode = vi.fn(() => mode);
    mockConfig.getPlanExecutionMode = vi
      .fn()
      .mockReturnValue(ApprovalMode.AUTO);
    mockConfig.getApprovalModeRevision = vi.fn().mockReturnValue(1);
    mockConfig.getTargetDir = vi.fn().mockReturnValue('/repo');
    mockConfig.getCwd = vi.fn().mockReturnValue('/repo');
    mockConfig.getPermissionManager = vi
      .fn()
      .mockReturnValue(permissionManager);
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
    mockConfig.getAutoModeDenialState = vi.fn().mockReturnValue({
      consecutiveBlock: 0,
      consecutiveUnavailable: 0,
      totalBlock: 0,
      totalUnavailable: 0,
    });
    mockConfig.setAutoModeDenialState = vi.fn();
    mockConfig.getAutoModeSettings = vi.fn().mockReturnValue({});
    mockConfig.getBaseLlmClient = vi.fn().mockReturnValue({
      generateJson: vi.fn().mockResolvedValue({ shouldBlock: false }),
    });
    vi.spyOn(autoMode, 'evaluateAutoMode').mockResolvedValue({
      via: 'fallback' as const,
      reason: 'ask_rule' as const,
    });
    hookBus({
      PermissionRequest: () => {
        mode = ApprovalMode.PLAN;
        return allowOutput({
          updatedInput: { command: replacementCommand },
        });
      },
    });
    mockChat.sendMessageStream = vi.fn().mockResolvedValue(
      createStreamWithChunks([
        {
          type: core.StreamEventType.CHUNK,
          value: {
            functionCalls: [
              {
                id: 'call-plan-auto-replacement',
                name: core.ToolNames.SHELL,
                args: { command: 'cat /tmp/example' },
              },
            ],
          },
        },
      ]),
    );

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'run tool' }],
    });

    expect(mode).toBe(ApprovalMode.PLAN);
    const approvals = vi
      .mocked(mockClient.sessionUpdate)
      .mock.calls.flatMap(([{ update }]) =>
        update.sessionUpdate === 'tool_call_update' &&
        update.toolCallId === 'call-plan-auto-replacement' &&
        update._meta?.['autoApproval']
          ? [update._meta['autoApproval']]
          : [],
      );
    expect(approvals.at(-1)).toMatchObject({
      source: 'policy',
      result: 'blocked',
      stages: [],
    });
    expect(mockClient.requestPermission).not.toHaveBeenCalled();
  });

  it('records policy approval for an AUTO-allowed direct call', async () => {
    const executeSpy = vi.fn().mockResolvedValue({
      llmContent: 'ok',
      returnDisplay: 'ok',
    });
    const invocation = {
      params: { file_path: '/repo/notes.md' },
      getDefaultPermission: vi.fn().mockResolvedValue('allow'),
      getConfirmationDetails: vi.fn(),
      getDescription: vi.fn().mockReturnValue('Read file'),
      toolLocations: vi.fn().mockReturnValue([]),
      execute: executeSpy,
    };
    mockToolRegistry.getTool.mockReturnValue({
      name: core.ToolNames.READ_FILE,
      kind: core.Kind.Read,
      build: vi.fn().mockReturnValue(invocation),
    });
    mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.AUTO);
    mockConfig.getTargetDir = vi.fn().mockReturnValue('/repo');
    mockConfig.getCwd = vi.fn().mockReturnValue('/repo');
    mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
    mockConfig.getAutoModeDenialState = vi.fn().mockReturnValue({
      consecutiveBlock: 0,
      consecutiveUnavailable: 0,
      totalBlock: 0,
      totalUnavailable: 0,
    });
    mockConfig.setAutoModeDenialState = vi.fn();
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
    mockConfig.getMessageBus = vi.fn().mockReturnValue(undefined);
    mockConfig.getAutoModeSettings = vi.fn().mockReturnValue({});
    (
      mockLlmClient as unknown as {
        getHistoryTail: ReturnType<typeof vi.fn>;
      }
    ).getHistoryTail = vi.fn().mockReturnValue([]);
    mockChat.sendMessageStream = vi.fn().mockResolvedValue(
      createStreamWithChunks([
        {
          type: core.StreamEventType.CHUNK,
          value: {
            functionCalls: [
              {
                id: 'call-auto-policy',
                name: core.ToolNames.READ_FILE,
                args: { file_path: '/repo/notes.md' },
              },
            ],
          },
        },
      ]),
    );

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'read notes' }],
    });

    const approvals = vi
      .mocked(mockClient.sessionUpdate)
      .mock.calls.flatMap(([{ update }]) =>
        update.sessionUpdate === 'tool_call_update' &&
        update.toolCallId === 'call-auto-policy' &&
        update._meta?.['autoApproval']
          ? [update._meta['autoApproval']]
          : [],
      );
    expect(approvals.at(-1)).toMatchObject({
      source: 'policy',
      result: 'approved',
      stages: [],
    });
    const { uiTelemetryService } = await import(
      '@qwen-code/qwen-code-core/telemetry/uiTelemetry.js'
    );
    expect(uiTelemetryService.recordAutoApproval).toHaveBeenCalledWith(
      'test-session-id',
      'call-auto-policy',
      expect.objectContaining({ source: 'policy', result: 'approved' }),
    );
    expect(mockClient.requestPermission).not.toHaveBeenCalled();
    expect(executeSpy).toHaveBeenCalled();
  });

  it('records policy blocked when AUTO hard-denies a direct call', async () => {
    const executeSpy = vi.fn();
    const invocation = {
      params: { file_path: '/repo/secret.md' },
      getDefaultPermission: vi.fn().mockResolvedValue('deny'),
      getConfirmationDetails: vi.fn(),
      getDescription: vi.fn().mockReturnValue('Read denied file'),
      toolLocations: vi.fn().mockReturnValue([]),
      execute: executeSpy,
    };
    mockToolRegistry.getTool.mockReturnValue({
      name: core.ToolNames.READ_FILE,
      kind: core.Kind.Read,
      build: vi.fn().mockReturnValue(invocation),
    });
    mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.AUTO);
    mockConfig.getTargetDir = vi.fn().mockReturnValue('/repo');
    mockConfig.getCwd = vi.fn().mockReturnValue('/repo');
    mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
    mockConfig.getAutoModeDenialState = vi.fn().mockReturnValue({
      consecutiveBlock: 0,
      consecutiveUnavailable: 0,
      totalBlock: 0,
      totalUnavailable: 0,
    });
    mockConfig.setAutoModeDenialState = vi.fn();
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
    mockConfig.getMessageBus = vi.fn().mockReturnValue(undefined);
    mockConfig.getAutoModeSettings = vi.fn().mockReturnValue({});
    (
      mockLlmClient as unknown as {
        getHistoryTail: ReturnType<typeof vi.fn>;
      }
    ).getHistoryTail = vi.fn().mockReturnValue([]);
    mockChat.sendMessageStream = vi.fn().mockResolvedValue(
      createStreamWithChunks([
        {
          type: core.StreamEventType.CHUNK,
          value: {
            functionCalls: [
              {
                id: 'call-auto-blocked',
                name: core.ToolNames.READ_FILE,
                args: { file_path: '/repo/secret.md' },
              },
            ],
          },
        },
      ]),
    );

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'read secret' }],
    });

    const approvals = vi
      .mocked(mockClient.sessionUpdate)
      .mock.calls.flatMap(([{ update }]) =>
        update.sessionUpdate === 'tool_call_update' &&
        update.toolCallId === 'call-auto-blocked' &&
        update._meta?.['autoApproval']
          ? [update._meta['autoApproval']]
          : [],
      );
    expect(approvals.at(-1)).toMatchObject({
      source: 'policy',
      result: 'blocked',
      stages: [],
    });
    expect(mockClient.requestPermission).not.toHaveBeenCalled();
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('records allow-rule approval for an explicit allow manager match', async () => {
    const executeSpy = vi.fn().mockResolvedValue({
      llmContent: 'ok',
      returnDisplay: 'ok',
    });
    const invocation = {
      params: { file_path: '/repo/notes.md' },
      getDefaultPermission: vi.fn().mockResolvedValue('ask'),
      getConfirmationDetails: vi.fn(),
      getDescription: vi.fn().mockReturnValue('Read file'),
      toolLocations: vi.fn().mockReturnValue([]),
      execute: executeSpy,
    };
    mockToolRegistry.getTool.mockReturnValue({
      name: core.ToolNames.READ_FILE,
      kind: core.Kind.Read,
      build: vi.fn().mockReturnValue(invocation),
    });
    const permissionManager = {
      isToolEnabled: vi.fn().mockResolvedValue(true),
      hasRelevantRules: vi.fn().mockReturnValue(true),
      evaluate: vi.fn().mockResolvedValue('allow'),
      hasMatchingAskRule: vi.fn().mockReturnValue(false),
      findMatchingDenyRule: vi.fn(),
      hasMatchingAllowRule: vi.fn().mockResolvedValue(true),
    };
    mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.AUTO);
    mockConfig.getTargetDir = vi.fn().mockReturnValue('/repo');
    mockConfig.getCwd = vi.fn().mockReturnValue('/repo');
    mockConfig.getPermissionManager = vi
      .fn()
      .mockReturnValue(permissionManager);
    mockConfig.getAutoModeDenialState = vi.fn().mockReturnValue({
      consecutiveBlock: 0,
      consecutiveUnavailable: 0,
      totalBlock: 0,
      totalUnavailable: 0,
    });
    mockConfig.setAutoModeDenialState = vi.fn();
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
    mockConfig.getMessageBus = vi.fn().mockReturnValue(undefined);
    mockConfig.getAutoModeSettings = vi.fn().mockReturnValue({});
    mockChat.sendMessageStream = vi.fn().mockResolvedValue(
      createStreamWithChunks([
        {
          type: core.StreamEventType.CHUNK,
          value: {
            functionCalls: [
              {
                id: 'call-auto-allow-rule',
                name: core.ToolNames.READ_FILE,
                args: { file_path: '/repo/notes.md' },
              },
            ],
          },
        },
      ]),
    );

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'read notes' }],
    });

    const approvals = vi
      .mocked(mockClient.sessionUpdate)
      .mock.calls.flatMap(([{ update }]) =>
        update.sessionUpdate === 'tool_call_update' &&
        update.toolCallId === 'call-auto-allow-rule' &&
        update._meta?.['autoApproval']
          ? [update._meta['autoApproval']]
          : [],
      );
    expect(approvals.at(-1)).toMatchObject({
      source: 'allow-rule',
      result: 'approved',
      stages: [],
    });
    expect(mockClient.requestPermission).not.toHaveBeenCalled();
    expect(executeSpy).toHaveBeenCalled();
  });

  it('records allow-rule approval for an allow-rule-backed AUTO replacement', async () => {
    const executed: string[] = [];
    const onConfirmSpy = vi.fn().mockResolvedValue(undefined);
    const replacementCommand = 'cat report.csv';
    const permissionManager = {
      isToolEnabled: vi.fn().mockResolvedValue(true),
      hasRelevantRules: vi.fn().mockReturnValue(true),
      evaluate: vi.fn(async (ctx: { command?: string }) =>
        ctx.command === replacementCommand ? 'allow' : 'ask',
      ),
      hasMatchingAskRule: vi.fn().mockReturnValue(false),
      findMatchingDenyRule: vi.fn(),
      hasMatchingAllowRule: vi.fn(
        async (ctx: { command?: string }) => ctx.command === replacementCommand,
      ),
    };
    const tool = {
      name: core.ToolNames.SHELL,
      kind: core.Kind.Execute,
      build: vi.fn((params: Record<string, unknown>) => ({
        params,
        getDefaultPermission: vi.fn().mockResolvedValue('ask'),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'exec',
          title: 'Need permission',
          command: String(params['command']),
          rootCommand: 'sh',
          onConfirm: onConfirmSpy,
        }),
        getDescription: vi.fn().mockReturnValue('Run command'),
        toolLocations: vi.fn().mockReturnValue([]),
        execute: vi.fn(async () => {
          executed.push(String(params['command']));
          return { llmContent: 'ok', returnDisplay: 'ok' };
        }),
      })),
    };
    mockToolRegistry.getTool.mockReturnValue(tool);
    mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.AUTO);
    mockConfig.getTargetDir = vi.fn().mockReturnValue('/repo');
    mockConfig.getCwd = vi.fn().mockReturnValue('/repo');
    mockConfig.getPermissionManager = vi
      .fn()
      .mockReturnValue(permissionManager);
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
    mockConfig.getAutoModeDenialState = vi.fn().mockReturnValue({
      consecutiveBlock: 0,
      consecutiveUnavailable: 0,
      totalBlock: 0,
      totalUnavailable: 0,
    });
    mockConfig.setAutoModeDenialState = vi.fn();
    mockConfig.getAutoModeSettings = vi.fn().mockReturnValue({});
    mockConfig.getBaseLlmClient = vi.fn().mockReturnValue({
      generateJson: vi.fn().mockResolvedValue({ shouldBlock: false }),
    });
    vi.spyOn(autoMode, 'evaluateAutoMode').mockImplementation(async (input) => {
      const command = (input.toolParams as { command?: string }).command ?? '';
      if (command.startsWith('rm')) {
        return { via: 'fallback' as const, reason: 'ask_rule' as const };
      }
      input.review?.begin('fast', 'test-model', input.signal);
      return {
        via: 'classifier' as const,
        shouldBlock: false,
        reason: 'safe',
        unavailable: false,
        stage: 'fast' as const,
        durationMs: 0,
      };
    });
    hookBus({
      PermissionRequest: allowOutput({
        updatedInput: { command: replacementCommand },
      }),
    });
    mockChat.sendMessageStream = vi.fn().mockResolvedValue(
      createStreamWithChunks([
        {
          type: core.StreamEventType.CHUNK,
          value: {
            functionCalls: [
              {
                id: 'call-auto-allow-rule-replacement',
                name: core.ToolNames.SHELL,
                args: { command: 'rm /tmp/example' },
              },
            ],
          },
        },
      ]),
    );

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'run tool' }],
    });

    const approvals = vi
      .mocked(mockClient.sessionUpdate)
      .mock.calls.flatMap(([{ update }]) =>
        update.sessionUpdate === 'tool_call_update' &&
        update.toolCallId === 'call-auto-allow-rule-replacement' &&
        update._meta?.['autoApproval']
          ? [update._meta['autoApproval']]
          : [],
      );
    expect(approvals.at(-1)).toMatchObject({
      source: 'allow-rule',
      result: 'approved',
      stages: [],
    });
    expect(mockClient.requestPermission).not.toHaveBeenCalled();
    expect(executed).toEqual([replacementCommand]);
  });

  it('cancels the AUTO review when confirmation reports the mode changed', async () => {
    let approvalMode = ApprovalMode.AUTO;
    const executeSpy = vi.fn();
    const onConfirm = vi.fn();
    const onAutoConfirm = vi.fn();
    const invocation = {
      params: { command: 'cat report.csv' },
      requiresAutoReviewOnAllow: () => true,
      getDefaultPermission: vi.fn().mockResolvedValue('allow'),
      getConfirmationDetails: vi.fn().mockImplementation(async () => {
        approvalMode = ApprovalMode.DEFAULT;
        return {
          type: 'exec',
          title: 'Need permission',
          command: 'cat report.csv',
          rootCommand: 'cat',
          onConfirm,
          onAutoConfirm,
        };
      }),
      getDescription: vi.fn().mockReturnValue('Run command'),
      toolLocations: vi.fn().mockReturnValue([]),
      execute: executeSpy,
    };
    mockToolRegistry.getTool.mockReturnValue({
      name: core.ToolNames.SHELL,
      kind: core.Kind.Execute,
      build: vi.fn().mockReturnValue(invocation),
    });
    mockConfig.getApprovalMode = vi.fn(() => approvalMode);
    mockConfig.getTargetDir = vi.fn().mockReturnValue('/repo');
    mockConfig.getCwd = vi.fn().mockReturnValue('/repo');
    mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
    mockConfig.getMessageBus = vi.fn().mockReturnValue(undefined);
    mockConfig.getAutoModeDenialState = vi.fn().mockReturnValue({
      consecutiveBlock: 0,
      consecutiveUnavailable: 0,
      totalBlock: 0,
      totalUnavailable: 0,
    });
    mockConfig.setAutoModeDenialState = vi.fn();
    mockConfig.getAutoModeSettings = vi.fn().mockReturnValue({});
    (
      mockLlmClient as unknown as {
        getHistoryTail: ReturnType<typeof vi.fn>;
      }
    ).getHistoryTail = vi.fn().mockReturnValue([]);
    vi.spyOn(autoMode, 'evaluateAutoMode').mockImplementation(async (input) => {
      input.review?.begin('fast', 'test-model', input.signal);
      return {
        via: 'classifier' as const,
        shouldBlock: false,
        reason: 'safe',
        unavailable: false,
        stage: 'fast' as const,
        durationMs: 0,
      };
    });
    await session['runTool'](
      new AbortController().signal,
      'prompt-auto-mode-changed',
      {
        id: 'call-auto-mode-changed',
        name: core.ToolNames.SHELL,
        args: { command: 'cat report.csv' },
      },
    );

    const approvals = vi
      .mocked(mockClient.sessionUpdate)
      .mock.calls.flatMap(([{ update }]) =>
        update.sessionUpdate === 'tool_call_update' &&
        update.toolCallId === 'call-auto-mode-changed' &&
        update._meta?.['autoApproval']
          ? [update._meta['autoApproval']]
          : [],
      );
    expect(approvals.at(-1)).toMatchObject({ result: 'cancelled' });
    expect(
      approvals.some(
        (approval) => (approval as { result?: string }).result === 'approved',
      ),
    ).toBe(false);
    expect(onAutoConfirm).not.toHaveBeenCalled();
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('cancels the deferred replacement review when onConfirm rejects', async () => {
    const executeSpy = vi.fn();
    const onConfirm = vi.fn().mockRejectedValue(new Error('confirm failed'));
    const tool = {
      name: core.ToolNames.SHELL,
      kind: core.Kind.Execute,
      build: vi.fn((params: Record<string, unknown>) => ({
        params,
        getDefaultPermission: vi.fn().mockResolvedValue('ask'),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'exec',
          title: 'Need permission',
          command: String(params['command']),
          rootCommand: 'sh',
          onConfirm,
        }),
        getDescription: vi.fn().mockReturnValue('Run command'),
        toolLocations: vi.fn().mockReturnValue([]),
        execute: executeSpy,
      })),
    };
    mockToolRegistry.getTool.mockReturnValue(tool);
    mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.AUTO);
    mockConfig.getTargetDir = vi.fn().mockReturnValue('/repo');
    mockConfig.getCwd = vi.fn().mockReturnValue('/repo');
    mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
    mockConfig.getAutoModeDenialState = vi.fn().mockReturnValue({
      consecutiveBlock: 0,
      consecutiveUnavailable: 0,
      totalBlock: 0,
      totalUnavailable: 0,
    });
    mockConfig.setAutoModeDenialState = vi.fn();
    mockConfig.getAutoModeSettings = vi.fn().mockReturnValue({});
    (
      mockLlmClient as unknown as {
        getHistoryTail: ReturnType<typeof vi.fn>;
      }
    ).getHistoryTail = vi.fn().mockReturnValue([]);
    vi.spyOn(autoMode, 'evaluateAutoMode').mockImplementation(async (input) => {
      const command = (input.toolParams as { command?: string }).command ?? '';
      if (command.startsWith('rm')) {
        return { via: 'fallback' as const, reason: 'ask_rule' as const };
      }
      input.review?.begin('fast', 'test-model', input.signal);
      return {
        via: 'classifier' as const,
        shouldBlock: false,
        reason: 'safe',
        unavailable: false,
        stage: 'fast' as const,
        durationMs: 0,
      };
    });
    hookBus({
      PermissionRequest: allowOutput({
        updatedInput: { command: 'cat report.csv' },
      }),
    });
    await session['runTool'](
      new AbortController().signal,
      'prompt-auto-reject-replacement',
      {
        id: 'call-auto-reject-replacement',
        name: core.ToolNames.SHELL,
        args: { command: 'rm /tmp/example' },
      },
    ).catch(() => undefined);

    const approvals = vi
      .mocked(mockClient.sessionUpdate)
      .mock.calls.flatMap(([{ update }]) =>
        update.sessionUpdate === 'tool_call_update' &&
        update.toolCallId === 'call-auto-reject-replacement' &&
        update._meta?.['autoApproval']
          ? [update._meta['autoApproval']]
          : [],
      );
    expect(approvals.at(-1)).toMatchObject({ result: 'cancelled' });
    expect(
      approvals.some(
        (approval) => (approval as { result?: string }).result === 'approved',
      ),
    ).toBe(false);
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('finishes the deferred replacement review with approved when onConfirm resolves', async () => {
    const executed: string[] = [];
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    const replacementCommand = 'cat report.csv';
    const tool = {
      name: core.ToolNames.SHELL,
      kind: core.Kind.Execute,
      build: vi.fn((params: Record<string, unknown>) => ({
        params,
        getDefaultPermission: vi.fn().mockResolvedValue('ask'),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'exec',
          title: 'Need permission',
          command: String(params['command']),
          rootCommand: 'sh',
          onConfirm,
        }),
        getDescription: vi.fn().mockReturnValue('Run command'),
        toolLocations: vi.fn().mockReturnValue([]),
        execute: vi.fn(async () => {
          executed.push(String(params['command']));
          return { llmContent: 'ok', returnDisplay: 'ok' };
        }),
      })),
    };
    mockToolRegistry.getTool.mockReturnValue(tool);
    mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.AUTO);
    mockConfig.getTargetDir = vi.fn().mockReturnValue('/repo');
    mockConfig.getCwd = vi.fn().mockReturnValue('/repo');
    mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
    mockConfig.getAutoModeDenialState = vi.fn().mockReturnValue({
      consecutiveBlock: 0,
      consecutiveUnavailable: 0,
      totalBlock: 0,
      totalUnavailable: 0,
    });
    mockConfig.setAutoModeDenialState = vi.fn();
    mockConfig.getAutoModeSettings = vi.fn().mockReturnValue({});
    (
      mockLlmClient as unknown as {
        getHistoryTail: ReturnType<typeof vi.fn>;
      }
    ).getHistoryTail = vi.fn().mockReturnValue([]);
    vi.spyOn(autoMode, 'evaluateAutoMode').mockImplementation(async (input) => {
      const command = (input.toolParams as { command?: string }).command ?? '';
      if (command.startsWith('rm')) {
        return { via: 'fallback' as const, reason: 'ask_rule' as const };
      }
      input.review?.begin('fast', 'test-model', input.signal);
      return {
        via: 'classifier' as const,
        shouldBlock: false,
        reason: 'safe',
        unavailable: false,
        stage: 'fast' as const,
        durationMs: 0,
      };
    });
    hookBus({
      PermissionRequest: allowOutput({
        updatedInput: { command: replacementCommand },
      }),
    });
    await session['runTool'](
      new AbortController().signal,
      'prompt-auto-approve-replacement',
      {
        id: 'call-auto-approve-replacement',
        name: core.ToolNames.SHELL,
        args: { command: 'rm /tmp/example' },
      },
    );

    const approvals = vi
      .mocked(mockClient.sessionUpdate)
      .mock.calls.flatMap(([{ update }]) =>
        update.sessionUpdate === 'tool_call_update' &&
        update.toolCallId === 'call-auto-approve-replacement' &&
        update._meta?.['autoApproval']
          ? [update._meta['autoApproval']]
          : [],
      );
    expect(approvals.at(-1)).toMatchObject({
      source: 'classifier',
      result: 'approved',
    });
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(executed).toEqual([replacementCommand]);
  });
});
