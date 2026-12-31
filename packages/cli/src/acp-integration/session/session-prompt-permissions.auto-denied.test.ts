/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FunctionCall } from '@google/genai';
import { describe, expect, it, vi } from 'vitest';
import * as core from '@qwen-code/qwen-code-core';
import { isAutoDeniedCall } from '@qwen-code/qwen-code-core/permissions/classifier-transcript.js';
import {
  allowOutput,
  createStreamWithChunks,
  hookBus,
  mockChat,
  mockConfig,
  mockLlmClient,
  mockToolRegistry,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';

const COMMAND = 'python -c "print(1)"';
const REPLACEMENT = 'python -c "print(2)"';

describe('Session', () => {
  setupSessionTests();

  /** An AUTO-mode shell call in the history, denied by the classifier. */
  function setupDeniedShell(hook?: 'PreToolUse' | 'PermissionRequest') {
    const functionCall = {
      id: 'auto-denied',
      name: core.ToolNames.SHELL,
      args: { command: COMMAND },
    };
    const execute = vi.fn();
    mockToolRegistry.getTool.mockReturnValue({
      name: core.ToolNames.SHELL,
      kind: core.Kind.Execute,
      build: (params: Record<string, unknown>) => ({
        params,
        getDefaultPermission: async () => 'ask',
        getConfirmationDetails: async () => ({
          type: 'exec',
          title: 'Need permission',
          command: params['command'],
          rootCommand: 'python',
          onConfirm: vi.fn(),
        }),
        getDescription: () => 'Run command',
        toolLocations: () => [],
        execute,
      }),
    });

    const generateJson = vi.fn();
    // That hook runs only once the original needs a confirmation.
    if (hook === 'PermissionRequest') {
      generateJson.mockRejectedValueOnce(new Error('unavailable'));
    }
    generateJson
      .mockResolvedValueOnce({ shouldBlock: true })
      .mockResolvedValueOnce({
        shouldBlock: true,
        reason: 'not authorized',
        thinking: 'The tool call is not authorized.',
      });

    let denialState: core.AutoModeDenialState = {
      consecutiveBlock: 0,
      consecutiveUnavailable: 0,
      totalBlock: 0,
      totalUnavailable: 0,
    };
    mockConfig.getAutoModeDenialState = vi.fn(() => denialState);
    mockConfig.setAutoModeDenialState = vi.fn((next) => {
      denialState = next;
    });
    mockConfig.getApprovalMode = vi.fn(() => core.ApprovalMode.AUTO);
    mockConfig.getAutoModeSettings = vi.fn(() => ({}));
    mockConfig.getBaseLlmClient = vi.fn().mockReturnValue({ generateJson });
    mockConfig.getCwd = vi.fn(() => '/repo');
    mockConfig.getModel = vi.fn(() => 'test-model');
    mockConfig.getPermissionManager = vi.fn(() => null);
    mockConfig.getDisableAllHooks = vi.fn(() => false);
    mockConfig.getLlmClient = vi.fn().mockReturnValue({
      ...mockLlmClient,
      getHistoryTail: () => [],
      getChat: () =>
        Object.assign(mockChat, {
          getHistoryTailShallow: () => [
            { role: 'model', parts: [{ functionCall }] },
          ],
        }),
    });
    const updatedInput = { command: REPLACEMENT };
    hookBus({
      PreToolUse:
        hook === 'PreToolUse' ? { hookSpecificOutput: { updatedInput } } : {},
      PermissionRequest: allowOutput({ updatedInput }),
    });
    return { execute, functionCall, generateJson };
  }

  async function promptWith(functionCall: FunctionCall) {
    mockChat.sendMessageStream = vi.fn().mockResolvedValue(
      createStreamWithChunks([
        {
          type: core.StreamEventType.CHUNK,
          value: { functionCalls: [functionCall] },
        },
      ]),
    );
    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'run tool' }],
    });
  }

  /** A call restored on resume runs here, not on the scheduler. */
  async function runRestored(functionCall: FunctionCall) {
    const internals = session as unknown as {
      runToolCalls: (
        signal: AbortSignal,
        promptId: string,
        calls: FunctionCall[],
      ) => Promise<unknown>;
    };
    await internals.runToolCalls(new AbortController().signal, 'prompt-1', [
      functionCall,
    ]);
  }

  describe.each([
    ['prompt', promptWith],
    ['restored call', runRestored],
  ])('AUTO denial of a %s', (_route, run) => {
    it.each([
      ['marks the call when its own input is denied', undefined, true],
      ['does not mark it for a PreToolUse replacement', 'PreToolUse', false],
      [
        'does not mark it for a PermissionRequest replacement',
        'PermissionRequest',
        false,
      ],
    ] as const)('%s', async (_label, hook, marked) => {
      const { execute, functionCall, generateJson } = setupDeniedShell(hook);

      await run(functionCall);

      expect(JSON.stringify(generateJson.mock.lastCall)).toContain(
        hook ? 'print(2)' : 'print(1)',
      );
      expect(execute).not.toHaveBeenCalled();
      expect(isAutoDeniedCall(mockConfig, functionCall)).toBe(marked);
    });
  });
});
