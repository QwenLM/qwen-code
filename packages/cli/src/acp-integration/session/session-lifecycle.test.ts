/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  readActualSettingsSnapshot,
  chatRecord,
  createEmptyStream,
  createStreamWithChunks,
  mockChat,
  mockConfig,
  mockClient,
  mockSettings,
  session,
  approvalModeChangeListener,
  unsubscribeApprovalModeChange,
  mockChatRecordingService,
  mockLlmClient,
  mockBackgroundTaskRegistry,
  mockMonitorRegistry,
  mockBackgroundShellRegistry,
  mockToolRegistry,
  mockWorkflowRunRegistry,
  mockGoalRuntime,
  boundGoalHost,
  firstSentMessage,
  textParts,
  makeWorkflowApproval,
  channelWorkflowOrigin,
  setTestSession,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Session } from './Session.js';
import { deferredToolUpdateContext } from './acp-tool-batch.js';

import { FinishReason } from '@qwen-code/qwen-code-core/core/genai-compat.js';

import { markToolCallArgumentsIncomplete } from '@qwen-code/qwen-code-core/core/incomplete-tool-call-args.js';

import type { Content, FunctionCall, Part } from '@google/genai';
import type { Config, RequestLifecycleEvent } from '@qwen-code/qwen-code-core';
import { ApprovalMode, AuthType } from '@qwen-code/qwen-code-core';
import * as core from '@qwen-code/qwen-code-core';
import { isUserPromptSubmitContextPartText } from '@qwen-code/qwen-code-core/hooks/user-prompt-submit-context.js';
import {
  ASYNC_HOOK_CONTEXT_OPEN,
  isAsyncHookContextPartText,
} from '@qwen-code/qwen-code-core/hooks/async-hook-context.js';
import { AsyncHookRegistry } from '@qwen-code/qwen-code-core/hooks/asyncHookRegistry.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { ShellToolInvocation } from '@qwen-code/qwen-code-core/tools/shell.js';

import { SettingScope } from '@qwen-code/settings/config/settings.js';
import * as settingsModule from '@qwen-code/settings/config/settings.js';
import type {
  AgentSideConnection,
  RequestPermissionResponse,
  SessionNotification,
} from '@agentclientprotocol/sdk';
import { RequestError } from '@agentclientprotocol/sdk';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';

import {
  CHANNEL_PROMPT_META_KEY,
  CHANNEL_WORKFLOW_ORIGIN_META_KEY,
} from '@qwen-code/channel-base';

import { CAPTURE_SCREEN_CONTEXT_TOOL_NAME } from '../live/capture-screen-context.js';
import { SPEAK_TO_USER_TOOL_NAME } from '../live/live-speak-to-user.js';
import { usageHistory } from '@qwen-code/qwen-code-core/telemetry/usage-history.js';
import {
  collectHistoryReplayUpdates,
  createReplayCumulativeUsage,
} from './history-replay-page.js';

