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

describe('Session AUTO policy snapshots', () => {
  setupSessionTests();

  it.each([
    ['approved', true, 'cat report.csv'],
    ['blocked', false, 'rm -rf /'],
  ] as const)(
    'records policy %s for an AUTO permission-request replacement',
    async (result, allowed, replacementCommand) => {
      const executeSpy = vi.fn().mockResolvedValue({
        llmContent: 'ok',
        returnDisplay: 'ok',
      });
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
          execute: executeSpy,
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
        totalBlock: 20,
        totalUnavailable: 0,
      });
      mockConfig.setAutoModeDenialState = vi.fn();
      mockConfig.getAutoModeSettings = vi.fn().mockReturnValue({});
      mockConfig.getBaseLlmClient = vi.fn().mockReturnValue({
        generateJson: vi.fn().mockResolvedValue({ shouldBlock: false }),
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
      expect(approvals).toEqual([
        expect.objectContaining({
          source: 'fallback',
          result: 'fallback',
          reasonCode: 'total_denial',
        }),
        expect.objectContaining({
          source: 'policy',
          result,
          stages: [],
        }),
      ]);
      expect(mockClient.requestPermission).not.toHaveBeenCalled();
      if (allowed) {
        expect(executeSpy).toHaveBeenCalled();
      } else {
        expect(executeSpy).not.toHaveBeenCalled();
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
    expect(approvals).toHaveLength(1);
    expect(approvals.at(-1)).toMatchObject({
      source: 'policy',
      result: 'approved',
      stages: [],
    });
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
    expect(approvals).toHaveLength(1);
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
    expect(approvals).toHaveLength(1);
    expect(approvals.at(-1)).toMatchObject({
      source: 'allow-rule',
      result: 'approved',
      stages: [],
    });
    expect(mockClient.requestPermission).not.toHaveBeenCalled();
    expect(executeSpy).toHaveBeenCalled();
  });

  it('records allow-rule approval for an allow-rule-backed AUTO replacement', async () => {
    const executeSpy = vi.fn().mockResolvedValue({
      llmContent: 'ok',
      returnDisplay: 'ok',
    });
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
        execute: executeSpy,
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
      totalBlock: 20,
      totalUnavailable: 0,
    });
    mockConfig.setAutoModeDenialState = vi.fn();
    mockConfig.getAutoModeSettings = vi.fn().mockReturnValue({});
    mockConfig.getBaseLlmClient = vi.fn().mockReturnValue({
      generateJson: vi.fn().mockResolvedValue({ shouldBlock: false }),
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
    expect(approvals).toEqual([
      expect.objectContaining({
        source: 'fallback',
        result: 'fallback',
        reasonCode: 'total_denial',
      }),
      expect.objectContaining({
        source: 'allow-rule',
        result: 'approved',
        stages: [],
      }),
    ]);
    expect(mockClient.requestPermission).not.toHaveBeenCalled();
    expect(executeSpy).toHaveBeenCalled();
  });

  it('records policy blocked for a denied replacement shell call when Plan inherits AUTO', async () => {
    const executeSpy = vi.fn();
    const onConfirmSpy = vi.fn().mockResolvedValue(undefined);
    const deniedCommand = 'rm -rf /';
    const tool = {
      name: core.ToolNames.SHELL,
      kind: core.Kind.Execute,
      build: vi.fn((params: Record<string, unknown>) => ({
        params,
        getDefaultPermission: vi
          .fn()
          .mockResolvedValue(
            params['command'] === deniedCommand ? 'deny' : 'ask',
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
        execute: executeSpy,
      })),
    };
    let mode: ApprovalMode = ApprovalMode.AUTO;
    mockToolRegistry.getTool.mockReturnValue(tool);
    mockConfig.getApprovalMode = vi.fn(() => mode);
    mockConfig.getPlanExecutionMode = vi
      .fn()
      .mockReturnValue(ApprovalMode.AUTO);
    mockConfig.getTargetDir = vi.fn().mockReturnValue('/repo');
    mockConfig.getCwd = vi.fn().mockReturnValue('/repo');
    mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
    mockConfig.getAutoModeDenialState = vi.fn().mockReturnValue({
      consecutiveBlock: 0,
      consecutiveUnavailable: 0,
      totalBlock: 20,
      totalUnavailable: 0,
    });
    mockConfig.setAutoModeDenialState = vi.fn();
    mockConfig.getAutoModeSettings = vi.fn().mockReturnValue({});
    hookBus({
      PermissionRequest: () => {
        mode = ApprovalMode.PLAN;
        return allowOutput({
          updatedInput: { command: deniedCommand },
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
                id: 'call-plan-auto-replacement-deny',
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
        update.toolCallId === 'call-plan-auto-replacement-deny' &&
        update._meta?.['autoApproval']
          ? [update._meta['autoApproval']]
          : [],
      );
    expect(approvals).toEqual([
      expect.objectContaining({
        source: 'fallback',
        result: 'fallback',
        reasonCode: 'total_denial',
      }),
      expect.objectContaining({
        source: 'policy',
        result: 'blocked',
        stages: [],
      }),
    ]);
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('records policy blocked for a denied replacement in runTool when Plan inherits AUTO', async () => {
    const executeSpy = vi.fn();
    const onConfirmSpy = vi.fn().mockResolvedValue(undefined);
    const deniedCommand = 'rm -rf /';
    const tool = {
      name: core.ToolNames.SHELL,
      kind: core.Kind.Execute,
      build: vi.fn((params: Record<string, unknown>) => ({
        params,
        getDefaultPermission: vi
          .fn()
          .mockResolvedValue(
            params['command'] === deniedCommand ? 'deny' : 'ask',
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
        execute: executeSpy,
      })),
    };
    let mode: ApprovalMode = ApprovalMode.AUTO;
    mockToolRegistry.getTool.mockReturnValue(tool);
    mockConfig.getApprovalMode = vi.fn(() => mode);
    mockConfig.getPlanExecutionMode = vi
      .fn()
      .mockReturnValue(ApprovalMode.AUTO);
    mockConfig.getTargetDir = vi.fn().mockReturnValue('/repo');
    mockConfig.getCwd = vi.fn().mockReturnValue('/repo');
    mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
    mockConfig.getAutoModeDenialState = vi.fn().mockReturnValue({
      consecutiveBlock: 0,
      consecutiveUnavailable: 0,
      totalBlock: 20,
      totalUnavailable: 0,
    });
    mockConfig.setAutoModeDenialState = vi.fn();
    mockConfig.getAutoModeSettings = vi.fn().mockReturnValue({});
    hookBus({
      PermissionRequest: () => {
        mode = ApprovalMode.PLAN;
        return allowOutput({
          updatedInput: { command: deniedCommand },
        });
      },
    });
    const runTool = (
      session as unknown as {
        runTool: (
          signal: AbortSignal,
          promptId: string,
          fc: { id: string; name: string; args: Record<string, unknown> },
        ) => Promise<unknown>;
      }
    ).runTool.bind(session);
    await runTool(new AbortController().signal, 'prompt-1', {
      id: 'call-run-tool-plan-auto-deny',
      name: core.ToolNames.SHELL,
      args: { command: 'rm /tmp/example' },
    });

    const approvals = vi
      .mocked(mockClient.sessionUpdate)
      .mock.calls.flatMap(([{ update }]) =>
        update.sessionUpdate === 'tool_call_update' &&
        update.toolCallId === 'call-run-tool-plan-auto-deny' &&
        update._meta?.['autoApproval']
          ? [update._meta['autoApproval']]
          : [],
      );
    expect(approvals).toEqual([
      expect.objectContaining({
        source: 'fallback',
        result: 'fallback',
        reasonCode: 'total_denial',
      }),
      expect.objectContaining({
        source: 'policy',
        result: 'blocked',
        stages: [],
      }),
    ]);
    expect(executeSpy).not.toHaveBeenCalled();
  });
});
