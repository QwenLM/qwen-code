/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * What the scheduler shows the AUTO classifier as prior actions (#16496).
 * The session history is read after the model turn that issued the pending
 * call was recorded, so that turn already holds the pending call: it must not
 * be echoed back as an action that already ran. Call IDs are unique only
 * within one chat, so a sub-agent's pending call must not hide a finished
 * session call that happens to share its ID.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Content } from '@google/genai';
import type {
  AnyDeclarativeTool,
  Config,
  ToolCallRequestInfo,
  ToolInvocation,
  ToolRegistry,
  ToolResult,
} from '../index.js';
import { ApprovalMode } from '../index.js';
import {
  runWithAgentChat,
  runWithAgentContext,
} from '../agents/runtime/agent-context.js';
import {
  MOCK_TOOL_GET_CONFIRMATION_DETAILS,
  MOCK_TOOL_GET_DEFAULT_PERMISSION,
  MockTool,
} from '../test-utils/mock-tool.js';
import { content, fnCall, userText } from '../test-utils/model-fixtures.js';
import { ToolNames } from '../tools/tool-names.js';
import { CoreToolScheduler, type ToolCall } from './coreToolScheduler.js';
import type { LlmChat } from './llm-chat.js';

const runSideQueryMock = vi.hoisted(() => vi.fn());
vi.mock('../utils/sideQuery.js', () => ({
  runSideQuery: (...args: unknown[]) => runSideQueryMock(...args),
}));

const PROTECTED_WRITE_COMMAND = "echo '{}' > .qwen/settings.json";

/** AUTO-mode scheduler config whose session history tail is `history`. */
function autoConfig(
  toolRegistry: ToolRegistry,
  history: Content[],
  overrides: Record<string, unknown> = {},
): Config {
  return {
    getSessionId: () => 'test-session-id',
    getUsageStatisticsEnabled: () => true,
    getDebugMode: () => false,
    getApprovalMode: () => ApprovalMode.AUTO,
    getPermissionsAllow: () => [],
    getContentGeneratorConfig: () => ({
      model: 'test-model',
      authType: 'gemini',
    }),
    getShellExecutionConfig: () => ({ terminalWidth: 90, terminalHeight: 30 }),
    storage: { getProjectTempDir: () => '/tmp' },
    getToolRegistry: () => toolRegistry,
    getUseModelRouter: () => false,
    getLlmClient: () => ({ getHistoryTail: () => history }),
    getChatRecordingService: () => undefined,
    getMessageBus: vi.fn().mockReturnValue(undefined),
    getDisableAllHooks: vi.fn().mockReturnValue(true),
    getHookSystem: () => undefined,
    isInteractive: () => true,
    getTargetDir: () => '/repo',
    getCwd: () => '/repo',
    getModel: () => 'test-model',
    getAutoModeSettings: () => ({}),
    getAutoModeDenialState: () => ({
      consecutiveBlock: 0,
      consecutiveUnavailable: 0,
      totalBlock: 0,
      totalUnavailable: 0,
    }),
    setAutoModeDenialState: vi.fn(),
    ...overrides,
  } as unknown as Config;
}

function newScheduler(config: Config) {
  const onAllToolCallsComplete = vi.fn();
  const scheduler = new CoreToolScheduler({
    config,
    onAllToolCallsComplete,
    onToolCallsUpdate: vi.fn(),
    getPreferredEditor: () => 'vscode',
    onEditorClose: vi.fn(),
  });
  return { scheduler, onAllToolCallsComplete };
}

function shellRequest(callId: string, command: string): ToolCallRequestInfo {
  return {
    callId,
    name: ToolNames.SHELL,
    args: { command },
    isClientInitiated: false,
    prompt_id: `prompt-${callId}`,
  };
}

/** Schedules `request` for a shell tool that asks, and waits for the batch. */
async function scheduleAskingShellCall(
  request: ToolCallRequestInfo,
  history: Content[],
): Promise<void> {
  const tool = new MockTool({
    name: ToolNames.SHELL,
    getDefaultPermission: MOCK_TOOL_GET_DEFAULT_PERMISSION,
    getConfirmationDetails: MOCK_TOOL_GET_CONFIRMATION_DETAILS,
  });
  const find = (name: string) => (name === tool.name ? tool : undefined);
  const registry = {
    getTool: find,
    ensureTool: async (name: string) => find(name),
    getToolByName: find,
    getAllToolNames: () => [tool.name],
    getFunctionDeclarations: () => [],
    getAllTools: () => [tool],
  } as unknown as ToolRegistry;
  const { scheduler, onAllToolCallsComplete } = newScheduler(
    autoConfig(registry, history),
  );
  await scheduler.schedule([request], new AbortController().signal);
  await vi.waitFor(() => expect(onAllToolCallsComplete).toHaveBeenCalled());
}