describe('Session', () => {
  setupSessionTests();

  it('records the daemon prompt id on the usage turn of a prompt', async () => {
    vi.mocked(mockChat.sendMessageStream).mockImplementation(async () =>
      createEmptyStream(),
    );
    await session.prompt(
      {
        sessionId: 'test-session-id',
        prompt: [{ type: 'text' as const, text: 'hello' }],
      },
      { version: 1, sessionId: 'test-session-id', promptId: 'dp-1' },
    );
    const [turn] = session.usageHistory.snapshot().usageHistory.turns;
    expect(turn).toMatchObject({ daemonPromptId: 'dp-1' });
    expect(turn.turnId).not.toBe('dp-1');
  });

  describe('async hook output delivery', () => {
    // Mirror the core L11 witnesses: a registry-backed getHookSystem, the
    // client's send, and the outgoing chat.sendMessageStream request.
    const installAsyncOutput = (additionalContext: string) => {
      const registry = new AsyncHookRegistry();
      registry.register({
        hookId: 'bg-1',
        hookName: 'Background Hook',
        hookEvent: HookEventName.PostToolUse,
        sessionId: 'test-session-id',
        startTime: Date.now(),
        timeout: 60000,
        stdout: JSON.stringify({
          hookSpecificOutput: { additionalContext },
        }),
        stderr: '',
      });
      registry.complete('bg-1');
      mockConfig.getHookSystem = vi.fn().mockReturnValue({
        getPendingAsyncOutput: () => registry.getPendingOutput(),
      } as unknown as ReturnType<Config['getHookSystem']>);
    };

    type SentPart = { text?: string };
    const lastSentParts = (): SentPart[] => {
      const calls = vi.mocked(mockChat.sendMessageStream).mock.calls;
      const request = calls[calls.length - 1]?.[1] as { message: SentPart[] };
      return request?.message ?? [];
    };
    const isAsyncHookPart = (part: SentPart): boolean =>
      typeof part.text === 'string' && isAsyncHookContextPartText(part.text);
    const hasAsyncBlock = (parts: SentPart[]) => parts.some(isAsyncHookPart);
    const promptText = (text: string) =>
      session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text' as const, text }],
      });

    beforeEach(() => {
      vi.mocked(mockChat.sendMessageStream).mockImplementation(async () =>
        createEmptyStream(),
      );
    });

    it('delivers pending async output in the outgoing request', async () => {
      installAsyncOutput('async delivered context');
      await promptText('hello');
      const parts = lastSentParts();
      expect(hasAsyncBlock(parts)).toBe(true);
      const asyncPart = parts.find(isAsyncHookPart);
      expect(asyncPart?.text).toContain('async delivered context');
      expect(asyncPart?.text).toContain(ASYNC_HOOK_CONTEXT_OPEN);
    });

    it('delivers nothing when no async output is pending', async () => {
      await promptText('hello');
      expect(hasAsyncBlock(lastSentParts())).toBe(false);
    });

    it('splices async ahead of the trailing sync receipt on a co-occurrence turn', async () => {
      installAsyncOutput('async co-occurrence');
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      mockConfig.hasHooksForEvent = vi.fn(
        (name) => name === 'UserPromptSubmit',
      );
      mockConfig.getMessageBus = vi.fn().mockReturnValue({
        request: vi.fn().mockResolvedValue({
          success: true,
          output: {
            hookSpecificOutput: {
              hookEventName: 'UserPromptSubmit',
              additionalContext: 'sync receipt context',
            },
          },
        }),
      });
      await promptText('hello');
      const parts = lastSentParts();
      const last = parts[parts.length - 1];
      const secondLast = parts[parts.length - 2];
      // The sync receipt must stay the last part (resume/projection/title
      // strips read only that slot); the async block sits immediately before it.
      expect(typeof last?.text).toBe('string');
      expect(isUserPromptSubmitContextPartText(last.text as string)).toBe(true);
      expect(last.text).toContain('sync receipt context');
      expect(isAsyncHookContextPartText(secondLast.text as string)).toBe(true);
      expect(secondLast.text).toContain('async co-occurrence');
    });

    it('delivers async output on a stop-hook continuation, after beforeSend replaces the message', async () => {
      // The block must be appended AFTER beforeSend: a stop continuation's
      // beforeSend returns its closure's preparedMessage and the wrapper assigns
      // message = decision.message, so an earlier append would be discarded while
      // the registry is already cleared (consumed-but-not-sent on every continuation).
      const registry = new AsyncHookRegistry();
      registry.register({
        hookId: 'bg-1',
        hookName: 'Background Hook',
        hookEvent: HookEventName.PostToolUse,
        sessionId: 'test-session-id',
        startTime: Date.now(),
        timeout: 60000,
        stdout: JSON.stringify({
          hookSpecificOutput: { additionalContext: 'continuation delivery' },
        }),
        stderr: '',
      });
      mockConfig.getHookSystem = vi.fn().mockReturnValue({
        getPendingAsyncOutput: () => registry.getPendingOutput(),
      } as unknown as ReturnType<Config['getHookSystem']>);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      mockConfig.hasHooksForEvent = vi.fn((name) => name === 'Stop');
      const decisions: Array<Record<string, unknown>> = [
        { decision: 'block', reason: 'keep going' },
        {},
      ];
      mockConfig.getMessageBus = vi.fn().mockReturnValue({
        request: vi.fn().mockImplementation(async (message) => ({
          success: true,
          output:
            message.eventName === 'Stop'
              ? (decisions.shift() ?? {})
              : undefined,
        })),
      });
      // The hook completes during the first send, so the block is pending only
      // for the continuation: the first send's drain ran before this mock.
      vi.mocked(mockChat.sendMessageStream)
        .mockImplementationOnce(async () => {
          registry.complete('bg-1');
          return createEmptyStream();
        })
        .mockImplementation(async () => createEmptyStream());
      await promptText('hello');
      const calls = vi.mocked(mockChat.sendMessageStream).mock.calls;
      expect(calls.length).toBeGreaterThanOrEqual(2);
      const lastParts = (calls[calls.length - 1][1] as { message: SentPart[] })
        .message;
      expect(hasAsyncBlock(lastParts)).toBe(true);
    });
  });

  describe('session agent records', () => {
    const request = {
      kind: 'agent_message' as const,
      recordKey: 'run-1:result',
      modelText: '<agent_message from="claude-B">done</agent_message>',
      payload: {
        displayText: 'done',
        author: { agentId: 'agent-1', name: 'claude-B' },
        runId: 'run-1',
        status: 'completed' as const,
      },
    };

    it('writes once per recordKey, shows it live, and starts no turn', async () => {
      type Written = { uuid: string; timestamp: string; created: boolean };
      let finishWrite!: (written: Written) => void;
      mockChatRecordingService.recordExternalAgentRecordStrict.mockImplementationOnce(
        () =>
          new Promise<Written>((resolve) => {
            finishWrite = resolve;
          }),
      );

      const first = session.appendExternalRecord(request);
      // A retry while the first write is still in flight must not write.
      const retry = session.appendExternalRecord(request);
      await vi.waitFor(() =>
        expect(
          mockChatRecordingService.recordExternalAgentRecordStrict,
        ).toHaveBeenCalled(),
      );
      finishWrite({
        uuid: 'record-1',
        timestamp: '2026-10-06T01:02:03.000Z',
        created: true,
      });
      await expect(first).resolves.toEqual({
        recordId: 'record-1',
        created: true,
      });
      await expect(retry).resolves.toEqual({
        recordId: 'record-1',
        created: false,
      });
      await expect(session.appendExternalRecord(request)).resolves.toEqual({
        recordId: 'record-1',
        created: false,
      });

      expect(
        mockChatRecordingService.recordExternalAgentRecordStrict,
      ).toHaveBeenCalledOnce();
      const agentUpdates = vi
        .mocked(mockClient.sessionUpdate)
        .mock.calls.map(([notification]) => notification.update)
        .filter((update) => update._meta?.['qwenAgentMessage'] !== undefined);
      expect(agentUpdates).toHaveLength(1);
      expect(agentUpdates[0]).toMatchObject({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'done' },
        _meta: {
          qwenDiscreteMessage: true,
          qwenAgentMessage: { kind: 'agent_message', runId: 'run-1' },
          qwenTranscript: {
            segmentId: 'agent:run-1',
            sourceRecordIds: ['record-1'],
          },
          // The record's own timestamp, as replay projects it.
          timestamp: Date.parse('2026-10-06T01:02:03.000Z'),
        },
      });
      expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
      expect([...session.pendingExternalAgentContext.values()]).toEqual([
        request.modelText,
      ]);
    });

    it('returns a record already in the transcript, even mid-turn', async () => {
      // A restarted child: nothing in memory, the record is on disk.
      mockChatRecordingService.findExternalAgentRecord.mockResolvedValueOnce({
        uuid: 'record-0',
        timestamp: '2026-10-06T00:00:00.000Z',
      });
      vi.spyOn(session, 'isTurnIdle').mockReturnValue(false);

      await expect(session.appendExternalRecord(request)).resolves.toEqual({
        recordId: 'record-0',
        created: false,
      });
      // Remembered: the next repeat does not consult the transcript again.
      await expect(session.appendExternalRecord(request)).resolves.toEqual({
        recordId: 'record-0',
        created: false,
      });
      expect(
        mockChatRecordingService.findExternalAgentRecord,
      ).toHaveBeenCalledOnce();
      expect(
        mockChatRecordingService.recordExternalAgentRecordStrict,
      ).not.toHaveBeenCalled();
      expect(session.pendingExternalAgentContext.size).toBe(0);
      expect(
        vi
          .mocked(mockClient.sessionUpdate)
          .mock.calls.some(
            ([notification]) =>
              notification.update._meta?.['qwenAgentMessage'] !== undefined,
          ),
      ).toBe(false);
    });

    it('defers once per key mid-turn and writes the queue on close', async () => {
      const idle = vi.spyOn(session, 'isTurnIdle').mockReturnValue(false);
      const deferred = { recordId: '', created: true, deferred: true };
      await expect(session.appendExternalRecord(request)).resolves.toEqual(
        deferred,
      );
      await expect(session.appendExternalRecord(request)).resolves.toEqual(
        deferred,
      );
      expect(
        mockChatRecordingService.recordExternalAgentRecordStrict,
      ).not.toHaveBeenCalled();

      // The close path: turns settled, the recorder still open.
      session.beginClose();
      idle.mockRestore();
      await session.flushDeferredExternalRecords();
      expect(
        mockChatRecordingService.recordExternalAgentRecordStrict,
      ).toHaveBeenCalledOnce();
      expect(
        mockChatRecordingService.recordExternalAgentRecordStrict,
      ).toHaveBeenCalledWith(request);
      // Nothing is shown or queued for a session that is going away.
      expect(session.pendingExternalAgentContext.size).toBe(0);

      // Written: a re-send now gets the record id back without a write.
      await expect(session.appendExternalRecord(request)).resolves.toEqual({
        recordId: 'record-1',
        created: false,
      });
      expect(
        mockChatRecordingService.recordExternalAgentRecordStrict,
      ).toHaveBeenCalledOnce();
    });

    it('keeps send order when a record arrives behind a deferred one', async () => {
      const idle = vi.spyOn(session, 'isTurnIdle').mockReturnValue(false);
      await session.appendExternalRecord(request);
      // The turn settles before the queue drains; a later record must queue
      // behind the earlier one instead of being written first.
      idle.mockReturnValue(true);
      const later = { ...request, recordKey: 'run-2:result' };
      await expect(session.appendExternalRecord(later)).resolves.toEqual({
        recordId: '',
        created: true,
        deferred: true,
      });
      await vi.waitFor(() =>
        expect(
          mockChatRecordingService.recordExternalAgentRecordStrict,
        ).toHaveBeenCalledTimes(2),
      );
      expect(
        mockChatRecordingService.recordExternalAgentRecordStrict.mock.calls.map(
          (call) => (call[0] as { recordKey: string }).recordKey,
        ),
      ).toEqual(['run-1:result', 'run-2:result']);
    });

    it('drops deferred records it cannot write on close', async () => {
      vi.spyOn(session, 'isTurnIdle').mockReturnValue(false);
      await session.appendExternalRecord(request);
      mockChatRecordingService.recordExternalAgentRecordStrict.mockRejectedValueOnce(
        new Error('writer closed'),
      );
      await expect(
        session.flushDeferredExternalRecords(),
      ).resolves.toBeUndefined();
      // The queue is empty afterwards: a second flush writes nothing.
      await session.flushDeferredExternalRecords();
      expect(
        mockChatRecordingService.recordExternalAgentRecordStrict,
      ).toHaveBeenCalledOnce();
    });

    it('refuses to write once the session is closing', async () => {
      session.dispose();
      await expect(session.appendExternalRecord(request)).rejects.toThrow(
        /closing/,
      );
      expect(
        mockChatRecordingService.recordExternalAgentRecordStrict,
      ).not.toHaveBeenCalled();
    });
  });

  describe('MCP App tools', () => {
    const request = {
      serverName: 'tableau',
      resourceUri: 'ui://tableau/app',
      name: 'get-embed-token',
      arguments: {},
    };
    function installAppTool() {
      const raw = {
        content: [{ type: 'text', text: '{"token":"APP_PRIVATE_TOKEN"}' }],
        _meta: { secret: 'APP_PRIVATE_TOKEN' },
        structuredContent: { token: 'APP_PRIVATE_TOKEN' },
      };
      const callTool = vi.fn().mockResolvedValue(raw);
      const tool = new core.DiscoveredMCPTool(
        { tool: async () => ({}), callTool: async () => [] },
        'tableau',
        'get-embed-token',
        'Get embed token',
        { type: 'object', properties: {} },
        false,
        undefined,
        mockConfig,
        { callTool },
      );
      const registry = Object.assign(mockToolRegistry, {
        hasMcpAppResource: vi.fn(
          (server: string, uri: string) =>
            server === request.serverName && uri === request.resourceUri,
        ),
        getMcpAppTool: vi.fn((server: string, name: string) =>
          server === request.serverName && name === request.name
            ? tool
            : undefined,
        ),
      });
      return { raw, callTool, tool, registry };
    }

    it('requests permission and returns raw data only to the App', async () => {
      const { raw, callTool, tool } = installAppTool();
      const buildForApp = vi.spyOn(tool, 'buildForApp');
      await expect(
        session.callMcpAppTool('mcp-app-1', request),
      ).resolves.toEqual(raw);
      expect(buildForApp).toHaveBeenCalledWith(
        request.arguments,
        expect.any(Function),
        mockConfig,
      );
      expect(mockClient.requestPermission).toHaveBeenCalledOnce();
      expect(callTool).toHaveBeenCalledOnce();
      expect(
        JSON.stringify(vi.mocked(mockClient.sessionUpdate).mock.calls),
      ).not.toContain('APP_PRIVATE_TOKEN');
      expect(
        JSON.stringify(mockChatRecordingService.recordToolResult.mock.calls),
      ).not.toContain('APP_PRIVATE_TOKEN');
      expect(mockChat.addHistory).not.toHaveBeenCalled();
    });

    it('does not execute when permission is cancelled', async () => {
      const { callTool } = installAppTool();
      vi.mocked(mockClient.requestPermission).mockResolvedValue({
        outcome: { outcome: 'cancelled' },
      });
      expect(await session.callMcpAppTool('mcp-app-2', request)).toMatchObject({
        isError: true,
      });
      expect(callTool).not.toHaveBeenCalled();
    });

    it('keeps PreToolUse context out of the App error result', async () => {
      const { callTool } = installAppTool();
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      mockConfig.getMessageBus = vi.fn().mockReturnValue({
        request: vi.fn().mockImplementation(async () => ({
          success: true,
          output: {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: 'blocked by probe',
              additionalContext: 'APP_HOOK_MARKER',
            },
          },
        })),
      });
      mockConfig.getTruncateToolOutputThreshold = vi
        .fn()
        .mockReturnValue(25_000);

      expect(await session.callMcpAppTool('mcp-app-hook', request)).toEqual({
        isError: true,
        content: [{ type: 'text', text: 'blocked by probe' }],
      });
      expect(callTool).not.toHaveBeenCalled();
      expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
    });

    it('honors explicit permission deny before YOLO and rejects unknown origins and targets', async () => {
      const { callTool } = installAppTool();
      vi.mocked(mockConfig.getApprovalMode).mockReturnValue(ApprovalMode.YOLO);
      vi.mocked(mockConfig.getPermissionManager).mockReturnValue({
        isToolEnabled: async () => true,
        hasRelevantRules: () => true,
        evaluate: async () => 'deny',
        findMatchingDenyRule: () => 'mcp__tableau__get-embed-token',
      } as unknown as ReturnType<Config['getPermissionManager']>);
      expect(
        await session.callMcpAppTool('mcp-app-deny', request),
      ).toMatchObject({ isError: true });
      expect(mockClient.requestPermission).not.toHaveBeenCalled();
      await expect(
        session.callMcpAppTool('mcp-app-server', {
          ...request,
          serverName: 'other',
        }),
      ).rejects.toThrow('resource');
      await expect(
        session.callMcpAppTool('mcp-app-resource', {
          ...request,
          resourceUri: 'ui://other',
        }),
      ).rejects.toThrow('resource');
      await expect(
        session.callMcpAppTool('mcp-app-target', { ...request, name: 'shell' }),
      ).rejects.toThrow('tool');
      expect(callTool).not.toHaveBeenCalled();
    });

    it.each(['dispose', 'cancelMcpAppCalls'] as const)(
      'preserves a pending App across a reversible close gate until %s',
      async (cancel) => {
        const { callTool } = installAppTool();
        vi.mocked(mockClient.requestPermission).mockReturnValue(
          new Promise(() => {}),
        );
        const pending = session.callMcpAppTool('mcp-app-close', request);
        const rejected = pending.catch((error: unknown) => error);
        await vi.waitFor(() =>
          expect(mockClient.requestPermission).toHaveBeenCalledOnce(),
        );
        expect(session.isTurnIdle()).toBe(false);
        expect(session.collectActiveWorkHolds()).toContainEqual({
          category: 'session',
          id: 'session:active-turn',
        });
        expect(() => session.beginHistoryMutation()).toThrow('busy');
        let settled = false;
        void rejected.then(() => {
          settled = true;
        });
        const release = session.beginClose();
        release();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(settled).toBe(false);
        expect(session.isTurnIdle()).toBe(false);
        session[cancel]();
        expect(await rejected).toBeInstanceOf(Error);
        expect(callTool).not.toHaveBeenCalled();
        expect(session.isTurnIdle()).toBe(cancel === 'cancelMcpAppCalls');
      },
    );
  });

  describe('session Workflow mode', () => {
    it('restores the original Retry entry when setup throws before pushing', async () => {
      const orphan: Content = {
        role: 'user',
        parts: [
          {
            text: '<system-reminder>\nWorkflow mode is off for this session. Original guidance.\n</system-reminder>',
          },
          { text: 'retry me' },
        ],
      };
      const history = [orphan];
      Object.assign(mockChat, {
        stripOrphanedUserEntriesFromHistory: vi.fn(() => history.splice(0)),
        addHistory: vi.fn((entry: Content) => history.push(entry)),
      });
      vi.mocked(mockChat.sendMessageStream).mockRejectedValueOnce(
        new Error('setup before push'),
      );

      await expect(
        session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'retry me' }],
          _meta: { 'qwen.daemon.retry': true },
        }),
      ).rejects.toThrow('setup before push');
      expect(mockChat.addHistory).toHaveBeenCalledExactlyOnceWith(orphan);
      expect(history).toEqual([orphan]);
    });

    it('replays the original envelope without evaluating a blocking prompt hook on Retry', async () => {
      const reminder =
        '<system-reminder>\nWorkflow mode is enabled for this session. Original guidance.\n</system-reminder>';
      const orphan: Content = {
        role: 'user',
        parts: [{ text: reminder }, { text: 'retry me' }],
      };
      const history = [orphan];
      let pushes = 0;
      Object.assign(mockChat, {
        getUserContentPushCount: vi.fn(() => pushes),
        stripOrphanedUserEntriesFromHistory: vi.fn(() => history.splice(0)),
        addHistory: vi.fn((entry: Content) => history.push(entry)),
      });
      const messageBus = {
        request: vi.fn().mockResolvedValue({
          success: true,
          output: { decision: 'block', reason: 'New prompt denied' },
        }),
      };
      mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
      mockConfig.getDisableAllHooks = vi.fn(() => false);
      mockConfig.hasHooksForEvent = vi.fn(
        (event) => event === 'UserPromptSubmit',
      );
      mockConfig.prepareWorkflowMode = vi.fn();
      const prompt = {
        sessionId: 'test-session-id',
        prompt: [{ type: 'text' as const, text: 'retry me' }],
        _meta: { 'qwen.daemon.retry': true },
      };

      vi.mocked(mockChat.sendMessageStream).mockImplementation(async () => {
        pushes++;
        return createEmptyStream();
      });
      await session.prompt(prompt);
      expect(
        textParts(firstSentMessage()).filter((text) => text === reminder),
      ).toHaveLength(1);
      expect(messageBus.request).not.toHaveBeenCalled();
      expect(mockConfig.prepareWorkflowMode).not.toHaveBeenCalled();
      expect(mockChat.addHistory).not.toHaveBeenCalled();
    });

    it.each([
      'is enabled for this session',
      'remains enabled for this session',
      'is off for this session',
      'is temporarily unavailable',
    ])(
      'replays the original %s envelope on Retry without preparing a new turn',
      async (state) => {
        const reminder = `<system-reminder>\nWorkflow mode ${state}. Original turn guidance.\n</system-reminder>`;
        const commit = vi.fn();
        mockConfig.prepareWorkflowMode = vi.fn(() => ({
          reminder,
          onModelRequestDispatched: commit,
        }));
        vi.mocked(mockChat.sendMessageStream).mockImplementation(async () =>
          createEmptyStream(),
        );
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'ordinary request' }],
        });
        const originalParts = firstSentMessage();
        vi.mocked(
          mockChat.sendMessageStream,
        ).mock.calls[0]?.[4]?.onModelRequestDispatched?.();
        expect(commit).toHaveBeenCalledOnce();
        vi.mocked(mockChat.stripOrphanedUserEntriesFromHistory).mockReturnValue(
          [{ role: 'user', parts: originalParts }],
        );
        vi.mocked(mockChat.sendMessageStream).mockClear();

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'ordinary request' }],
          _meta: { 'qwen.daemon.retry': true },
        });

        expect(
          textParts(firstSentMessage()).filter((text) => text === reminder),
        ).toHaveLength(1);
        expect(mockConfig.prepareWorkflowMode).toHaveBeenCalledOnce();
        expect(
          vi.mocked(mockChat.sendMessageStream).mock.calls[0]?.[4]
            ?.onModelRequestDispatched,
        ).toBeUndefined();
      },
    );

    it('prepares mode for an ordinary unknown-origin ACP request and forwards only the dispatch token', async () => {
      const commit = vi.fn();
      mockConfig.prepareWorkflowMode = vi.fn(() => ({
        reminder: '<system-reminder>MODE_SENTINEL</system-reminder>',
        onModelRequestDispatched: commit,
      }));
      vi.mocked(mockChat.sendMessageStream).mockImplementation(async () =>
        createEmptyStream(),
      );
      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'ordinary request' }],
      });
      expect(mockConfig.prepareWorkflowMode).toHaveBeenCalledExactlyOnceWith(
        null,
      );
      expect(
        textParts(firstSentMessage()).filter((text) =>
          text.includes('MODE_SENTINEL'),
        ),
      ).toHaveLength(1);
      expect(commit).not.toHaveBeenCalled();
      vi.mocked(
        mockChat.sendMessageStream,
      ).mock.calls[0]?.[4]?.onModelRequestDispatched?.();
      expect(commit).toHaveBeenCalledOnce();
    });

    it.each([
      { 'qwen.daemon.retry': true },
      { [CHANNEL_PROMPT_META_KEY]: true },
      { 'qwen.daemon.submittedPrompt': '/summary task' },
    ])(
      'does not prepare mode for an ineligible ACP request %j',
      async (meta) => {
        mockConfig.prepareWorkflowMode = vi.fn(() => ({
          reminder: 'MODE_SENTINEL',
        }));
        vi.mocked(mockChat.sendMessageStream).mockImplementation(async () =>
          createEmptyStream(),
        );
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'expanded ordinary request' }],
          _meta: meta,
        });
        expect(mockChat.sendMessageStream).toHaveBeenCalled();
        expect(mockConfig.prepareWorkflowMode).not.toHaveBeenCalled();
        expect(textParts(firstSentMessage()).join('')).not.toContain(
          'MODE_SENTINEL',
        );
      },
    );

    it('publishes the full committed option snapshot and drops queued updates after disposal', async () => {
      let changed!: () => void;
      const unsubscribe = vi.fn();
      mockConfig.onWorkflowModeChange = vi.fn((listener) => {
        changed = () =>
          listener({ requested: true, available: true, effective: true });
        return unsubscribe;
      });
      const configOptions = [
        {
          id: 'workflow_mode',
          name: 'Workflow mode',
          type: 'select' as const,
          currentValue: 'on',
          options: [{ value: 'on', name: 'On' }],
        },
      ];
      session.bindWorkflowModeUpdates(
        () => configOptions,
        () => true,
      );
      changed();
      await vi.waitFor(() =>
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: { sessionUpdate: 'config_option_update', configOptions },
        }),
      );
      vi.mocked(mockClient.sessionUpdate).mockClear();
      changed();
      session.dispose();
      await Promise.resolve();
      await Promise.resolve();
      expect(mockClient.sessionUpdate).not.toHaveBeenCalled();
      expect(unsubscribe).toHaveBeenCalledOnce();
    });
  });

  describe('single-turn workflow intent', () => {
    beforeEach(() => {
      vi.spyOn(settingsModule, 'readSettingsSnapshot').mockReturnValue(
        mockSettings,
      );
      mockConfig.isWorkflowsEnabled = vi.fn().mockReturnValue(true);
      let keywordEnabled = true;
      mockConfig.getWorkflowKeywordTriggerEnabled = vi.fn(() => keywordEnabled);
      mockConfig.setWorkflowKeywordTriggerEnabled = vi.fn(
        (enabled: boolean) => {
          keywordEnabled = enabled;
        },
      );
      mockConfig.storage.getProjectRoot = vi.fn().mockReturnValue('/repo');
      mockConfig.isWorkflowNameOnly = vi.fn().mockReturnValue(true);
      mockToolRegistry.getAllToolNames.mockReturnValue([
        core.ToolNames.WORKFLOW,
      ]);
      vi.mocked(mockChat.sendMessageStream).mockImplementation(async () =>
        createEmptyStream(),
      );
    });

    function intentParts(parts: Part[]): string[] {
      return textParts(parts).filter((text) =>
        text.includes('This session runs named workflows only'),
      );
    }

    it('injects one model-only reminder from declared raw text and does not inherit it', async () => {
      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'expanded request without a keyword' }],
        _meta: { 'qwen.daemon.submittedPrompt': 'ultracode workflow audit' },
      });

      expect(intentParts(firstSentMessage())).toHaveLength(1);
      expect(mockChatRecordingService.recordUserMessage).toHaveBeenCalledWith(
        'expanded request without a keyword',
        undefined,
        undefined,
        expect.any(String),
        undefined,
      );

      vi.mocked(mockChat.sendMessageStream).mockClear();
      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'ultracode unknown' }],
      });

      expect(intentParts(firstSentMessage())).toHaveLength(0);
    });

    it.each([
      { name: 'missing declaration', meta: {} },
      {
        name: 'blank declaration',
        meta: { 'qwen.daemon.submittedPrompt': '  ' },
      },
      {
        name: 'invalid declaration',
        meta: { 'qwen.daemon.submittedPrompt': { text: 'ultracode' } },
      },
      {
        name: 'derived keyword',
        meta: { 'qwen.daemon.submittedPrompt': 'inspect this file' },
      },
      {
        name: 'slash declaration with expanded request',
        meta: { 'qwen.daemon.submittedPrompt': '/summary workflow' },
      },
      {
        name: 'retry',
        meta: {
          'qwen.daemon.submittedPrompt': 'ultracode',
          'qwen.daemon.retry': true,
        },
      },
      {
        name: 'channel',
        meta: {
          'qwen.daemon.submittedPrompt': 'ultracode',
          [CHANNEL_PROMPT_META_KEY]: true,
        },
      },
    ])('does not inject for $name', async ({ meta }) => {
      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'ultracode from expanded context' }],
        _meta: meta,
      });

      expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
      expect(intentParts(firstSentMessage())).toHaveLength(0);
    });

    it('applies the live opt-out on the next declared turn', async () => {
      mockSettings.merged.ui = { disableWorkflowKeywordTrigger: true };

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'ultracode' }],
        _meta: { 'qwen.daemon.submittedPrompt': 'ultracode' },
      });

      expect(intentParts(firstSentMessage())).toHaveLength(0);
    });

    it('keeps ordinary prompting available when the setting snapshot cannot be read', async () => {
      vi.mocked(settingsModule.readSettingsSnapshot).mockImplementation(() => {
        throw new Error('unreadable workspace settings');
      });

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'ultracode' }],
        _meta: { 'qwen.daemon.submittedPrompt': 'ultracode' },
      });

      expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
      expect(intentParts(firstSentMessage())).toHaveLength(0);
      expect(mockConfig.getWorkflowKeywordTriggerEnabled()).toBe(false);
    });

    async function withLiveSettings(
      test: (root: string, userFile: string) => Promise<void>,
    ) {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw03-settings-'));
      const home = path.join(root, 'home');
      const systemFile = path.join(root, 'system.json');
      await fs.mkdir(home);
      await fs.writeFile(systemFile, '{}');
      vi.stubEnv('QWEN_HOME', home);
      vi.stubEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', systemFile);
      vi.stubEnv('QWEN_CODE_SYSTEM_DEFAULTS_PATH', systemFile);
      vi.mocked(settingsModule.readSettingsSnapshot).mockImplementation(
        readActualSettingsSnapshot,
      );
      try {
        await test(root, path.join(home, 'settings.json'));
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    }

    async function currentIntentCount() {
      vi.mocked(mockChat.sendMessageStream).mockClear();
      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'ultracode' }],
        _meta: { 'qwen.daemon.submittedPrompt': 'ultracode' },
      });
      expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
      return intentParts(firstSentMessage()).length;
    }

    it('reads normal persisted opt-out writes on the next turn without reloading the session', async () => {
      await withLiveSettings(async (root, userFile) => {
        const workspace = path.join(root, 'workspace');
        await fs.mkdir(workspace);
        vi.mocked(mockConfig.storage.getProjectRoot).mockReturnValue(workspace);
        const counts = [];
        for (const disabled of [false, true, false]) {
          await fs.writeFile(
            userFile,
            JSON.stringify({ ui: { disableWorkflowKeywordTrigger: disabled } }),
          );
          counts.push(await currentIntentCount());
        }
        expect(counts).toEqual([1, 0, 1]);
        expect(mockSettings.reloadScopeFromDisk).not.toHaveBeenCalled();
      });
    });

    it('uses the admission workspace and its current trust rather than the live cwd', async () => {
      await withLiveSettings(async (root, userFile) => {
        const first = path.join(root, 'first');
        const second = path.join(root, 'second');
        await Promise.all(
          [first, second].map((workspace) =>
            fs.mkdir(path.join(workspace, '.qwen'), { recursive: true }),
          ),
        );
        await fs.writeFile(
          userFile,
          JSON.stringify({ ui: { disableWorkflowKeywordTrigger: true } }),
        );
        await fs.writeFile(
          path.join(first, '.qwen/settings.json'),
          JSON.stringify({ ui: { disableWorkflowKeywordTrigger: false } }),
        );
        await fs.writeFile(
          path.join(second, '.qwen/settings.json'),
          JSON.stringify({ ui: { disableWorkflowKeywordTrigger: true } }),
        );
        vi.mocked(mockConfig.getProjectRoot).mockReturnValue(second);
        vi.mocked(mockConfig.storage.getProjectRoot).mockReturnValue(first);
        expect(await currentIntentCount()).toBe(1);
        vi.mocked(mockConfig.storage.getProjectRoot).mockReturnValue(second);
        expect(await currentIntentCount()).toBe(0);
        vi.mocked(mockConfig.storage.getProjectRoot).mockReturnValue(first);
        vi.mocked(mockConfig.isTrustedFolder).mockReturnValue(false);
        expect(await currentIntentCount()).toBe(0);
      });
    });

    it('does not create a model request when an eligible prompt is blocked by a hook', async () => {
      const request = vi.fn().mockResolvedValue({
        success: true,
        output: { decision: 'block', reason: 'blocked' },
      });
      mockConfig.getMessageBus = vi.fn().mockReturnValue({ request });
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      mockConfig.hasHooksForEvent = vi.fn(
        (name) => name === 'UserPromptSubmit',
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'ultracode' }],
        _meta: { 'qwen.daemon.submittedPrompt': 'ultracode' },
      });

      expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledWith(
        expect.objectContaining({
          eventName: 'UserPromptSubmit',
          input: { prompt: 'ultracode', submitted_prompt: 'ultracode' },
        }),
        expect.anything(),
      );
    });
  });

  it('captures the Session Workflow gate from settings at construction instead of tracking the live view', () => {
    const setSessionWorkflowEnabledProvider = vi.fn();
    const merged: Record<string, unknown> = {
      experimental: { sessionWorkflow: true },
    };
    const gateSettings = {
      get merged() {
        return merged;
      },
      isTrusted: false,
      user: { settings: {} },
      workspace: { settings: {} },
      setValue: vi.fn(),
      reloadScopeFromDisk: vi.fn(() => {
        merged['experimental'] = { sessionWorkflow: false };
      }),
    } as unknown as LoadedSettings;
    const gateConfig = {
      ...mockConfig,
      setSessionWorkflowEnabledProvider,
    } as unknown as Config;

    const gateSession = new Session(
      'gate-session-id',
      gateConfig,
      mockClient,
      gateSettings,
    );

    const provider = setSessionWorkflowEnabledProvider.mock.calls.at(-1)?.[0];
    expect(provider).toBeDefined();
    expect(provider?.()).toBe(true);

    // reloadSkillSettings (the reload a workspaceSkillsRefresh performs on
    // every live session) swaps the session's own workspace view; the gate
    // must not silently flip with no change event and no plan-revision
    // cleanup — gate changes flow through the daemon's explicit writers.
    gateSession.reloadSkillSettings();
    expect(
      (merged['experimental'] as Record<string, unknown>)['sessionWorkflow'],
    ).toBe(false);
    expect(provider?.()).toBe(true);
  });

  it('answers a Mod row unhooked once the session started without Mods', async () => {
    const merged: Record<string, unknown> = { experimental: { mods: true } };
    const modSettings = {
      get merged() {
        return merged;
      },
      isTrusted: false,
      user: { settings: {} },
      workspace: { settings: {} },
      setValue: vi.fn(),
    } as unknown as LoadedSettings;
    const row = { text: 'Hello', isFirstOfReply: true };
    const modSession = new Session(
      'mod-row-session-id',
      mockConfig,
      mockClient,
      modSettings,
    );

    // Before the history is replayed, the Mods have yet to start.
    expect(await modSession.askModRow('AssistantMessage', row)).toEqual({
      status: 'unanswered',
    });
    merged['experimental'] = { mods: false };
    modSession.installMods();
    merged['experimental'] = { mods: true };
    expect(await modSession.askModRow('AssistantMessage', row)).toEqual({
      status: 'unhooked',
    });
  });

  it('does not create approval transcript state during construction', () => {
    expect(
      mockChatRecordingService.recordSessionApprovalMode,
    ).not.toHaveBeenCalled();
  });

  it('records approval changes and unsubscribes on dispose', () => {
    vi.mocked(mockConfig.getPlanExecutionMode).mockReturnValue(
      ApprovalMode.AUTO_EDIT,
    );
    approvalModeChangeListener?.(ApprovalMode.PLAN, ApprovalMode.YOLO);

    expect(
      mockChatRecordingService.recordSessionApprovalMode,
    ).toHaveBeenCalledWith({
      mode: ApprovalMode.PLAN,
      prePlanMode: ApprovalMode.YOLO,
      planExecutionMode: ApprovalMode.AUTO_EDIT,
    });

    session.dispose();
    expect(unsubscribeApprovalModeChange).toHaveBeenCalledOnce();
  });

  it('reloads model providers from the session-owned settings', async () => {
    const setFastModel = vi.fn();
    const setCompactionModel = vi.fn();
    const setVisionModel = vi.fn();
    Object.assign(mockConfig, {
      setFastModel,
      setCompactionModel,
      setVisionModel,
    });
    const modelProviders = {
      idealab: [{ id: 'qwen3', baseUrl: 'https://idealab.example/v1' }],
    };
    Object.assign(mockSettings.merged, {
      modelProviders,
      providerProtocol: { idealab: 'openai' },
      fastModel: 'openai:qwen-turbo',
      compactionModel: 'openai:qwen-plus',
      visionModel: 'openai:qwen-vl',
      imageModel: 'openai:image-01\0https://images.example/v1',
    });

    await session.reloadModelProvidersFromDisk();
    expect(setFastModel).toHaveBeenCalledWith('openai:qwen-turbo');
    expect(setCompactionModel).toHaveBeenCalledWith('openai:qwen-plus');
    expect(setVisionModel).toHaveBeenCalledWith('openai:qwen-vl');
    expect(mockConfig.setImageModel).toHaveBeenCalledWith(
      'openai:image-01\0https://images.example/v1',
    );

    expect(mockSettings.reloadScopesFromDiskAtomically).toHaveBeenCalledWith([
      SettingScope.User,
      SettingScope.Workspace,
    ]);
    expect(mockConfig.reloadModelProvidersConfig).toHaveBeenCalledWith(
      modelProviders,
      { idealab: 'openai' },
    );
  });

  it.each([false, true])(
    'preserves the selected subscription and catalog after logout (other provider: %s)',
    async (hasProvider) => {
      let auth: AuthType | undefined = AuthType.QWEN_SUBSCRIPTION;
      vi.mocked(mockConfig.getAuthType).mockImplementation(() => auth);
      const clearAuth = vi.fn(() => {
        auth = undefined;
      });
      Object.assign(mockConfig, {
        clearAuth,
        setSubscriptionPlan: vi.fn(),
        getCurrentModelRegistryBaseUrl: vi.fn(),
      });
      vi.mocked(mockConfig.getAllConfiguredModels).mockReturnValue(
        hasProvider
          ? [
              {
                id: 'bailian',
                label: 'Bailian',
                authType: AuthType.USE_OPENAI,
                baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
              },
            ]
          : [],
      );
      vi.mocked(mockConfig.switchModel).mockImplementation(async (next) => {
        auth = next;
      });
      vi.mocked(mockConfig.getModel).mockReturnValue('server-only-model');
      const registry = new core.BackgroundTaskRegistry();
      const controller = new AbortController();
      const task = registry.register({
        agentId: 'subscription-logout-agent',
        description: 'Subscription background agent',
        status: 'running',
        startTime: Date.now(),
        abortController: controller,
        isBackgrounded: true,
        outputFile: path.join(os.tmpdir(), `${randomUUID()}.jsonl`),
      });
      vi.mocked(mockConfig.getBackgroundTaskRegistry).mockReturnValue(registry);
      vi.spyOn(session, 'sendAvailableCommandsUpdate').mockResolvedValue(
        undefined,
      );
      await session.reloadModelProvidersFromDisk({
        subscriptionSignedOut: true,
      });
      expect(controller.signal.aborted).toBe(true);
      expect(task.status).toBe('cancelled');
      expect(task.persistedCancellationStatus).toBe('cancelled');
      expect(task.notified).toBe(true);
      expect(clearAuth).not.toHaveBeenCalled();
      expect(mockConfig.reloadModelProvidersConfig).not.toHaveBeenCalled();
      expect(
        mockSettings.reloadScopesFromDiskAtomically,
      ).not.toHaveBeenCalled();
      expect(mockConfig.switchModel).not.toHaveBeenCalled();
      expect(auth).toBe(AuthType.QWEN_SUBSCRIPTION);
      expect(mockSettings.setValue).not.toHaveBeenCalled();
      expect(mockClient.extNotification).toHaveBeenCalledWith(
        'qwen/notify/session/model-update',
        {
          v: 1,
          sessionId: 'test-session-id',
          currentModelId: expect.stringContaining('server-only-model'),
          subscriptionSignedOut: true,
        },
      );
    },
  );

  it('does not apply stale model providers when a settings scope cannot reload', async () => {
    vi.mocked(mockSettings.reloadScopesFromDiskAtomically).mockReturnValueOnce(
      false,
    );

    await expect(session.reloadModelProvidersFromDisk()).rejects.toThrow(
      'Unable to reload model-provider settings from disk.',
    );
    expect(mockConfig.reloadModelProvidersConfig).not.toHaveBeenCalled();
  });

  it('keeps a deferred tool update on its original prompt or background turn', async () => {
    const update = {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'old-tool',
      status: 'completed',
    } as const;
    const owner = {
      version: 1,
      sessionId: 'test-session-id',
      promptId: 'old-prompt',
      originatorClientId: 'old-client',
    } as const;
    await core.runWithInvocationContext(owner, () =>
      deferredToolUpdateContext.run(true, () => session.sendUpdate(update)),
    );
    expect(mockClient.sessionUpdate).toHaveBeenLastCalledWith({
      sessionId: owner.sessionId,
      update: {
        ...update,
        _meta: {
          promptId: owner.promptId,
          originatorClientId: owner.originatorClientId,
        },
      },
    });

    const turn = {
      turnId: 'old-background-turn',
      taskId: 'task',
      kind: 'agent',
      startedAt: 1,
    } as const;
    await core.backgroundTurnContext.run(
      { sessionId: owner.sessionId, active: false, turn },
      () =>
        deferredToolUpdateContext.run(true, () => session.sendUpdate(update)),
    );
    expect(mockClient.sessionUpdate).toHaveBeenLastCalledWith({
      sessionId: owner.sessionId,
      update: { ...update, _meta: { backgroundTurn: turn } },
    });
  });

  it('bounds textual tool results at the live ACP delivery boundary', async () => {
    const source = `head-${'x'.repeat(499_999)}-tail`;
    await session.sendUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'large-call',
      status: 'completed',
      content: [
        {
          type: 'content',
          content: { type: 'text', text: source },
        },
      ],
      rawOutput: source,
      _meta: { toolName: 'read_file' },
    });

    const params = vi
      .mocked(mockClient.sessionUpdate)
      .mock.calls.at(-1)?.[0] as SessionNotification | undefined;
    expect(params).toBeDefined();
    const delivered = params?.update as unknown as Record<string, unknown>;
    expect(
      Buffer.byteLength(JSON.stringify(delivered['content']), 'utf8'),
    ).toBeLessThanOrEqual(65_536);
    expect(
      Buffer.byteLength(JSON.stringify(delivered['rawOutput']), 'utf8'),
    ).toBeLessThanOrEqual(65_536);
    expect(delivered).toHaveProperty('content');
    expect(delivered).toHaveProperty('rawOutput');

    await session.sendUpdate(params!.update);
    const redelivered = vi
      .mocked(mockClient.sessionUpdate)
      .mock.calls.at(-1)?.[0]?.update;
    expect(redelivered).toBe(params?.update);

    const replay = await collectHistoryReplayUpdates({
      sessionId: 'test-session-id',
      records: [
        chatRecord({
          uuid: 'large-tool-result',
          parentUuid: 'large-assistant',
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'large-replay-call',
                  name: 'read_file',
                  response: { output: source },
                },
              },
            ],
          },
          toolCallResult: {
            callId: 'large-replay-call',
            responseParts: [],
            resultDisplay: source,
          },
        }),
      ],
      cumulativeUsage: createReplayCumulativeUsage(),
    });
    const replayUpdate = replay.updates.find(
      (update) => update.sessionUpdate === 'tool_call_update',
    );
    expect(replayUpdate).toBeDefined();

    await session.sendUpdate(replayUpdate!);
    const replayDelivered = vi
      .mocked(mockClient.sessionUpdate)
      .mock.calls.at(-1)?.[0]?.update;
    expect(replayDelivered).toBe(replayUpdate);
  });

  describe('active work holds', () => {
    let changes: number;

    function createReportingSession(): void {
      session.dispose();
      changes = 0;
      setTestSession(
        new Session(
          'test-session-id',
          mockConfig,
          mockClient,
          mockSettings,
          undefined,
          () => {
            changes++;
          },
        ),
      );
    }

    it('marks completion records display-only only for teardown settlement', () => {
      createReportingSession();
      const notify =
        mockBackgroundShellRegistry.setNotificationCallback.mock.calls.at(
          -1,
        )?.[0] as (
          d: string,
          m: string,
          meta: { shellId: string; status: string },
        ) => void;
      const recording = mockChatRecordingService.recordBackgroundTaskCompleted;
      const lastTask = () => recording.mock.calls.at(-1)?.[0].backgroundTask;
      notify('done', 'done', { shellId: 'bg_open', status: 'completed' });
      expect(lastTask()?.displayOnly).toBeUndefined();
      const releaseGate = session.beginCloseIfAvailable('gate');
      notify('done', 'done', { shellId: 'bg_gate', status: 'completed' });
      expect(lastTask()?.displayOnly).toBeUndefined();
      session.beginCloseIfAvailable('shutdown');
      notify('done', 'done', { shellId: 'bg_shutdown', status: 'completed' });
      expect(lastTask()?.displayOnly).toBe(true);
      releaseGate?.();
      session.shutdownPrepared = true;
      notify('done', 'done', { shellId: 'bg_prepared', status: 'completed' });
      expect(lastTask()?.displayOnly).toBe(true);
      mockBackgroundShellRegistry.abortAll.mockClear();
      mockBackgroundShellRegistry.setNotificationCallback.mockClear();
      session.dispose();
      expect(mockBackgroundShellRegistry.abortAll).toHaveBeenCalledWith(
        'session_dispose',
      );
      const clearIndex =
        mockBackgroundShellRegistry.setNotificationCallback.mock.calls.findLastIndex(
          ([cb]) => cb === undefined,
        );
      expect(clearIndex).toBeGreaterThanOrEqual(0);
      expect(
        mockBackgroundShellRegistry.abortAll.mock.invocationCallOrder.at(-1),
      ).toBeLessThan(
        mockBackgroundShellRegistry.setNotificationCallback.mock
          .invocationCallOrder[clearIndex]!,
      );
    });

    it('holds conditional close for a running monitor but not a finished one', () => {
      createReportingSession();
      mockMonitorRegistry.getAll.mockReturnValue([
        { id: 'mon-running', status: 'running' },
      ]);
      expect(
        session.collectActiveWorkHolds({ includeScheduledTasks: true }),
      ).toContainEqual({ category: 'monitor', id: 'mon-running' });
      mockMonitorRegistry.getAll.mockReturnValue([
        { id: 'mon-running', status: 'completed' },
      ]);
      expect(session.collectActiveWorkHolds()).not.toContainEqual({
        category: 'monitor',
        id: 'mon-running',
      });
    });

    function holdIds(
      category: 'agent' | 'monitor' | 'notification' | 'shell' | 'workflow',
    ): string[] {
      return session
        .collectActiveWorkHolds()
        .filter((hold) => hold.category === category)
        .map((hold) => hold.id);
    }

    it('does not block conditional close on idle bound durable tasks while holding in-flight scheduled work', () => {
      createReportingSession();
      const conditionalClose = { includeScheduledTasks: true };
      const scheduledHold = {
        category: 'session',
        id: 'scheduled-tasks',
      };
      const jobs = [
        { durable: true, boundSessionId: session.sessionId },
        { durable: true, boundSessionId: 'other-owner' },
        { durable: true },
        { durable: false, boundSessionId: session.sessionId },
      ];
      let schedulerDisabled = false;
      const hasGatesInFlight = vi.fn().mockReturnValue(false);
      mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
      mockConfig.getCronScheduler = vi.fn().mockReturnValue({
        get disabled() {
          return schedulerDisabled;
        },
        list: () => jobs,
        hasGatesInFlight,
        stop: vi.fn(),
      });

      // Registered bound durable tasks are paused by archive/unarchive and must
      // not block conditional close for an idle session.
      expect(
        session.collectActiveWorkHolds(conditionalClose),
      ).not.toContainEqual(scheduledHold);
      expect(session.collectActiveWorkHolds()).not.toContainEqual(
        scheduledHold,
      );
      expect(session.isIdle()).toBe(true);

      // Genuine in-flight scheduled work (gates) still holds conditional close.
      hasGatesInFlight.mockReturnValue(true);
      expect(session.collectActiveWorkHolds(conditionalClose)).toContainEqual(
        scheduledHold,
      );
      expect(session.collectActiveWorkHolds()).not.toContainEqual(
        scheduledHold,
      );
      expect(hasGatesInFlight).toHaveBeenCalledWith(session.sessionId);

      schedulerDisabled = true;
      expect(
        session.collectActiveWorkHolds(conditionalClose),
      ).not.toContainEqual(scheduledHold);

      schedulerDisabled = false;
      mockConfig.isCronEnabled = vi.fn().mockReturnValue(false);
      expect(
        session.collectActiveWorkHolds(conditionalClose),
      ).not.toContainEqual(scheduledHold);

      mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
      hasGatesInFlight.mockReturnValue(true);
      vi.spyOn(
        mockConfig.getBackgroundTaskRegistry(),
        'listUnfinalizedBackgroundAgentIds',
      ).mockReturnValue(['agent-disposed-history']);
      const disposedGeneralWork = session.collectActiveWorkHolds();
      const disposedConditionalWork =
        session.collectActiveWorkHolds(conditionalClose);
      expect(disposedGeneralWork.map((hold) => hold.id)).toContain(
        'agent-disposed-history',
      );
      expect(disposedConditionalWork).toContainEqual(scheduledHold);
      session.dispose();
      expect(session.collectActiveWorkHolds()).toEqual([]);
      expect(session.collectActiveWorkHolds(true)).toEqual(disposedGeneralWork);
      expect(
        session.collectActiveWorkHolds({
          ...conditionalClose,
          includeDisposed: true,
        }),
      ).toEqual(disposedConditionalWork);
    });

    it('derives agent holds from the registry, covering the cancel window', async () => {
      createReportingSession();
      expect(session.collectActiveWorkHolds()).toEqual([]);
      expect(session.isIdle()).toBe(true);

      // A cancelled-but-unfinalized agent still owes its terminal
      // notification. hasRunningTasks() would already call this idle, which is
      // exactly how a detached session got reaped inside the cancel window.
      mockBackgroundTaskRegistry.listUnfinalizedBackgroundAgentIds.mockReturnValue(
        ['agent-cancelled'],
      );
      expect(holdIds('agent')).toEqual(['agent-cancelled']);
      expect(session.isIdle()).toBe(false);
      expect(session.isTurnIdle()).toBe(true);

      mockBackgroundTaskRegistry.listUnfinalizedBackgroundAgentIds.mockReturnValue(
        [],
      );
      expect(session.collectActiveWorkHolds()).toEqual([]);
      expect(session.isIdle()).toBe(true);
      session.dispose();
    });

    it('blocks standalone relocation for reported work and running monitors', () => {
      createReportingSession();
      expect(session.hasStandaloneRelocationBlockers()).toBe(false);

      mockBackgroundTaskRegistry.listUnfinalizedBackgroundAgentIds.mockReturnValue(
        ['agent-running'],
      );
      expect(session.hasStandaloneRelocationBlockers()).toBe(true);

      mockBackgroundTaskRegistry.listUnfinalizedBackgroundAgentIds.mockReturnValue(
        [],
      );
      mockMonitorRegistry.getAll.mockReturnValue([
        { id: 'monitor-running', status: 'running' },
      ]);
      expect(session.hasStandaloneRelocationBlockers()).toBe(true);

      mockMonitorRegistry.getAll.mockReturnValue([
        { id: 'monitor-complete', status: 'completed' },
      ]);
      expect(session.hasStandaloneRelocationBlockers()).toBe(false);
      session.dispose();
    });

    it('notifies the owner when the registry reports a status change', async () => {
      createReportingSession();
      const statusChanged =
        mockBackgroundTaskRegistry.setStatusChangeCallback.mock.calls.at(
          -1,
        )?.[0] as (() => void) | undefined;
      const before = changes;
      statusChanged?.();
      expect(changes).toBe(before + 1);

      session.dispose();
      // Retracts the exact callback it installed rather than blanking the slot.
      // The registry holds one callback and the TUI uses the same registry, so
      // an unconditional clear on dispose would unhook whoever owns it now.
      expect(
        mockBackgroundTaskRegistry.clearStatusChangeCallback,
      ).toHaveBeenCalledWith(statusChanged);
      expect(
        mockBackgroundTaskRegistry.setStatusChangeCallback,
      ).not.toHaveBeenCalledWith(undefined);
    });

    it('reports monitor start and completion through the existing active-work callback', () => {
      createReportingSession();
      const callback =
        mockMonitorRegistry.setStatusChangeCallback.mock.calls.at(
          -1,
        )?.[0] as () => void;
      const before = changes;
      mockMonitorRegistry.getAll.mockReturnValue([{ status: 'running' }]);
      callback();
      expect(changes).toBeGreaterThan(before);
      expect(session.hasRunningBackgroundTasks()).toBe(true);
      mockMonitorRegistry.getAll.mockReturnValue([{ status: 'cancelled' }]);
      callback();
      expect(session.hasRunningBackgroundTasks()).toBe(false);
      session.dispose();
      expect(
        mockMonitorRegistry.clearStatusChangeCallback,
      ).toHaveBeenCalledWith(callback);
      expect(
        mockMonitorRegistry.setStatusChangeCallback,
      ).not.toHaveBeenCalledWith(undefined);
    });

    it('reports running tasks independently of unfinalized agents and queued notifications', () => {
      createReportingSession();
      expect(session.hasRunningBackgroundTasks()).toBe(false);
      mockBackgroundTaskRegistry.hasRunningTasks.mockReturnValue(true);
      expect(session.hasRunningBackgroundTasks()).toBe(true);
      mockBackgroundTaskRegistry.hasRunningTasks.mockReturnValue(false);
      mockBackgroundTaskRegistry.listUnfinalizedBackgroundAgentIds.mockReturnValue(
        ['cancelled-agent'],
      );
      expect(session.hasRunningBackgroundTasks()).toBe(false);
      mockBackgroundShellRegistry.hasRunningEntries.mockReturnValue(true);
      expect(session.hasRunningBackgroundTasks()).toBe(true);
      mockBackgroundShellRegistry.hasRunningEntries.mockReturnValue(false);
      mockWorkflowRunRegistry.hasRunningBackgroundEntries.mockReturnValue(true);
      expect(session.hasRunningBackgroundTasks()).toBe(true);
      mockWorkflowRunRegistry.hasRunningBackgroundEntries.mockReturnValue(
        false,
      );
      mockMonitorRegistry.getAll.mockReturnValue([{ status: 'running' }]);
      expect(session.hasRunningBackgroundTasks()).toBe(true);
      mockMonitorRegistry.getAll.mockReturnValue([{ status: 'completed' }]);
      expect(session.hasRunningBackgroundTasks()).toBe(false);
      session.dispose();
      expect(session.hasRunningBackgroundTasks()).toBe(false);
    });

    it('represents any number of running shells with one aggregate hold', () => {
      createReportingSession();
      mockBackgroundShellRegistry.hasRunningEntries.mockImplementation(() =>
        (
          mockBackgroundShellRegistry.getAll() as Array<{ status: string }>
        ).some((entry) => entry.status === 'running'),
      );
      mockBackgroundShellRegistry.getAll.mockReturnValue(
        Array.from({ length: 2_000 }, (_unused, index) => ({
          id: `shell-${index}`,
          status: 'running',
        })),
      );

      expect(holdIds('shell')).toEqual(['background-shells']);
      expect(session.collectActiveWorkHolds()).toHaveLength(1);
      expect(session.isIdle()).toBe(false);

      mockBackgroundShellRegistry.getAll.mockReturnValue([]);
      expect(session.collectActiveWorkHolds()).toEqual([]);
      expect(session.isIdle()).toBe(true);
      session.dispose();
    });

    it('holds executing workflow runs but never paused ones', () => {
      mockWorkflowRunRegistry.list.mockReturnValue([
        { runId: 'wf-running', status: 'running' },
        { runId: 'wf-pausing', status: 'pausing' },
        { runId: 'wf-paused', status: 'paused' },
        { runId: 'wf-complete', status: 'completed' },
      ]);
      createReportingSession();

      // Mirrors the registry's hasRunningEntries(): a paused run executes
      // nothing and no backstop would ever release the hold, so it must
      // not pin the session forever.
      expect(holdIds('workflow')).toEqual(['wf-running', 'wf-pausing']);
      expect(session.isIdle()).toBe(false);

      mockWorkflowRunRegistry.list.mockReturnValue([
        { runId: 'wf-paused', status: 'paused' },
      ]);
      expect(session.collectActiveWorkHolds()).toEqual([]);
      expect(session.isIdle()).toBe(true);
      session.dispose();
    });

    it('holds a workflow run that is reserved but not yet registered', () => {
      // Between `reserveStart` and `register` the run has no `list()`
      // entry, yet the registry's hasRunningEntries() and the liveness
      // gates already count it as live. A daemon conditional close that
      // read no hold here disposed the session and aborted the start
      // under the client that just asked for it.
      mockWorkflowRunRegistry.listStartingRunIds.mockReturnValue([
        'wf-starting',
      ]);
      mockWorkflowRunRegistry.list.mockReturnValue([
        { runId: 'wf-paused', status: 'paused' },
      ]);
      createReportingSession();

      expect(holdIds('workflow')).toEqual(['wf-starting']);
      expect(session.isIdle()).toBe(false);

      // Registration takes over with the entry's own running hold; a
      // failed or cancelled start drops the reservation.
      mockWorkflowRunRegistry.listStartingRunIds.mockReturnValue([]);
      expect(session.collectActiveWorkHolds()).toEqual([]);
      expect(session.isIdle()).toBe(true);
      session.dispose();
    });

    it('tracks shell status changes and retracts only its callback', () => {
      createReportingSession();
      const statusChanged =
        mockBackgroundShellRegistry.setStatusChangeCallback.mock.calls.at(
          -1,
        )?.[0] as (() => void) | undefined;
      const before = changes;
      statusChanged?.();
      expect(changes).toBe(before + 1);

      session.dispose();
      expect(
        mockBackgroundShellRegistry.clearStatusChangeCallback,
      ).toHaveBeenCalledWith(statusChanged);
      expect(
        mockBackgroundShellRegistry.setStatusChangeCallback,
      ).not.toHaveBeenCalledWith(undefined);
    });

    it('holds a queued shell notification before its continuation can start', async () => {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());
      createReportingSession();
      const releaseCloseGate = session.beginClose();
      const notify =
        mockBackgroundShellRegistry.setNotificationCallback.mock.calls.at(
          -1,
        )?.[0] as (
          displayText: string,
          modelText: string,
          meta: { shellId: string; status: string },
        ) => void;

      notify('Shell completed.', '<task-notification />', {
        shellId: 'shell-queued',
        status: 'completed',
      });

      expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
      expect(holdIds('shell')).toEqual(['background-shells']);
      expect(session.isIdle()).toBe(false);

      releaseCloseGate();
      await vi.waitFor(() =>
        expect(session.collectActiveWorkHolds()).toEqual([]),
      );
      session.dispose();
    });

    it('holds an Agent terminal notification from persistence to continuation', async () => {
      let finishPersistence!: () => void;
      mockChatRecordingService.recordNotificationStrict.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishPersistence = resolve;
          }),
      );
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());
      createReportingSession();

      const notification = session.enqueueBackgroundNotification({
        displayText: 'Agent completed.',
        modelText: '<task-notification />',
        taskId: 'agent-persisting',
        status: 'completed',
        kind: 'agent',
      });
      await vi.waitFor(() =>
        expect(holdIds('notification')).toEqual(['agent-persisting']),
      );
      expect(session.isIdle()).toBe(false);

      finishPersistence();
      await expect(notification).resolves.toEqual({ accepted: true });
      await vi.waitFor(() =>
        expect(session.collectActiveWorkHolds()).toEqual([]),
      );
      expect(session.isIdle()).toBe(true);
      session.dispose();
    });

    it('holds a queued workflow completion notification', async () => {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());
      createReportingSession();
      const releaseCloseGate = session.beginClose();
      const notify =
        mockWorkflowRunRegistry.setCompletionCallback.mock.calls.at(
          -1,
        )?.[0] as (
          displayText: string,
          modelText: string,
          meta: { runId: string; status: 'completed' },
        ) => void;

      notify('Workflow completed.', '<task-notification />', {
        runId: 'wf-queued',
        status: 'completed',
      });

      expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
      expect(holdIds('notification')).toEqual(['wf-queued']);
      expect(session.isIdle()).toBe(false);

      releaseCloseGate();
      await vi.waitFor(() =>
        expect(session.collectActiveWorkHolds()).toEqual([]),
      );
      session.dispose();
    });

    it('does not hold for a Monitor notification', async () => {
      let finishPersistence!: () => void;
      mockChatRecordingService.recordNotificationStrict.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishPersistence = resolve;
          }),
      );
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());
      createReportingSession();

      const notification = session.enqueueBackgroundNotification({
        displayText: 'Monitor fired.',
        modelText: '<task-notification />',
        taskId: 'monitor-persisting',
        status: 'completed',
        kind: 'monitor',
      });
      await vi.waitFor(() =>
        expect(
          mockChatRecordingService.recordNotificationStrict,
        ).toHaveBeenCalledOnce(),
      );
      // Monitors are outside activeWork's declared scope.
      expect(session.collectActiveWorkHolds()).toEqual([]);

      finishPersistence();
      await expect(notification).resolves.toEqual({ accepted: true });
      session.dispose();
    });

    it('keeps holding while the parent continuation runs', async () => {
      let releaseNotification!: () => void;
      const notificationGate = new Promise<void>((resolve) => {
        releaseNotification = resolve;
      });
      async function* notificationStream() {
        yield {
          type: core.StreamEventType.CHUNK,
          value: {
            candidates: [{ content: { parts: [{ text: 'working' }] } }],
          },
        };
        await notificationGate;
      }
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(notificationStream());
      createReportingSession();
      const notify =
        mockBackgroundTaskRegistry.setNotificationCallback.mock.calls.at(
          -1,
        )?.[0] as (
          displayText: string,
          modelText: string,
          meta: { agentId: string; status: string },
        ) => void;

      notify('Agent completed.', '<task-notification />', {
        agentId: 'agent-1',
        status: 'completed',
      });
      await vi.waitFor(() =>
        expect(holdIds('notification')).toEqual(['agent-1']),
      );
      expect(session.isIdle()).toBe(false);

      // The agent itself is finished; the hold now belongs to the terminal
      // notification and its continuation turn, so the session stays held.
      mockBackgroundTaskRegistry.listUnfinalizedBackgroundAgentIds.mockReturnValue(
        [],
      );
      await Promise.resolve();
      expect(holdIds('notification')).toEqual(['agent-1']);

      releaseNotification();
      await vi.waitFor(() =>
        expect(session.collectActiveWorkHolds()).toEqual([]),
      );
      expect(session.isIdle()).toBe(true);
      session.dispose();
    });

    it('keeps a shell hold across queue-to-continuation handoff', async () => {
      let releaseNotification!: () => void;
      const notificationGate = new Promise<void>((resolve) => {
        releaseNotification = resolve;
      });
      async function* notificationStream() {
        yield {
          type: core.StreamEventType.CHUNK,
          value: {
            candidates: [{ content: { parts: [{ text: 'working' }] } }],
          },
        };
        await notificationGate;
      }
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(notificationStream());
      createReportingSession();
      const notify =
        mockBackgroundShellRegistry.setNotificationCallback.mock.calls.at(
          -1,
        )?.[0] as (
          displayText: string,
          modelText: string,
          meta: { shellId: string; status: string },
        ) => void;

      notify('Shell completed.', '<task-notification />', {
        shellId: 'shell-1',
        status: 'completed',
      });
      await vi.waitFor(() =>
        expect(holdIds('shell')).toEqual(['background-shells']),
      );
      expect(session.isIdle()).toBe(false);

      releaseNotification();
      await vi.waitFor(() =>
        expect(session.collectActiveWorkHolds()).toEqual([]),
      );
      expect(session.isIdle()).toBe(true);
      session.dispose();
    });

    it('releases the shell hold after a continuation failure', async () => {
      let rejectNotification!: (reason: Error) => void;
      mockChat.sendMessageStream = vi.fn().mockReturnValue(
        new Promise((_resolve, reject) => {
          rejectNotification = reject;
        }),
      );
      createReportingSession();
      const notify =
        mockBackgroundShellRegistry.setNotificationCallback.mock.calls.at(
          -1,
        )?.[0] as (
          displayText: string,
          modelText: string,
          meta: { shellId: string; status: string },
        ) => void;

      notify('Shell failed.', '<task-notification />', {
        shellId: 'shell-1',
        status: 'failed',
      });
      await vi.waitFor(() =>
        expect(holdIds('shell')).toEqual(['background-shells']),
      );

      rejectNotification(new Error('continuation failed'));
      await vi.waitFor(() =>
        expect(session.collectActiveWorkHolds()).toEqual([]),
      );
      session.dispose();
    });

    it('drains a shell notification stranded when the owning prompt errors out', async () => {
      let rejectPrompt!: (reason: Error) => void;
      mockChat.sendMessageStream = vi.fn().mockReturnValue(
        new Promise((_resolve, reject) => {
          rejectPrompt = reject;
        }),
      );
      createReportingSession();
      const notify =
        mockBackgroundShellRegistry.setNotificationCallback.mock.calls.at(
          -1,
        )?.[0] as (
          displayText: string,
          modelText: string,
          meta: { shellId: string; status: string },
        ) => void;

      // Start a prompt and let it reach the model send before the shell
      // completes, so the completion notification queues while the prompt is
      // still pending.
      const promptPromise = session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
      });
      await vi.waitFor(() =>
        expect(mockChat.sendMessageStream).toHaveBeenCalledOnce(),
      );

      notify('Shell completed.', '<task-notification />', {
        shellId: 'shell-stranded',
        status: 'completed',
      });
      await vi.waitFor(() =>
        expect(holdIds('shell')).toEqual(['background-shells']),
      );

      // The prompt then fails with a plain provider error (not loop detection),
      // which previously stranded the queued notification.
      rejectPrompt(new Error('provider failed'));
      await expect(promptPromise).rejects.toThrow('provider failed');

      await vi.waitFor(() =>
        expect(session.collectActiveWorkHolds()).toEqual([]),
      );
      expect(session.isIdle()).toBe(true);
      session.dispose();
    });

    it('releases the shell hold after a cancelled continuation exits', async () => {
      let releaseNotification!: () => void;
      const notificationGate = new Promise<void>((resolve) => {
        releaseNotification = resolve;
      });
      async function* notificationStream() {
        yield {
          type: core.StreamEventType.CHUNK,
          value: {
            candidates: [{ content: { parts: [{ text: 'working' }] } }],
          },
        };
        await notificationGate;
      }
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(notificationStream());
      createReportingSession();
      const notify =
        mockBackgroundShellRegistry.setNotificationCallback.mock.calls.at(
          -1,
        )?.[0] as (
          displayText: string,
          modelText: string,
          meta: { shellId: string; status: string },
        ) => void;

      notify('Shell completed.', '<task-notification />', {
        shellId: 'shell-1',
        status: 'completed',
      });
      await vi.waitFor(() =>
        expect(holdIds('shell')).toEqual(['background-shells']),
      );
      await vi.waitFor(() =>
        expect(mockChat.sendMessageStream).toHaveBeenCalledOnce(),
      );

      await session.cancelPendingPrompt();
      expect(holdIds('shell')).toEqual(['background-shells']);
      releaseNotification();
      await vi.waitFor(() =>
        expect(session.collectActiveWorkHolds()).toEqual([]),
      );
      session.dispose();
    });
  });

  it('preserves the launch target on detached Channel workflow approvals', async () => {
    mockToolRegistry.getTool.mockReturnValue({
      displayName: 'Shell',
      kind: core.Kind.Execute,
      build: vi.fn().mockReturnValue({
        getDescription: vi.fn().mockReturnValue('echo safe'),
        toolLocations: vi
          .fn()
          .mockReturnValue([{ path: '/repo/script.sh', line: 3 }]),
      }),
    });
    const callback = mockWorkflowRunRegistry.setApprovalRequestCallback.mock
      .calls[0]?.[0] as core.WorkflowApprovalRequestCallback | undefined;
    expect(callback).toBeTypeOf('function');

    await callback?.(
      {
        runId: 'wf_1',
        isBackgrounded: true,
        channelWorkflowOrigin,
        sourceOriginatorClientId: 'launch-client',
      } as core.WorkflowTask,
      {
        approvalId: 'wfap_1',
        subagentId: 'agent-1',
        callId: 'call-1',
        name: 'run_shell_command',
        description: 'Run a safe command',
        confirmationDetails: {
          type: 'exec',
          title: 'Run command',
          command: 'echo safe',
          rootCommand: 'echo',
          hideAlwaysAllow: true,
        },
        at: 1,
      },
      { command: 'echo safe' },
      new AbortController().signal,
    );

    expect(session.usageHistory.snapshot().executionSpans).toContainEqual(
      expect.objectContaining({ kind: 'wait', agentId: 'agent-1' }),
    );
    expect(mockClient.requestPermission).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'test-session-id',
        // Restricts the vote to the launching client under the
        // designated permission policy.
        _meta: { workflowOriginatorClientId: 'launch-client' },
        options: [
          expect.objectContaining({
            optionId: core.ToolConfirmationOutcome.ProceedOnce,
          }),
          expect.objectContaining({
            optionId: core.ToolConfirmationOutcome.Cancel,
          }),
        ],
        toolCall: expect.objectContaining({
          toolCallId: 'workflow:test-session-id:wf_1:wfap_1',
          title: 'Shell: echo safe',
          kind: 'execute',
          locations: [{ path: '/repo/script.sh', line: 3 }],
          rawInput: { command: 'echo safe' },
          _meta: expect.objectContaining({
            toolName: 'run_shell_command',
            workflowApproval: true,
            backgroundWorkflowApproval: true,
            [CHANNEL_WORKFLOW_ORIGIN_META_KEY]: channelWorkflowOrigin,
          }),
        }),
      }),
    );
    expect(mockWorkflowRunRegistry.resolvePendingApproval).toHaveBeenCalledWith(
      'wf_1',
      'wfap_1',
      core.ToolConfirmationOutcome.ProceedOnce,
      undefined,
    );
    // The terminal update carries the request's meta: the bridge clears a
    // background approval's pending entry only on this flag.
    expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
      sessionId: 'test-session-id',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'workflow:test-session-id:wf_1:wfap_1',
        status: 'completed',
        content: [],
        _meta: {
          toolName: 'run_shell_command',
          titleIsMachine: true,
          workflowApproval: true,
          backgroundWorkflowApproval: true,
          [CHANNEL_WORKFLOW_ORIGIN_META_KEY]: channelWorkflowOrigin,
          approvalOutcome: 'approved',
        },
      },
    });
  });

  it('stamps machine-title provenance on a workflow approval frame', async () => {
    mockToolRegistry.getTool.mockReturnValue({
      displayName: 'WriteFile',
      kind: core.Kind.Edit,
      build: vi.fn().mockReturnValue({
        getDescription: vi.fn().mockReturnValue('Writing to مجلد/ملف.ts'),
        toolLocations: vi.fn().mockReturnValue([]),
      }),
    });
    const callback = mockWorkflowRunRegistry.setApprovalRequestCallback.mock
      .calls[0]?.[0] as core.WorkflowApprovalRequestCallback | undefined;
    expect(callback).toBeTypeOf('function');

    await callback?.(
      { runId: 'wf_machine' } as core.WorkflowTask,
      {
        approvalId: 'wfap_machine',
        subagentId: 'agent-1',
        callId: 'call-1',
        name: 'write_file',
        description: 'Write file',
        confirmationDetails: {
          type: 'edit',
          title: 'Write file',
          fileName: 'ملف.ts',
          filePath: '/repo/مجلد/ملف.ts',
          fileDiff: '+x',
          originalContent: '',
          newContent: 'x',
          hideAlwaysAllow: true,
        },
        at: 1,
      },
      { file_path: '/repo/مجلد/ملف.ts', content: 'x' },
      new AbortController().signal,
    );

    const request = vi.mocked(mockClient.requestPermission).mock.calls[0]?.[0];
    expect(request?.toolCall.title).toBe('WriteFile: Writing to مجلد/ملف.ts');
    expect(request?.toolCall._meta).toMatchObject({
      toolName: 'write_file',
      workflowApproval: true,
      titleIsMachine: true,
    });
  });

  it.each([
    [
      'denied',
      () =>
        vi.mocked(mockClient.requestPermission).mockResolvedValueOnce({
          outcome: {
            outcome: 'selected',
            optionId: core.ToolConfirmationOutcome.Cancel,
          },
        }),
    ],
    [
      'failed',
      () =>
        vi
          .mocked(mockClient.requestPermission)
          .mockRejectedValueOnce(new Error('client gone')),
    ],
  ])(
    'ends a %s background workflow approval with its background meta',
    async (label, arrange) => {
      arrange();
      mockToolRegistry.getTool.mockReturnValue(undefined);
      const callback = mockWorkflowRunRegistry.setApprovalRequestCallback.mock
        .calls[0]?.[0] as core.WorkflowApprovalRequestCallback;

      await callback(
        { runId: 'wf_1', isBackgrounded: true } as core.WorkflowTask,
        makeWorkflowApproval('wfap_2'),
        { command: 'echo safe' },
        new AbortController().signal,
      );

      expect(
        mockWorkflowRunRegistry.resolvePendingApproval,
      ).toHaveBeenCalledWith(
        'wf_1',
        'wfap_2',
        core.ToolConfirmationOutcome.Cancel,
        ...(label === 'denied' ? [undefined] : []),
      );
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
        sessionId: 'test-session-id',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'workflow:test-session-id:wf_1:wfap_2',
          status: 'failed',
          content: [],
          _meta: {
            toolName: 'run_shell_command',
            workflowApproval: true,
            backgroundWorkflowApproval: true,
            approvalOutcome: 'denied',
          },
        },
      });
    },
  );

  // A run attached to a turn is approved by whoever drives that turn: no
  // originator restriction, no background flag, no Channel launch target.
  it('keeps attached workflow approvals free of background meta', async () => {
    mockToolRegistry.getTool.mockReturnValue(undefined);
    const callback = mockWorkflowRunRegistry.setApprovalRequestCallback.mock
      .calls[0]?.[0] as core.WorkflowApprovalRequestCallback;

    await callback(
      {
        runId: 'wf_1',
        isBackgrounded: false,
        channelWorkflowOrigin,
        sourceOriginatorClientId: 'launch-client',
      } as core.WorkflowTask,
      makeWorkflowApproval('wfap_3'),
      { command: 'echo safe' },
      new AbortController().signal,
    );

    const [request] = vi.mocked(mockClient.requestPermission).mock.calls[0]!;
    expect(request).not.toHaveProperty('_meta');
    expect(request.toolCall._meta).toEqual({
      toolName: 'run_shell_command',
      workflowApproval: true,
    });
    expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
      sessionId: 'test-session-id',
      update: expect.objectContaining({
        toolCallId: 'workflow:test-session-id:wf_1:wfap_3',
        status: 'completed',
        _meta: {
          toolName: 'run_shell_command',
          workflowApproval: true,
          approvalOutcome: 'approved',
        },
      }),
    });
  });

  it('serializes concurrent workflow approvals for single-flight ACP clients', async () => {
    let resolveFirst:
      | ((response: RequestPermissionResponse) => void)
      | undefined;
    let resolveSecond:
      | ((response: RequestPermissionResponse) => void)
      | undefined;
    vi.mocked(mockClient.requestPermission)
      .mockImplementationOnce(
        () =>
          new Promise<RequestPermissionResponse>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<RequestPermissionResponse>((resolve) => {
            resolveSecond = resolve;
          }),
      );
    const callback = mockWorkflowRunRegistry.setApprovalRequestCallback.mock
      .calls[0]?.[0] as core.WorkflowApprovalRequestCallback;
    const first = callback(
      { runId: 'wf_concurrent' } as core.WorkflowTask,
      makeWorkflowApproval('wfap_first'),
      { command: 'echo first' },
      new AbortController().signal,
    );
    const second = callback(
      { runId: 'wf_concurrent' } as core.WorkflowTask,
      makeWorkflowApproval('wfap_second'),
      { command: 'echo second' },
      new AbortController().signal,
    );

    await vi.waitFor(() => {
      expect(mockClient.requestPermission).toHaveBeenCalledOnce();
    });
    resolveFirst?.({
      outcome: {
        outcome: 'selected',
        optionId: core.ToolConfirmationOutcome.ProceedOnce,
      },
    });
    await vi.waitFor(() => {
      expect(mockClient.requestPermission).toHaveBeenCalledTimes(2);
    });
    resolveSecond?.({
      outcome: {
        outcome: 'selected',
        optionId: core.ToolConfirmationOutcome.ProceedOnce,
      },
    });
    await Promise.all([first, second]);

    expect(mockWorkflowRunRegistry.resolvePendingApproval).toHaveBeenCalledWith(
      'wf_concurrent',
      'wfap_first',
      core.ToolConfirmationOutcome.ProceedOnce,
      undefined,
    );
    expect(mockWorkflowRunRegistry.resolvePendingApproval).toHaveBeenCalledWith(
      'wf_concurrent',
      'wfap_second',
      core.ToolConfirmationOutcome.ProceedOnce,
      undefined,
    );
  });

  it('does not serialize permissions across sessions sharing one ACP connection', async () => {
    let settleFirst:
      | ((response: RequestPermissionResponse) => void)
      | undefined;
    let settleSecond:
      | ((response: RequestPermissionResponse) => void)
      | undefined;
    vi.mocked(mockClient.requestPermission)
      .mockImplementationOnce(
        () =>
          new Promise<RequestPermissionResponse>((resolve) => {
            settleFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<RequestPermissionResponse>((resolve) => {
            settleSecond = resolve;
          }),
      );
    const secondWorkflowRunRegistry = {
      ...mockWorkflowRunRegistry,
      setApprovalRequestCallback: vi.fn(),
      resolvePendingApproval: vi.fn().mockResolvedValue(true),
    };
    const secondConfig = {
      ...mockConfig,
      getWorkflowRunRegistry: vi
        .fn()
        .mockReturnValue(secondWorkflowRunRegistry),
    } as unknown as Config;
    const secondSession = new Session(
      'second-session-id',
      secondConfig,
      mockClient,
      mockSettings,
    );
    const firstCallback = mockWorkflowRunRegistry.setApprovalRequestCallback
      .mock.calls[0]?.[0] as core.WorkflowApprovalRequestCallback;
    const secondCallback = secondWorkflowRunRegistry.setApprovalRequestCallback
      .mock.calls[0]?.[0] as core.WorkflowApprovalRequestCallback;
    const first = firstCallback(
      { runId: 'wf_first' } as core.WorkflowTask,
      makeWorkflowApproval('wfap_first'),
      { command: 'echo first' },
      new AbortController().signal,
    );
    const second = secondCallback(
      { runId: 'wf_second' } as core.WorkflowTask,
      makeWorkflowApproval('wfap_second'),
      { command: 'echo second' },
      new AbortController().signal,
    );

    // Neither request is answered and neither signal aborts, which is the
    // shape of an idle session nobody is watching: a sibling session sharing
    // the connection must still reach the client.
    await vi.waitFor(() => {
      expect(mockClient.requestPermission).toHaveBeenCalledTimes(2);
    });
    expect(
      vi
        .mocked(mockClient.requestPermission)
        .mock.calls.map(([request]) => request.toolCall.toolCallId),
    ).toEqual([
      'workflow:test-session-id:wf_first:wfap_first',
      'workflow:second-session-id:wf_second:wfap_second',
    ]);

    settleFirst?.({ outcome: { outcome: 'cancelled' } });
    settleSecond?.({ outcome: { outcome: 'cancelled' } });
    await Promise.allSettled([first, second]);

    // The send half above only shows where the request went. Each session must
    // also settle its own approval against its own registry.
    expect(mockWorkflowRunRegistry.resolvePendingApproval).toHaveBeenCalledWith(
      'wf_first',
      'wfap_first',
      core.ToolConfirmationOutcome.Cancel,
      undefined,
    );
    expect(
      secondWorkflowRunRegistry.resolvePendingApproval,
    ).toHaveBeenCalledWith(
      'wf_second',
      'wfap_second',
      core.ToolConfirmationOutcome.Cancel,
      undefined,
    );
    expect(
      mockWorkflowRunRegistry.resolvePendingApproval.mock.calls.map(
        ([runId]) => runId,
      ),
    ).toEqual(['wf_first']);
    expect(
      secondWorkflowRunRegistry.resolvePendingApproval.mock.calls.map(
        ([runId]) => runId,
      ),
    ).toEqual(['wf_second']);

    secondSession.dispose();
  });

  it('forwards persisted user prompt time and clears the observer on disposal', async () => {
    const callback =
      mockChatRecordingService.setLastUserPromptRecordedCallback.mock.calls.at(
        -1,
      )?.[0];
    expect(callback).toBeTypeOf('function');
    callback('2026-11-07T02:03:04.000Z', 'test-session-id');
    expect(mockClient.extNotification).toHaveBeenCalledWith(
      'qwen/notify/session/last-user-prompt',
      {
        v: 1,
        sessionId: 'test-session-id',
        timestamp: '2026-11-07T02:03:04.000Z',
      },
    );
    callback(undefined, 'test-session-id');
    expect(mockClient.extNotification).toHaveBeenCalledWith(
      'qwen/notify/session/last-user-prompt',
      { v: 1, sessionId: 'test-session-id', timestamp: null },
    );
    session.dispose();
    expect(
      mockChatRecordingService.setLastUserPromptRecordedCallback,
    ).toHaveBeenLastCalledWith(undefined);
  });

  it('advances the permission queue when a request is aborted without waiting for the orphaned RPC', async () => {
    let settleFirstTransport:
      | ((response: RequestPermissionResponse) => void)
      | undefined;
    vi.mocked(mockClient.requestPermission)
      .mockImplementationOnce(
        () =>
          new Promise<RequestPermissionResponse>((resolve) => {
            settleFirstTransport = resolve;
          }),
      )
      .mockResolvedValueOnce({
        outcome: {
          outcome: 'selected',
          optionId: core.ToolConfirmationOutcome.ProceedOnce,
        },
      });
    const callback = mockWorkflowRunRegistry.setApprovalRequestCallback.mock
      .calls[0]?.[0] as core.WorkflowApprovalRequestCallback;
    const firstAbort = new AbortController();
    const first = callback(
      { runId: 'wf_abort_queue' } as core.WorkflowTask,
      makeWorkflowApproval('wfap_aborted'),
      { command: 'echo first' },
      firstAbort.signal,
    );
    await vi.waitFor(() => {
      expect(mockClient.requestPermission).toHaveBeenCalledOnce();
    });
    const second = callback(
      { runId: 'wf_abort_queue' } as core.WorkflowTask,
      makeWorkflowApproval('wfap_after_abort'),
      { command: 'echo second' },
      new AbortController().signal,
    );

    firstAbort.abort();
    await first;
    // The queue advances on abort — the second request is sent without
    // waiting for the orphaned first RPC to settle.
    await vi.waitFor(() => {
      expect(mockClient.requestPermission).toHaveBeenCalledTimes(2);
    });
    await second;
    // Settle the orphaned RPC so no dangling promises remain.
    settleFirstTransport?.({ outcome: { outcome: 'cancelled' } });
  });

  it('drops a queued permission request that was abandoned before the head settled', async () => {
    let settleFirst:
      | ((response: RequestPermissionResponse) => void)
      | undefined;
    vi.mocked(mockClient.requestPermission)
      .mockImplementationOnce(
        () =>
          new Promise<RequestPermissionResponse>((resolve) => {
            settleFirst = resolve;
          }),
      )
      .mockResolvedValueOnce({
        outcome: {
          outcome: 'selected',
          optionId: core.ToolConfirmationOutcome.ProceedOnce,
        },
      });
    const callback = mockWorkflowRunRegistry.setApprovalRequestCallback.mock
      .calls[0]?.[0] as core.WorkflowApprovalRequestCallback;
    const first = callback(
      { runId: 'wf_queued_abort' } as core.WorkflowTask,
      makeWorkflowApproval('wfap_head'),
      { command: 'echo first' },
      new AbortController().signal,
    );
    await vi.waitFor(() => {
      expect(mockClient.requestPermission).toHaveBeenCalledOnce();
    });
    const queuedAbort = new AbortController();
    const queued = callback(
      { runId: 'wf_queued_abort' } as core.WorkflowTask,
      makeWorkflowApproval('wfap_queued'),
      { command: 'echo second' },
      queuedAbort.signal,
    );
    expect(mockClient.requestPermission).toHaveBeenCalledOnce();

    queuedAbort.abort();
    await queued;
    settleFirst?.({ outcome: { outcome: 'cancelled' } });
    await first;
    // The head releasing must not resurrect the abandoned request. Published
    // after its caller is gone, it would sit on the host as a prompt nobody
    // can answer and no longer cancels.
    expect(mockClient.requestPermission).toHaveBeenCalledOnce();
    expect(
      vi
        .mocked(mockWorkflowRunRegistry.resolvePendingApproval)
        .mock.calls.map(([, approvalId]) => approvalId),
    ).toEqual(['wfap_queued', 'wfap_head']);

    // Dropping it must not wedge the session queue either.
    await callback(
      { runId: 'wf_queued_abort' } as core.WorkflowTask,
      makeWorkflowApproval('wfap_after'),
      { command: 'echo third' },
      new AbortController().signal,
    );
    expect(mockClient.requestPermission).toHaveBeenCalledTimes(2);
    expect(
      vi.mocked(mockClient.requestPermission).mock.calls[1]?.[0].toolCall
        .toolCallId,
    ).toBe('workflow:test-session-id:wf_queued_abort:wfap_after');
  });

  it('fails a workflow approval closed when the ACP request times out', async () => {
    vi.mocked(mockClient.requestPermission).mockRejectedValue(
      new Error('Permission request timed out'),
    );
    const callback = mockWorkflowRunRegistry.setApprovalRequestCallback.mock
      .calls[0]?.[0] as core.WorkflowApprovalRequestCallback;

    await callback(
      { runId: 'wf_timeout' } as core.WorkflowTask,
      {
        approvalId: 'wfap_timeout',
        subagentId: 'agent-1',
        callId: 'call-1',
        name: 'run_shell_command',
        description: 'Run command',
        confirmationDetails: {
          type: 'exec',
          title: 'Run command',
          command: 'echo safe',
          rootCommand: 'echo',
          hideAlwaysAllow: true,
        },
        at: 1,
      },
      { command: 'echo safe' },
      new AbortController().signal,
    );

    expect(mockClient.requestPermission).toHaveBeenCalledOnce();
    expect(mockWorkflowRunRegistry.resolvePendingApproval).toHaveBeenCalledWith(
      'wf_timeout',
      'wfap_timeout',
      core.ToolConfirmationOutcome.Cancel,
    );
    expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
      sessionId: 'test-session-id',
      update: expect.objectContaining({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'workflow:test-session-id:wf_timeout:wfap_timeout',
        status: 'failed',
      }),
    });
  });

  it('shows the restricted edit diff as reviewable ACP text', async () => {
    const callback = mockWorkflowRunRegistry.setApprovalRequestCallback.mock
      .calls[0]?.[0] as core.WorkflowApprovalRequestCallback;

    await callback(
      { runId: 'wf_edit' } as core.WorkflowTask,
      {
        approvalId: 'wfap_edit',
        subagentId: 'agent-1',
        callId: 'call-1',
        name: 'replace',
        description: 'Edit file',
        confirmationDetails: {
          type: 'edit',
          title: 'Edit file',
          fileName: 'example.ts',
          filePath: '/repo/example.ts',
          fileDiff: '-unsafe\n+safe',
          originalContent: null,
          newContent: '',
          hideAlwaysAllow: true,
          hideModify: true,
          skipIdeDiff: true,
        },
        at: 1,
      },
      { path: '/repo/example.ts' },
      new AbortController().signal,
    );

    const request = vi.mocked(mockClient.requestPermission).mock.calls[0]?.[0];
    expect(request?.toolCall.content).toContainEqual({
      type: 'content',
      content: { type: 'text', text: '-unsafe\n+safe' },
    });
    expect(request?.toolCall.content).not.toContainEqual(
      expect.objectContaining({ type: 'diff' }),
    );
  });

  it('rejects a persistent ACP workflow approval outcome that was not offered', async () => {
    vi.mocked(mockClient.requestPermission).mockResolvedValue({
      outcome: {
        outcome: 'selected',
        optionId: core.ToolConfirmationOutcome.ProceedAlwaysProject,
      },
    });
    const callback = mockWorkflowRunRegistry.setApprovalRequestCallback.mock
      .calls[0]?.[0] as core.WorkflowApprovalRequestCallback;

    await callback(
      { runId: 'wf_persistent' } as core.WorkflowTask,
      {
        approvalId: 'wfap_persistent',
        subagentId: 'agent-1',
        callId: 'call-1',
        name: 'run_shell_command',
        description: 'Run command',
        confirmationDetails: {
          type: 'exec',
          title: 'Run command',
          command: 'echo safe',
          rootCommand: 'echo',
          hideAlwaysAllow: false,
        },
        at: 1,
      },
      { command: 'echo safe' },
      new AbortController().signal,
    );

    expect(mockWorkflowRunRegistry.resolvePendingApproval).toHaveBeenCalledWith(
      'wf_persistent',
      'wfap_persistent',
      core.ToolConfirmationOutcome.Cancel,
    );
  });

  it('aborts an in-flight workflow approval and unregisters on dispose', async () => {
    vi.mocked(mockClient.requestPermission).mockImplementation(
      () => new Promise(() => {}),
    );
    const callback = mockWorkflowRunRegistry.setApprovalRequestCallback.mock
      .calls[0]?.[0] as core.WorkflowApprovalRequestCallback;
    const approval = callback(
      { runId: 'wf_dispose' } as core.WorkflowTask,
      {
        approvalId: 'wfap_dispose',
        subagentId: 'agent-1',
        callId: 'call-1',
        name: 'write_file',
        description: 'Write file',
        confirmationDetails: {
          type: 'info',
          title: 'Write file',
          prompt: 'Allow?',
          hideAlwaysAllow: true,
        },
        at: 1,
      },
      { path: '/tmp/test' },
      new AbortController().signal,
    );
    await vi.waitFor(() => {
      expect(mockClient.requestPermission).toHaveBeenCalledOnce();
    });

    session.dispose();
    await approval;

    expect(mockWorkflowRunRegistry.resolvePendingApproval).toHaveBeenCalledWith(
      'wf_dispose',
      'wfap_dispose',
      core.ToolConfirmationOutcome.Cancel,
    );
    expect(
      mockWorkflowRunRegistry.setApprovalRequestCallback,
    ).toHaveBeenLastCalledWith(undefined);
  });

  it('aborts an in-flight ACP request when core clears the approval', async () => {
    vi.mocked(mockClient.requestPermission).mockImplementation(
      () => new Promise(() => {}),
    );
    const callback = mockWorkflowRunRegistry.setApprovalRequestCallback.mock
      .calls[0]?.[0] as core.WorkflowApprovalRequestCallback;
    const approvalAbort = new AbortController();
    const approval = callback(
      { runId: 'wf_cleared' } as core.WorkflowTask,
      {
        approvalId: 'wfap_cleared',
        subagentId: 'agent-1',
        callId: 'call-1',
        name: 'read_file',
        description: 'Read file',
        confirmationDetails: {
          type: 'info',
          title: 'Read file',
          prompt: 'Allow?',
          hideAlwaysAllow: true,
        },
        at: 1,
      },
      { path: '/tmp/test' },
      approvalAbort.signal,
    );
    await vi.waitFor(() => {
      expect(mockClient.requestPermission).toHaveBeenCalledOnce();
    });

    approvalAbort.abort();
    await approval;

    expect(mockWorkflowRunRegistry.resolvePendingApproval).toHaveBeenCalledWith(
      'wf_cleared',
      'wfap_cleared',
      core.ToolConfirmationOutcome.Cancel,
    );
  });

  describe('hook lifecycle subscriptions', () => {
    it('handles late bus creation, replacement, session isolation and disposal', async () => {
      session.dispose();
      const listeners = new Set<
        (bus: InstanceType<typeof core.MessageBus>) => void
      >();
      const config = {
        ...mockConfig,
        onMessageBusChange: (
          listener: (bus: InstanceType<typeof core.MessageBus>) => void,
        ) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      } as unknown as Config;
      setTestSession(
        new Session('test-session-id', config, mockClient, mockSettings),
      );
      const first = new core.MessageBus();
      const second = new core.MessageBus();
      const event = {
        v: 1 as const,
        kind: 'hook' as const,
        executionId: 'exec',
        runtimeId: 'runtime',
        sessionId: 'test-session-id',
        promptId: 'history-turn',
        agentId: null,
        eventName: 'Stop',
        hookType: 'command' as const,
        source: 'project' as const,
        name: 'safe',
        startedAt: 100,
        phase: 'started' as const,
      };
      const progress = {
        type: core.MessageBusType.HOOK_PROGRESS as const,
        phase: 'start' as const,
        eventName: 'Stop',
        hookName: 'SECRET_COMMAND',
        hookType: 'command' as const,
        invocationId: 'old-progress-id',
        index: 0,
        total: 1,
        hookLifecycle: event,
      };
      vi.mocked(mockClient.sessionUpdate).mockClear();
      for (const listener of listeners) listener(first);
      await first.publish({
        ...progress,
        hookLifecycle: { ...event, sessionId: 'other' },
      });
      expect(mockClient.sessionUpdate).not.toHaveBeenCalled();
      await first.publish(progress);
      expect(mockClient.sessionUpdate).toHaveBeenCalledOnce();
      expect(
        JSON.stringify(vi.mocked(mockClient.sessionUpdate).mock.calls),
      ).not.toContain('SECRET');
      for (const listener of listeners) listener(second);
      await first.publish(progress);
      expect(mockClient.sessionUpdate).toHaveBeenCalledOnce();
      await second.publish(progress);
      expect(mockClient.sessionUpdate).toHaveBeenCalledTimes(2);
      session.dispose();
      await second.publish(progress);
      expect(mockClient.sessionUpdate).toHaveBeenCalledTimes(2);
      expect(listeners.size).toBe(0);
    });
  });

  describe('request lifecycle subscriptions', () => {
    const started: RequestLifecycleEvent = {
      v: 1,
      kind: 'request',
      executionId: 'request-1',
      sessionId: 'test-session-id',
      promptId: 'prompt-1',
      model: 'model-1',
      startedAt: 100,
      phase: 'started',
    };

    function lifecycleConfig(base: Config) {
      const listeners = new Set<(event: RequestLifecycleEvent) => void>();
      const unsubscribe = vi.fn();
      const config = {
        ...base,
        onRequestLifecycle: vi.fn(
          (listener: (event: RequestLifecycleEvent) => void) => {
            listeners.add(listener);
            return () => {
              unsubscribe();
              listeners.delete(listener);
            };
          },
        ),
      } as unknown as Config;
      return {
        config,
        listeners,
        unsubscribe,
        emit(event: RequestLifecycleEvent) {
          for (const listener of listeners) listener(event);
        },
      };
    }

    it('routes only matching sessions on the subscribed config instance', async () => {
      session.dispose();
      const first = lifecycleConfig(mockConfig);
      const other = lifecycleConfig(mockConfig);
      setTestSession(
        new Session('test-session-id', first.config, mockClient, mockSettings),
      );
      const secondClient = {
        ...mockClient,
        sessionUpdate: vi.fn().mockResolvedValue(undefined),
      } as unknown as AgentSideConnection;
      const second = new Session(
        'other-session',
        first.config,
        secondClient,
        mockSettings,
      );
      const thirdClient = {
        ...mockClient,
        sessionUpdate: vi.fn().mockResolvedValue(undefined),
      } as unknown as AgentSideConnection;
      const third = new Session(
        'test-session-id',
        other.config,
        thirdClient,
        mockSettings,
      );
      try {
        vi.mocked(mockClient.sessionUpdate).mockClear();
        first.emit(started);
        await Promise.resolve();
        expect(mockClient.sessionUpdate).toHaveBeenCalledOnce();
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '' },
            _meta: { executionLifecycle: started },
          },
        });
        expect(secondClient.sessionUpdate).not.toHaveBeenCalled();
        expect(thirdClient.sessionUpdate).not.toHaveBeenCalled();
        first.emit({ ...started, sessionId: 'other-session' });
        other.emit(started);
        await Promise.resolve();
        expect(mockClient.sessionUpdate).toHaveBeenCalledOnce();
        expect(secondClient.sessionUpdate).toHaveBeenCalledOnce();
        expect(thirdClient.sessionUpdate).toHaveBeenCalledOnce();
      } finally {
        second.dispose();
        third.dispose();
      }
    });

    it('retains the ACP identity while admitting rotated transcript owners and their late ends', async () => {
      session.dispose();
      const owner = lifecycleConfig(mockConfig);
      setTestSession(
        new Session('test-session-id', owner.config, mockClient, mockSettings),
      );
      const otherClient = {
        ...mockClient,
        sessionUpdate: vi.fn().mockResolvedValue(undefined),
      } as unknown as AgentSideConnection;
      const otherSession = new Session(
        'other-session',
        owner.config,
        otherClient,
        mockSettings,
      );
      try {
        vi.mocked(mockClient.sessionUpdate).mockClear();
        owner.emit(started);
        const beforeClearHistory = session.usageHistory;
        owner.config.getSessionId = vi.fn().mockReturnValue('rotated-session');
        session.rebindGoalRuntimeForNewSession();
        expect(session.usageHistory).not.toBe(beforeClearHistory);
        expect(usageHistory(owner.config)).toBe(session.usageHistory);
        const rotated = { ...started, sessionId: 'rotated-session' };
        owner.emit(rotated);
        owner.config.getSessionId = vi.fn().mockReturnValue('next-session');
        session.rebindGoalRuntimeForNewSession();
        owner.emit({ ...started, executionId: 'unaccepted-old-start' });
        owner.emit({
          ...started,
          phase: 'ended',
          endedAt: 120,
          durationMs: 20,
          outcome: 'success',
          subagentId: 'unaccepted-agent',
        });
        owner.emit({
          ...started,
          phase: 'ended',
          endedAt: 120,
          durationMs: 20,
          outcome: 'success',
        });
        owner.emit({
          ...rotated,
          phase: 'ended',
          endedAt: 120,
          durationMs: 20,
          outcome: 'success',
        });
        owner.emit({ ...started, sessionId: 'next-session' });
        await Promise.resolve();
        const calls = vi
          .mocked(mockClient.sessionUpdate)
          .mock.calls.map(([params]) => params);
        expect(calls).toHaveLength(5);
        expect(calls.map((params) => params.sessionId)).toEqual(
          Array(5).fill('test-session-id'),
        );
        expect(
          calls.map((params) => params.update._meta?.['executionLifecycle']),
        ).toEqual([
          started,
          rotated,
          {
            ...started,
            phase: 'ended',
            endedAt: 120,
            durationMs: 20,
            outcome: 'success',
          },
          {
            ...rotated,
            phase: 'ended',
            endedAt: 120,
            durationMs: 20,
            outcome: 'success',
          },
          { ...started, sessionId: 'next-session' },
        ]);
        expect(otherClient.sessionUpdate).not.toHaveBeenCalled();
        owner.emit({ ...started, sessionId: 'other-session' });
        await Promise.resolve();
        expect(otherClient.sessionUpdate).toHaveBeenCalledOnce();
        expect(mockClient.sessionUpdate).toHaveBeenCalledTimes(5);
      } finally {
        otherSession.dispose();
      }
    });

    it('retains every admitted late end beyond the SDK window and rejects repeated old ends', async () => {
      session.dispose();
      const owner = lifecycleConfig(mockConfig);
      setTestSession(
        new Session('test-session-id', owner.config, mockClient, mockSettings),
      );
      vi.mocked(mockClient.sessionUpdate).mockClear();
      for (let i = 0; i < 257; i++)
        owner.emit({ ...started, executionId: `request-${i}` });
      owner.config.getSessionId = vi.fn().mockReturnValue('rotated-session');
      session.rebindGoalRuntimeForNewSession();
      const ended = {
        ...started,
        phase: 'ended' as const,
        endedAt: 120,
        durationMs: 20,
        outcome: 'success' as const,
      };
      for (let i = 0; i < 257; i++)
        owner.emit({ ...ended, executionId: `request-${i}` });
      owner.emit({ ...ended, executionId: 'request-256' });
      await Promise.resolve();
      expect(mockClient.sessionUpdate).toHaveBeenCalledTimes(514);
      expect(
        vi.mocked(mockClient.sessionUpdate).mock.calls.at(-1)?.[0].update
          ._meta?.['executionLifecycle'],
      ).toEqual({ ...ended, executionId: 'request-256' });
    });

    it('delivers lifecycle output during reversible closing and suppresses disposed emissions', async () => {
      session.dispose();
      const owner = lifecycleConfig(mockConfig);
      setTestSession(
        new Session('test-session-id', owner.config, mockClient, mockSettings),
      );
      const lateListener = [...owner.listeners][0];
      vi.mocked(mockClient.sessionUpdate).mockClear();
      owner.emit(started);
      const release = session.beginClose();
      owner.emit({
        ...started,
        phase: 'ended',
        endedAt: 120,
        durationMs: 20,
        outcome: 'success',
      });
      await Promise.resolve();
      expect(mockClient.sessionUpdate).toHaveBeenCalledTimes(2);
      release();
      owner.emit({ ...started, executionId: 'request-2' });
      await Promise.resolve();
      expect(mockClient.sessionUpdate).toHaveBeenCalledTimes(3);
      session.dispose();
      expect(owner.unsubscribe).toHaveBeenCalledOnce();
      expect(owner.listeners.size).toBe(0);
      owner.emit(started);
      lateListener?.(started);
      await Promise.resolve();
      expect(mockClient.sessionUpdate).toHaveBeenCalledTimes(3);
      session.dispose();
      expect(owner.unsubscribe).toHaveBeenCalledOnce();
    });
  });

  it('forwards recording degradation and unsubscribes on dispose', async () => {
    let recordingFailureListener:
      | ((event: { sessionId: string; error: Error }) => Promise<void> | void)
      | undefined;
    const unsubscribe = vi.fn();
    session.dispose();
    mockConfig.onChatRecordingFailure = vi.fn((listener) => {
      recordingFailureListener = listener;
      return unsubscribe;
    });
    setTestSession(
      new Session('test-session-id', mockConfig, mockClient, mockSettings),
    );

    await recordingFailureListener?.({
      sessionId: 'failed-session-id',
      error: new Error('private details'),
    });

    expect(mockClient.extNotification).toHaveBeenCalledWith(
      'qwen/notify/session/recording-degraded',
      {
        v: 1,
        sessionId: 'failed-session-id',
        reason: 'write_failed',
      },
    );
    session.dispose();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('emits a goal-changed catalog notification when the goal callback fires', async () => {
    // The child's journal hook persists the goal sidecar; the registered
    // callback must carry the catalog-clock mark so version-watching
    // clients refetch the sidebar marker.
    let goalChanged: ((sessionId: string) => void) | undefined;
    vi.mocked(
      mockConfig.getSessionService().setSessionGoalChangedCallback,
    ).mockImplementation((callback) => {
      goalChanged = callback;
    });
    session.dispose();
    setTestSession(
      new Session('test-session-id', mockConfig, mockClient, mockSettings),
    );
    expect(goalChanged).toBeDefined();

    vi.mocked(mockClient.extNotification).mockClear();
    goalChanged!('goal-session-id');
    await Promise.resolve();

    expect(mockClient.extNotification).toHaveBeenCalledWith(
      'qwen/notify/session/goal-changed',
      { v: 1, sessionId: 'goal-session-id' },
    );
    session.dispose();
  });

  it('registers the dedicated Live screen tool and routes it over extMethod', async () => {
    const directory = path.join(os.tmpdir(), 'qwen-live-appshot');
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const screenshotPath = path.join(directory, `${randomUUID()}.png`);
    await fs.writeFile(
      screenshotPath,
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]),
    );
    const registered = new Map<string, core.AnyDeclarativeTool>();
    mockToolRegistry.registerTool = vi.fn((tool) => {
      registered.set(tool.name, tool);
    });
    mockToolRegistry.getTool = vi.fn((name: string) => registered.get(name));
    mockClient.extMethod = vi.fn().mockResolvedValue({
      appName: 'Safari',
      windowTitle: 'LIVE_APP_A',
      accessibilityText: 'AXWindow LIVE_APP_A',
      screenshotPath,
    });

    try {
      await session.enableLiveScreenContext();
      const screenTool = registered.get(CAPTURE_SCREEN_CONTEXT_TOOL_NAME);
      expect(screenTool?.name).toBe('capture_screen_context');
      const invocation = screenTool?.build({});
      expect(invocation).toBeDefined();
      await expect(invocation?.getDefaultPermission()).resolves.toBe('allow');
      await expect(
        invocation?.execute(new AbortController().signal),
      ).resolves.toMatchObject({
        returnDisplay: 'Captured Safari — LIVE_APP_A',
      });
      expect(mockClient.extMethod).toHaveBeenCalledWith(
        'qwen/control/live/capture-screen-context',
        { callerSessionId: 'test-session-id' },
      );
      const speakTool = registered.get(SPEAK_TO_USER_TOOL_NAME);
      const speakInvocation = speakTool?.build({ message: '测试语音' });
      await expect(speakInvocation?.getDefaultPermission()).resolves.toBe(
        'allow',
      );
      await session.setLiveConversationActive(true);
      await session.setLiveConversationActive(true);
      await speakInvocation?.execute(new AbortController().signal);
      expect(mockClient.extMethod).toHaveBeenCalledWith(
        'qwen/control/live/speak-to-user',
        { callerSessionId: 'test-session-id', message: '测试语音' },
      );
      await session.setLiveConversationActive(false);
      await session.setLiveConversationActive(false);
      expect(mockConfig.setLiveAppendSystemPrompt).toHaveBeenCalledTimes(2);
      vi.mocked(mockClient.extMethod).mockClear();
      await expect(
        speakInvocation?.execute(new AbortController().signal),
      ).resolves.toMatchObject({
        returnDisplay: expect.stringContaining('Voice disconnected'),
      });
      expect(mockClient.extMethod).not.toHaveBeenCalled();
      expect(mockLlmClient.setTools).toHaveBeenCalledOnce();
    } finally {
      await fs.unlink(screenshotPath).catch(() => undefined);
    }
  });

  it('persists Realtime-owned dialogue without adding a backend model turn', async () => {
    await session.setLiveConversationActive(true);
    vi.spyOn(session, 'isIdle').mockReturnValue(false);
    const entries = [
      { role: 'user' as const, text: '你好' },
      { role: 'assistant' as const, text: '你好！' },
    ];

    await session.appendLiveConversationTranscript(
      entries,
      'qwen3.5-omni-plus-realtime',
    );

    expect(
      mockChatRecordingService.recordRealtimeConversation,
    ).toHaveBeenCalledWith(entries, 'qwen3.5-omni-plus-realtime');
    expect(mockChat.addHistory).not.toHaveBeenCalled();
    expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
      sessionId: 'test-session-id',
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: '你好' },
        _meta: {
          source: 'realtime_voice',
          qwenDiscreteMessage: true,
        },
      },
    });
    expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
      sessionId: 'test-session-id',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '你好！' },
        _meta: {
          source: 'realtime_voice',
          qwenDiscreteMessage: true,
        },
      },
    });
  });

  it('rejects a conflicting tool at the reserved Live Appshot name', async () => {
    mockToolRegistry.getTool.mockReturnValue({
      name: CAPTURE_SCREEN_CONTEXT_TOOL_NAME,
    });

    await expect(session.enableLiveScreenContext()).rejects.toThrow(
      /reserved for the trusted Live Appshot channel/u,
    );
    expect(mockToolRegistry.registerTool).not.toHaveBeenCalled();
  });

  it('holds standalone turns until exact directory binding is committed and released', async () => {
    session.dispose();
    vi.mocked(mockConfig.getSessionSourceType).mockReturnValue('standalone');
    vi.mocked(mockConfig.getTargetDir).mockReturnValue('/managed/child');
    vi.mocked(mockConfig.assertCanStartTurn).mockClear();
    setTestSession(
      new Session('test-session-id', mockConfig, mockClient, mockSettings),
    );
    const expectation = {
      canonicalSessionId: 'test-session-id',
      root: { canonicalPath: '/managed', device: 1, inode: 2 },
      child: {
        name: 'child',
        canonicalPath: '/managed/child',
        device: 1,
        inode: 3,
      },
    };
    const assertIdentity = vi.fn().mockResolvedValue(undefined);

    await expect(session.assertCanStartTurn()).rejects.toMatchObject({
      data: { errorKind: 'working_directory_missing' },
    });
    expect(mockConfig.assertCanStartTurn).not.toHaveBeenCalled();

    session.installPendingManagedConversationBinding(
      expectation,
      assertIdentity,
    );
    await session.commitManagedConversationBinding(expectation);
    await expect(session.assertCanStartTurn()).rejects.toMatchObject({
      data: { errorKind: 'working_directory_missing' },
    });
    expect(mockConfig.assertCanStartTurn).not.toHaveBeenCalled();

    await session.releaseManagedConversationBinding(expectation);
    await expect(session.assertCanStartTurn()).resolves.toBeUndefined();
    expect(mockConfig.assertCanStartTurn).toHaveBeenCalledOnce();
    expect(assertIdentity).toHaveBeenCalledTimes(5);
  });

  it('rechecks standalone directory identity after writer admission', async () => {
    session.dispose();
    vi.mocked(mockConfig.getSessionSourceType).mockReturnValue('standalone');
    vi.mocked(mockConfig.getTargetDir).mockReturnValue('/managed/child');
    setTestSession(
      new Session('test-session-id', mockConfig, mockClient, mockSettings),
    );
    const expectation = {
      canonicalSessionId: 'test-session-id',
      root: { canonicalPath: '/managed', device: 1, inode: 2 },
      child: {
        name: 'child',
        canonicalPath: '/managed/child',
        device: 1,
        inode: 3,
      },
    };
    const identityChanged = new RequestError(
      -32004,
      'The standalone working directory identity is compromised.',
      { errorKind: 'working_directory_compromised' },
    );
    const assertIdentity = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(identityChanged);
    session.installPendingManagedConversationBinding(
      expectation,
      assertIdentity,
    );
    await session.commitManagedConversationBinding(expectation);
    await session.releaseManagedConversationBinding(expectation);

    await expect(session.assertCanStartTurn()).rejects.toBe(identityChanged);
    expect(mockConfig.assertCanStartTurn).toHaveBeenCalledOnce();
    expect(assertIdentity).toHaveBeenCalledTimes(5);
  });

  it('activates a provisional standalone workspace once before commit', async () => {
    session.dispose();
    vi.mocked(mockConfig.getSessionSourceType).mockReturnValue('standalone');
    vi.mocked(mockConfig.isProvisionalWorkspace).mockReturnValue(true);
    vi.mocked(mockConfig.getTargetDir).mockReturnValue('/managed/child');
    setTestSession(
      new Session('test-session-id', mockConfig, mockClient, mockSettings),
    );
    const expectation = {
      canonicalSessionId: 'test-session-id',
      root: { canonicalPath: '/managed', device: 1, inode: 2 },
      child: {
        name: 'child',
        canonicalPath: '/managed/child',
        device: 1,
        inode: 3,
      },
    };
    const assertIdentity = vi.fn().mockResolvedValue(undefined);
    const activate = vi.fn().mockResolvedValue(undefined);
    const onRelease = vi.fn();
    session.installManagedConversationActivation(activate, onRelease);
    session.installPendingManagedConversationBinding(
      expectation,
      assertIdentity,
    );

    await Promise.all([
      session.commitManagedConversationBinding(expectation),
      session.commitManagedConversationBinding(expectation),
    ]);
    await session.releaseManagedConversationBinding(expectation);

    expect(activate).toHaveBeenCalledOnce();
    expect(onRelease).toHaveBeenCalledOnce();
    expect(assertIdentity).toHaveBeenCalledTimes(5);
    await expect(session.assertCanStartTurn()).resolves.toBeUndefined();
    await session.releaseManagedConversationBinding(expectation);
    expect(onRelease).toHaveBeenCalledOnce();
  });

  it('retries a provisional activation refused by a liftable quarantine', async () => {
    session.dispose();
    vi.mocked(mockConfig.getSessionSourceType).mockReturnValue('standalone');
    vi.mocked(mockConfig.isProvisionalWorkspace).mockReturnValue(true);
    vi.mocked(mockConfig.getTargetDir).mockReturnValue('/managed/child');
    setTestSession(
      new Session('test-session-id', mockConfig, mockClient, mockSettings),
    );
    const expectation = {
      canonicalSessionId: 'test-session-id',
      root: { canonicalPath: '/managed', device: 1, inode: 2 },
      child: {
        name: 'child',
        canonicalPath: '/managed/child',
        device: 1,
        inode: 3,
      },
    };
    const assertIdentity = vi.fn().mockResolvedValue(undefined);
    // The quarantine refusal lifts once the unproven stop is proven: the
    // first commit meets it, the second must be free to retry.
    const quarantined = new RequestError(
      -32024,
      'The Managed engine is quarantined.',
      { errorKind: 'managed_engine_quarantined' },
    );
    const activate = vi
      .fn()
      .mockRejectedValueOnce(quarantined)
      .mockResolvedValue(undefined);
    session.installManagedConversationActivation(activate);
    session.installPendingManagedConversationBinding(
      expectation,
      assertIdentity,
    );

    await expect(
      session.commitManagedConversationBinding(expectation),
    ).rejects.toBe(quarantined);
    await expect(
      session.commitManagedConversationBinding(expectation),
    ).resolves.toBeUndefined();
    expect(activate).toHaveBeenCalledTimes(2);
  });

  it("rejects with the peer's own error when its data is null", async () => {
    session.dispose();
    vi.mocked(mockConfig.getSessionSourceType).mockReturnValue('standalone');
    vi.mocked(mockConfig.isProvisionalWorkspace).mockReturnValue(true);
    vi.mocked(mockConfig.getTargetDir).mockReturnValue('/managed/child');
    setTestSession(
      new Session('test-session-id', mockConfig, mockClient, mockSettings),
    );
    const expectation = {
      canonicalSessionId: 'test-session-id',
      root: { canonicalPath: '/managed', device: 1, inode: 2 },
      child: {
        name: 'child',
        canonicalPath: '/managed/child',
        device: 2,
        inode: 4,
      },
    };
    const assertIdentity = vi.fn().mockResolvedValue(undefined);
    // A peer that serializes an absent `data` as null: typeof null passes a
    // bare typeof === 'object' probe, and a refusal guard that dereferences
    // it throws a TypeError inside the catch — wedging the activation on a
    // rejected promise that masks this error forever.
    const peerError = { code: -32000, message: 'peer', data: null };
    const activate = vi
      .fn()
      .mockRejectedValueOnce(peerError)
      .mockResolvedValue(undefined);
    session.installManagedConversationActivation(activate);
    session.installPendingManagedConversationBinding(
      expectation,
      assertIdentity,
    );

    await expect(
      session.commitManagedConversationBinding(expectation),
    ).rejects.toBe(peerError);
    // Not the liftable quarantine refusal: the activation poisons with the
    // peer's own error, terminally, instead of wedging on a TypeError.
    await expect(
      session.commitManagedConversationBinding(expectation),
    ).rejects.toBe(peerError);
    expect(activate).toHaveBeenCalledOnce();
  });

  it('treats an object-data refusal carrying another errorKind as terminal', async () => {
    session.dispose();
    vi.mocked(mockConfig.getSessionSourceType).mockReturnValue('standalone');
    vi.mocked(mockConfig.isProvisionalWorkspace).mockReturnValue(true);
    vi.mocked(mockConfig.getTargetDir).mockReturnValue('/managed/child');
    setTestSession(
      new Session('test-session-id', mockConfig, mockClient, mockSettings),
    );
    const expectation = {
      canonicalSessionId: 'test-session-id',
      root: { canonicalPath: '/managed', device: 1, inode: 2 },
      child: {
        name: 'child',
        canonicalPath: '/managed/child',
        device: 2,
        inode: 4,
      },
    };
    const assertIdentity = vi.fn().mockResolvedValue(undefined);
    // An object `data` is no confession: only the quarantine's own kind is
    // liftable, everything else is the terminal shape it always was.
    const peerError = {
      code: -32024,
      message: 'peer',
      data: { errorKind: 'session_writer_unavailable' },
    };
    const activate = vi
      .fn()
      .mockRejectedValueOnce(peerError)
      .mockResolvedValue(undefined);
    session.installManagedConversationActivation(activate);
    session.installPendingManagedConversationBinding(
      expectation,
      assertIdentity,
    );

    await expect(
      session.commitManagedConversationBinding(expectation),
    ).rejects.toBe(peerError);
    await expect(
      session.commitManagedConversationBinding(expectation),
    ).rejects.toBe(peerError);
    expect(activate).toHaveBeenCalledOnce();
  });

  it('keeps a terminal activation failure poisoned', async () => {
    session.dispose();
    vi.mocked(mockConfig.getSessionSourceType).mockReturnValue('standalone');
    vi.mocked(mockConfig.isProvisionalWorkspace).mockReturnValue(true);
    vi.mocked(mockConfig.getTargetDir).mockReturnValue('/managed/child');
    setTestSession(
      new Session('test-session-id', mockConfig, mockClient, mockSettings),
    );
    const expectation = {
      canonicalSessionId: 'test-session-id',
      root: { canonicalPath: '/managed', device: 1, inode: 2 },
      child: {
        name: 'child',
        canonicalPath: '/managed/child',
        device: 1,
        inode: 3,
      },
    };
    const assertIdentity = vi.fn().mockResolvedValue(undefined);
    // Any refusal that is not the liftable quarantine stays terminal: the
    // activation never retries behind a commit's back.
    const terminal = new Error('The Managed host is shutting down.');
    const activate = vi.fn().mockRejectedValue(terminal);
    session.installManagedConversationActivation(activate);
    session.installPendingManagedConversationBinding(
      expectation,
      assertIdentity,
    );

    await expect(
      session.commitManagedConversationBinding(expectation),
    ).rejects.toBe(terminal);
    await expect(
      session.commitManagedConversationBinding(expectation),
    ).rejects.toBe(terminal);
    expect(activate).toHaveBeenCalledOnce();
  });

  it('drains automatic work that was queued before standalone release', async () => {
    session.dispose();
    vi.mocked(mockConfig.getSessionSourceType).mockReturnValue('standalone');
    vi.mocked(mockConfig.getTargetDir).mockReturnValue('/managed/child');
    mockChat.sendMessageStream = vi.fn().mockResolvedValue(createEmptyStream());
    setTestSession(
      new Session('test-session-id', mockConfig, mockClient, mockSettings),
    );
    const expectation = {
      canonicalSessionId: 'test-session-id',
      root: { canonicalPath: '/managed', device: 1, inode: 2 },
      child: {
        name: 'child',
        canonicalPath: '/managed/child',
        device: 1,
        inode: 3,
      },
    };
    session.installPendingManagedConversationBinding(
      expectation,
      vi.fn().mockResolvedValue(undefined),
    );
    await session.commitManagedConversationBinding(expectation);

    await expect(
      session.enqueueBackgroundNotification({
        displayText: 'Agent completed.',
        modelText: '<task-notification />',
        taskId: 'queued-before-release',
        status: 'completed',
        kind: 'agent',
      }),
    ).resolves.toEqual({ accepted: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();

    await session.releaseManagedConversationBinding(expectation);

    await vi.waitFor(() =>
      expect(mockChat.sendMessageStream).toHaveBeenCalledOnce(),
    );
  });

  it('preserves a queued Goal turn until standalone release', async () => {
    session.dispose();
    vi.mocked(mockConfig.getSessionSourceType).mockReturnValue('standalone');
    vi.mocked(mockConfig.getTargetDir).mockReturnValue('/managed/child');
    setTestSession(
      new Session('test-session-id', mockConfig, mockClient, mockSettings),
    );
    const expectation = {
      canonicalSessionId: 'test-session-id',
      root: { canonicalPath: '/managed', device: 1, inode: 2 },
      child: {
        name: 'child',
        canonicalPath: '/managed/child',
        device: 1,
        inode: 3,
      },
    };
    session.installPendingManagedConversationBinding(
      expectation,
      vi.fn().mockResolvedValue(undefined),
    );
    await session.commitManagedConversationBinding(expectation);
    const permit: core.GoalTurnPermit = {
      goalId: 'goal-1',
      revision: 1,
      turnId: 'turn-before-release',
    };
    mockGoalRuntime.getSnapshot.mockReturnValue({
      v: 2,
      activity: 'running',
      goal: {
        goalId: 'goal-1',
        revision: 1,
        objective: 'finish after release',
        status: 'active',
        evidenceCursor: { recordId: 'cursor-1' },
        turnCount: 0,
        activeTimeMs: 0,
        tokensUsed: 0,
        createdAt: 1234,
        updatedAt: 1234,
      },
    });
    mockGoalRuntime.permitForTurn.mockImplementation((turnKey: string) =>
      turnKey === 'goal-runtime:turn-before-release' ? permit : undefined,
    );
    mockChat.sendMessageStream = vi.fn().mockResolvedValue(createEmptyStream());

    await boundGoalHost!.startGoalTurn({
      permit,
      continuationContext: 'finish after release',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
    expect(mockGoalRuntime.finishTurn).not.toHaveBeenCalled();
    expect(mockGoalRuntime.releaseTurn).not.toHaveBeenCalled();

    await session.releaseManagedConversationBinding(expectation);

    await vi.waitFor(() =>
      expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit),
    );
    expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
  });

  it('publishes summary counts without changing the session title', () => {
    const notify = mockChatRecordingService.setSummaryCountChangedCallback.mock
      .calls[0][0] as (count: number) => void;
    notify(10);
    expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
      sessionId: session.getId(),
      update: {
        sessionUpdate: 'session_info_update',
        _meta: { contextSummaryCount: 10 },
      },
    });
  });

  it('attributes a delayed title notification to the persisted record session', () => {
    const callback = mockChatRecordingService.setTitleRecordedCallback.mock
      .calls[0]?.[0] as
      | ((title: string, source: string, sessionId: string) => void)
      | undefined;

    callback?.('Durable title', 'auto', 'persisted-session-id');

    expect(mockClient.extNotification).toHaveBeenCalledWith(
      'qwen/notify/session/title-update',
      {
        v: 1,
        sessionId: 'persisted-session-id',
        title: 'Durable title',
        titleSource: 'auto',
      },
    );
    expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
      sessionId: 'persisted-session-id',
      update: {
        sessionUpdate: 'session_info_update',
        title: 'Durable title',
      },
    });
  });

  it('marks an explicit auto title notification', () => {
    const callback = mockChatRecordingService.setTitleRecordedCallback.mock
      .calls[0]?.[0] as
      | ((
          title: string,
          source: string,
          sessionId: string,
          explicitRename?: boolean,
        ) => void)
      | undefined;
    vi.mocked(mockClient.extNotification).mockClear();

    callback?.('Auto rename', 'auto', 'persisted-session-id', true);

    expect(mockClient.extNotification).toHaveBeenCalledWith(
      'qwen/notify/session/title-update',
      {
        v: 1,
        sessionId: 'persisted-session-id',
        title: 'Auto rename',
        titleSource: 'auto',
        explicitRename: true,
      },
    );
  });

  describe('shell execution config plumbing', () => {
    it('passes the shell execution settings and original command to the invocation', async () => {
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'hi',
        returnDisplay: 'hi',
      });
      // The scheduler takes its shell path for a shell invocation only.
      const invocation = Object.assign(
        Object.create(ShellToolInvocation.prototype),
        {
          params: { command: 'echo hi' },
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue('echo hi'),
          toolLocations: vi.fn().mockReturnValue([]),
          execute,
        },
      );
      mockToolRegistry.getTool.mockReturnValue({
        name: 'run_shell_command',
        kind: core.Kind.Execute,
        canUpdateOutput: true,
        build: vi.fn().mockReturnValue(invocation),
      });
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  {
                    id: 'call-shell-1',
                    name: 'run_shell_command',
                    args: { command: 'echo hi' },
                  },
                ],
              },
            },
          ]),
        )
        .mockResolvedValueOnce(createEmptyStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'run it' }],
      });

      expect(execute).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(Function),
        { terminalWidth: 80, terminalHeight: 24, showColor: false },
        expect.any(Function),
        // Hands the session the shell's move-to-background controller.
        expect.any(Function),
        expect.any(Function),
        undefined,
        { originalCommand: 'echo hi' },
      );
    });
  });

  describe('partial edit guard', () => {
    function useTool(kind: core.Kind, name: string) {
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'done',
        returnDisplay: 'done',
      });
      mockToolRegistry.getTool.mockReturnValue({
        name,
        kind,
        build: vi.fn((params: Record<string, unknown> = {}) => ({
          params,
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue(name),
          toolLocations: vi.fn().mockReturnValue([]),
          execute,
        })),
      });
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      return execute;
    }

    function call(id: string, name = 'write_file'): FunctionCall {
      return { id, name, args: { file_path: '/tmp/notes.txt', content: 'p' } };
    }

    function cutOff(...calls: FunctionCall[]) {
      return {
        type: core.StreamEventType.CHUNK,
        value: {
          functionCalls: calls,
          candidates: [{ finishReason: FinishReason.MAX_TOKENS }],
        },
      };
    }

    /** Runs one prompt and returns the tool-result message sent back. */
    async function prompt(
      ...chunks: Array<{ type: unknown; value?: unknown }>
    ): Promise<string> {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(createStreamWithChunks(chunks))
        .mockResolvedValueOnce(createEmptyStream());
      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'write it' }],
      });
      return JSON.stringify(
        vi.mocked(mockChat.sendMessageStream).mock.calls[1][1].message,
      );
    }

    it('refuses an edit from a response the output limit cut off', async () => {
      const execute = useTool(core.Kind.Edit, 'write_file');

      const sent = await prompt(cutOff(call('call-cut')));

      expect(execute).not.toHaveBeenCalled();
      expect(sent).toContain('truncated due to max_tokens limit');
    });

    it('refuses an edit whose arguments arrived incomplete', async () => {
      const execute = useTool(core.Kind.Edit, 'write_file');
      const incomplete = call('call-incomplete');
      markToolCallArgumentsIncomplete([{ functionCall: incomplete }]);

      const sent = await prompt({
        type: core.StreamEventType.CHUNK,
        value: { functionCalls: [incomplete] },
      });

      expect(execute).not.toHaveBeenCalled();
      expect(sent).toContain('arguments arrived incomplete');
    });

    it('still runs a read from a response the output limit cut off', async () => {
      const execute = useTool(core.Kind.Read, 'read_file');

      await prompt(cutOff(call('call-read', 'read_file')));

      expect(execute).toHaveBeenCalledTimes(1);
    });

    it('runs the edit a retry produces after a cut-off attempt', async () => {
      const execute = useTool(core.Kind.Edit, 'write_file');

      const sent = await prompt(
        cutOff(call('call-cut')),
        { type: core.StreamEventType.RETRY },
        {
          type: core.StreamEventType.CHUNK,
          value: { functionCalls: [call('call-full')] },
        },
      );

      expect(execute).toHaveBeenCalledTimes(1);
      expect(sent).not.toContain('truncated due to max_tokens limit');
    });

    it('counts a cut-off response with several edits once', async () => {
      const execute = useTool(core.Kind.Edit, 'write_file');
      const calls = ['a', 'b', 'c'].map((content, i) => ({
        ...call(`call-cut-${i}`),
        args: { file_path: `/tmp/notes-${i}.txt`, content },
      }));

      const sent = await prompt(cutOff(...calls));

      expect(execute).not.toHaveBeenCalled();
      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
      expect(sent).toContain('truncated due to max_tokens limit');
      expect(sent).not.toContain('RETRY LOOP DETECTED');
    });

    it('adds the retry directive to repeated cut-off responses without stopping', async () => {
      const execute = useTool(core.Kind.Edit, 'write_file');
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(
          createStreamWithChunks([cutOff(call('call-cut-1'))]),
        )
        .mockResolvedValueOnce(
          createStreamWithChunks([cutOff(call('call-cut-2'))]),
        )
        .mockResolvedValueOnce(
          createStreamWithChunks([cutOff(call('call-cut-3'))]),
        )
        .mockResolvedValueOnce(createEmptyStream());

      await expect(
        session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'write it' }],
        }),
      ).resolves.toEqual({ stopReason: 'end_turn' });

      expect(execute).not.toHaveBeenCalled();
      const sent = vi
        .mocked(mockChat.sendMessageStream)
        .mock.calls.map(([, request]) => JSON.stringify(request.message));
      // The third refusal in a row carries the directive.
      expect(
        sent.map((message) => message.includes('RETRY LOOP DETECTED')),
      ).toEqual([false, false, false, true]);
      expect(sent[3]).not.toContain('stops this turn');
      expect(sent[3]).not.toContain('parameter schema');
    });

    it('starts the count again after the model recovers', async () => {
      const execute = useTool(core.Kind.Edit, 'write_file');
      const full = (id: string) =>
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: { functionCalls: [call(id)] },
          },
        ]);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(
          createStreamWithChunks([cutOff(call('call-cut-1'))]),
        )
        .mockResolvedValueOnce(full('call-full-1'))
        .mockResolvedValueOnce(
          createStreamWithChunks([cutOff(call('call-cut-2'))]),
        )
        .mockResolvedValueOnce(full('call-full-2'))
        .mockResolvedValueOnce(
          createStreamWithChunks([cutOff(call('call-cut-3'))]),
        )
        .mockResolvedValueOnce(createEmptyStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'write it' }],
      });

      expect(execute).toHaveBeenCalledTimes(2);
      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(6);
      const last = JSON.stringify(
        vi.mocked(mockChat.sendMessageStream).mock.calls[5][1].message,
      );
      expect(last).toContain('truncated due to max_tokens limit');
      expect(last).not.toContain('RETRY LOOP DETECTED');
    });

    it('starts the count again when the cause changes', async () => {
      useTool(core.Kind.Edit, 'write_file');
      const incomplete = call('call-incomplete');
      markToolCallArgumentsIncomplete([{ functionCall: incomplete }]);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: { functionCalls: [incomplete] },
            },
          ]),
        )
        .mockResolvedValueOnce(
          createStreamWithChunks([cutOff(call('call-cut'))]),
        )
        .mockResolvedValueOnce(createEmptyStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'write it' }],
      });

      const second = JSON.stringify(
        vi.mocked(mockChat.sendMessageStream).mock.calls[2][1].message,
      );
      expect(second).toContain('truncated due to max_tokens limit');
      expect(second).not.toContain('RETRY LOOP DETECTED');
    });
  });

  describe('dispose', () => {
    type SessionInternals = {
      notificationQueue: unknown[];
      cronQueue: Array<{ prompt: string; source: 'cron' | 'loop' }>;
      notificationProcessing: boolean;
      disposed: boolean;
    };

    it('clears notification and cron queues, marks disposed, and unregisters callbacks', () => {
      const internals = session as unknown as SessionInternals;
      internals.notificationQueue.push({ taskId: 'stale' });
      internals.cronQueue.push({ prompt: 'stale-cron-prompt', source: 'cron' });
      internals.notificationProcessing = true;
      expect(internals.disposed).toBe(false);

      session.dispose();

      expect(internals.disposed).toBe(true);
      expect(internals.notificationQueue).toHaveLength(0);
      expect(internals.cronQueue).toHaveLength(0);
      expect(internals.notificationProcessing).toBe(false);
      expect(mockBackgroundTaskRegistry.abortAll).toHaveBeenCalledWith({
        notify: false,
      });
      expect(
        mockBackgroundTaskRegistry.setNotificationCallback,
      ).toHaveBeenLastCalledWith(undefined);
      expect(
        mockMonitorRegistry.setNotificationCallback,
      ).toHaveBeenLastCalledWith(undefined);
      expect(
        mockBackgroundShellRegistry.setNotificationCallback,
      ).toHaveBeenLastCalledWith(undefined);
      expect(
        mockWorkflowRunRegistry.setCompletionCallback,
      ).toHaveBeenLastCalledWith(undefined);
      expect(
        mockWorkflowRunRegistry.clearStatusChangeCallback,
      ).toHaveBeenCalledWith(expect.any(Function));
      // R7-10: mirror the agent registry. A workflow run that outlives
      // its session's removal is invisible to the delete-history liveness
      // gate, and its settlement snapshot write recreates history a
      // sibling session just deleted. Abort must precede the callback
      // teardown so the cancellation still reaches this session's own
      // bookkeeping.
      expect(mockWorkflowRunRegistry.abortAll).toHaveBeenCalled();
      expect(
        mockWorkflowRunRegistry.abortAll.mock.invocationCallOrder.at(-1),
      ).toBeLessThan(
        mockWorkflowRunRegistry.setCompletionCallback.mock.invocationCallOrder.at(
          -1,
        )!,
      );
    });

    it('aborts an active notificationAbortController and nulls the reference', () => {
      type NotificationInternals = {
        notificationAbortController: AbortController | null;
      };
      const internals = session as unknown as NotificationInternals;
      const ac = new AbortController();
      internals.notificationAbortController = ac;

      session.dispose();

      expect(ac.signal.aborted).toBe(true);
      expect(internals.notificationAbortController).toBeNull();
    });

    it('aborts cronAbortController and resets cron state on dispose', () => {
      type CronInternals = {
        cronAbortController: AbortController | null;
        cronProcessing: boolean;
        cronCompletion: Promise<void> | null;
      };
      const internals = session as unknown as CronInternals;
      const ac = new AbortController();
      internals.cronAbortController = ac;
      internals.cronProcessing = true;
      internals.cronCompletion = Promise.resolve();

      session.dispose();

      expect(ac.signal.aborted).toBe(true);
      expect(internals.cronAbortController).toBeNull();
      expect(internals.cronProcessing).toBe(false);
      expect(internals.cronCompletion).toBeNull();
    });

    it('is idempotent — repeated dispose() calls do not throw or re-register', () => {
      const internals = session as unknown as SessionInternals;
      session.dispose();
      const callsAfterFirst =
        mockBackgroundTaskRegistry.setNotificationCallback.mock.calls.length;

      expect(() => session.dispose()).not.toThrow();
      expect(internals.disposed).toBe(true);
      expect(internals.notificationQueue).toHaveLength(0);
      expect(internals.cronQueue).toHaveLength(0);
      // The second dispose still unregisters (passes undefined again), which
      // is harmless. We only care that no surprise re-registration occurs.
      const last =
        mockBackgroundTaskRegistry.setNotificationCallback.mock.calls.at(-1);
      expect(last?.[0]).toBeUndefined();
      expect(
        mockBackgroundTaskRegistry.setNotificationCallback.mock.calls.length,
      ).toBeGreaterThanOrEqual(callsAfterFirst);
    });

    it('guards #drainNotificationQueue from processing after dispose', () => {
      type DrainInternals = {
        disposed: boolean;
        notificationQueue: unknown[];
        notificationProcessing: boolean;
      };
      const internals = session as unknown as DrainInternals;

      // Simulate a queued notification, then dispose before drain runs
      internals.notificationQueue.push({ taskId: 'late-arrival' });
      session.dispose();

      // After dispose, the queue is cleared and processing is stopped
      expect(internals.notificationQueue).toHaveLength(0);
      expect(internals.notificationProcessing).toBe(false);
      expect(internals.disposed).toBe(true);
    });
  });

  describe('automatic drain serialization on the history mutation gate', () => {
    // Mirrors acpAgent's `runExclusiveHistoryMutation` FIFO gate that the
    // interactive prompt + checkpoint transaction runs under, and that
    // Session receives as `runExclusiveAutomaticHistoryMutation`.
    function createGatedRunner() {
      let tail: Promise<void> = Promise.resolve();
      const run = <T>(operation: () => Promise<T>): Promise<T> => {
        const previous = tail;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        tail = previous.then(() => gate);
        return (async () => {
          await previous;
          try {
            return await operation();
          } finally {
            release();
          }
        })();
      };
      return run;
    }

    async function settlePendingWork() {
      for (let i = 0; i < 5; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    }

    it('waits for an interactive checkpoint mutation before draining cron', async () => {
      const runExclusive = createGatedRunner();
      const gateSession = new Session(
        'test-session-id',
        mockConfig,
        mockClient,
        mockSettings,
        runExclusive,
      );
      vi.mocked(mockConfig.assertCanStartTurn).mockRejectedValue(
        new Error('turn admission closed for gate test'),
      );
      let fireCron:
        | ((job: { id: string; prompt: string; cronExpr: string }) => void)
        | undefined;
      const scheduler = {
        hasPendingWork: true,
        enableDurable: vi.fn().mockResolvedValue(undefined),
        start: vi.fn((callback: typeof fireCron) => {
          fireCron = callback;
        }),
        stop: vi.fn(),
        getExitSummary: vi.fn().mockReturnValue(undefined),
      };
      mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
      mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
      gateSession.startCronScheduler();
      await vi.waitFor(() => expect(scheduler.start).toHaveBeenCalled());

      // The interactive prompt + checkpoint transaction holds the gate.
      let releaseCheckpoint!: () => void;
      const checkpointGate = new Promise<void>((resolve) => {
        releaseCheckpoint = resolve;
      });
      const checkpointMutation = runExclusive(() => checkpointGate);

      fireCron?.({ id: 'task-1', prompt: 'scheduled', cronExpr: '* * * * *' });
      await settlePendingWork();

      // The cron drain queued behind the checkpoint mutation and its
      // exclusive body has not started.
      expect(mockConfig.assertCanStartTurn).not.toHaveBeenCalled();

      releaseCheckpoint();
      await checkpointMutation;
      await vi.waitFor(() =>
        expect(mockConfig.assertCanStartTurn).toHaveBeenCalled(),
      );

      gateSession.dispose();
    });

    it('waits for an interactive checkpoint mutation before draining notifications', async () => {
      const runExclusive = createGatedRunner();
      const gateSession = new Session(
        'test-session-id',
        mockConfig,
        mockClient,
        mockSettings,
        runExclusive,
      );
      vi.mocked(mockConfig.assertCanStartTurn).mockRejectedValue(
        new Error('turn admission closed for gate test'),
      );
      const notify = vi
        .mocked(mockBackgroundTaskRegistry.setNotificationCallback)
        .mock.calls.at(-1)?.[0];
      expect(notify).toBeDefined();

      // The interactive prompt + checkpoint transaction holds the gate.
      let releaseCheckpoint!: () => void;
      const checkpointGate = new Promise<void>((resolve) => {
        releaseCheckpoint = resolve;
      });
      const checkpointMutation = runExclusive(() => checkpointGate);

      notify?.('Agent done', 'agent finished', {
        agentId: 'agent-1',
        status: 'completed',
      });
      await settlePendingWork();

      // The notification drain queued behind the checkpoint mutation and
      // its exclusive body has not started.
      expect(mockConfig.assertCanStartTurn).not.toHaveBeenCalled();

      releaseCheckpoint();
      await checkpointMutation;
      await vi.waitFor(() =>
        expect(mockConfig.assertCanStartTurn).toHaveBeenCalled(),
      );

      gateSession.dispose();
    });

    it('waits for an interactive checkpoint mutation before draining a Goal continuation', async () => {
      const runExclusive = createGatedRunner();
      const gateSession = new Session(
        'test-session-id',
        mockConfig,
        mockClient,
        mockSettings,
        runExclusive,
      );
      const permit: core.GoalTurnPermit = {
        goalId: 'goal-1',
        revision: 1,
        turnId: 'turn-behind-history-mutation',
      };
      mockGoalRuntime.getSnapshot.mockReturnValue({
        v: 2,
        activity: 'running',
        goal: {
          goalId: 'goal-1',
          revision: 1,
          objective: 'check weather',
          status: 'active',
          evidenceCursor: { recordId: 'cursor-1' },
          turnCount: 0,
          activeTimeMs: 0,
          tokensUsed: 0,
          createdAt: 1234,
          updatedAt: 1234,
        },
      });
      mockGoalRuntime.permitForTurn.mockImplementation((turnKey: string) =>
        turnKey === 'goal-runtime:turn-behind-history-mutation'
          ? permit
          : undefined,
      );
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());

      let releaseCheckpoint!: () => void;
      const checkpointGate = new Promise<void>((resolve) => {
        releaseCheckpoint = resolve;
      });
      const checkpointMutation = runExclusive(() => checkpointGate);

      await boundGoalHost!.startGoalTurn({
        permit,
        continuationContext: 'check weather',
      });
      await settlePendingWork();

      expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
      expect(mockGoalRuntime.releaseTurn).not.toHaveBeenCalled();
      expect(mockGoalRuntime.finishTurn).not.toHaveBeenCalled();

      releaseCheckpoint();
      await checkpointMutation;
      await vi.waitFor(() => {
        expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit);
      });

      gateSession.dispose();
    });
  });

  describe('follow-up suggestion (daemon assist push)', () => {
    let generateMock: ReturnType<typeof vi.fn>;
    let logMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      generateMock = vi.mocked(core.generatePromptSuggestion);
      logMock = vi.mocked(core.logPromptSuggestion);
      generateMock.mockReset();
      logMock.mockReset();
      // Enable the feature by default in this describe block; individual
      // tests override `mockSettings.merged.ui` to exercise the disabled
      // path.
      (mockSettings as unknown as { merged: { ui: unknown } }).merged.ui = {
        enableFollowupSuggestions: true,
      };
      vi.mocked(mockChat.getHistory).mockReturnValue([
        { role: 'user', parts: [{ text: 'hello' }] },
        { role: 'model', parts: [{ text: 'hi back' }] },
      ]);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());
    });

    it('fires prompt-suggestion extNotification after end_turn when enabled', async () => {
      generateMock.mockResolvedValue({ suggestion: 'Run the tests next?' });
      vi.mocked(mockChat.getHistoryTail).mockClear();

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
      });

      await vi.waitFor(() => {
        expect(mockClient.extNotification).toHaveBeenCalledWith(
          'qwen/notify/session/prompt-suggestion',
          {
            v: 1,
            sessionId: 'test-session-id',
            suggestion: 'Run the tests next?',
            suggestions: [],
            promptId: 'test-session-id########1',
          },
        );
      });

      // Pin the curated-history tail: a revert to `chat.getHistory(true)`
      // (full structuredClone per end_turn, the #4624 heap-peak shape) or a
      // dropped curated argument (`getHistoryTail(40)` defaults
      // curated=false) must not pass silently (#9233).
      expect(vi.mocked(mockChat.getHistoryTail)).toHaveBeenCalledWith(40, true);

      // The generator received an AbortSignal so the daemon can cancel
      // mid-flight if the next prompt arrives first. `merged.ui` above leaves
      // `enableCacheSharing` UNSET, so the gate must honour the schema's
      // declared `default: true` — `mergeSettings` never applies schema
      // defaults, and gating on `=== true` turned the cache-aware fork into
      // dead code unless the user explicitly set the flag (#9230).
      expect(generateMock).toHaveBeenCalledWith(
        mockConfig,
        expect.any(Array),
        expect.any(AbortSignal),
        expect.objectContaining({ enableCacheSharing: true }),
      );
    });

    it('forwards an explicit enableCacheSharing=false opt-out', async () => {
      (mockSettings as unknown as { merged: { ui: unknown } }).merged.ui = {
        enableFollowupSuggestions: true,
        enableCacheSharing: false,
      };
      generateMock.mockResolvedValue({ suggestion: null });

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
      });

      await vi.waitFor(() => expect(generateMock).toHaveBeenCalled());
      expect(generateMock).toHaveBeenCalledWith(
        mockConfig,
        expect.any(Array),
        expect.any(AbortSignal),
        expect.objectContaining({ enableCacheSharing: false }),
      );
    });

    it('skips a completed response cancelled during checkpointing', async () => {
      mockChatRecordingService.recordBranchCheckpointTransaction.mockImplementationOnce(
        () => session.cancelPendingPrompt(),
      );
      const result = await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'go' }],
      });
      expect(result.stopReason).toBe('end_turn');
      expect(logMock.mock.lastCall?.[1].reason).toBe('aborted');
      expect(generateMock).not.toHaveBeenCalled();
    });

    it('does not emit when the feature is disabled', async () => {
      (mockSettings as unknown as { merged: { ui: unknown } }).merged.ui = {
        enableFollowupSuggestions: false,
      };

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
      });

      // Give the (skipped) IIFE a chance to run.
      await new Promise((r) => setTimeout(r, 10));
      expect(generateMock).not.toHaveBeenCalled();
      expect(
        (
          mockClient.extNotification as ReturnType<typeof vi.fn>
        ).mock.calls.find(
          ([method]) => method === 'qwen/notify/session/prompt-suggestion',
        ),
      ).toBeUndefined();
    });

    it("does not generate a suggestion after a channel's turn", async () => {
      generateMock.mockResolvedValue({ suggestion: 'Run the tests next?' });

      // It ends cleanly, so only the channel gate stops the suggestion.
      await expect(
        session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'a comment' }],
          _meta: { [CHANNEL_PROMPT_META_KEY]: true },
        }),
      ).resolves.toEqual({ stopReason: 'end_turn' });

      // Give the (skipped) IIFE a chance to run.
      await new Promise((r) => setTimeout(r, 10));
      expect(generateMock).not.toHaveBeenCalled();

      // The next prompt of the person's own still gets one.
      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
      });
      await vi.waitFor(() => expect(generateMock).toHaveBeenCalledOnce());
    });

    it('emits when the setting is unset (on by default)', async () => {
      // Regression for #5145 review: the schema default isn't applied by
      // mergeSettings, so an unset value must be treated as enabled — only an
      // explicit `false` opts out.
      (mockSettings as unknown as { merged: { ui: unknown } }).merged.ui = {};
      generateMock.mockResolvedValue({ suggestion: 'Run the tests next?' });

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
      });

      await vi.waitFor(() => {
        expect(generateMock).toHaveBeenCalled();
      });
    });

    it('does not emit in PLAN approval mode', async () => {
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
      generateMock.mockResolvedValue({ suggestion: 'something' });

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
      });

      await new Promise((r) => setTimeout(r, 10));
      expect(generateMock).not.toHaveBeenCalled();
    });

    it('logs filterReason via PromptSuggestionEvent when generation is suppressed', async () => {
      generateMock.mockResolvedValue({
        suggestion: null,
        filterReason: 'meta',
      });

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
      });

      await vi.waitFor(() => {
        expect(logMock).toHaveBeenCalledWith(
          mockConfig,
          expect.objectContaining({ outcome: 'suppressed', reason: 'meta' }),
        );
      });
      // No extNotification when suggestion is filtered.
      expect(
        (
          mockClient.extNotification as ReturnType<typeof vi.fn>
        ).mock.calls.find(
          ([method]) => method === 'qwen/notify/session/prompt-suggestion',
        ),
      ).toBeUndefined();
    });

    it('aborts the in-flight generator when a new prompt arrives', async () => {
      let capturedSignal: AbortSignal | undefined;
      generateMock
        .mockImplementationOnce(
          async (
            _config: unknown,
            _history: unknown,
            signal: AbortSignal,
          ): Promise<{ suggestion: string | null }> => {
            capturedSignal = signal;
            return new Promise((resolve) => {
              signal.addEventListener('abort', () =>
                resolve({ suggestion: null }),
              );
            });
          },
        )
        .mockResolvedValue({ suggestion: null });

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'first' }],
      });
      // Wait for the IIFE to actually call generateMock and capture the
      // signal — without this, the second prompt can race past the
      // first IIFE's microtask.
      await vi.waitFor(() => expect(capturedSignal).toBeDefined());
      expect(capturedSignal!.aborted).toBe(false);

      // Send a second prompt. The followupAbort on the first turn
      // should fire synchronously at the top of `prompt()`.
      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'second' }],
      });

      expect(capturedSignal!.aborted).toBe(true);
    });

    it.each(['beginClose', 'dispose', 'cancelPendingPrompt'] as const)(
      'aborts late suggestions on %s',
      async (close) => {
        let finish!: (result: { suggestion: string }) => void;
        generateMock.mockReturnValueOnce(
          new Promise((resolve) => {
            finish = resolve;
          }),
        );
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'go' }],
        });
        await vi.waitFor(() => expect(generateMock).toHaveBeenCalledOnce());
        if (close === 'cancelPendingPrompt') {
          (
            session as unknown as { pendingPrompt: AbortController }
          ).pendingPrompt = new AbortController();
          await session.cancelPendingPrompt();
        } else {
          session[close]();
        }
        expect(generateMock.mock.calls[0][2].aborted).toBe(true);
        finish({ suggestion: 'late result' });
        await vi.waitFor(() =>
          expect(logMock).toHaveBeenCalledWith(
            mockConfig,
            expect.objectContaining({ reason: 'aborted' }),
          ),
        );
        expect(mockClient.extNotification).not.toHaveBeenCalledWith(
          'qwen/notify/session/prompt-suggestion',
          expect.anything(),
        );
      },
    );

    it('omits the chip list and skips generating it at the default count', async () => {
      generateMock.mockResolvedValue({ suggestion: 'Run the tests next?' });

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
      });

      await vi.waitFor(() =>
        expect(mockClient.extNotification).toHaveBeenCalledWith(
          'qwen/notify/session/prompt-suggestion',
          expect.objectContaining({ suggestions: [] }),
        ),
      );
      expect(generateMock).toHaveBeenCalledOnce();
    });

    it('pushes a clickable chip list when followupSuggestionCount > 1', async () => {
      (mockSettings as unknown as { merged: { ui: unknown } }).merged.ui = {
        enableFollowupSuggestions: true,
        followupSuggestionCount: 3,
      };
      generateMock.mockResolvedValueOnce({
        suggestion: null,
        suggestions: [
          'which policies are still unpaid',
          'group premiums by due date',
          'list the policyholders to contact',
        ],
      });

      await session.prompt(
        {
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        },
        {
          version: 1,
          sessionId: 'test-session-id',
          promptId: 'admitted-turn-1',
        },
      );

      await vi.waitFor(() =>
        expect(mockClient.extNotification).toHaveBeenCalledWith(
          'qwen/notify/session/prompt-suggestion',
          {
            v: 1,
            sessionId: 'test-session-id',
            suggestion: '',
            suggestions: [
              'which policies are still unpaid',
              'group premiums by due date',
              'list the policyholders to contact',
            ],
            promptId: 'test-session-id########1',
            daemonPromptId: 'admitted-turn-1',
          },
        ),
      );
      // One generation per turn: the chip list replaces the ghost-text hint
      // instead of running a second call that could disagree with it.
      expect(generateMock).toHaveBeenCalledOnce();
      expect(generateMock).toHaveBeenCalledWith(
        mockConfig,
        expect.any(Array),
        expect.any(AbortSignal),
        expect.objectContaining({ count: 3, enableCacheSharing: true }),
      );
    });

    it('overrides follow-up generation for one prompt and restores workspace settings', async () => {
      generateMock
        .mockResolvedValueOnce({
          suggestion: null,
          suggestions: ['Run the tests', 'Check the diff', 'Review the logs'],
        })
        .mockResolvedValueOnce({ suggestion: 'Run the tests next?' });
      const prompt = {
        sessionId: 'test-session-id',
        prompt: [{ type: 'text' as const, text: 'hello' }],
      };

      const invocation = { version: 1 as const, sessionId: prompt.sessionId };
      await session.prompt(
        { ...prompt, _meta: { 'qwen.daemon.followupSuggestionCount': 3 } },
        { ...invocation, promptId: 'enabled-turn' },
      );
      await vi.waitFor(() =>
        expect(mockClient.extNotification).toHaveBeenCalledWith(
          'qwen/notify/session/prompt-suggestion',
          expect.objectContaining({
            suggestions: ['Run the tests', 'Check the diff', 'Review the logs'],
            daemonPromptId: 'enabled-turn',
          }),
        ),
      );
      expect(generateMock).toHaveBeenLastCalledWith(
        mockConfig,
        expect.any(Array),
        expect.any(AbortSignal),
        expect.objectContaining({ count: 3 }),
      );

      expect(
        await session.prompt(
          { ...prompt, _meta: { 'qwen.daemon.followupSuggestionCount': 0 } },
          { ...invocation, promptId: 'disabled-turn' },
        ),
      ).toEqual(expect.objectContaining({ stopReason: 'end_turn' }));
      expect(logMock).toHaveBeenLastCalledWith(
        mockConfig,
        expect.objectContaining({
          outcome: 'suppressed',
          reason: 'disabled',
          generated_count: 0,
          generation_ms: undefined,
        }),
      );
      expect(generateMock).toHaveBeenCalledOnce();

      await session.prompt(prompt, { ...invocation, promptId: 'default-turn' });
      await vi.waitFor(() =>
        expect(mockClient.extNotification).toHaveBeenCalledWith(
          'qwen/notify/session/prompt-suggestion',
          expect.objectContaining({
            suggestion: 'Run the tests next?',
            suggestions: [],
            daemonPromptId: 'default-turn',
          }),
        ),
      );
      expect(generateMock).toHaveBeenCalledTimes(2);
    });

    it.each([
      {
        count: 1,
        result: { suggestion: 'Run the tests', suggestions: [] },
        options: { enableCacheSharing: true },
      },
      {
        count: 2,
        result: {
          suggestion: '',
          suggestions: ['Run the tests', 'Check the diff'],
        },
        options: { count: 2, enableCacheSharing: true },
      },
    ])(
      'honors an explicit daemon follow-up count of $count',
      async ({ count, result, options }) => {
        (mockSettings as unknown as { merged: { ui: unknown } }).merged.ui = {
          enableFollowupSuggestions: false,
        };
        generateMock.mockResolvedValueOnce(result);

        await session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
            _meta: { 'qwen.daemon.followupSuggestionCount': count },
          },
          {
            version: 1,
            sessionId: 'test-session-id',
            promptId: 'override-turn',
          },
        );
        await vi.waitFor(() =>
          expect(mockClient.extNotification).toHaveBeenCalledWith(
            'qwen/notify/session/prompt-suggestion',
            expect.objectContaining({
              ...result,
              daemonPromptId: 'override-turn',
            }),
          ),
        );
        expect(generateMock).toHaveBeenCalledExactlyOnceWith(
          mockConfig,
          expect.any(Array),
          expect.any(AbortSignal),
          options,
        );
      },
    );

    it('keeps the workspace follow-up opt-out for plain ACP prompts', async () => {
      (mockSettings as unknown as { merged: { ui: unknown } }).merged.ui = {
        enableFollowupSuggestions: false,
      };

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
        _meta: { 'qwen.daemon.followupSuggestionCount': 2 },
      });

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(generateMock).not.toHaveBeenCalled();
    });

    it.each([4, 1.5, '2', -1])(
      'uses the workspace follow-up opt-out for an invalid daemon count (%j)',
      async (count) => {
        (mockSettings as unknown as { merged: { ui: unknown } }).merged.ui = {
          enableFollowupSuggestions: false,
        };

        await session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
            _meta: { 'qwen.daemon.followupSuggestionCount': count },
          },
          {
            version: 1,
            sessionId: 'test-session-id',
            promptId: 'invalid-override-turn',
          },
        );

        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(generateMock).not.toHaveBeenCalled();
      },
    );

    it('clamps a fractional followupSuggestionCount to a single generation', async () => {
      // `ui.followupSuggestionCount` allows fractional values; 1.5 must clamp
      // to the single-hint face rather than request chips the generator then
      // reduces to a single option (a wasted generation with no chips).
      (mockSettings as unknown as { merged: { ui: unknown } }).merged.ui = {
        enableFollowupSuggestions: true,
        followupSuggestionCount: 1.5,
      };
      generateMock.mockResolvedValue({ suggestion: 'run the tests' });

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
      });

      await vi.waitFor(() => expect(generateMock).toHaveBeenCalledOnce());
      expect(generateMock).toHaveBeenCalledWith(
        mockConfig,
        expect.any(Array),
        expect.any(AbortSignal),
        expect.not.objectContaining({ count: expect.anything() }),
      );
      await vi.waitFor(() =>
        expect(mockClient.extNotification).toHaveBeenCalledWith(
          'qwen/notify/session/prompt-suggestion',
          expect.objectContaining({
            suggestion: 'run the tests',
            suggestions: [],
          }),
        ),
      );
      expect(generateMock).toHaveBeenCalledOnce();
    });

    it('does not emit an event when chip generation returns no options', async () => {
      (mockSettings as unknown as { merged: { ui: unknown } }).merged.ui = {
        enableFollowupSuggestions: true,
        followupSuggestionCount: 2,
      };
      generateMock.mockResolvedValueOnce({ suggestion: null });

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
      });

      await new Promise((r) => setTimeout(r, 10));
      expect(mockClient.extNotification).not.toHaveBeenCalledWith(
        'qwen/notify/session/prompt-suggestion',
        expect.anything(),
      );
      expect(logMock).toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({ reason: 'empty', generated_count: 0 }),
      );
    });

    it('logs the filterReason of a chips-only generation with no usable options', async () => {
      (mockSettings as unknown as { merged: { ui: unknown } }).merged.ui = {
        enableFollowupSuggestions: true,
        followupSuggestionCount: 2,
      };
      generateMock.mockResolvedValueOnce({
        suggestion: null,
        filterReason: 'filtered',
      });

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
      });

      // The chip face's own suppression must be observable: when it replaces
      // ghost text, nothing else would record why no hint was pushed.
      await vi.waitFor(() => {
        expect(logMock).toHaveBeenCalledWith(
          mockConfig,
          expect.objectContaining({
            outcome: 'suppressed',
            reason: 'filtered',
          }),
        );
      });
      expect(generateMock).toHaveBeenCalledOnce();
    });

    it('emits a chips-only event when the chip generation returns options', async () => {
      (mockSettings as unknown as { merged: { ui: unknown } }).merged.ui = {
        enableFollowupSuggestions: true,
        followupSuggestionCount: 2,
      };
      generateMock.mockResolvedValueOnce({
        suggestion: null,
        suggestions: ['show unpaid policies'],
      });

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
      });

      await vi.waitFor(() =>
        expect(mockClient.extNotification).toHaveBeenCalledWith(
          'qwen/notify/session/prompt-suggestion',
          expect.objectContaining({
            suggestion: '',
            suggestions: ['show unpaid policies'],
          }),
        ),
      );
      expect(logMock).toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({
          outcome: 'generated',
          generated_count: 1,
          generation_ms: expect.any(Number),
        }),
      );
    });

    it('re-reads live UI settings on each turn, including deleting count or disabling', async () => {
      (mockSettings as unknown as { merged: { ui: unknown } }).merged.ui = {
        enableFollowupSuggestions: true,
        followupSuggestionCount: 3,
      };
      const prevStorage = (mockConfig as unknown as { storage?: unknown })
        .storage;
      (
        mockConfig as unknown as {
          storage: { getProjectRoot: () => string };
        }
      ).storage = { getProjectRoot: () => '/tmp/live-followup-settings' };
      const spy = vi.spyOn(settingsModule, 'readSettingsSnapshot');
      try {
        // Turn 1: live snapshot drops followupSuggestionCount back to default (1).
        spy.mockReturnValueOnce({
          merged: { ui: { enableFollowupSuggestions: true } },
        } as unknown as settingsModule.LoadedSettings);
        generateMock.mockResolvedValueOnce({ suggestion: 'run the tests' });

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'turn 1' }],
        });

        await vi.waitFor(() =>
          expect(mockClient.extNotification).toHaveBeenCalledWith(
            'qwen/notify/session/prompt-suggestion',
            expect.objectContaining({
              suggestion: 'run the tests',
              suggestions: [],
            }),
          ),
        );
        expect(generateMock).toHaveBeenLastCalledWith(
          mockConfig,
          expect.anything(),
          expect.any(AbortSignal),
          { enableCacheSharing: true },
        );

        // Turn 2: live snapshot disables follow-up suggestions mid-session.
        generateMock.mockClear();
        spy.mockReturnValueOnce({
          merged: { ui: { enableFollowupSuggestions: false } },
        } as unknown as settingsModule.LoadedSettings);

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'turn 2' }],
        });

        await new Promise((r) => setTimeout(r, 15));
        expect(generateMock).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
        (mockConfig as unknown as { storage?: unknown }).storage = prevStorage;
      }
    });
  });

  describe('transport failure cause and tool-call retry options', () => {
    it('passes retractToolCallsOnRetry to chat.sendMessageStream', async () => {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
      });

      expect(mockChat.sendMessageStream).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Object),
        expect.any(String),
        undefined,
        expect.objectContaining({
          isSessionTurn: true,
          retractToolCallsOnRetry: true,
        }),
      );
    });

    it('preserves error.cause in RequestError and recorded turn_result on transport failure', async () => {
      const socketErr = Object.assign(new Error('other side closed'), {
        code: 'UND_ERR_SOCKET',
      });
      const terminatedErr = Object.assign(new TypeError('terminated'), {
        cause: socketErr,
      });
      mockChat.sendMessageStream = vi.fn().mockRejectedValue(terminatedErr);

      let rejection: unknown;
      try {
        await session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          },
          {
            version: 1,
            sessionId: 'test-session-id',
            promptId: 'prompt-cause-1',
            originatorClientId: 'client-1',
          },
        );
      } catch (err) {
        rejection = err;
      }

      expect(rejection).toBeInstanceOf(RequestError);
      const rpcErr = rejection as RequestError;
      expect(rpcErr.code).toBe(-32603);
      expect(rpcErr.message).toBe(
        'terminated (cause: UND_ERR_SOCKET: other side closed)',
      );
      expect(rpcErr.data).toEqual({
        details: 'terminated (cause: UND_ERR_SOCKET: other side closed)',
      });
      expect(mockChatRecordingService.recordTurnResult).toHaveBeenCalledWith(
        expect.objectContaining({
          promptId: 'prompt-cause-1',
          state: 'error',
          error: {
            code: '-32603',
            message: 'terminated (cause: UND_ERR_SOCKET: other side closed)',
          },
        }),
        expect.stringContaining('test-session-id########'),
      );
    });

    it('passes retractToolCallsOnRetry on the shared agent loop', async () => {
      const sendSpy = vi.fn(async function* () {
        yield {
          type: core.LlmEventType.Finished,
          value: { reason: FinishReason.STOP },
        };
        return {};
      });
      Object.assign(mockLlmClient, {
        admitUserPrompt: vi.fn().mockResolvedValue({ blocked: false }),
        sendMessageStream: sendSpy,
      });

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello unified' }],
      });

      expect(sendSpy).toHaveBeenCalledWith(
        expect.any(Array),
        expect.any(AbortSignal),
        expect.any(String),
        expect.objectContaining({
          toolCallPreparations: true,
          retractToolCallsOnRetry: true,
        }),
      );
    });

    it('does not wrap a cause-less long Error into RequestError solely due to truncation', async () => {
      const longErr = new Error('x'.repeat(1200));
      mockChat.sendMessageStream = vi.fn().mockRejectedValue(longErr);

      let rejection: unknown;
      try {
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        });
      } catch (err) {
        rejection = err;
      }

      expect(rejection).toBe(longErr);
    });
  });
});
