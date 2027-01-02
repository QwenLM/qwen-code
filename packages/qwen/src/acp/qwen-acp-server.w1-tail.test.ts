/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PromptRequest, PromptResponse } from '@agentclientprotocol/sdk';
import {
  INVOCATION_CONTEXT_META_KEY,
  META_KEYS,
  PROMPT_CANCEL_REASON_META_KEY,
} from '@qwen-code/acp-protocol/child/meta-keys.js';
import {
  PROMPT_CANCEL_METHOD,
  RETRY_STATUS_NOTIFICATION_METHOD,
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
  SKIP_RETRY_DELAY_EXT_METHOD,
} from '@qwen-code/acp-protocol/child/methods.js';
import { AcpServer } from '@qwen-code/cli/acp';
import {
  ConfigSource,
  CoreEvent,
  coreEvents,
  HookEventName,
  HookType,
} from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HOOK_PUBLIC_PROJECTION } from './ext/workspace-hooks-status.js';
import {
  disposeCreatedQwenAcpServers,
  setupQwenAcpServer,
} from './qwen-acp-server.test-helpers.js';

const ID = '11111111-1111-4111-8111-11111111111a';

afterEach(async () => {
  await disposeCreatedQwenAcpServers();
  vi.restoreAllMocks();
});

describe('QwenAcpServer W1 tail ext methods', () => {
  describe('_qwencode/skip_retry_delay', () => {
    it.each([
      {},
      { sessionId: '' },
      { sessionId: 1 },
      { sessionId: 'unknown' },
      { sessionId: 'opening' },
    ])(
      'rejects invalid or unavailable sessions before skipping: %j',
      async (params) => {
        const { server, manager, live } = setupQwenAcpServer();
        live.add('opening');
        manager['get'] = () => undefined;
        const skip = vi.fn();
        manager['skipRetryDelay'] = skip;
        await expect(
          server.extMethod(SKIP_RETRY_DELAY_EXT_METHOD, params),
        ).rejects.toMatchObject({ code: -32602 });
        expect(skip).not.toHaveBeenCalled();
      },
    );

    it('delegates to the live session without requiring a daemon notification', async () => {
      const { server, live, manager } = setupQwenAcpServer();
      live.add(ID);
      manager['get'] = (sessionId: string) =>
        live.has(sessionId) ? { sessionId } : undefined;
      const skip = vi.fn().mockResolvedValue({ skipped: true });
      manager['skipRetryDelay'] = skip;
      await expect(
        server.extMethod(SKIP_RETRY_DELAY_EXT_METHOD, {
          sessionId: ID.toUpperCase(),
        }),
      ).resolves.toEqual({ skipped: true });
      expect(skip).toHaveBeenCalledExactlyOnceWith(ID);
    });

    it('clears only the skipped session and only once', async () => {
      const { server, live, manager, extNotification } = setupQwenAcpServer({
        parentCapability: 'secret',
      });
      manager['get'] = (sessionId: string) =>
        live.has(sessionId) ? { sessionId } : undefined;
      for (const sessionId of [ID, 'other']) {
        live.add(sessionId);
        coreEvents.emit(CoreEvent.RetryAttempt, {
          sessionId,
          attempt: 1,
          maxAttempts: 4,
          delayMs: 60_000,
          model: 'qwen3',
        });
      }
      expect(extNotification).toHaveBeenCalledTimes(2);
      extNotification.mockClear();
      manager['skipRetryDelay'] = vi
        .fn()
        .mockResolvedValueOnce({ skipped: false })
        .mockResolvedValueOnce({ skipped: true })
        .mockResolvedValue({ skipped: false });
      const skip = () =>
        server.extMethod(SKIP_RETRY_DELAY_EXT_METHOD, { sessionId: ID });
      expect(await skip()).toEqual({ skipped: false });
      expect(extNotification).not.toHaveBeenCalled();
      expect(await skip()).toEqual({ skipped: true });
      expect(extNotification).toHaveBeenCalledExactlyOnceWith(
        RETRY_STATUS_NOTIFICATION_METHOD,
        { v: 1, sessionId: ID, active: false },
      );
      expect(await skip()).toEqual({ skipped: false });
      expect(extNotification).toHaveBeenCalledTimes(1);
    });
  });

  describe('qwen/status/session/hooks', () => {
    it('projects hooks scoped to the requested live session', async () => {
      const { server, live, manager } = setupQwenAcpServer();
      live.add(ID);
      const hookSystem = {
        getAllHooks: () => [
          {
            eventName: HookEventName.PreToolUse,
            source: ConfigSource.Project,
            matcher: 'Bash',
            enabled: true,
            config: {
              type: HookType.Command,
              command: 'echo check',
              env: { SECRET: 'hidden' },
            },
          },
        ],
        getRegistry: () => ({
          getInlineSkillSessionHooksForEvent: (event: HookEventName) =>
            event === HookEventName.Stop
              ? [
                  {
                    eventName: HookEventName.Stop,
                    source: ConfigSource.Runtime,
                    enabled: true,
                    config: { type: HookType.Command, command: 'echo skill' },
                  },
                ]
              : [],
        }),
      };
      manager['requireSession'] = () => ({
        requireConfig: () => ({
          getWorkingDir: () => '/work/session-a',
          getTargetDir: () => '/work/session-a',
          getHookSystem: () => hookSystem,
          isAllHooksDisabled: () => false,
        }),
      });

      const response = await server.extMethod(
        SERVE_STATUS_EXT_METHODS.sessionHooks,
        { sessionId: ID },
      );

      expect(response).toEqual({
        v: 1,
        sessionId: ID,
        workspaceCwd: '/work/session-a',
        disabled: false,
        hooks: [
          {
            kind: 'hook',
            eventName: 'PreToolUse',
            config: { type: 'command', command: 'echo check' },
            source: 'project',
            publicProjection: HOOK_PUBLIC_PROJECTION,
            matcher: 'Bash',
            enabled: true,
          },
          {
            kind: 'hook',
            eventName: 'Stop',
            config: { type: 'command', command: 'echo skill' },
            source: 'session',
            publicProjection: HOOK_PUBLIC_PROJECTION,
            enabled: true,
          },
        ],
      });
    });

    it('rejects missing or unknown sessionId with -32602', async () => {
      const { server } = setupQwenAcpServer();
      await expect(
        server.extMethod(SERVE_STATUS_EXT_METHODS.sessionHooks, {}),
      ).rejects.toMatchObject({ code: -32602 });
      await expect(
        server.extMethod(SERVE_STATUS_EXT_METHODS.sessionHooks, {
          sessionId: ID,
        }),
      ).rejects.toMatchObject({ code: -32602 });
    });
  });

  describe('qwen/control/session/continue & META_KEYS.continueLastTurn gate', () => {
    function wireLiveSession(
      manager: Record<string, unknown>,
      live: Set<string>,
      state: {
        messages: unknown[];
        turnRunning?: boolean;
        queuedUuids?: string[];
      },
    ) {
      live.add(ID);
      const session = {
        isTurnRunning: () => state.turnRunning === true,
        queuedCommandUuids: () => state.queuedUuids ?? [],
        peekQueryRunner: () => ({
          getMessages: () => state.messages,
        }),
        requireConfig: () => ({
          getPermissionMode: () => 'default',
          isPlanMode: () => false,
          getModel: () => 'qwen3-coder',
          getWorkingDir: () => '/work',
          getTargetDir: () => '/work',
          getConversationMessages: () => state.messages,
        }),
      };
      manager['get'] = (sessionId: string) =>
        sessionId === ID ? session : undefined;
      manager['requireSession'] = (sessionId: string) => {
        if (sessionId !== ID) throw new Error(`unknown session ${sessionId}`);
        return session;
      };
      manager['interrupt'] = vi.fn(async () => ({
        stillQueued: [],
        cancelled: [],
      }));
    }

    it('accepts an interrupted prompt, reflects recovery in session/context, and decorates continuation prompt as synthetic meta', async () => {
      const { server, live, manager } = setupQwenAcpServer();
      const state = {
        messages: [
          {
            type: 'user',
            uuid: 'u-1',
            message: { role: 'user', content: 'finish the task' },
          },
        ],
      };
      wireLiveSession(manager, live, state);

      expect(
        await server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionContinue, {
          sessionId: ID,
        }),
      ).toEqual({
        accepted: true,
        interruption: 'interrupted_prompt',
      });

      const context = await server.extMethod(
        SERVE_STATUS_EXT_METHODS.sessionContext,
        { sessionId: ID },
      );
      expect(context['recovery']).toEqual({
        kind: 'interrupted_prompt',
        canContinue: true,
      });

      let decorated: unknown;
      const superPrompt = vi
        .spyOn(AcpServer.prototype, 'prompt')
        .mockImplementation(async function (this: AcpServer, params) {
          decorated = (
            this as unknown as {
              decorateUserMessage(
                req: PromptRequest,
                msg: Record<string, unknown>,
              ): unknown;
            }
          ).decorateUserMessage(params, {
            type: 'user',
            message: { role: 'user', content: [] },
            parent_tool_use_id: null,
            uuid: params.messageId ?? 'cont-uuid',
          });
          return { stopReason: 'end_turn' } satisfies PromptResponse;
        });

      const response = await server.prompt({
        sessionId: ID,
        prompt: [],
        _meta: {
          [META_KEYS.continueLastTurn]: true,
          [INVOCATION_CONTEXT_META_KEY]: { promptId: 'cont-1' },
        },
      });

      expect(response).toEqual({ stopReason: 'end_turn' });
      expect(superPrompt).toHaveBeenCalledOnce();
      expect(decorated).toEqual({
        type: 'user',
        message: { role: 'user', content: [] },
        parent_tool_use_id: null,
        uuid: 'cont-1',
        isSynthetic: true,
        isMeta: true,
      });
    });

    it('short-circuits a continueLastTurn prompt when history is clean without invoking super.prompt', async () => {
      const { server, live, manager } = setupQwenAcpServer();
      wireLiveSession(manager, live, {
        messages: [
          {
            type: 'user',
            uuid: 'u-1',
            message: { role: 'user', content: 'hi' },
          },
          {
            type: 'assistant',
            uuid: 'a-1',
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: 'hello' }],
            },
          },
        ],
      });

      expect(
        await server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionContinue, {
          sessionId: ID,
        }),
      ).toEqual({
        accepted: false,
        interruption: 'none',
      });

      const superPrompt = vi
        .spyOn(AcpServer.prototype, 'prompt')
        .mockResolvedValue({ stopReason: 'end_turn' });

      expect(
        await server.prompt({
          sessionId: ID,
          prompt: [],
          _meta: { [META_KEYS.continueLastTurn]: true },
        }),
      ).toEqual({ stopReason: 'end_turn' });
      expect(superPrompt).not.toHaveBeenCalled();
    });

    it('strips non-empty prompt blocks before forwarding continueLastTurn and still gates uppercase live session IDs', async () => {
      const { server, live, manager } = setupQwenAcpServer();
      const upperId = ID.toUpperCase();
      live.add(upperId);
      const state = {
        messages: [
          {
            type: 'user',
            uuid: 'u-1',
            message: { role: 'user', content: 'finish work' },
          },
        ],
      };
      const session = {
        isTurnRunning: () => false,
        queuedCommandUuids: () => [],
        peekQueryRunner: () => ({ getMessages: () => state.messages }),
        requireConfig: () => ({
          getConversationMessages: () => state.messages,
        }),
      };
      manager['get'] = (sessionId: string) =>
        sessionId === upperId ? session : undefined;

      const superPrompt = vi
        .spyOn(AcpServer.prototype, 'prompt')
        .mockResolvedValue({ stopReason: 'end_turn' });

      // Invalid non-string confirmCancellation must reject instead of matching undefined.
      expect(
        await server.prompt({
          sessionId: upperId,
          prompt: [{ type: 'text', text: 'smuggled' }],
          _meta: {
            [META_KEYS.continueLastTurn]: true,
            [META_KEYS.confirmCancellation]: 123,
          },
        }),
      ).toEqual({ stopReason: 'end_turn' });
      expect(superPrompt).not.toHaveBeenCalled();

      // Valid continuation strips any caller-supplied prompt blocks before super.prompt.
      expect(
        await server.prompt({
          sessionId: upperId,
          prompt: [{ type: 'text', text: 'should be stripped' }],
          _meta: { [META_KEYS.continueLastTurn]: true },
        }),
      ).toEqual({ stopReason: 'end_turn' });
      expect(superPrompt).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: upperId,
          prompt: [],
        }),
      );
    });

    it('vetoes continuation after an explicit user cancellation and blocks continueLastTurn prompts', async () => {
      const { server, live, manager } = setupQwenAcpServer();
      wireLiveSession(manager, live, {
        messages: [
          {
            type: 'user',
            uuid: 'u-1',
            message: { role: 'user', content: 'long task' },
          },
        ],
      });

      let resolvePrompt!: (value: PromptResponse) => void;
      const promptSpy = vi
        .spyOn(AcpServer.prototype, 'prompt')
        .mockImplementationOnce(
          () =>
            new Promise<PromptResponse>((resolve) => {
              resolvePrompt = resolve;
            }),
        );
      vi.spyOn(AcpServer.prototype, 'cancel').mockImplementation(async () => {
        resolvePrompt({ stopReason: 'cancelled' });
      });

      const running = server.prompt({
        sessionId: ID,
        prompt: [{ type: 'text', text: 'long task' }],
        _meta: { [INVOCATION_CONTEXT_META_KEY]: { promptId: 'p-1' } },
      });

      // While in flight, session/continue must reject as busy.
      expect(
        await server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionContinue, {
          sessionId: ID,
        }),
      ).toEqual({
        accepted: false,
        interruption: 'interrupted_prompt',
      });

      await server.extMethod(PROMPT_CANCEL_METHOD, {
        sessionId: ID,
        _meta: { [PROMPT_CANCEL_REASON_META_KEY]: 'user' },
      });
      await running;

      expect(
        await server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionContinue, {
          sessionId: ID,
        }),
      ).toEqual({
        accepted: false,
        interruption: 'interrupted_prompt',
      });

      expect(
        await server.prompt({
          sessionId: ID,
          prompt: [],
          _meta: { [META_KEYS.continueLastTurn]: true },
        }),
      ).toEqual({ stopReason: 'end_turn' });
      expect(promptSpy).toHaveBeenCalledTimes(1);
    });

    it('requires matching confirmCancellation after an unknown-reason cancellation', async () => {
      const { server, live, manager } = setupQwenAcpServer();
      wireLiveSession(manager, live, {
        messages: [
          {
            type: 'user',
            uuid: 'u-1',
            message: { role: 'user', content: 'interrupted work' },
          },
        ],
      });

      let resolvePrompt!: (value: PromptResponse) => void;
      const promptSpy = vi
        .spyOn(AcpServer.prototype, 'prompt')
        .mockImplementationOnce(
          () =>
            new Promise<PromptResponse>((resolve) => {
              resolvePrompt = resolve;
            }),
        )
        .mockResolvedValueOnce({ stopReason: 'end_turn' });
      vi.spyOn(AcpServer.prototype, 'cancel').mockImplementation(async () => {
        resolvePrompt({ stopReason: 'cancelled' });
      });

      const running = server.prompt({
        sessionId: ID,
        prompt: [{ type: 'text', text: 'interrupted work' }],
        _meta: { [INVOCATION_CONTEXT_META_KEY]: { promptId: 'p-unknown' } },
      });
      await server.extMethod(PROMPT_CANCEL_METHOD, { sessionId: ID });
      await running;

      expect(
        await server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionContinue, {
          sessionId: ID,
        }),
      ).toEqual({
        accepted: false,
        interruption: 'interrupted_prompt',
      });
      expect(
        await server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionContinue, {
          sessionId: ID,
          confirmCancellation: 'p-unknown',
        }),
      ).toEqual({
        accepted: true,
        interruption: 'interrupted_prompt',
      });

      expect(
        await server.prompt({
          sessionId: ID,
          prompt: [],
          _meta: {
            [META_KEYS.continueLastTurn]: true,
            [META_KEYS.confirmCancellation]: 'p-unknown',
          },
        }),
      ).toEqual({ stopReason: 'end_turn' });
      expect(promptSpy).toHaveBeenCalledTimes(2);
    });
  });
});