/**
 * Parks a protected shell write in awaiting_approval under AUTO mode with a
 * permission rule allowing it (L4), then runs the sibling auto-approval pass,
 * which still asks the classifier because the path is protected.
 */
async function autoApprovePendingProtectedWrite(
  history: Content[],
): Promise<void> {
  const permissionManager = {
    hasRelevantRules: vi.fn().mockReturnValue(true),
    evaluate: vi.fn().mockResolvedValue('allow'),
    hasMatchingAskRule: vi.fn().mockReturnValue(false),
    findMatchingDenyRule: vi.fn(),
  };
  const registry = {
    getTool: vi.fn().mockReturnValue(undefined),
  } as unknown as ToolRegistry;
  const { scheduler } = newScheduler(
    autoConfig(registry, history, {
      getPermissionManager: () => permissionManager,
    }),
  );
  const request = shellRequest(
    'pending-protected-write',
    PROTECTED_WRITE_COMMAND,
  );
  const internals = scheduler as unknown as {
    toolCalls: ToolCall[];
    autoApproveCompatiblePendingTools: (
      signal: AbortSignal,
      triggeringCallId: string,
      isActive: () => boolean,
    ) => Promise<void>;
  };
  internals.toolCalls = [
    {
      status: 'awaiting_approval',
      request,
      tool: {} as AnyDeclarativeTool,
      invocation: {
        params: request.args,
        getDefaultPermission: vi.fn().mockResolvedValue('ask'),
      } as unknown as ToolInvocation<Record<string, unknown>, ToolResult>,
      startTime: Date.now(),
      confirmationDetails: {
        type: 'exec',
        title: 'Confirm shell command',
        command: PROTECTED_WRITE_COMMAND,
        rootCommand: 'echo',
        onConfirm: vi.fn(),
      },
    },
  ];
  await internals.autoApproveCompatiblePendingTools(
    new AbortController().signal,
    'approved-sibling',
    () => true,
  );
}

/** The transcript text of the last classifier request. */
function lastClassifierRequest(): string {
  return JSON.stringify(runSideQueryMock.mock.calls.at(-1)![1].contents);
}

const SUB_AGENT_FRAMES: Array<
  [string, (run: () => Promise<void>) => Promise<void>]
> = [
  ['an agent frame', (run) => runWithAgentContext('agent-1', run)],
  ['an agent chat frame', (run) => runWithAgentChat({} as LlmChat, run)],
];

describe('CoreToolScheduler AUTO classifier history', () => {
  beforeEach(() => {
    runSideQueryMock.mockReset();
    runSideQueryMock.mockResolvedValue({ shouldBlock: false });
  });

  describe('when scheduling a call', () => {
    it('does not show the pending call as a prior action', async () => {
      const request = shellRequest(
        'auto-pending-echo',
        'git branch -D tmp/spike',
      );

      await scheduleAskingShellCall(request, [
        userText('delete the tmp/spike branch'),
        content('model', fnCall(request.name, request.args, request.callId)),
      ]);

      const sent = lastClassifierRequest();
      expect(sent).toContain('Pending tool call to classify');
      expect(sent).not.toContain('Prior action');
    });

    it.each(SUB_AGENT_FRAMES)(
      'keeps a finished session call whose ID a call in %s repeats',
      async (_frame, inSubAgent) => {
        const request = shellRequest('call_0', 'git branch -D tmp/spike');

        await inSubAgent(() =>
          scheduleAskingShellCall(request, [
            userText('check the repo, then have an agent clean up'),
            content(
              'model',
              fnCall(request.name, { command: 'git status' }, 'call_0'),
            ),
          ]),
        );

        expect(lastClassifierRequest()).toContain(
          `Prior action: ${request.name}`,
        );
      },
    );
  });

  describe('when auto-approving a pending L4 allow', () => {
    it('does not show the pending call as a prior action', async () => {
      await autoApprovePendingProtectedWrite([
        userText('reset my settings'),
        content(
          'model',
          fnCall(
            ToolNames.SHELL,
            { command: PROTECTED_WRITE_COMMAND },
            'pending-protected-write',
          ),
        ),
      ]);

      const sent = lastClassifierRequest();
      expect(sent).toContain('Pending tool call to classify');
      expect(sent).not.toContain('Prior action');
    });

    it('keeps a finished session call whose ID a sub-agent call repeats', async () => {
      await runWithAgentContext('agent-1', () =>
        autoApprovePendingProtectedWrite([
          userText('check the repo, then have an agent reset my settings'),
          content(
            'model',
            fnCall(
              ToolNames.SHELL,
              { command: 'git status' },
              'pending-protected-write',
            ),
          ),
        ]),
      );

      const sent = lastClassifierRequest();
      expect(sent).toContain('Prior action');
      expect(sent).toContain('git status');
    });
  });
});
