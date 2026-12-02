/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Unit tests for the `BridgeFileSystem` injection seam introduced in
 * #4175 PR F1 step 5. The wider 174-test `httpAcpBridge.test.ts` suite
 * exercises BridgeClient end-to-end via the lifted factory, but none
 * of those tests wire `fileSystem` — they all exercise the inline
 * `fs.writeFile` / `fs.readFile` proxy. These tests close that gap
 * (wenshao #4319 Critical fold-in): they directly assert that
 *
 *   1. when `fileSystem` is provided, both `writeTextFile` and
 *      `readTextFile` delegate every call to it (and the inline
 *      proxy is fully bypassed — no `fs.writeFile` syscall);
 *   2. when `fileSystem` is omitted, the inline proxy runs and
 *      reads / writes real disk (sanity check that the fallback
 *      path the 8-arg constructor's positional slot opt-outs to
 *      still works).
 *
 * Regression guard: the constructor takes 8 positional args; the
 * 6th (`fileSystem`) is optional. A subtle re-ordering (or
 * dropping the arg from `bridge.ts`'s factory
 * `new BridgeClient(..., opts.fileSystem)` call) would silently
 * bypass the adapter in production. Test #1 + #2 catch that
 * because the mock fileSystem would never be called.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  ReadTextFileRequest,
  ReadTextFileResponse,
  RequestPermissionRequest,
  SessionNotification,
  WriteTextFileRequest,
  WriteTextFileResponse,
} from '@agentclientprotocol/sdk';
import { RequestError } from '@agentclientprotocol/sdk';
import {
  ClientMcpRegistrar,
  ToolNames,
  type ClientMcpFrame,
} from '@qwen-code/qwen-code-core';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import {
  BridgeClient,
  type BridgeClientDeferredArtifactBatch,
  type BridgeClientSessionEntry,
} from './bridgeClient.js';
import {
  type LiveSpeakToUserHandler,
  MAX_SUB_SESSION_NAME_CHARS,
  MAX_SUB_SESSION_PROMPT_CHARS,
  type ExternalToolGuardHandler,
} from './bridgeOptions.js';
import { SERVE_CONTROL_EXT_METHODS } from './status.js';
import type { BridgeFileSystem } from './bridgeFileSystem.js';
import type {
  BridgePendingInteraction,
  MidTurnQueueEntry,
  PendingPromptEntry,
} from './bridgeTypes.js';
import {
  MID_TURN_RECONCILIATION_RING_SIZE,
  TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD,
} from './bridgeTypes.js';
import type {
  ClientMcpMessageSender,
  CurrentSessionScheduledTaskCreateInfo,
  CurrentSessionScheduledTaskCreateResult,
} from './bridgeOptions.js';
import { CancelSentinelCollisionError } from './bridgeErrors.js';
import {
  CANCEL_VOTE_SENTINEL,
  MultiClientPermissionMediator,
} from './permissionMediator.js';
import { SessionArtifactStore } from './sessionArtifacts.js';
import {
  SESSION_ATTACHMENT_MAX_ITEM_BYTES,
  SessionAttachmentStore,
} from './sessionAttachments.js';

/**
 * Minimal-stub constructor for a `BridgeClient` whose only purpose is
 * to exercise `writeTextFile` / `readTextFile`. The 5 callback args
 * before `fileSystem` are filled with thrower-defaults so any test
 * that accidentally hits the permission path (instead of the fs path)
 * fails loudly instead of silently. F3 Commit 3 replaced the pre-F3
 * `registerPending` + `rollbackPending` callbacks with a single
 * `MultiClientPermissionMediator` reference; the test stub provides
 * a thrower-Mediator that fails any unexpected `request()` /
 * `vote()` / `forgetSession()` call.
 */
function makeClient(
  fileSystem?: BridgeFileSystem,
  managedGuard?: {
    resolveEntry: (sessionId?: string) => unknown;
    ownsSession?: (sessionId: string) => boolean;
    handler: ExternalToolGuardHandler;
  },
  currentSessionTask?: {
    resolveEntry: (sessionId?: string) => unknown;
    ownsSession?: (sessionId: string) => boolean;
    handler: NonNullable<
      import('./bridgeOptions.js').BridgeOptions['onCreateCurrentSessionScheduledTask']
    >;
  },
): BridgeClient {
  const noPermissionFlow = () => {
    throw new Error('test: permission flow should not run in fs-path tests');
  };
  // Wenshao review #4335 / 3272581569 — `BridgeClient.mediator` is
  // narrowed to `Pick<PermissionMediator, 'request'>`, so the
  // thrower stub only needs to provide `request`. Eliminates the
  // 5 unused-method placeholders the pre-narrowing version
  // required (policy/vote/forgetSession/peekSessionFor/pendingCount).
  const throwerMediator = { request: noPermissionFlow } as never;
  return new BridgeClient(
    (managedGuard?.resolveEntry ??
      currentSessionTask?.resolveEntry ??
      noPermissionFlow) as never, // resolveEntry
    noPermissionFlow as never, // resolvePendingRestoreEvents
    throwerMediator, // mediator (F3 Commit 3)
    0, // permissionTimeoutMs (disabled)
    Infinity, // maxPendingPerSession (disabled)
    fileSystem,
    undefined,
    undefined,
    undefined,
    managedGuard?.ownsSession ??
      currentSessionTask?.ownsSession ??
      (() => true),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => false,
    undefined,
    undefined,
    undefined,
    managedGuard?.handler,
    undefined,
    undefined,
    undefined,
    currentSessionTask?.handler,
  );
}

function makeLiveSpeakClient(
  handler: LiveSpeakToUserHandler,
  ownsSession: (sessionId: string) => boolean = () => true,
): BridgeClient {
  const noPermissionFlow = () => {
    throw new Error('test: permission flow should not run');
  };
  return new BridgeClient(
    (() => undefined) as never,
    (() => undefined) as never,
    { request: noPermissionFlow } as never,
    0,
    Infinity,
    undefined,
    undefined,
    undefined,
    undefined,
    ownsSession,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => handler,
  );
}

describe('BridgeClient — Live speak-to-user channel', () => {
  it('routes exact speech only for a session owned by the connection', async () => {
    const handler = vi.fn(async () => undefined);
    const client = makeLiveSpeakClient(
      handler,
      (sessionId) => sessionId === 'live-session',
    );

    await expect(
      client.extMethod(SERVE_CONTROL_EXT_METHODS.liveSpeakToUser, {
        callerSessionId: 'live-session',
        message: '原样说出这句话。',
      }),
    ).resolves.toEqual({ accepted: true });
    expect(handler).toHaveBeenCalledWith({
      callerSessionId: 'live-session',
      message: '原样说出这句话。',
    });

    await expect(
      client.extMethod(SERVE_CONTROL_EXT_METHODS.liveSpeakToUser, {
        callerSessionId: 'other-session',
        message: '不应发送',
      }),
    ).rejects.toMatchObject({ code: -32602 });
  });

  it('reports an ended voice call without claiming that speech was delivered', async () => {
    const client = makeLiveSpeakClient(
      vi.fn(async () => false),
      (sessionId) => sessionId === 'live-session',
    );
    await expect(
      client.extMethod(SERVE_CONTROL_EXT_METHODS.liveSpeakToUser, {
        callerSessionId: 'live-session',
        message: '任务完成了。',
      }),
    ).resolves.toEqual({ accepted: false });
  });
});

describe('BridgeClient — background notification turn boundary', () => {
  it('publishes the child end-turn signal for the owned live session', async () => {
    const sessionId = 'session-background';
    const publish = vi.fn().mockReturnValue(true);
    const entry = { sessionId, events: { publish } };
    const noFlow = () => {
      throw new Error('test: permission flow should not run');
    };
    const client = new BridgeClient(
      ((id: string) => (id === sessionId ? entry : undefined)) as never,
      noFlow as never,
      { request: noFlow } as never,
      0,
      Infinity,
    );

    await client.extNotification('_qwencode/end_turn', {
      sessionId,
      reason: 'end_turn',
      source: 'background_notification',
    });

    expect(publish).toHaveBeenCalledWith({
      type: 'background_notification_turn_complete',
      data: { sessionId, reason: 'end_turn' },
    });
  });

  it('marks the session active for a goal-turn start signal', async () => {
    const sessionId = 'session-goal';
    const publish = vi.fn();
    const entry = { sessionId, events: { publish }, goalTurnActive: false };
    const noFlow = () => {
      throw new Error('test: permission flow should not run');
    };
    const client = new BridgeClient(
      ((id: string) => (id === sessionId ? entry : undefined)) as never,
      noFlow as never,
      { request: noFlow } as never,
      0,
      Infinity,
    );

    await client.extNotification('_qwencode/start_turn', {
      sessionId,
      source: 'goal',
    });

    expect(entry.goalTurnActive).toBe(true);
    expect(publish).not.toHaveBeenCalled();

    await client.extNotification('_qwencode/end_turn', {
      sessionId,
      reason: 'end_turn',
      source: 'goal',
      promptId: 'session-goal########1',
    });

    expect(entry.goalTurnActive).toBe(false);
  });

  it('publishes a real turn_complete for a goal-turn end signal', async () => {
    const sessionId = 'session-goal';
    const publish = vi.fn().mockReturnValue(true);
    const entry = { sessionId, events: { publish } };
    const noFlow = () => {
      throw new Error('test: permission flow should not run');
    };
    const client = new BridgeClient(
      ((id: string) => (id === sessionId ? entry : undefined)) as never,
      noFlow as never,
      { request: noFlow } as never,
      0,
      Infinity,
    );

    await client.extNotification('_qwencode/end_turn', {
      sessionId,
      reason: 'end_turn',
      source: 'goal',
      promptId: 'session-goal########3',
    });

    expect(publish).toHaveBeenCalledWith({
      type: 'turn_complete',
      promptId: 'session-goal########3',
      data: {
        sessionId,
        stopReason: 'end_turn',
        promptId: 'session-goal########3',
      },
    });
  });

  it('drops a goal-turn end signal without a promptId', async () => {
    const sessionId = 'session-goal';
    const publish = vi.fn();
    const entry = { sessionId, events: { publish } };
    const noFlow = () => {
      throw new Error('test: permission flow should not run');
    };
    const client = new BridgeClient(
      ((id: string) => (id === sessionId ? entry : undefined)) as never,
      noFlow as never,
      { request: noFlow } as never,
      0,
      Infinity,
    );

    await client.extNotification('_qwencode/end_turn', {
      sessionId,
      reason: 'end_turn',
      source: 'goal',
    });

    expect(publish).not.toHaveBeenCalled();
  });

  it('drops malformed or foreign end-turn signals', async () => {
    const publish = vi.fn();
    const entry = { sessionId: 'owned', events: { publish } };
    const noFlow = () => {
      throw new Error('test: permission flow should not run');
    };
    const client = new BridgeClient(
      ((id: string) => (id === 'owned' ? entry : undefined)) as never,
      noFlow as never,
      { request: noFlow } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      undefined,
      (id) => id === 'owned',
    );

    await client.extNotification('_qwencode/end_turn', {
      sessionId: 'owned',
      reason: 'end_turn',
      source: 'forged',
    });
    await client.extNotification('_qwencode/end_turn', {
      sessionId: 'foreign',
      reason: 'end_turn',
      source: 'background_notification',
    });

    expect(publish).not.toHaveBeenCalled();
  });
});

describe('BridgeClient — managed external tool guard', () => {
  it('uses runtime-owned session/prompt identity before calling the host', async () => {
    const handler = vi.fn<ExternalToolGuardHandler>().mockResolvedValue({
      allowed: true,
    });
    const entry: {
      sessionId: string;
      workspaceCwd: string;
      effectiveCwd: string;
      promptActive: boolean;
      activePromptId?: string;
    } = {
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      effectiveCwd: '/workspace/worktree',
      promptActive: true,
      activePromptId: 'prompt-1',
    };
    const client = makeClient(undefined, {
      resolveEntry: (sessionId) =>
        sessionId === entry.sessionId ? entry : undefined,
      handler,
    });

    await expect(
      client.extMethod(SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare, {
        sessionId: 'session-1',
        promptId: 'prompt-1',
        toolCallId: 'call-1',
        toolName: 'write_file',
        arguments: { path: 'README.md' },
      }),
    ).resolves.toEqual({ allowed: true });
    expect(handler).toHaveBeenCalledWith({
      sessionId: 'session-1',
      promptId: 'prompt-1',
      toolCallId: 'call-1',
      toolName: 'write_file',
      arguments: { path: 'README.md' },
      effectiveCwd: '/workspace/worktree',
    });
  });

  it.each([true, false, undefined])(
    'forwards only a true top-level permissionChecked marker (%s)',
    async (permissionChecked) => {
      const handler = vi.fn<ExternalToolGuardHandler>().mockResolvedValue({
        allowed: true,
      });
      const entry = {
        sessionId: 'session-1',
        effectiveCwd: '/workspace/worktree',
        promptActive: true,
        activePromptId: 'prompt-1',
      };
      const client = makeClient(undefined, {
        resolveEntry: () => entry,
        handler,
      });
      const args = { command: 'pwd', permissionChecked: true };

      await expect(
        client.extMethod(SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare, {
          sessionId: 'session-1',
          promptId: 'prompt-1',
          toolCallId: 'call-1',
          toolName: 'run_shell_command',
          arguments: args,
          ...(permissionChecked === undefined ? {} : { permissionChecked }),
        }),
      ).resolves.toEqual({ allowed: true });
      expect(handler).toHaveBeenCalledExactlyOnceWith({
        sessionId: 'session-1',
        promptId: 'prompt-1',
        toolCallId: 'call-1',
        toolName: 'run_shell_command',
        arguments: args,
        effectiveCwd: '/workspace/worktree',
        ...(permissionChecked === true ? { permissionChecked: true } : {}),
      });
    },
  );

  it.each(['true', 1, null, {}])(
    'rejects a non-boolean permissionChecked marker (%j)',
    async (permissionChecked) => {
      const handler = vi.fn<ExternalToolGuardHandler>();
      const client = makeClient(undefined, {
        resolveEntry: () => ({
          sessionId: 'session-1',
          promptActive: true,
          activePromptId: 'prompt-1',
        }),
        handler,
      });

      await expect(
        client.extMethod(SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare, {
          sessionId: 'session-1',
          promptId: 'prompt-1',
          toolCallId: 'call-1',
          toolName: 'run_shell_command',
          arguments: { command: 'pwd' },
          permissionChecked,
        }),
      ).rejects.toThrow('Invalid external tool guard request');
      expect(handler).not.toHaveBeenCalled();
    },
  );

  it('ignores a forged effective directory in the child payload', async () => {
    const handler = vi.fn<ExternalToolGuardHandler>().mockResolvedValue({
      allowed: true,
    });
    const entry: {
      sessionId: string;
      workspaceCwd: string;
      effectiveCwd: string;
      promptActive: boolean;
      activePromptId?: string;
    } = {
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      effectiveCwd: '/workspace/worktree',
      promptActive: true,
      activePromptId: 'prompt-1',
    };
    const client = makeClient(undefined, {
      resolveEntry: (sessionId) =>
        sessionId === entry.sessionId ? entry : undefined,
      handler,
    });

    await expect(
      client.extMethod(SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare, {
        sessionId: 'session-1',
        promptId: 'prompt-1',
        toolCallId: 'call-1',
        toolName: 'write_file',
        arguments: { path: 'README.md' },
        effectiveCwd: '/forged/effective',
      }),
    ).resolves.toEqual({ allowed: true });
    expect(handler).toHaveBeenCalledWith({
      sessionId: 'session-1',
      promptId: 'prompt-1',
      toolCallId: 'call-1',
      toolName: 'write_file',
      arguments: { path: 'README.md' },
      effectiveCwd: '/workspace/worktree',
    });
  });

  it('accepts a prompt-less shell check validated by session ownership', async () => {
    const handler = vi.fn<ExternalToolGuardHandler>().mockResolvedValue({
      allowed: true,
    });
    const entry: {
      sessionId: string;
      workspaceCwd: string;
      effectiveCwd: string;
      promptActive: boolean;
      activePromptId?: string;
    } = {
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      effectiveCwd: '/workspace/worktree',
      promptActive: false,
    };
    const client = makeClient(undefined, {
      resolveEntry: (sessionId) =>
        sessionId === entry.sessionId ? entry : undefined,
      handler,
    });

    await expect(
      client.extMethod(SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare, {
        sessionId: 'session-1',
        toolCallId: 'call-1',
        toolName: 'run_shell_command',
        arguments: { command: 'pwd' },
      }),
    ).resolves.toEqual({ allowed: true });
    expect(handler).toHaveBeenCalledWith({
      sessionId: 'session-1',
      toolCallId: 'call-1',
      toolName: 'run_shell_command',
      arguments: { command: 'pwd' },
      effectiveCwd: '/workspace/worktree',
    });
  });

  it('rejects an empty prompt id in a guard request', async () => {
    const handler = vi.fn<ExternalToolGuardHandler>().mockResolvedValue({
      allowed: true,
    });
    const client = makeClient(undefined, {
      resolveEntry: () => ({
        sessionId: 'session-1',
        promptActive: true,
        activePromptId: 'prompt-1',
      }),
      handler,
    });

    await expect(
      client.extMethod(SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare, {
        sessionId: 'session-1',
        promptId: '',
        toolCallId: 'call-1',
        toolName: 'run_shell_command',
        arguments: {},
      }),
    ).rejects.toThrow('Invalid external tool guard request');
    expect(handler).not.toHaveBeenCalled();
  });

  it('rejects a stale prompt without contacting the host', async () => {
    const handler = vi.fn<ExternalToolGuardHandler>().mockResolvedValue({
      allowed: true,
    });
    const client = makeClient(undefined, {
      resolveEntry: () => ({
        sessionId: 'session-1',
        promptActive: true,
        activePromptId: 'prompt-current',
      }),
      handler,
    });

    await expect(
      client.extMethod(SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare, {
        sessionId: 'session-1',
        promptId: 'prompt-stale',
        toolCallId: 'call-1',
        toolName: 'write_file',
        arguments: {},
      }),
    ).rejects.toThrow('not the active prompt');
    expect(handler).not.toHaveBeenCalled();
  });

  it('discards an allow when the prompt stops while the provider is pending', async () => {
    let release!: () => void;
    const providerPending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handler = vi.fn<ExternalToolGuardHandler>(async () => {
      await providerPending;
      return { allowed: true };
    });
    const entry: {
      sessionId: string;
      promptActive: boolean;
      activePromptId?: string;
    } = {
      sessionId: 'session-1',
      promptActive: true,
      activePromptId: 'prompt-1',
    };
    const client = makeClient(undefined, {
      resolveEntry: (sessionId) =>
        sessionId === entry.sessionId ? entry : undefined,
      handler,
    });

    const pending = client.extMethod(
      SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare,
      {
        sessionId: 'session-1',
        promptId: 'prompt-1',
        toolCallId: 'call-1',
        toolName: 'write_file',
        arguments: {},
      },
    );
    await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce());
    entry.promptActive = false;
    delete entry.activePromptId;
    release();

    await expect(pending).rejects.toThrow('no longer active');
  });

  it('does not route unrelated extension methods through the tool guard handler', async () => {
    const handler = vi.fn<ExternalToolGuardHandler>().mockResolvedValue({
      allowed: true,
    });
    const client = makeClient(undefined, {
      resolveEntry: () => ({
        sessionId: 'session-1',
        promptActive: true,
        activePromptId: 'prompt-1',
      }),
      handler,
    });

    const err = await client
      .extMethod('qwen/control/unrelated-method', {
        sessionId: 'session-1',
        promptId: 'prompt-1',
        toolCallId: 'call-1',
        toolName: 'write_file',
        arguments: {},
      })
      .catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(RequestError);
    expect((err as RequestError).code).toBe(-32601);
    expect(handler).not.toHaveBeenCalled();
  });

  it('rejects a session not owned by this channel', async () => {
    const handler = vi.fn<ExternalToolGuardHandler>().mockResolvedValue({
      allowed: true,
    });
    const client = makeClient(undefined, {
      resolveEntry: () => ({
        sessionId: 'session-foreign',
        promptActive: true,
        activePromptId: 'prompt-1',
      }),
      ownsSession: () => false,
      handler,
    });

    await expect(
      client.extMethod(SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare, {
        sessionId: 'session-foreign',
        promptId: 'prompt-1',
        toolCallId: 'call-1',
        toolName: 'write_file',
        arguments: {},
      }),
    ).rejects.toThrow('not owned');
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    { allowed: 'yes' },
    { allowed: true, reason: 'not valid for allow' },
    { allowed: false, reason: 'line one\nline two' },
    { allowed: false, reason: 'line one\u2028line two' },
    { allowed: false, extra: true },
  ])('fails closed for malformed host result %#', async (result) => {
    const handler = vi
      .fn<ExternalToolGuardHandler>()
      .mockResolvedValue(result as never);
    const entry = {
      sessionId: 'session-1',
      promptActive: true,
      activePromptId: 'prompt-1',
    };
    const client = makeClient(undefined, {
      resolveEntry: () => entry,
      handler,
    });

    await expect(
      client.extMethod(SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare, {
        sessionId: 'session-1',
        promptId: 'prompt-1',
        toolCallId: 'call-1',
        toolName: 'write_file',
        arguments: {},
      }),
    ).rejects.toThrow('invalid result');
  });
});

describe('BridgeClient — Mod log lines', () => {
  const noPermissionFlow = () => {
    throw new Error('test: permission flow should not run');
  };
  const client = (owns: boolean) => {
    const publish = vi.fn().mockReturnValue(true);
    const entry = { sessionId: 'session-1', events: { publish } };
    return {
      publish,
      client: new BridgeClient(
        ((id: string) => (id === 'session-1' ? entry : undefined)) as never,
        (() => undefined) as never,
        { request: noPermissionFlow } as never,
        0,
        Infinity,
        undefined,
        undefined,
        undefined,
        undefined,
        () => owns,
      ),
    };
  };

  it("forwards a Mod's log line to the session's stream", async () => {
    const { client: bridge, publish } = client(true);
    await bridge.extNotification('qwen/notify/session/mod-log', {
      sessionId: 'session-1',
      plugin: 'zh-display',
      text: 'translated 3 blocks',
    });
    expect(publish).toHaveBeenCalledOnce();
    expect(publish.mock.calls[0][0]).toMatchObject({
      type: 'mod_log',
      data: {
        sessionId: 'session-1',
        plugin: 'zh-display',
        text: 'translated 3 blocks',
      },
    });
  });

  it('drops a malformed line and one for a session it does not own', async () => {
    const owned = client(true);
    await owned.client.extNotification('qwen/notify/session/mod-log', {
      sessionId: 'session-1',
      plugin: 'zh-display',
    });
    expect(owned.publish).not.toHaveBeenCalled();
    const foreign = client(false);
    await foreign.client.extNotification('qwen/notify/session/mod-log', {
      sessionId: 'session-1',
      plugin: 'zh-display',
      text: 'hi',
    });
    expect(foreign.publish).not.toHaveBeenCalled();
  });
});

describe('BridgeClient — recording degradation ownership', () => {
  it('keeps session-level recording degradation prompt-neutral', async () => {
    const sessionId = 'session-with-active-prompt';
    const publish = vi.fn().mockReturnValue(true);
    const entry = {
      sessionId,
      events: { publish },
      recordingDegraded: false,
      activePromptId: 'prompt-active',
      activePromptOriginatorClientId: 'client-1',
    };
    const noPermissionFlow = () => {
      throw new Error('test: permission flow should not run');
    };
    const client = new BridgeClient(
      ((id: string) => (id === sessionId ? entry : undefined)) as never,
      (() => undefined) as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );

    await client.extNotification('qwen/notify/session/recording-degraded', {
      v: 1,
      sessionId,
      reason: 'write_failed',
    });

    expect(entry.recordingDegraded).toBe(true);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0][0]).toMatchObject({
      type: 'session_recording_degraded',
      originatorClientId: 'client-1',
    });
    expect(publish.mock.calls[0][0]).not.toHaveProperty('promptId');
  });

  it('drops a stale channel notification for another channel session', async () => {
    const sessionId = 'session-owned-by-new-channel';
    const publish = vi.fn();
    const foreignEntry = {
      sessionId,
      events: { publish },
      recordingDegraded: false,
    };
    const noPermissionFlow = () => {
      throw new Error('test: permission flow should not run');
    };
    const client = new BridgeClient(
      ((id: string) => (id === sessionId ? foreignEntry : undefined)) as never,
      (() => undefined) as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      undefined,
      () => false,
    );

    await client.extNotification('qwen/notify/session/recording-degraded', {
      v: 1,
      sessionId,
      reason: 'write_failed',
    });

    expect(foreignEntry.recordingDegraded).toBe(false);
    expect(publish).not.toHaveBeenCalled();
  });

  it('keeps early recording buffers isolated between channel clients', async () => {
    const sessionId = 'future-session-on-new-channel';
    const noPermissionFlow = () => {
      throw new Error('test: permission flow should not run');
    };
    const staleClient = new BridgeClient(
      (() => undefined) as never,
      (() => undefined) as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );
    await staleClient.extNotification(
      'qwen/notify/session/recording-degraded',
      { v: 1, sessionId, reason: 'write_failed' },
    );

    const freshClient = makeClient();
    const publish = vi.fn();
    const freshEntry = {
      sessionId,
      events: { publish },
      recordingDegraded: false,
    };
    freshClient.drainEarlyEvents(sessionId, freshEntry as never);

    expect(freshEntry.recordingDegraded).toBe(false);
    expect(publish).not.toHaveBeenCalled();
  });
});

describe('BridgeClient — BridgeFileSystem injection seam (F1 step 5)', () => {
  describe('writeTextFile', () => {
    it('delegates to the injected fileSystem.writeText, bypassing the inline fs proxy', async () => {
      const writeText = vi
        .fn<(p: WriteTextFileRequest) => Promise<WriteTextFileResponse>>()
        .mockResolvedValue({});
      const readText =
        vi.fn<(p: ReadTextFileRequest) => Promise<ReadTextFileResponse>>();
      const fakeFs: BridgeFileSystem = { writeText, readText };

      const client = makeClient(fakeFs);
      const params: WriteTextFileRequest = {
        path: '/this/path/never/touches/disk',
        content: 'injected-content',
        sessionId: 'sess:test',
      };

      const response = await client.writeTextFile(params);

      expect(response).toEqual({});
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText).toHaveBeenCalledWith(params);
      expect(readText).not.toHaveBeenCalled();
    });

    it('does NOT touch real fs when delegating — the mock is invoked without any disk touch', async () => {
      const writeText = vi
        .fn<(p: WriteTextFileRequest) => Promise<WriteTextFileResponse>>()
        .mockResolvedValue({});
      const fakeFs: BridgeFileSystem = {
        writeText,
        readText: vi.fn(),
      };
      const client = makeClient(fakeFs);

      // A path no real disk would ever resolve to. Delegation skips
      // realpath / writeFile entirely, so the call succeeds purely
      // on the mock's resolve. Cross-platform-safe (avoiding `/proc/`
      // because macOS / Windows would treat that path differently
      // than Linux — the inline proxy's dangling-symlink fallback
      // would write through there on macOS).
      await client.writeTextFile({
        path: '/this/dir/never/exists/file.txt',
        content: '',
        sessionId: 'sess:test',
      });

      expect(writeText).toHaveBeenCalled();
    });
  });

  describe('readTextFile', () => {
    it('delegates to the injected fileSystem.readText, bypassing the inline fs proxy', async () => {
      const writeText =
        vi.fn<(p: WriteTextFileRequest) => Promise<WriteTextFileResponse>>();
      const readText = vi
        .fn<(p: ReadTextFileRequest) => Promise<ReadTextFileResponse>>()
        .mockResolvedValue({ content: 'injected-content' });
      const fakeFs: BridgeFileSystem = { writeText, readText };

      const client = makeClient(fakeFs);
      const params: ReadTextFileRequest = {
        path: '/this/path/never/touches/disk',
        sessionId: 'sess:test',
      };

      const response = await client.readTextFile(params);

      expect(response).toEqual({ content: 'injected-content' });
      expect(readText).toHaveBeenCalledTimes(1);
      expect(readText).toHaveBeenCalledWith(params);
      expect(writeText).not.toHaveBeenCalled();
    });

    it('propagates fileSystem.readText errors to the caller', async () => {
      const readText = vi.fn(async (): Promise<ReadTextFileResponse> => {
        throw new Error('adapter-rejected');
      });
      const client = makeClient({ writeText: vi.fn(), readText });

      await expect(
        client.readTextFile({ path: '/x', sessionId: 'sess:test' }),
      ).rejects.toThrow('adapter-rejected');
    });
  });

  describe('FsError preservation over ACP wire (#4175 F4 prereq, Codex #4360 round 2)', () => {
    // The fix scope: when `BridgeFileSystem.writeText` /
    // `BridgeFileSystem.readText` throw a structured `FsError`, the
    // BridgeClient must rethrow as ACP `RequestError` with `data.
    // errorKind` / `data.hint` / `data.status` preserved. Pre-fix
    // the ACP SDK serialized only `error.message` so SDK consumers
    // lost the discriminator and had to regex-match the message.
    //
    // FsError lives in `cli/src/serve/fs/errors.ts` — acp-bridge can't
    // import it (cross-package dep inversion), so we synthesize the
    // shape directly here. The duck typing in
    // `preserveFsErrorOverAcp` keys on `err.name === 'FsError'` +
    // `typeof err.kind === 'string'`.

    function makeFsError(
      kind: string,
      message: string,
      extras: { hint?: string; status?: number } = {},
    ): Error {
      const err = new Error(message);
      err.name = 'FsError';
      (err as unknown as { kind: string }).kind = kind;
      if (extras.hint !== undefined) {
        (err as unknown as { hint: string }).hint = extras.hint;
      }
      if (extras.status !== undefined) {
        (err as unknown as { status: number }).status = extras.status;
      }
      return err;
    }

    it('writeTextFile rethrows FsError as ACP RequestError with errorKind in data', async () => {
      const writeText = vi.fn(async (): Promise<WriteTextFileResponse> => {
        throw makeFsError(
          'untrusted_workspace',
          'workspace is not trusted; write operations are forbidden',
          {
            status: 403,
            hint: 'enable trust via createWorkspaceFileSystemFactory',
          },
        );
      });
      const client = makeClient({ writeText, readText: vi.fn() });

      const err = (await client
        .writeTextFile({
          path: '/x',
          content: 'y',
          sessionId: 'sess:test',
        })
        .catch((e) => e)) as Error & { code?: number; data?: unknown };

      // Reshaped as JSON-RPC RequestError (-32603 = internal error)
      // with structured data field.
      expect(err.name).toBe('RequestError');
      expect(err.code).toBe(-32603);
      expect(err.message).toContain('not trusted');
      expect(err.data).toMatchObject({
        errorKind: 'untrusted_workspace',
        status: 403,
        hint: expect.any(String),
      });
    });

    it('readTextFile rethrows FsError preserving symlink_escape kind', async () => {
      const readText = vi.fn(async (): Promise<ReadTextFileResponse> => {
        throw makeFsError(
          'symlink_escape',
          'symlink resolves outside workspace',
          { status: 400 },
        );
      });
      const client = makeClient({ writeText: vi.fn(), readText });

      const err = (await client
        .readTextFile({ path: '/x', sessionId: 'sess:test' })
        .catch((e) => e)) as Error & { code?: number; data?: unknown };

      expect(err.name).toBe('RequestError');
      expect(err.code).toBe(-32603);
      expect(err.data).toMatchObject({
        errorKind: 'symlink_escape',
        status: 400,
      });
      // No `hint` field on this FsError → not stamped (spread guard).
      expect((err.data as { hint?: unknown }).hint).toBeUndefined();
    });

    it('readTextFile maps parse_error FsError to invalid params', async () => {
      const readText = vi.fn(async (): Promise<ReadTextFileResponse> => {
        throw makeFsError(
          'parse_error',
          'limit must be a positive integer, got 1.5',
          { status: 400 },
        );
      });
      const client = makeClient({ writeText: vi.fn(), readText });

      const err = (await client
        .readTextFile({ path: '/x', sessionId: 'sess:test', limit: 1.5 })
        .catch((e) => e)) as Error & { code?: number; data?: unknown };

      expect(err.name).toBe('RequestError');
      expect(err.code).toBe(-32602);
      expect(err.data).toMatchObject({
        errorKind: 'parse_error',
        status: 400,
      });
    });

    it('passes non-FsError errors through unchanged (no RequestError wrap)', async () => {
      // Plain Error → bridgeClient must NOT wrap it. Only structured
      // FsError gets the reshape. ACP's default serialization is
      // adequate for unstructured errors.
      const writeText = vi.fn(async (): Promise<WriteTextFileResponse> => {
        throw new Error('boring generic failure');
      });
      const client = makeClient({ writeText, readText: vi.fn() });

      const err = (await client
        .writeTextFile({
          path: '/x',
          content: 'y',
          sessionId: 'sess:test',
        })
        .catch((e) => e)) as Error & { code?: number; data?: unknown };

      // Original Error preserved — no JSON-RPC code stamped.
      expect(err.name).toBe('Error');
      expect(err.message).toBe('boring generic failure');
      expect(err.code).toBeUndefined();
      expect(err.data).toBeUndefined();
    });

    it('readTextFile passes non-FsError errors through unchanged (wenshao #4360 review)', async () => {
      // Symmetric guard for the read-side `preserveFsErrorOverAcp`
      // call. The write- and read-side catch blocks are independent
      // try/catch wrappers in `bridgeClient.ts`; if a future refactor
      // diverges them (e.g. adds Error-wrapping to one but not the
      // other), this test catches the read-side regression.
      const readText = vi.fn(async (): Promise<ReadTextFileResponse> => {
        throw new Error('generic read failure');
      });
      const client = makeClient({ writeText: vi.fn(), readText });

      const err = (await client
        .readTextFile({ path: '/x', sessionId: 'sess:test' })
        .catch((e) => e)) as Error & { code?: number; data?: unknown };

      expect(err.name).toBe('Error');
      expect(err.message).toBe('generic read failure');
      expect(err.code).toBeUndefined();
      expect(err.data).toBeUndefined();
    });

    it('preserves hint field when present on the FsError', async () => {
      const writeText = vi.fn(async (): Promise<WriteTextFileResponse> => {
        throw makeFsError(
          'file_too_large',
          'file of 6 MiB exceeds write cap of 5 MiB',
          { hint: 'split large writes into bounded chunks', status: 413 },
        );
      });
      const client = makeClient({ writeText, readText: vi.fn() });

      const err = (await client
        .writeTextFile({
          path: '/x',
          content: 'y',
          sessionId: 'sess:test',
        })
        .catch((e) => e)) as Error & { code?: number; data?: unknown };

      expect((err.data as { hint?: string }).hint).toBe(
        'split large writes into bounded chunks',
      );
      expect((err.data as { errorKind?: string }).errorKind).toBe(
        'file_too_large',
      );
    });

    it('does not wrap an error that LOOKS like FsError but has wrong name', async () => {
      // Defensive: an unrelated error class with a `kind` field but
      // a different `name` should fall through to the unstructured
      // path. Prevents accidental wrapping of e.g. permission errors
      // that happen to carry a `kind` discriminator.
      const writeText = vi.fn(async (): Promise<WriteTextFileResponse> => {
        const err = new Error('looks-similar');
        err.name = 'PermissionForbiddenError';
        (err as unknown as { kind: string }).kind =
          'designated_originator_mismatch';
        throw err;
      });
      const client = makeClient({ writeText, readText: vi.fn() });

      const err = (await client
        .writeTextFile({
          path: '/x',
          content: 'y',
          sessionId: 'sess:test',
        })
        .catch((e) => e)) as Error & { code?: number };

      expect(err.name).toBe('PermissionForbiddenError');
      expect(err.code).toBeUndefined();
    });
  });

  describe('inline fallback when fileSystem is omitted (regression guard)', () => {
    let tmpDir: string;
    beforeEach(async () => {
      tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bridgeclient-test-'));
    });
    afterEach(async () => {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    });

    it('writeTextFile actually writes to disk through the inline proxy', async () => {
      const client = makeClient(/* no fileSystem */);
      const target = path.join(tmpDir, 'inline.txt');

      await client.writeTextFile({
        path: target,
        content: 'inline-content',
        sessionId: 'sess:test',
      });

      const onDisk = await fsp.readFile(target, 'utf8');
      expect(onDisk).toBe('inline-content');
    });

    it('readTextFile actually reads from disk through the inline proxy', async () => {
      const client = makeClient(/* no fileSystem */);
      const target = path.join(tmpDir, 'src.txt');
      await fsp.writeFile(target, 'on-disk-content', 'utf8');

      const response = await client.readTextFile({
        path: target,
        sessionId: 'sess:test',
      });

      expect(response.content).toBe('on-disk-content');
    });

    it('readTextFile rejects fractional positive limits before slicing inline content', async () => {
      const client = makeClient(/* no fileSystem */);
      const target = path.join(tmpDir, 'lines.txt');
      await fsp.writeFile(target, 'a\nb\nc\n', 'utf8');

      const err = await client
        .readTextFile({
          path: target,
          sessionId: 'sess:test',
          line: 1,
          limit: 1.5,
        })
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(RequestError);
      expect((err as Error).message).toContain(
        '`limit` must be a positive integer, got 1.5',
      );
    });

    it('readTextFile rejects fractional positive lines before slicing inline content', async () => {
      const client = makeClient(/* no fileSystem */);
      const target = path.join(tmpDir, 'lines.txt');
      await fsp.writeFile(target, 'a\nb\nc\n', 'utf8');

      const err = await client
        .readTextFile({
          path: target,
          sessionId: 'sess:test',
          line: 1.5,
          limit: 1,
        })
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(RequestError);
      expect((err as Error).message).toContain(
        '`line` must be a positive integer, got 1.5',
      );
    });
  });
});

describe('BridgeClient — A2UI session update publishing', () => {
  it('publishes per-surface a2ui frames before the sanitized original frame', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const fakeEntry = {
      sessionId: 'sess:a2ui',
      activePromptId: 'prompt-a2ui',
      activePromptOriginatorClientId: 'client-1',
      events: { publish },
    };
    const noPermissionFlow = () => {
      throw new Error('test: permission flow should not run');
    };
    const client = new BridgeClient(
      ((sid: string) => (sid === 'sess:a2ui' ? fakeEntry : undefined)) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );
    const rawText =
      '[{"version":"v0.9","createSurface":{"surfaceId":"s1","components":[]}},' +
      '{"version":"v0.9","updateComponents":{"surfaceId":"s1","components":[]}},' +
      '{"version":"v0.9","updateDataModel":{"surfaceId":"s2","path":"/","value":1}}]\n' +
      'rendered fallback';

    await client.sessionUpdate({
      sessionId: 'sess:a2ui',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-1',
        _meta: { serverId: 'a2ui-ui', toolName: 'present_choices' },
        content: [
          { type: 'content', content: { type: 'text', text: rawText } },
        ],
        rawOutput: rawText,
      },
    } as Parameters<BridgeClient['sessionUpdate']>[0]);

    type PublishedFrame = {
      type: string;
      promptId?: string;
      originatorClientId?: string;
      data: {
        sessionId: string;
        update: {
          sessionUpdate: string;
          a2ui?: {
            surfaceId: string;
            callId?: string;
            commands: unknown[];
          };
          content?: Array<{ content: { text: string } }>;
          rawOutput?: string;
          _meta?: { source?: string };
        };
      };
    };
    const published = publish.mock.calls.map(
      ([frame]) => frame as PublishedFrame,
    );

    expect(published).toHaveLength(3);
    expect(published[0]).toMatchObject({
      type: 'session_update',
      promptId: 'prompt-a2ui',
      originatorClientId: 'client-1',
      data: {
        sessionId: 'sess:a2ui',
        update: {
          sessionUpdate: 'a2ui',
          a2ui: {
            surfaceId: 's1',
            callId: 'call-1',
          },
          _meta: { source: 'a2ui-bridge' },
        },
      },
    });
    expect(published[0].data.update.a2ui?.commands).toHaveLength(2);
    expect(published[1].data.update.a2ui).toMatchObject({
      surfaceId: 's2',
      callId: 'call-1',
    });
    expect(published[1].data.update.a2ui?.commands).toHaveLength(1);
    expect(published[2].originatorClientId).toBe('client-1');
    expect(published[2].promptId).toBe('prompt-a2ui');
    expect(published[2].data.update.content?.[0].content.text).toBe(
      'rendered fallback',
    );
    expect(published[2].data.update.rawOutput).toBe('rendered fallback');
    expect(JSON.stringify(published[2].data.update)).not.toContain(
      'createSurface',
    );
  });
});

describe('BridgeClient — mode promotion fallback', () => {
  it.each(['plan', 'auto-edit'])(
    'publishes %s policy metadata without an onModePromoted callback',
    async (currentModeId) => {
      const publish = vi.fn();
      const entry = { sessionId: 'sess:mode', events: { publish } };
      const client = new BridgeClient(
        (() => entry) as never,
        vi.fn(),
        {
          request: vi.fn(),
          cancelForPrompt: vi.fn(),
          cancelWorkflowApproval: vi.fn(),
          policy: 'first-responder',
          vote: vi.fn(),
        },
        0,
        Infinity,
      );

      await client.extNotification('qwen/notify/session/mode-update', {
        v: 1,
        sessionId: entry.sessionId,
        currentModeId,
        planExecutionMode: 'yolo',
      });

      const promoted = publish.mock.calls.find(
        ([event]) => event.type === 'approval_mode_changed',
      )?.[0];
      expect(promoted).toMatchObject({
        data: {
          sessionId: entry.sessionId,
          previous: 'default',
          next: currentModeId,
          persisted: false,
        },
      });
      if (currentModeId === 'plan') {
        expect(promoted.data.planExecutionMode).toBe('yolo');
      } else {
        expect(promoted.data).not.toHaveProperty('planExecutionMode');
      }
    },
  );
});

describe('BridgeClient — original timestamp preservation', () => {
  const noPermissionFlow = () => {
    throw new Error('test: permission flow should not run');
  };

  function makeClientFor(sessionId: string, publish: ReturnType<typeof vi.fn>) {
    const fakeEntry = { sessionId, events: { publish } };
    return new BridgeClient(
      ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );
  }

  it('lifts a replayed update._meta.timestamp to the envelope serverTimestamp', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const client = makeClientFor('sess:replay', publish);
    // A previous-day epoch — must survive to the envelope so EventBus does not
    // overwrite it with publish-time Date.now().
    const original = 1_700_000_000_000;

    await client.sessionUpdate({
      sessionId: 'sess:replay',
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'hi' },
        _meta: { timestamp: original },
      },
    } as Parameters<BridgeClient['sessionUpdate']>[0]);

    expect(publish).toHaveBeenCalledTimes(1);
    const frame = publish.mock.calls[0][0] as {
      _meta?: { serverTimestamp?: number };
    };
    expect(frame._meta?.serverTimestamp).toBe(original);
  });

  it('passes no envelope _meta for live updates without a timestamp', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const client = makeClientFor('sess:live', publish);

    await client.sessionUpdate({
      sessionId: 'sess:live',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'yo' },
      },
    } as Parameters<BridgeClient['sessionUpdate']>[0]);

    expect(publish).toHaveBeenCalledTimes(1);
    const frame = publish.mock.calls[0][0] as {
      _meta?: { serverTimestamp?: number };
    };
    // No envelope _meta → EventBus.publish applies its own Date.now() fallback.
    expect(frame._meta).toBeUndefined();
  });
});

describe('BridgeClient — token usage accounting', () => {
  const noFlow = () => {
    throw new Error('test: permission flow should not run');
  };

  function makeClientWithTokenHook(
    sessionId: string,
    onTokenUsage: (
      inputTokens: number,
      outputTokens: number,
      durationMs?: number,
      apiErrors?: number,
      apiRetries?: number,
    ) => void,
  ) {
    const fakeEntry = {
      sessionId,
      events: { publish: vi.fn().mockReturnValue(true) },
    };
    return new BridgeClient(
      ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
      noFlow as never,
      { request: noFlow } as never,
      0,
      Infinity,
      undefined, // fileSystem
      undefined, // onModelPromoted
      undefined, // onModePromoted
      undefined, // clientMcpSender
      undefined, // ownsSession → default () => true
      onTokenUsage,
    );
  }

  it('reports per-round input/output tokens from update._meta.usage', async () => {
    const onTokenUsage = vi.fn();
    const client = makeClientWithTokenHook('sess:usage', onTokenUsage);

    await client.sessionUpdate({
      sessionId: 'sess:usage',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          usage: { inputTokens: 1200, outputTokens: 340, totalTokens: 1540 },
          durationMs: 4200,
        },
      },
    } as Parameters<BridgeClient['sessionUpdate']>[0]);

    expect(onTokenUsage).toHaveBeenCalledTimes(1);
    // The sibling `_meta.durationMs` (LLM round-trip) rides through too; a frame
    // with no error/retry meta reports 0 for both API-health increments.
    expect(onTokenUsage).toHaveBeenCalledWith(1200, 340, 4200, 0, 0);
  });

  it('does not charge the metrics ring for a replayed timing frame', async () => {
    // Paged transcript replay emits one empty-text frame per recorded request
    // and tool call, carrying `_meta.timing` and deliberately no `_meta.usage`.
    // A present `usage.durationMs` is what marks a frame as a live model round,
    // so a timing frame must leave the token-burn and LLM-latency windows alone.
    const onTokenUsage = vi.fn();
    const client = makeClientWithTokenHook('sess:timing', onTokenUsage);

    for (const timing of [
      {
        kind: 'request',
        status: 'ok',
        durationMs: 6544,
        ttftMs: 2344,
        startedAt: 1_760_000_000_000,
        model: 'qwen3.8-max',
      },
      { kind: 'tool', durationMs: 16, callId: 'call-1', toolName: 'glob' },
    ]) {
      await client.sessionUpdate({
        sessionId: 'sess:timing',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: { timing },
        },
      } as Parameters<BridgeClient['sessionUpdate']>[0]);
    }

    expect(onTokenUsage).not.toHaveBeenCalled();
  });

  it('forwards per-round model API error / retry increments from _meta', async () => {
    const onTokenUsage = vi.fn();
    const client = makeClientWithTokenHook('sess:apihealth', onTokenUsage);

    await client.sessionUpdate({
      sessionId: 'sess:apihealth',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          usage: { inputTokens: 10, outputTokens: 5 },
          durationMs: 900,
          apiErrors: 2,
          apiRetries: 3,
        },
      },
    } as Parameters<BridgeClient['sessionUpdate']>[0]);

    expect(onTokenUsage).toHaveBeenCalledWith(10, 5, 900, 2, 3);
  });

  it('does not report when the update carries no usage meta', async () => {
    const onTokenUsage = vi.fn();
    const client = makeClientWithTokenHook('sess:nousage', onTokenUsage);

    await client.sessionUpdate({
      sessionId: 'sess:nousage',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'hello' },
      },
    } as Parameters<BridgeClient['sessionUpdate']>[0]);

    expect(onTokenUsage).not.toHaveBeenCalled();
  });

  it('defaults a missing input or output token field to 0', async () => {
    const onTokenUsage = vi.fn();
    const client = makeClientWithTokenHook('sess:partial', onTokenUsage);

    await client.sessionUpdate({
      sessionId: 'sess:partial',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: { usage: { outputTokens: 50 } },
      },
    } as Parameters<BridgeClient['sessionUpdate']>[0]);

    // No `_meta.durationMs` on this frame → the round-trip arg is undefined,
    // and the API-health increments default to 0.
    expect(onTokenUsage).toHaveBeenCalledWith(0, 50, undefined, 0, 0);
  });

  it('does NOT count tokens for replayed history frames (no live entry yet)', async () => {
    // Regression guard for the `session/load` replay path: HistoryReplayer
    // re-emits saved assistant usage as live `session/update` frames that reach
    // sessionUpdate *before* the session entry is registered, so `resolveEntry`
    // returns undefined and events flow through the pending-restore bus instead.
    // Counting those would dump the whole session's historical token total into
    // the current window as a phantom burn spike; the `&& entry` guard blocks it.
    const onTokenUsage = vi.fn();
    const publish = vi.fn().mockReturnValue(true);
    const sessionId = 'sess:replay';
    const client = new BridgeClient(
      (() => undefined) as never, // resolveEntry → no live entry yet (replay)
      ((sid: string) => (sid === sessionId ? { publish } : undefined)) as never, // restore bus
      { request: noFlow } as never,
      0,
      Infinity,
      undefined, // fileSystem
      undefined, // onModelPromoted
      undefined, // onModePromoted
      undefined, // clientMcpSender
      undefined, // ownsSession → default () => true
      onTokenUsage,
    );

    await client.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          usage: { inputTokens: 5000, outputTokens: 1200, totalTokens: 6200 },
          durationMs: 900,
        },
      },
    } as Parameters<BridgeClient['sessionUpdate']>[0]);

    // The frame is still published to the restore bus (history replay works)...
    expect(publish).toHaveBeenCalled();
    // ...but its historical usage is NOT added to the live token-burn metric.
    expect(onTokenUsage).not.toHaveBeenCalled();
  });

  it('does NOT count tokens when replaying history via seedSessionUpdates (batch load)', async () => {
    // #6309 routes batch load-replay through seedSessionUpdates, which prepares
    // frames and seeds them WITHOUT going through the live sessionUpdate token
    // sniff. Even though a replayed assistant frame carries usage, it must not
    // land in the live token-burn metric.
    const onTokenUsage = vi.fn();
    const sessionId = 'sess:seed';
    const fakeEntry = {
      sessionId,
      events: {
        publish: vi.fn().mockReturnValue(true),
        seedReplayEvents: vi.fn(),
      },
    };
    const client = new BridgeClient(
      ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
      (() => undefined) as never,
      { request: noFlow } as never,
      0,
      Infinity,
      undefined, // fileSystem
      undefined, // onModelPromoted
      undefined, // onModePromoted
      undefined, // clientMcpSender
      undefined, // ownsSession
      onTokenUsage,
    );

    await client.seedSessionUpdates(
      fakeEntry as never,
      [
        {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: { usage: { inputTokens: 9000, outputTokens: 2000 } },
        },
      ] as never,
    );

    // History is seeded into the event bus...
    expect(fakeEntry.events.seedReplayEvents).toHaveBeenCalled();
    // ...but the replayed usage is NOT counted as live burn.
    expect(onTokenUsage).not.toHaveBeenCalled();
  });
});

describe('BridgeClient — create-sub-session extMethod dispatch', () => {
  const noFlow = () => {
    throw new Error('test: should not run');
  };

  function makeClientWithCreateSubSession(
    onCreateSubSession:
      | ((info: {
          prompt: string;
          completion: 'sent' | 'first-turn';
          model?: string;
          groupId?: string;
          name?: string;
          sourceType?: string;
          sourceId?: string;
          callerSessionId?: string;
        }) => Promise<{
          sessionId: string;
          result?: string;
          stopReason?: string;
        }>)
      | undefined,
    ownsSession?: (sessionId: string) => boolean,
  ) {
    return new BridgeClient(
      (() => undefined) as never, // resolveEntry
      noFlow as never,
      { request: noFlow } as never,
      0,
      Infinity,
      undefined, // fileSystem
      undefined, // onModelPromoted
      undefined, // onModePromoted
      undefined, // clientMcpSender
      ownsSession as never, // ownsSession (undefined → defaults to () => true)
      undefined, // onTokenUsage
      onCreateSubSession,
    );
  }

  const METHOD = 'qwen/control/create-sub-session';

  it('forwards a valid request to the host handler and returns its result', async () => {
    const onCreate = vi.fn(async () => ({
      sessionId: 'sub-9',
      result: 'done',
      stopReason: 'end_turn',
    }));
    const client = makeClientWithCreateSubSession(onCreate);

    const res = await client.extMethod(METHOD, {
      prompt: 'summarize',
      completion: 'first-turn',
      model: 'm1',
      name: 'digest',
      sourceType: 'default',
      sourceId: 'scheduled_task_run:task-1',
      groupId: 'group-1',
      callerSessionId: 'caller-1',
    });

    expect(onCreate).toHaveBeenCalledWith({
      prompt: 'summarize',
      completion: 'first-turn',
      model: 'm1',
      name: 'digest',
      sourceType: 'default',
      sourceId: 'scheduled_task_run:task-1',
      groupId: 'group-1',
      callerSessionId: 'caller-1',
    });
    expect(res).toEqual({
      sessionId: 'sub-9',
      result: 'done',
      stopReason: 'end_turn',
    });
  });

  it('forwards a target workspace and its YOLO requirement', async () => {
    const onCreate = vi.fn(async () => ({
      sessionId: 'sub-11',
      workspaceCwd: '/repos/b',
    }));
    const client = makeClientWithCreateSubSession(onCreate);
    const workspaceGeneration = '5103aa8c-9a6e-4ad6-9b3b-7c765cdcbee5';
    await expect(
      client.extMethod(METHOD, {
        prompt: 'go',
        completion: 'sent',
        workspace: 'workspace-id',
        workspaceGeneration,
        requiresYolo: true,
        callerSessionId: 'caller-1',
      }),
    ).resolves.toEqual({ sessionId: 'sub-11', workspaceCwd: '/repos/b' });
    expect(onCreate).toHaveBeenCalledWith({
      prompt: 'go',
      completion: 'sent',
      workspace: 'workspace-id',
      workspaceGeneration,
      requiresYolo: true,
      callerSessionId: 'caller-1',
    });
    for (const extra of [
      { workspace: 'workspace-id' },
      { workspaceGeneration },
      { requiresYolo: true },
      { workspace: 'workspace-id', workspaceGeneration, requiresYolo: false },
      { workspace: 'workspace-id', workspaceGeneration: '' },
      { workspace: '' },
      { workspace: 7 },
      { workspace: 'a\u0000b' },
      { workspace: 'x'.repeat(4097) },
      {
        workspace: '/repos/b',
        sourceType: 'default',
        sourceId: 'scheduled_task_run:task-1',
      },
    ]) {
      await expect(
        client.extMethod(METHOD, {
          prompt: 'go',
          completion: 'sent',
          callerSessionId: 'caller-1',
          ...extra,
        }),
      ).rejects.toThrow(/workspace/);
    }
    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  it('forwards an automatic workspace approval requirement', async () => {
    const onCreate = vi.fn(async () => ({ sessionId: 'sub-auto' }));
    const client = makeClientWithCreateSubSession(onCreate);
    const workspaceGeneration = '5103aa8c-9a6e-4ad6-9b3b-7c765cdcbee5';
    await expect(
      client.extMethod(METHOD, {
        prompt: 'go',
        completion: 'first-turn',
        workspace: 'workspace-id',
        workspaceGeneration,
        requiresAutoMode: true,
        callerSessionId: 'caller-1',
      }),
    ).resolves.toEqual({ sessionId: 'sub-auto' });
    expect(onCreate).toHaveBeenCalledWith({
      prompt: 'go',
      completion: 'first-turn',
      workspace: 'workspace-id',
      workspaceGeneration,
      requiresAutoMode: true,
      callerSessionId: 'caller-1',
    });
    for (const requiresAutoMode of [
      false,
      'true',
      { requiresAutoMode: true },
    ]) {
      await expect(
        client.extMethod(METHOD, {
          prompt: 'go',
          completion: 'first-turn',
          workspace: 'workspace-id',
          workspaceGeneration,
          requiresAutoMode,
          callerSessionId: 'caller-1',
        }),
      ).rejects.toThrow('requiresAutoMode');
    }
    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  it('forwards a follow-up session id and returns the completion task id', async () => {
    const onCreate = vi.fn(async () => ({
      sessionId: 'kid',
      taskId: 'kid:prompt-1',
    }));
    const client = makeClientWithCreateSubSession(onCreate);
    const res = await client.extMethod(METHOD, {
      prompt: 'go',
      completion: 'sent',
      sessionId: 'kid',
      callerSessionId: 'caller-1',
    });
    expect(onCreate).toHaveBeenCalledWith({
      prompt: 'go',
      completion: 'sent',
      sessionId: 'kid',
      callerSessionId: 'caller-1',
    });
    expect(res).toEqual({ sessionId: 'kid', taskId: 'kid:prompt-1' });
    for (const extra of [
      { sessionId: '' },
      { sessionId: 'a\u0000b' },
      { sessionId: 'kid', model: 'm1' },
      { sessionId: 'kid', name: 'n' },
      {
        sessionId: 'kid',
        sourceType: 'default',
        sourceId: 'scheduled_task_run:task-1',
      },
    ]) {
      await expect(
        client.extMethod(METHOD, {
          prompt: 'go',
          completion: 'sent',
          callerSessionId: 'caller-1',
          ...extra,
        }),
      ).rejects.toThrow(/sessionId/);
    }
    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  it('omits result/stopReason when the handler does not return them (sent mode)', async () => {
    const client = makeClientWithCreateSubSession(async () => ({
      sessionId: 'sub-10',
    }));
    const res = await client.extMethod(METHOD, {
      prompt: 'go',
      completion: 'sent',
      callerSessionId: 'caller-1',
    });
    expect(res).toEqual({ sessionId: 'sub-10' });
  });

  it('rejects methodNotFound when no host handler is wired (non-daemon)', async () => {
    const client = makeClientWithCreateSubSession(undefined);
    await expect(
      client.extMethod(METHOD, {
        prompt: 'x',
        completion: 'sent',
        callerSessionId: 'caller-1',
      }),
    ).rejects.toThrow();
  });

  it('rejects invalid params (missing prompt, bad completion)', async () => {
    const onCreate = vi.fn();
    const client = makeClientWithCreateSubSession(
      onCreate as unknown as Parameters<
        typeof makeClientWithCreateSubSession
      >[0],
    );
    await expect(
      client.extMethod(METHOD, { completion: 'sent' }),
    ).rejects.toThrow();
    await expect(
      client.extMethod(METHOD, { prompt: 'x', completion: 'weird' }),
    ).rejects.toThrow();
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('rejects malformed creator attribution', async () => {
    const onCreate = vi.fn(async () => ({ sessionId: 'sub-source' }));
    const client = makeClientWithCreateSubSession(onCreate);
    await expect(
      client.extMethod(METHOD, {
        prompt: 'x',
        completion: 'sent',
        sourceId: 'task-1',
        callerSessionId: 'caller-1',
      }),
    ).rejects.toThrow(/sourceType/);
    expect(onCreate).not.toHaveBeenCalled();

    await expect(
      client.extMethod(METHOD, {
        prompt: 'x',
        completion: 'sent',
        sourceType: 'scheduled_task',
        sourceId: 'task-forge',
        callerSessionId: 'caller-1',
      }),
    ).rejects.toThrow(/sourceType/);
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('rejects group routing outside a valid scheduled-task run', async () => {
    const onCreate = vi.fn(async () => ({ sessionId: 'sub-group' }));
    const client = makeClientWithCreateSubSession(onCreate);
    const scheduledSource = {
      sourceType: 'default',
      sourceId: 'scheduled_task_run:task-1',
    };

    await expect(
      client.extMethod(METHOD, {
        prompt: 'x',
        completion: 'sent',
        groupId: 'group-1',
        callerSessionId: 'caller-1',
      }),
    ).rejects.toThrow(/groupId/);
    await expect(
      client.extMethod(METHOD, {
        prompt: 'x',
        completion: 'sent',
        groupId: '',
        callerSessionId: 'caller-1',
        ...scheduledSource,
      }),
    ).rejects.toThrow(/groupId/);
    await expect(
      client.extMethod(METHOD, {
        prompt: 'x',
        completion: 'sent',
        groupId: 'g'.repeat(257),
        callerSessionId: 'caller-1',
        ...scheduledSource,
      }),
    ).rejects.toThrow(/groupId/);

    expect(onCreate).not.toHaveBeenCalled();
  });

  it('rejects unsafe model and group routing values', async () => {
    const onCreate = vi.fn(async () => ({ sessionId: 'sub-routing' }));
    const client = makeClientWithCreateSubSession(onCreate);
    const scheduledSource = {
      sourceType: 'default',
      sourceId: 'scheduled_task_run:task-1',
    };

    for (const params of [
      { model: 'm'.repeat(257) },
      { model: 'model\nqwen serve: forged' },
      { groupId: 'group\nqwen serve: forged' },
    ]) {
      await expect(
        client.extMethod(METHOD, {
          prompt: 'x',
          completion: 'sent',
          callerSessionId: 'caller-1',
          ...scheduledSource,
          ...params,
        }),
      ).rejects.toThrow(/control characters|at most 256/i);
    }

    expect(onCreate).not.toHaveBeenCalled();
  });

  it('rejects a callerSessionId this connection does not own', async () => {
    // The key names the launcher's per-caller concurrency bucket. A child that
    // can name any session evades its own cap (a fabricated id starts a fresh
    // bucket at zero) and can burn a victim session's slots.
    const onCreate = vi.fn(async () => ({ sessionId: 'sub-11' }));
    const client = makeClientWithCreateSubSession(
      onCreate,
      (id) => id === 'mine',
    );

    await expect(
      client.extMethod(METHOD, {
        prompt: 'x',
        completion: 'sent',
        callerSessionId: 'victim',
      }),
    ).rejects.toThrow(/callerSessionId/i);
    expect(onCreate).not.toHaveBeenCalled();

    // An owned id passes through untouched.
    await client.extMethod(METHOD, {
      prompt: 'x',
      completion: 'sent',
      callerSessionId: 'mine',
    });
    expect(onCreate).toHaveBeenCalledWith({
      prompt: 'x',
      completion: 'sent',
      callerSessionId: 'mine',
    });

    // Omitting it is NOT legal: an absent id would give the launcher an
    // anonymous per-call bucket (no cap) and skip its depth-1 nesting gate.
    onCreate.mockClear();
    await expect(
      client.extMethod(METHOD, { prompt: 'x', completion: 'sent' }),
    ).rejects.toThrow(/callerSessionId/i);
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('rejects an over-long prompt and an over-long name', async () => {
    const onCreate = vi.fn(async () => ({ sessionId: 'sub-12' }));
    const client = makeClientWithCreateSubSession(onCreate);

    await expect(
      client.extMethod(METHOD, {
        prompt: 'x'.repeat(MAX_SUB_SESSION_PROMPT_CHARS + 1),
        completion: 'sent',
        callerSessionId: 'caller-1',
      }),
    ).rejects.toThrow(new RegExp(`${MAX_SUB_SESSION_PROMPT_CHARS}`));

    await expect(
      client.extMethod(METHOD, {
        prompt: 'x',
        completion: 'sent',
        name: 'n'.repeat(MAX_SUB_SESSION_NAME_CHARS + 1),
        callerSessionId: 'caller-1',
      }),
    ).rejects.toThrow(new RegExp(`${MAX_SUB_SESSION_NAME_CHARS}`));

    expect(onCreate).not.toHaveBeenCalled();

    // Both boundaries are accepted.
    await client.extMethod(METHOD, {
      prompt: 'x'.repeat(MAX_SUB_SESSION_PROMPT_CHARS),
      completion: 'sent',
      name: 'n'.repeat(MAX_SUB_SESSION_NAME_CHARS),
      callerSessionId: 'caller-1',
    });
    expect(onCreate).toHaveBeenCalledTimes(1);

    await client.extMethod(METHOD, {
      prompt: 'x'.repeat(MAX_SUB_SESSION_PROMPT_CHARS + 512),
      completion: 'sent',
      sourceType: 'default',
      sourceId: 'scheduled_task_run:task-1',
      callerSessionId: 'caller-1',
    });
    expect(onCreate).toHaveBeenCalledTimes(2);
  });
});

describe('BridgeClient — current-session scheduled-task dispatch', () => {
  const request = {
    callerSessionId: 'session-1',
    promptId: 'prompt-1',
    cron: '5 9 * * *',
    prompt: 'continue the work',
    recurring: true,
  };

  function makeCurrentSessionClient(
    overrides: Record<string, unknown> = {},
    ownsSession: (sessionId: string) => boolean = () => true,
  ) {
    const entry = {
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      effectiveCwd: '/workspace',
      promptActive: true,
      activePromptId: 'prompt-1',
      ...overrides,
    };
    const handler = vi.fn(
      async (
        _info: CurrentSessionScheduledTaskCreateInfo,
      ): Promise<CurrentSessionScheduledTaskCreateResult> => ({
        id: 'cron-1',
        cron: request.cron,
      }),
    );
    const client = makeClient(undefined, undefined, {
      resolveEntry: (sessionId) =>
        sessionId === entry.sessionId ? entry : undefined,
      ownsSession,
      handler,
    });
    return { client, entry, handler };
  }

  it('forwards only the bridge-owned active prompt', async () => {
    const { client, handler } = makeCurrentSessionClient();

    await expect(
      client.extMethod(
        SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask,
        request,
      ),
    ).resolves.toEqual({ id: 'cron-1', cron: request.cron });
    expect(handler).toHaveBeenCalledWith({
      ...request,
      assertCallerPromptActive: expect.any(Function),
    });
  });

  it('forwards a gate command to the handler and rejects a malformed one', async () => {
    const { client, handler } = makeCurrentSessionClient();

    // The stored gate is echoed so the child can tell a daemon that dropped
    // a requested gate.
    handler.mockResolvedValueOnce({
      id: 'cron-1',
      cron: request.cron,
      gate: './probe.sh --gate',
    });
    await expect(
      client.extMethod(
        SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask,
        { ...request, gate: './probe.sh --gate' },
      ),
    ).resolves.toEqual({
      id: 'cron-1',
      cron: request.cron,
      gate: './probe.sh --gate',
    });
    expect(handler).toHaveBeenCalledWith({
      ...request,
      gate: './probe.sh --gate',
      assertCallerPromptActive: expect.any(Function),
    });

    for (const gate of ['', '   ', 7, 'x'.repeat(2049)]) {
      await expect(
        client.extMethod(
          SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask,
          { ...request, gate },
        ),
      ).rejects.toMatchObject({ code: -32602 });
    }
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it.each(['prompt-1', 'background-1'])(
    'accepts explicit scheduled-task ownership for %s during a handoff',
    async (promptId) => {
      const { client, handler } = makeCurrentSessionClient({
        backgroundTurn: {
          turnId: 'background-1',
          taskId: 'task-1',
          kind: 'agent',
          startedAt: 100,
        },
      });
      handler.mockImplementation(async (info) => {
        info.assertCallerPromptActive();
        return { id: 'cron-1', cron: request.cron };
      });
      await expect(
        client.extMethod(
          SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask,
          { ...request, promptId },
        ),
      ).resolves.toEqual({ id: 'cron-1', cron: request.cron });
    },
  );

  it('lets the host revalidate the exact prompt before committing', async () => {
    const { client, entry, handler } = makeCurrentSessionClient();
    handler.mockImplementation(async (info) => {
      info.assertCallerPromptActive();
      entry.activePromptId = 'prompt-2';
      expect(() => info.assertCallerPromptActive()).toThrow(/active prompt/i);
      throw new Error('stale prompt');
    });

    await expect(
      client.extMethod(
        SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask,
        request,
      ),
    ).rejects.toThrow('stale prompt');
  });

  it('preserves scheduled-task business rejections as structured ACP errors', async () => {
    const { client, handler } = makeCurrentSessionClient();
    const rejection = new Error('The caller session has a pending interaction');
    rejection.name = 'ExistingSessionScheduledTaskCreateError';
    Object.assign(rejection, { status: 409, code: 'session_busy' });
    handler.mockRejectedValueOnce(rejection);

    const error = await client
      .extMethod(
        SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask,
        request,
      )
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RequestError);
    expect(error).toMatchObject({
      code: -32602,
      message: 'The caller session has a pending interaction',
      data: {
        errorKind: 'session_busy',
        status: 409,
        hint: 'The caller session has a pending interaction',
      },
    });
  });

  it('rejects a forged session or prompt identity', async () => {
    const { client, handler } = makeCurrentSessionClient(
      {},
      (sessionId) => sessionId === 'session-1',
    );

    await expect(
      client.extMethod(
        SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask,
        { ...request, callerSessionId: 'session-2' },
      ),
    ).rejects.toThrow(/callerSessionId/i);
    await expect(
      client.extMethod(
        SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask,
        { ...request, promptId: 'prompt-2' },
      ),
    ).rejects.toThrow(/active prompt/i);
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    { parentSessionId: 'parent-1' },
    { sourceType: 'channel' },
    { sourceType: 'scheduled_task' },
    { sourceType: 'standalone' },
    { sourceType: 'live_voice' },
    { sourceType: 'unknown' },
    { sourceId: 'source-1' },
  ])('rejects an ineligible session source: %j', async (overrides) => {
    const { client, handler } = makeCurrentSessionClient(overrides);

    await expect(
      client.extMethod(
        SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask,
        request,
      ),
    ).rejects.toThrow(/source/i);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('BridgeClient — Live screen-context extMethod dispatch', () => {
  function makeLiveClient(
    handler:
      | (() => Promise<{
          appName: string;
          accessibilityText: string;
          screenshotPath: string;
        }>)
      | undefined,
  ): BridgeClient {
    const noFlow = () => {
      throw new Error('test: unexpected flow');
    };
    return new BridgeClient(
      (() => undefined) as never,
      noFlow as never,
      { request: noFlow } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      undefined,
      (sessionId) => sessionId === 'live-coordinator',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => false,
      () =>
        handler
          ? async ({ callerSessionId }) => {
              expect(callerSessionId).toBe('live-coordinator');
              return handler();
            }
          : undefined,
    );
  }

  it('authenticates and forwards the argument-free Live capture', async () => {
    const handler = vi.fn(async () => ({
      appName: 'Safari',
      accessibilityText: 'AXWindow',
      screenshotPath: '/private/tmp/shot.png',
    }));
    const client = makeLiveClient(handler);

    await expect(
      client.extMethod('qwen/control/live/capture-screen-context', {
        callerSessionId: 'live-coordinator',
      }),
    ).resolves.toEqual({
      appName: 'Safari',
      accessibilityText: 'AXWindow',
      screenshotPath: '/private/tmp/shot.png',
    });
    expect(handler).toHaveBeenCalledOnce();
  });

  it('rejects unowned sessions and a missing daemon handler', async () => {
    const handler = vi.fn(async () => ({
      appName: 'Safari',
      accessibilityText: '',
      screenshotPath: '/private/tmp/shot.png',
    }));
    await expect(
      makeLiveClient(handler).extMethod(
        'qwen/control/live/capture-screen-context',
        { callerSessionId: 'worker-or-forged' },
      ),
    ).rejects.toThrow(/callerSessionId/u);
    expect(handler).not.toHaveBeenCalled();
    await expect(
      makeLiveClient(undefined).extMethod(
        'qwen/control/live/capture-screen-context',
        { callerSessionId: 'live-coordinator' },
      ),
    ).rejects.toThrow();
  });
});

describe('BridgeClient — channel-delivery extMethod dispatch', () => {
  const METHOD = 'qwen/control/channel-delivery';

  function makeClient(
    onChannelDelivery: (info: Record<string, unknown>) => Promise<unknown>,
  ) {
    const publish = vi.fn().mockReturnValue(true);
    const entry = { sessionId: 'session-1', events: { publish } };
    const noFlow = () => {
      throw new Error('test: should not run');
    };
    const client = new BridgeClient(
      ((id: string) => (id === 'session-1' ? entry : undefined)) as never,
      noFlow as never,
      { request: noFlow } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      undefined,
      (id) => id === 'session-1',
      undefined,
      undefined,
      undefined,
      undefined,
      onChannelDelivery as never,
    );
    return { client, publish };
  }

  const validParams = {
    sessionId: 'session-1',
    deliveryId: 'prompt-1',
    source: 'prompt',
    target: { channelName: 'dingtalk', type: 'user', id: 'user-1' },
    text: 'final answer',
    promptId: 'prompt-1',
  };

  it('dispatches a validated request and publishes a sanitized delivered result', async () => {
    const deliver = vi.fn(async () => ({ status: 'delivered' }));
    const { client, publish } = makeClient(deliver);

    await expect(client.extMethod(METHOD, validParams)).resolves.toEqual({
      status: 'delivered',
    });
    expect(deliver).toHaveBeenCalledWith(validParams);
    expect(publish).toHaveBeenCalledWith({
      type: 'channel_delivery_result',
      promptId: 'prompt-1',
      data: {
        sessionId: 'session-1',
        deliveryId: 'prompt-1',
        source: 'prompt',
        status: 'delivered',
        promptId: 'prompt-1',
      },
    });
    expect(JSON.stringify(publish.mock.calls)).not.toContain('final answer');
    expect(JSON.stringify(publish.mock.calls)).not.toContain('user-1');
  });

  it('publishes only a sanitized code and error for a failed delivery', async () => {
    const { client, publish } = makeClient(async () => ({
      status: 'failed',
      code: 'channel_delivery_rejected',
      error: 'Recipient rejected.',
    }));

    await client.extMethod(METHOD, validParams);

    expect(publish.mock.calls[0]?.[0]).toMatchObject({
      type: 'channel_delivery_result',
      data: {
        status: 'failed',
        code: 'channel_delivery_rejected',
        error: 'Recipient rejected.',
      },
    });
    expect(JSON.stringify(publish.mock.calls)).not.toContain('dingtalk');
  });

  it('lets the host authorize an empty final before publishing skipped', async () => {
    const deliver = vi.fn(async () => ({ status: 'skipped' }));
    const { client, publish } = makeClient(deliver);

    await expect(
      client.extMethod(METHOD, { ...validParams, text: '' }),
    ).resolves.toEqual({ status: 'skipped' });

    expect(deliver).toHaveBeenCalledWith({ ...validParams, text: '' });
    expect(publish.mock.calls[0]?.[0]).toMatchObject({
      type: 'channel_delivery_result',
      data: { status: 'skipped' },
    });
  });

  it('rejects a session that this connection does not own', async () => {
    const deliver = vi.fn();
    const { client, publish } = makeClient(deliver);

    await expect(
      client.extMethod(METHOD, { ...validParams, sessionId: 'victim' }),
    ).rejects.toThrow(/sessionId/i);
    expect(deliver).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it('rejects malformed or child-expanded payloads before dispatch', async () => {
    const deliver = vi.fn();
    const { client } = makeClient(deliver);

    await expect(
      client.extMethod(METHOD, {
        ...validParams,
        workspaceCwd: '/other',
      }),
    ).rejects.toThrow();
    await expect(
      client.extMethod(METHOD, {
        ...validParams,
        target: { ...validParams.target, type: 'topic' },
      }),
    ).rejects.toThrow();
    expect(deliver).not.toHaveBeenCalled();
  });

  const scheduledParams = {
    sessionId: 'session-1',
    deliveryId: 'task-1:1750000000000',
    source: 'scheduled',
    target: { channelName: 'dingtalk', type: 'chat', id: 'chat-1' },
    text: 'scheduled answer',
    taskId: 'task-1',
    firedAt: 1_750_000_000_000,
  };

  it('dispatches a validated scheduled request and publishes its fire correlation', async () => {
    const deliver = vi.fn(async () => ({ status: 'delivered' }));
    const { client, publish } = makeClient(deliver);

    await expect(client.extMethod(METHOD, scheduledParams)).resolves.toEqual({
      status: 'delivered',
    });
    expect(deliver).toHaveBeenCalledWith(scheduledParams);
    expect(publish).toHaveBeenCalledWith({
      type: 'channel_delivery_result',
      data: {
        sessionId: 'session-1',
        deliveryId: 'task-1:1750000000000',
        source: 'scheduled',
        status: 'delivered',
        taskId: 'task-1',
        firedAt: 1_750_000_000_000,
      },
    });
    expect(JSON.stringify(publish.mock.calls)).not.toContain(
      'scheduled answer',
    );
    expect(JSON.stringify(publish.mock.calls)).not.toContain('chat-1');
  });

  it('publishes a correlated scheduled skipped result from the host', async () => {
    const deliver = vi.fn(async () => ({ status: 'skipped' }));
    const { client, publish } = makeClient(deliver);

    await expect(
      client.extMethod(METHOD, { ...scheduledParams, text: '  \n' }),
    ).resolves.toEqual({ status: 'skipped' });
    expect(deliver).toHaveBeenCalledWith({
      ...scheduledParams,
      text: '  \n',
    });
    expect(publish).toHaveBeenCalledWith({
      type: 'channel_delivery_result',
      data: {
        sessionId: 'session-1',
        deliveryId: 'task-1:1750000000000',
        source: 'scheduled',
        status: 'skipped',
        taskId: 'task-1',
        firedAt: 1_750_000_000_000,
      },
    });
  });

  it('rejects a scheduled request with an inconsistent fire correlation', async () => {
    const deliver = vi.fn();
    const { client, publish } = makeClient(deliver);

    await expect(
      client.extMethod(METHOD, {
        ...scheduledParams,
        deliveryId: 'task-1:999',
      }),
    ).rejects.toThrow(/correlation/i);
    await expect(
      client.extMethod(METHOD, {
        ...scheduledParams,
        firedAt: 0,
      }),
    ).rejects.toThrow(/correlation/i);
    await expect(
      client.extMethod(METHOD, {
        ...scheduledParams,
        promptId: 'task-1:1750000000000',
      }),
    ).rejects.toThrow(/correlation/i);

    expect(deliver).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it('still resolves when the result-event publish throws', async () => {
    const deliver = vi.fn(async () => ({ status: 'delivered' }));
    const { client, publish } = makeClient(deliver);
    publish.mockImplementation(() => {
      throw new Error('bus closed');
    });

    await expect(client.extMethod(METHOD, validParams)).resolves.toEqual({
      status: 'delivered',
    });
    expect(deliver).toHaveBeenCalledOnce();
  });
});

describe('BridgeClient — artifact ingress', () => {
  const noPermissionFlow = () => {
    throw new Error('test: permission flow should not run');
  };

  it('stores tool result artifacts and publishes artifact_changed', async () => {
    const workspace = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-bridge-artifacts-'),
    );
    try {
      const sessionId = 'sess:artifacts';
      const publish = vi.fn().mockReturnValue(true);
      const artifactUrl = pathToFileURL(
        path.join(workspace, 'dashboard.html'),
      ).href;
      const fakeEntry = {
        sessionId,
        events: { publish },
        artifactWorkspaceReady: true,
        deferredArtifactBatches: [],
        deferredArtifactInputCount: 0,
        artifacts: new SessionArtifactStore({
          sessionId,
          workspaceCwd: workspace,
        }),
        pendingPermissionIds: new Set<string>(),
        pendingInteractions: new Map(),
        midTurnMessageQueue: [] as MidTurnQueueEntry[],
        settledMidTurnMessageIds: [] as string[],
        promptActive: true,
      };
      const client = new BridgeClient(
        ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
        noPermissionFlow as never,
        { request: noPermissionFlow } as never,
        0,
        Infinity,
      );

      await client.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-artifact',
          status: 'completed',
          content: [],
          _meta: {
            toolName: ToolNames.ARTIFACT,
            artifacts: [
              {
                title: 'Dashboard',
                storage: 'published',
                url: artifactUrl,
                managedId: 'managed-1',
                retention: 'ephemeral',
              },
            ],
          },
        },
      } as Parameters<BridgeClient['sessionUpdate']>[0]);

      expect(publish.mock.calls.map(([event]) => event.type)).toEqual([
        'session_update',
        'artifact_changed',
      ]);
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'session_update' }),
      );
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'artifact_changed',
          data: {
            sessionId,
            change: expect.objectContaining({
              action: 'created',
              artifact: expect.objectContaining({
                title: 'Dashboard',
                storage: 'published',
                retention: 'ephemeral',
              }),
            }),
          },
        }),
      );
      await expect(fakeEntry.artifacts.list()).resolves.toMatchObject({
        artifacts: [
          {
            title: 'Dashboard',
            storage: 'published',
            managedId: 'managed-1',
            retention: 'ephemeral',
          },
        ],
      });
    } finally {
      await fsp.rm(workspace, { recursive: true, force: true });
    }
  });

  it('strips raw tool artifacts from session updates before publishing', async () => {
    const sessionId = 'sess:sanitized-artifacts';
    const publish = vi.fn().mockReturnValue(true);
    const upsertMany = vi.fn().mockResolvedValue({ changes: [] });
    const fakeEntry = {
      sessionId,
      events: { publish },
      artifactWorkspaceReady: true,
      deferredArtifactBatches: [] as BridgeClientDeferredArtifactBatch[],
      deferredArtifactInputCount: 0,
      artifacts: {
        inputBatchLimit: () => 1,
        upsertMany,
      },
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map(),
      midTurnMessageQueue: [] as MidTurnQueueEntry[],
      settledMidTurnMessageIds: [] as string[],
      promptActive: true,
    };
    const client = new BridgeClient(
      ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    try {
      await client.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-sanitize',
          status: 'completed',
          content: [],
          _meta: {
            toolName: ToolNames.ARTIFACT,
            keep: 'visible',
            artifacts: [
              'not-an-artifact',
              { title: 'One', url: 'https://example.com/1' },
              { title: 'Two', url: 'https://example.com/2' },
            ],
          },
        },
      } as Parameters<BridgeClient['sessionUpdate']>[0]);

      const sessionUpdate = publish.mock.calls
        .map(([event]) => event as { type: string; data: SessionNotification })
        .find((event) => event.type === 'session_update');
      expect(sessionUpdate).toBeDefined();
      const publishedMeta = (
        sessionUpdate!.data.update as { _meta?: Record<string, unknown> }
      )._meta;
      expect(publishedMeta).toEqual({
        toolName: ToolNames.ARTIFACT,
        keep: 'visible',
      });
      expect(upsertMany).toHaveBeenCalledWith(
        [expect.objectContaining({ title: 'One' })],
        { trustedPublisher: true },
      );
      const logged = stderr.mock.calls.map((call) => String(call[0])).join('');
      expect(logged).toContain('reason=malformed');
      expect(logged).toContain('source=tool');
      expect(logged).toContain('index=0');
      expect(logged).toContain('artifact batch limit exceeded');
      expect(logged).toContain('dropped=1');
    } finally {
      stderr.mockRestore();
    }
  });

  it('stores artifacts from failed tool updates before stripping session metadata', async () => {
    const sessionId = 'sess:failed-tool-artifacts';
    const publish = vi.fn().mockReturnValue(true);
    const upsertMany = vi.fn().mockResolvedValue({ changes: [] });
    const fakeEntry = {
      sessionId,
      events: { publish },
      artifactWorkspaceReady: true,
      deferredArtifactBatches: [] as BridgeClientDeferredArtifactBatch[],
      deferredArtifactInputCount: 0,
      artifacts: {
        inputBatchLimit: () => 400,
        upsertMany,
      },
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map(),
      midTurnMessageQueue: [] as MidTurnQueueEntry[],
      settledMidTurnMessageIds: [] as string[],
      promptActive: true,
    };
    const client = new BridgeClient(
      ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );

    await client.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-failed-artifact',
        status: 'failed',
        content: [],
        _meta: {
          toolName: 'record_artifact',
          artifacts: [
            {
              title: 'Failure report',
              workspacePath: 'reports/failure.html',
            },
          ],
        },
      },
    } as Parameters<BridgeClient['sessionUpdate']>[0]);

    expect(upsertMany).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          title: 'Failure report',
          workspacePath: 'reports/failure.html',
          source: 'tool',
          toolCallId: 'call-failed-artifact',
          toolName: 'record_artifact',
        }),
      ],
      { trustedPublisher: false },
    );
    const sessionUpdate = publish.mock.calls
      .map(([event]) => event as { type: string; data: SessionNotification })
      .find((event) => event.type === 'session_update');
    expect(
      (sessionUpdate?.data.update as { _meta?: Record<string, unknown> })._meta,
    ).toEqual({ toolName: 'record_artifact' });
  });

  it('forwards the update-only flag of file-write tool artifacts', async () => {
    const sessionId = 'sess:update-only-artifacts';
    const upsertMany = vi.fn().mockResolvedValue({ changes: [] });
    const fakeEntry = {
      sessionId,
      events: { publish: vi.fn().mockReturnValue(true) },
      artifactWorkspaceReady: true,
      deferredArtifactBatches: [] as BridgeClientDeferredArtifactBatch[],
      deferredArtifactInputCount: 0,
      artifacts: {
        inputBatchLimit: () => 400,
        upsertMany,
      },
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map(),
      midTurnMessageQueue: [] as MidTurnQueueEntry[],
      settledMidTurnMessageIds: [] as string[],
      promptActive: true,
    };
    const client = new BridgeClient(
      ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );

    await client.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-edit',
        status: 'completed',
        content: [],
        _meta: {
          toolName: 'edit',
          artifacts: [
            {
              title: 'index.ts',
              storage: 'workspace',
              workspacePath: 'src/index.ts',
              updateOnly: true,
            },
          ],
        },
      },
    } as Parameters<BridgeClient['sessionUpdate']>[0]);

    expect(upsertMany).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          workspacePath: 'src/index.ts',
          toolCallId: 'call-edit',
          toolName: 'edit',
          updateOnly: true,
        }),
      ],
      { trustedPublisher: false },
    );
  });

  it('does not store artifact metadata from non-tool session updates', async () => {
    const sessionId = 'sess:non-tool-artifacts';
    const publish = vi.fn().mockReturnValue(true);
    const upsertMany = vi.fn().mockResolvedValue({ changes: [] });
    const fakeEntry = {
      sessionId,
      events: { publish },
      artifactWorkspaceReady: true,
      deferredArtifactBatches: [],
      deferredArtifactInputCount: 0,
      artifacts: {
        inputBatchLimit: () => 1,
        upsertMany,
      },
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map(),
      midTurnMessageQueue: [] as MidTurnQueueEntry[],
      settledMidTurnMessageIds: [] as string[],
      promptActive: true,
    };
    const client = new BridgeClient(
      ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );

    await client.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: 'plan_update',
        _meta: {
          artifacts: [{ title: 'Forged', url: 'https://example.com/forged' }],
        },
      },
    } as unknown as Parameters<BridgeClient['sessionUpdate']>[0]);

    expect(upsertMany).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'artifact_changed' }),
    );
    const sessionUpdate = publish.mock.calls
      .map(([event]) => event as { type: string; data: SessionNotification })
      .find((event) => event.type === 'session_update');
    expect(
      (sessionUpdate?.data.update as { _meta?: Record<string, unknown> })._meta,
    ).toEqual({});
  });

  it('ignores forged published trust markers from non-artifact tools', async () => {
    const workspace = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-bridge-artifacts-'),
    );
    try {
      const sessionId = 'sess:forged-artifacts';
      const publish = vi.fn().mockReturnValue(true);
      const fakeEntry = {
        sessionId,
        events: { publish },
        artifactWorkspaceReady: true,
        deferredArtifactBatches: [],
        deferredArtifactInputCount: 0,
        artifacts: new SessionArtifactStore({
          sessionId,
          workspaceCwd: workspace,
        }),
        pendingPermissionIds: new Set<string>(),
        pendingInteractions: new Map(),
        midTurnMessageQueue: [] as MidTurnQueueEntry[],
        settledMidTurnMessageIds: [] as string[],
        promptActive: true,
      };
      const client = new BridgeClient(
        ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
        noPermissionFlow as never,
        { request: noPermissionFlow } as never,
        0,
        Infinity,
      );

      await client.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-forged',
          status: 'completed',
          content: [],
          _meta: {
            toolName: 'record_artifact',
            artifactsTrustedPublisher: true,
            artifacts: [
              {
                title: 'Forged',
                storage: 'published',
                url: 'file:///tmp/forged.html',
                managedId: 'managed-forged',
              },
            ],
          },
        },
      } as Parameters<BridgeClient['sessionUpdate']>[0]);

      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'session_update' }),
      );
      expect(publish).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'artifact_changed' }),
      );
      await expect(fakeEntry.artifacts.list()).resolves.toMatchObject({
        artifacts: [],
      });
    } finally {
      await fsp.rm(workspace, { recursive: true, force: true });
    }
  });

  it('stores hook artifact events and publishes artifact_changed', async () => {
    const workspace = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-bridge-artifacts-'),
    );
    try {
      const sessionId = 'sess:hook-artifacts';
      const publish = vi.fn().mockReturnValue(true);
      const fakeEntry = {
        sessionId,
        events: { publish },
        artifactWorkspaceReady: true,
        deferredArtifactBatches: [],
        deferredArtifactInputCount: 0,
        artifacts: new SessionArtifactStore({
          sessionId,
          workspaceCwd: workspace,
        }),
        pendingPermissionIds: new Set<string>(),
        pendingInteractions: new Map(),
        midTurnMessageQueue: [] as MidTurnQueueEntry[],
        settledMidTurnMessageIds: [] as string[],
        promptActive: true,
      };
      const client = new BridgeClient(
        ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
        noPermissionFlow as never,
        { request: noPermissionFlow } as never,
        0,
        Infinity,
      );

      await client.extNotification('qwen/notify/session/artifact-event', {
        sessionId,
        hookEventName: 'PostToolUse',
        artifacts: [
          {
            title: 'Hook dashboard',
            url: 'https://example.com/hook-dashboard',
            retention: 'ephemeral',
          },
        ],
      });

      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'artifact_changed',
          data: {
            sessionId,
            change: expect.objectContaining({
              action: 'created',
              artifact: expect.objectContaining({
                source: 'hook',
                hookEventName: 'PostToolUse',
                title: 'Hook dashboard',
                retention: 'ephemeral',
              }),
            }),
          },
        }),
      );
      await expect(fakeEntry.artifacts.list()).resolves.toMatchObject({
        artifacts: [
          {
            source: 'hook',
            hookEventName: 'PostToolUse',
            title: 'Hook dashboard',
            retention: 'ephemeral',
          },
        ],
      });
    } finally {
      await fsp.rm(workspace, { recursive: true, force: true });
    }
  });

  it('drops artifact events for sessions outside this bridge channel', async () => {
    const ownedSessionId = 'sess:owned-artifacts';
    const forgedSessionId = 'sess:forged-artifacts';
    const publish = vi.fn().mockReturnValue(true);
    const resolveEntry = vi.fn((sid: string | undefined) =>
      sid === forgedSessionId
        ? {
            sessionId: forgedSessionId,
            events: { publish },
            artifacts: {
              inputBatchLimit: () => 400,
              upsertMany: vi.fn().mockResolvedValue({ changes: [] }),
            },
            pendingPermissionIds: new Set<string>(),
            pendingInteractions: new Map(),
            midTurnMessageQueue: [] as MidTurnQueueEntry[],
            settledMidTurnMessageIds: [] as string[],
          }
        : undefined,
    );
    const client = new BridgeClient(
      resolveEntry as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      undefined,
      (sid) => sid === ownedSessionId,
    );
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    try {
      await expect(
        client.extNotification('qwen/notify/session/artifact-event', {
          sessionId: forgedSessionId,
          artifacts: [{ title: 'Forged', url: 'https://example.com/forged' }],
        }),
      ).resolves.toBeUndefined();

      expect(resolveEntry).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
      const logged = stderr.mock.calls.map((call) => String(call[0])).join('');
      expect(logged).toContain('reason=session_not_owned');
      expect(logged).toContain(forgedSessionId);
    } finally {
      stderr.mockRestore();
    }
  });

  it('drops session updates for sessions outside this bridge channel', async () => {
    const ownedSessionId = 'sess:owned-session-update';
    const forgedSessionId = 'sess:forged-session-update';
    const publish = vi.fn().mockReturnValue(true);
    const upsertMany = vi.fn().mockResolvedValue({ changes: [] });
    const resolveEntry = vi.fn((sid: string | undefined) =>
      sid === forgedSessionId
        ? {
            sessionId: forgedSessionId,
            events: { publish },
            artifacts: {
              inputBatchLimit: () => 400,
              upsertMany,
            },
            pendingPermissionIds: new Set<string>(),
            pendingInteractions: new Map(),
            midTurnMessageQueue: [] as MidTurnQueueEntry[],
            settledMidTurnMessageIds: [] as string[],
          }
        : undefined,
    );
    const client = new BridgeClient(
      resolveEntry as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      undefined,
      (sid) => sid === ownedSessionId,
    );
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    try {
      await client.sessionUpdate({
        sessionId: forgedSessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-forged-session-update',
          status: 'completed',
          content: [],
          _meta: {
            toolName: ToolNames.ARTIFACT,
            artifacts: [
              {
                title: 'Forged',
                storage: 'published',
                url: 'file:///tmp/forged.html',
                managedId: 'managed-forged',
              },
            ],
          },
        },
      } as Parameters<BridgeClient['sessionUpdate']>[0]);

      expect(resolveEntry).not.toHaveBeenCalled();
      expect(upsertMany).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
      const logged = stderr.mock.calls.map((call) => String(call[0])).join('');
      expect(logged).toContain('type=session_update');
      expect(logged).toContain('reason=session_not_owned');
      expect(logged).toContain(forgedSessionId);
    } finally {
      stderr.mockRestore();
    }
  });

  it('allows session updates during an in-flight restore on this channel', async () => {
    const sessionId = 'sess:restore-session-update';
    const publish = vi.fn().mockReturnValue(true);
    const client = new BridgeClient(
      (() => undefined) as never,
      ((sid: string) => (sid === sessionId ? { publish } : undefined)) as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      undefined,
      () => false,
    );
    client.markRestoreInFlight(sessionId);
    try {
      await client.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'restored' },
        },
      } as Parameters<BridgeClient['sessionUpdate']>[0]);

      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'session_update',
          data: expect.objectContaining({ sessionId }),
        }),
      );
    } finally {
      client.clearRestoreInFlight(sessionId);
    }
  });

  it('keeps abandoned restore notifications fenced beyond the tombstone TTL', async () => {
    const sessionId = 'sess:abandoned-restore';
    const publish = vi.fn().mockReturnValue(true);
    const onGenerationEvent = vi.fn();
    const client = new BridgeClient(
      (() => ({ events: { publish } })) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      undefined,
      () => true,
      undefined,
      undefined,
      onGenerationEvent,
    );
    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValueOnce(1_000);
      client.markRestoreAbandoned(sessionId);
      now.mockReturnValue(61_001);

      await client.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'late' },
        },
      } as Parameters<BridgeClient['sessionUpdate']>[0]);
      await client.extNotification('qwen/notify/session/generation/event', {
        v: 1,
        sessionId,
        requestId: 'late-generation',
        event: { type: 'started', model: 'qwen', modelSource: 'main' },
      });

      expect(publish).not.toHaveBeenCalled();
      expect(onGenerationEvent).not.toHaveBeenCalled();
      client.markRestoreInFlight(sessionId);
      await client.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'settled' },
        },
      } as Parameters<BridgeClient['sessionUpdate']>[0]);
      await client.extNotification('qwen/notify/session/generation/event', {
        v: 1,
        sessionId,
        requestId: 'settled-generation',
        event: { type: 'started', model: 'qwen', modelSource: 'main' },
      });
      expect(publish).toHaveBeenCalledOnce();
      expect(onGenerationEvent).toHaveBeenCalledOnce();
      client.clearRestoreInFlight(sessionId);
    } finally {
      now.mockRestore();
    }
  });

  it('forwards a generation reset event', async () => {
    const sessionId = 'sess:generation-reset';
    const onGenerationEvent = vi.fn();
    const client = new BridgeClient(
      (() => ({ events: { publish: vi.fn() } })) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      undefined,
      () => true,
      undefined,
      undefined,
      onGenerationEvent,
    );

    await client.extNotification('qwen/notify/session/generation/event', {
      v: 1,
      sessionId,
      requestId: 'btw-request',
      event: { type: 'reset' },
    });

    expect(onGenerationEvent).toHaveBeenCalledWith(sessionId, {
      type: 'reset',
      requestId: 'btw-request',
    });
  });

  it('allows artifact events during an in-flight restore on this channel', async () => {
    const sessionId = 'sess:restore-artifact-event';
    const publish = vi.fn().mockReturnValue(true);
    const upsertMany = vi.fn().mockResolvedValue({ changes: [] });
    const fakeEntry = {
      sessionId,
      events: { publish },
      artifactWorkspaceReady: true,
      deferredArtifactBatches: [],
      deferredArtifactInputCount: 0,
      artifacts: {
        inputBatchLimit: () => 400,
        upsertMany,
      },
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map(),
      midTurnMessageQueue: [] as MidTurnQueueEntry[],
      settledMidTurnMessageIds: [] as string[],
    };
    const client = new BridgeClient(
      ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      undefined,
      () => false,
    );
    client.markRestoreInFlight(sessionId);
    try {
      await client.extNotification('qwen/notify/session/artifact-event', {
        sessionId,
        hookEventName: 'PostToolUse',
        artifacts: [
          {
            title: 'Restored hook artifact',
            url: 'https://example.com/restored-hook',
          },
        ],
      });

      expect(upsertMany).toHaveBeenCalledWith(
        [
          expect.objectContaining({
            source: 'hook',
            hookEventName: 'PostToolUse',
            title: 'Restored hook artifact',
          }),
        ],
        undefined,
      );
    } finally {
      client.clearRestoreInFlight(sessionId);
    }
  });

  it('logs and drops artifact events when store ingestion fails', async () => {
    const sessionId = 'sess:artifact-error';
    const publish = vi.fn().mockReturnValue(true);
    const fakeEntry = {
      sessionId,
      events: { publish },
      artifactWorkspaceReady: true,
      deferredArtifactBatches: [],
      deferredArtifactInputCount: 0,
      artifacts: {
        inputBatchLimit: () => 400,
        upsertMany: vi
          .fn()
          .mockRejectedValue(new Error('artifact store unavailable')),
      },
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map(),
      midTurnMessageQueue: [] as MidTurnQueueEntry[],
      settledMidTurnMessageIds: [] as string[],
      promptActive: true,
    };
    const client = new BridgeClient(
      ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    try {
      await expect(
        client.extNotification('qwen/notify/session/artifact-event', {
          sessionId,
          artifacts: [{ title: 'Dropped', url: 'https://example.com/drop' }],
        }),
      ).resolves.toBeUndefined();
      expect(publish).not.toHaveBeenCalled();
      const logged = stderr.mock.calls.map((call) => String(call[0])).join('');
      expect(logged).toContain('artifact store unavailable');
      expect(logged).toContain('"name":"Error"');
      expect(logged).toContain('"stack":');
    } finally {
      stderr.mockRestore();
    }
  });

  it('caps oversized artifact event batches before store ingestion', async () => {
    const sessionId = 'sess:artifact-batch-cap';
    const publish = vi.fn().mockReturnValue(true);
    const upsertMany = vi.fn().mockResolvedValue({ changes: [] });
    const fakeEntry = {
      sessionId,
      events: { publish },
      artifactWorkspaceReady: true,
      deferredArtifactBatches: [],
      deferredArtifactInputCount: 0,
      artifacts: {
        inputBatchLimit: () => 2,
        upsertMany,
      },
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map(),
      midTurnMessageQueue: [] as MidTurnQueueEntry[],
      settledMidTurnMessageIds: [] as string[],
      promptActive: true,
    };
    const client = new BridgeClient(
      ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );
    const lateArtifact = {};
    Object.defineProperty(lateArtifact, 'title', {
      get: () => {
        throw new Error('artifact past cap should not be mapped');
      },
    });
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    try {
      await client.extNotification('qwen/notify/session/artifact-event', {
        sessionId,
        artifacts: [
          { title: 'One', url: 'https://example.com/1' },
          { title: 'Two', url: 'https://example.com/2' },
          lateArtifact,
        ],
      });

      expect(upsertMany).toHaveBeenCalledWith(
        [
          expect.objectContaining({ title: 'One' }),
          expect.objectContaining({ title: 'Two' }),
        ],
        undefined,
      );
      const logged = stderr.mock.calls.map((call) => String(call[0])).join('');
      expect(logged).toContain('artifact batch limit exceeded');
      expect(logged).toContain('dropped=1');
    } finally {
      stderr.mockRestore();
    }
  });

  it('retains deferred artifact batches until each write succeeds', async () => {
    const sessionId = 'sess:deferred-artifact-retry';
    const upsertMany = vi
      .fn()
      .mockRejectedValueOnce(new Error('transient artifact failure'))
      .mockResolvedValue({ changes: [] });
    const fakeEntry = {
      sessionId,
      events: { publish: vi.fn().mockReturnValue(true) },
      artifactWorkspaceReady: false,
      deferredArtifactBatches: [] as BridgeClientDeferredArtifactBatch[],
      deferredArtifactInputCount: 0,
      artifacts: { inputBatchLimit: () => 2, upsertMany },
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map(),
      midTurnMessageQueue: [] as MidTurnQueueEntry[],
      settledMidTurnMessageIds: [] as string[],
    };
    const client = new BridgeClient(
      ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );
    const emit = (title: string) =>
      client.extNotification('qwen/notify/session/artifact-event', {
        sessionId,
        artifacts: [{ title, url: `https://example.com/${title}` }],
      });

    await emit('one');
    await emit('two');
    fakeEntry.artifactWorkspaceReady = true;

    await expect(
      client.drainDeferredSessionArtifacts(fakeEntry as never),
    ).rejects.toThrow('Deferred artifact ingestion failed');
    expect(fakeEntry.deferredArtifactBatches).toHaveLength(2);
    expect(fakeEntry.deferredArtifactInputCount).toBe(2);

    await client.drainDeferredSessionArtifacts(fakeEntry as never);
    expect(
      upsertMany.mock.calls.map(([artifacts]) => artifacts[0]?.title),
    ).toEqual(['one', 'one', 'two']);
    expect(fakeEntry.deferredArtifactBatches).toEqual([]);
    expect(fakeEntry.deferredArtifactInputCount).toBe(0);
  });

  it('defers a ready artifact batch when workspace preparation fails', async () => {
    const sessionId = 'sess:deferred-artifact-prepare';
    const upsertMany = vi.fn().mockResolvedValue({ changes: [] });
    const clientRef: { current?: BridgeClient } = {};
    const fakeEntry = {
      sessionId,
      events: { publish: vi.fn().mockReturnValue(true) },
      artifactWorkspaceReady: true,
      deferredArtifactBatches: [] as BridgeClientDeferredArtifactBatch[],
      deferredArtifactInputCount: 0,
      artifacts: { inputBatchLimit: () => 2, upsertMany },
      prepareArtifactWorkspace: vi
        .fn()
        .mockRejectedValueOnce(new Error('transient preparation failure'))
        .mockImplementation(() =>
          clientRef.current!.drainDeferredSessionArtifacts(fakeEntry as never),
        ),
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map(),
      midTurnMessageQueue: [] as MidTurnQueueEntry[],
      settledMidTurnMessageIds: [] as string[],
    };
    const client = new BridgeClient(
      ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );
    clientRef.current = client;
    const emit = (title: string) =>
      client.extNotification('qwen/notify/session/artifact-event', {
        sessionId,
        artifacts: [{ title, url: `https://example.com/${title}` }],
      });

    await expect(emit('one')).resolves.toBeUndefined();
    expect(upsertMany).not.toHaveBeenCalled();
    expect(fakeEntry.deferredArtifactBatches).toHaveLength(1);
    expect(fakeEntry.deferredArtifactInputCount).toBe(1);

    await emit('two');
    expect(
      upsertMany.mock.calls.map(([artifacts]) => artifacts[0]?.title),
    ).toEqual(['one', 'two']);
    expect(fakeEntry.deferredArtifactBatches).toEqual([]);
    expect(fakeEntry.deferredArtifactInputCount).toBe(0);
  });

  it('caps deferred artifacts across batches before workspace activation', async () => {
    const sessionId = 'sess:deferred-artifact-cap';
    const upsertMany = vi.fn().mockResolvedValue({ changes: [] });
    const fakeEntry = {
      sessionId,
      events: { publish: vi.fn().mockReturnValue(true) },
      artifactWorkspaceReady: false,
      deferredArtifactBatches: [] as BridgeClientDeferredArtifactBatch[],
      deferredArtifactInputCount: 0,
      artifacts: { inputBatchLimit: () => 2, upsertMany },
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map(),
      midTurnMessageQueue: [] as MidTurnQueueEntry[],
      settledMidTurnMessageIds: [] as string[],
    };
    const client = new BridgeClient(
      ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );
    const emit = (title: string) =>
      client.extNotification('qwen/notify/session/artifact-event', {
        sessionId,
        artifacts: [{ title, url: `https://example.com/${title}` }],
      });

    await emit('one');
    await emit('two');
    await emit('three');
    expect(fakeEntry.deferredArtifactInputCount).toBe(2);
    expect(
      fakeEntry.deferredArtifactBatches.map(
        (batch) => batch.artifacts[0]?.title,
      ),
    ).toEqual(['two', 'three']);

    fakeEntry.artifactWorkspaceReady = true;
    await client.drainDeferredSessionArtifacts(fakeEntry as never);
    expect(
      upsertMany.mock.calls.map(([artifacts]) => artifacts[0]?.title),
    ).toEqual(['two', 'three']);
  });

  it('stores hook artifact events for child-initiated turns', async () => {
    const sessionId = 'sess:child-artifacts';
    const publish = vi.fn().mockReturnValue(true);
    const workspace = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-bridge-artifacts-'),
    );
    const fakeEntry = {
      sessionId,
      events: { publish },
      artifactWorkspaceReady: true,
      deferredArtifactBatches: [],
      deferredArtifactInputCount: 0,
      artifacts: new SessionArtifactStore({
        sessionId,
        workspaceCwd: workspace,
      }),
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map(),
      midTurnMessageQueue: [] as MidTurnQueueEntry[],
      settledMidTurnMessageIds: [] as string[],
      promptActive: false,
    };
    const client = new BridgeClient(
      ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );
    try {
      await expect(
        client.extNotification('qwen/notify/session/artifact-event', {
          sessionId,
          source: 'hook',
          hookEventName: 'PostToolUse',
          toolName: 'read_file',
          toolCallId: 'call-idle',
          artifacts: [{ title: 'Idle', url: 'https://example.com/idle' }],
        }),
      ).resolves.toBeUndefined();
      await expect(fakeEntry.artifacts.list()).resolves.toMatchObject({
        artifacts: [
          expect.objectContaining({
            title: 'Idle',
            source: 'hook',
            hookEventName: 'PostToolUse',
            toolName: 'read_file',
            toolCallId: 'call-idle',
          }),
        ],
      });
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'artifact_changed',
        }),
      );
    } finally {
      await fsp.rm(workspace, { recursive: true, force: true });
    }
  });

  it('logs and drops artifact events for unknown sessions', async () => {
    const client = new BridgeClient(
      (() => undefined) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    try {
      await expect(
        client.extNotification('qwen/notify/session/artifact-event', {
          sessionId: 'sess:missing',
          artifacts: [{ title: 'Lost', url: 'https://example.com/lost' }],
        }),
      ).resolves.toBeUndefined();
      const logged = stderr.mock.calls.map((call) => String(call[0])).join('');
      expect(logged).toContain('reason=session_not_found');
      expect(logged).toContain('sess:missing');
    } finally {
      stderr.mockRestore();
    }
  });

  it('logs and drops malformed artifact events before resolving a session', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const resolveEntry = vi.fn(() => ({
      sessionId: 'sess:malformed',
      events: { publish },
      artifacts: new SessionArtifactStore({
        sessionId: 'sess:malformed',
        workspaceCwd: process.cwd(),
      }),
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map(),
      midTurnMessageQueue: [] as MidTurnQueueEntry[],
      settledMidTurnMessageIds: [] as string[],
      promptActive: true,
    }));
    const client = new BridgeClient(
      resolveEntry as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    try {
      await expect(
        client.extNotification('qwen/notify/session/artifact-event', {
          artifacts: [{ title: 'Missing session' }],
        }),
      ).resolves.toBeUndefined();
      await expect(
        client.extNotification('qwen/notify/session/artifact-event', {
          sessionId: 'sess:malformed',
          artifacts: 'not-array',
        }),
      ).resolves.toBeUndefined();

      expect(resolveEntry).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
      const logged = stderr.mock.calls.map((call) => String(call[0])).join('');
      expect(logged).toContain('reason=malformed');
      expect(logged).toContain('session=<missing>');
      expect(logged).toContain('session=sess:malformed');
    } finally {
      stderr.mockRestore();
    }
  });
});

/**
 * Wenshao review #4335 / 3271978365 — `requestPermission`'s pre-publish
 * `CancelSentinelCollisionError` guard prevents an orphan SSE
 * `permission_request` event from being emitted when an agent's
 * `allowedOptionIds` legitimately contains '__cancelled__'. The
 * mediator-level test (`permissionMediator.test.ts:330`) covers the
 * issue-time collision detection inside `mediator.request`, but
 * BridgeClient layers a separate pre-publish check whose distinct
 * purpose — preventing orphan SSE frames — needs its own test.
 */
describe('BridgeClient — requestPermission pre-publish collision guard', () => {
  it('throws CancelSentinelCollisionError BEFORE publishing on the events bus', async () => {
    // Arrange: a fake session entry whose `events.publish` is a spy.
    // If the collision check ran AFTER publish, this would record a
    // call and the assertion below would fail.
    const publish = vi.fn().mockReturnValue(true);
    const fakeEntry = {
      sessionId: 'sess:test',
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map(),
      events: { publish },
      activePromptOriginatorClientId: undefined,
    };

    const noPermissionFlow = () => {
      throw new Error('test: not reachable on collision-throw path');
    };
    // Wenshao review #4335 / 3272581569 — narrowed mediator type
    // means the stub only needs `request`.
    const throwerMediator = { request: noPermissionFlow } as never;
    const client = new BridgeClient(
      ((sid: string) => (sid === 'sess:test' ? fakeEntry : undefined)) as never,
      noPermissionFlow as never,
      throwerMediator,
      0,
      Infinity,
    );

    // Act + Assert: a sentinel-colliding option causes the bridge
    // client to throw before reaching publish.
    await expect(
      client.requestPermission({
        sessionId: 'sess:test',
        toolCall: { toolCallId: 'tc-1', title: 'rm -rf /' },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          {
            optionId: CANCEL_VOTE_SENTINEL,
            name: 'Adversarial label',
            kind: 'allow_once',
          },
        ],
      }),
    ).rejects.toThrow(CancelSentinelCollisionError);

    // The crucial post-condition: no SSE frame went out.
    expect(publish).not.toHaveBeenCalled();
    // And the cap-index was never touched (only added AFTER publish).
    expect(fakeEntry.pendingPermissionIds.size).toBe(0);
  });
});

describe('BridgeClient — pending interaction classification', () => {
  it('tracks a render-ready permission action until it resolves', async () => {
    const pendingInteractions = new Map<string, BridgePendingInteraction>();
    let resolveRequest:
      | ((value: { kind: 'cancelled'; reason: 'agent_cancelled' }) => void)
      | undefined;
    const entry = {
      sessionId: 'sess:permission',
      pendingPermissionIds: new Set<string>(),
      pendingInteractions,
      events: { publish: vi.fn().mockReturnValue(true) },
      activePromptOriginatorClientId: undefined,
    };
    const client = new BridgeClient(
      ((sessionId: string) =>
        sessionId === entry.sessionId ? entry : undefined) as never,
      (() => undefined) as never,
      {
        request: () =>
          new Promise((resolve) => {
            resolveRequest = resolve as typeof resolveRequest;
          }),
      } as never,
      0,
      Infinity,
    );

    const request = client.requestPermission({
      sessionId: entry.sessionId,
      toolCall: {
        toolCallId: 'shell-1',
        title: 'Run cleanup command',
        kind: 'execute',
        content: [{ type: 'content', content: { type: 'text', text: 'rm' } }],
        locations: [{ path: '/workspace' }],
        rawInput: { command: 'rm -rf build-cache' },
      },
      options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }],
    });

    await vi.waitFor(() => {
      expect(pendingInteractions.size).toBe(1);
    });
    expect([...pendingInteractions.values()]).toEqual([
      expect.objectContaining({
        kind: 'permission',
        action: expect.objectContaining({
          type: 'execute',
          title: 'Run cleanup command',
          input: { command: 'rm -rf build-cache' },
        }),
        options: [expect.objectContaining({ optionId: 'allow' })],
      }),
    ]);

    resolveRequest!({ kind: 'cancelled', reason: 'agent_cancelled' });
    await request;
    expect(pendingInteractions.size).toBe(0);
  });

  it('tracks and releases ask_user_question details by request id', async () => {
    const pendingInteractions = new Map<string, BridgePendingInteraction>();
    let resolveRequest:
      | ((value: { kind: 'cancelled'; reason: 'agent_cancelled' }) => void)
      | undefined;
    const entry = {
      sessionId: 'sess:question',
      pendingPermissionIds: new Set<string>(),
      pendingInteractions,
      events: { publish: vi.fn().mockReturnValue(true) },
      activePromptOriginatorClientId: undefined,
    };
    const client = new BridgeClient(
      ((sessionId: string) =>
        sessionId === entry.sessionId ? entry : undefined) as never,
      (() => undefined) as never,
      {
        request: () =>
          new Promise((resolve) => {
            resolveRequest = resolve as typeof resolveRequest;
          }),
      } as never,
      0,
      Infinity,
    );

    const request = client.requestPermission({
      sessionId: entry.sessionId,
      toolCall: {
        toolCallId: 'ask-1',
        title: 'Need an answer',
        _meta: {
          qwenInteractionKind: 'user_question',
          qwenQuestions: [
            {
              header: 'Direction',
              question: 'Which implementation should be used?',
              options: [{ label: 'Polling' }, { label: 'SSE' }],
            },
          ],
        },
      },
      options: [{ optionId: 'answer', name: 'Answer', kind: 'allow_once' }],
    });

    await vi.waitFor(() => {
      expect(pendingInteractions.size).toBe(1);
    });
    expect([...pendingInteractions.values()]).toEqual([
      expect.objectContaining({
        kind: 'user_question',
        title: 'Need an answer',
        questions: [
          expect.objectContaining({
            question: 'Which implementation should be used?',
            answerKey: '0',
          }),
        ],
        options: [expect.objectContaining({ optionId: 'answer' })],
      }),
    ]);

    resolveRequest!({ kind: 'cancelled', reason: 'agent_cancelled' });
    await request;
    expect(pendingInteractions.size).toBe(0);
    expect(entry.pendingPermissionIds.size).toBe(0);
  });

  it('uses rawInput questions and assigns sequential answer keys', async () => {
    const pendingInteractions = new Map<string, BridgePendingInteraction>();
    let resolveRequest:
      | ((value: { kind: 'cancelled'; reason: 'agent_cancelled' }) => void)
      | undefined;
    const entry = {
      sessionId: 'sess:raw-input-questions',
      pendingPermissionIds: new Set<string>(),
      pendingInteractions,
      events: { publish: vi.fn().mockReturnValue(true) },
      activePromptOriginatorClientId: undefined,
    };
    const client = new BridgeClient(
      ((sessionId: string) =>
        sessionId === entry.sessionId ? entry : undefined) as never,
      (() => undefined) as never,
      {
        request: () =>
          new Promise((resolve) => {
            resolveRequest = resolve as typeof resolveRequest;
          }),
      } as never,
      0,
      Infinity,
    );

    const request = client.requestPermission({
      sessionId: entry.sessionId,
      toolCall: {
        toolCallId: 'ask-raw-input',
        _meta: { qwenInteractionKind: 'user_question' },
        rawInput: {
          questions: [
            { header: 'One', question: 'First question?' },
            { header: 'Two', question: 'Second question?' },
          ],
        },
      },
      options: [{ optionId: 'answer', name: 'Answer', kind: 'allow_once' }],
    });

    await vi.waitFor(() => {
      expect(pendingInteractions.size).toBe(1);
    });
    expect([...pendingInteractions.values()][0]).toMatchObject({
      kind: 'user_question',
      questions: [
        { answerKey: '0', question: 'First question?' },
        { answerKey: '1', question: 'Second question?' },
      ],
    });

    resolveRequest!({ kind: 'cancelled', reason: 'agent_cancelled' });
    await request;
  });

  it('keeps a generic permission snapshot when detail normalization fails', async () => {
    const pendingInteractions = new Map<string, BridgePendingInteraction>();
    let resolveRequest:
      | ((value: { kind: 'cancelled'; reason: 'agent_cancelled' }) => void)
      | undefined;
    const entry = {
      sessionId: 'sess:fallback',
      pendingPermissionIds: new Set<string>(),
      pendingInteractions,
      events: { publish: vi.fn().mockReturnValue(true) },
      activePromptOriginatorClientId: undefined,
    };
    const client = new BridgeClient(
      ((sessionId: string) =>
        sessionId === entry.sessionId ? entry : undefined) as never,
      (() => undefined) as never,
      {
        request: () =>
          new Promise((resolve) => {
            resolveRequest = resolve as typeof resolveRequest;
          }),
      } as never,
      0,
      Infinity,
    );

    const request = client.requestPermission({
      sessionId: entry.sessionId,
      toolCall: null as unknown as RequestPermissionRequest['toolCall'],
      options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }],
    });

    await vi.waitFor(() => {
      expect(pendingInteractions.size).toBe(1);
    });
    expect([...pendingInteractions.values()]).toEqual([
      expect.objectContaining({
        kind: 'permission',
        action: {},
        options: [expect.objectContaining({ optionId: 'allow' })],
      }),
    ]);

    resolveRequest!({ kind: 'cancelled', reason: 'agent_cancelled' });
    await request;
    expect(pendingInteractions.size).toBe(0);
  });
});

/**
 * `extMethod` is the daemon's answer to the ACP child's
 * `craft/drainMidTurnQueue` call (web-shell mid-turn drain). Desktop answers
 * the same method from its own in-memory queue; in `qwen serve` the BridgeClient
 * answers it from `SessionEntry.midTurnMessageQueue`. Without this the SDK's
 * ClientSideConnection would reject the call with -32601 and the child would
 * latch the drain as unavailable for the whole session.
 */
describe('BridgeClient — mid-turn queue drain (craft/drainMidTurnQueue)', () => {
  const thrower = () => {
    throw new Error('test: permission flow should not run');
  };

  function makeClientWithEntry(
    sessionId: string,
    entry:
      | {
          sessionId: string;
          midTurnMessageQueue: MidTurnQueueEntry[];
          settledMidTurnMessageIds?: string[];
          pendingPromptList?: PendingPromptEntry[];
          events: { publish: ReturnType<typeof vi.fn> };
          backgroundTurn?: BridgeClientSessionEntry['backgroundTurn'];
          activePromptId?: string;
          promptActive?: boolean;
          attachments?: SessionAttachmentStore;
        }
      | undefined,
    ownsSession?: (sessionId: string) => boolean,
  ): BridgeClient {
    const resolvedEntry = entry
      ? {
          ...entry,
          attachments: entry.attachments ?? new SessionAttachmentStore(),
          pendingPromptList: entry.pendingPromptList ?? [],
          settledMidTurnMessageIds: entry.settledMidTurnMessageIds ?? [],
        }
      : undefined;
    return new BridgeClient(
      ((sid: string) =>
        sid === sessionId ? resolvedEntry : undefined) as never,
      thrower as never,
      { request: thrower } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      undefined,
      ownsSession as never,
    );
  }

  it.each(['new-rpc', 'old-auto', 'unknown', 42])(
    'validates drain ownership before removing steering: %s',
    async (promptId) => {
      const publish = vi.fn().mockReturnValue(true);
      const queue = [{ messageId: 'mid-1', text: 'Check the result' }];
      const client = makeClientWithEntry('sess:drain', {
        sessionId: 'sess:drain',
        promptActive: true,
        activePromptId: 'new-rpc',
        backgroundTurn: {
          turnId: 'old-auto',
          taskId: 'task',
          kind: 'agent',
          startedAt: 1,
        },
        midTurnMessageQueue: queue,
        events: { publish },
      });
      const result = await client.extMethod('craft/drainMidTurnQueue', {
        sessionId: 'sess:drain',
        promptId,
      });
      if (promptId === 'new-rpc') {
        expect(result['messages']).toEqual(['Check the result']);
        expect(queue).toHaveLength(0);
        expect(publish).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'mid_turn_message_injected',
            promptId,
          }),
        );
      } else {
        expect(result['messages']).toEqual([]);
        expect(queue).toEqual([
          { messageId: 'mid-1', text: 'Check the result' },
        ]);
        expect(publish).not.toHaveBeenCalled();
      }
    },
  );

  it('lets a background-only execution drain and claim its continuation', async () => {
    const queue = [{ messageId: 'mid-1', text: 'Check the result' }];
    const settledMidTurnMessageIds: string[] = [];
    const client = makeClientWithEntry('sess:drain', {
      sessionId: 'sess:drain',
      promptActive: false,
      backgroundTurn: {
        turnId: 'old-auto',
        taskId: 'task',
        kind: 'agent',
        startedAt: 1,
      },
      midTurnMessageQueue: queue,
      settledMidTurnMessageIds,
      pendingPromptList: [],
      events: { publish: vi.fn().mockReturnValue(true) },
    });
    await expect(
      client.extMethod('craft/claimTodoStopGuardContinuation', {
        sessionId: 'sess:drain',
      }),
    ).resolves.toEqual({ claimed: false, hasQueuedPrompt: false });
    await expect(
      client.extMethod('craft/claimTodoStopGuardContinuation', {
        sessionId: 'sess:drain',
        promptId: 'old-auto',
      }),
    ).resolves.toEqual({ claimed: true, hasQueuedPrompt: false });
    const result = await client.extMethod('craft/drainMidTurnQueue', {
      sessionId: 'sess:drain',
      promptId: 'old-auto',
    });
    expect(result['messages']).toEqual(['Check the result']);
    expect(queue).toEqual([]);
    expect(settledMidTurnMessageIds).toEqual(['mid-1']);
  });

  it('drains with the background turn id when promptId is omitted', async () => {
    // R1-14 (#11768): with promptActive false and no requestedPromptId, the
    // drain ownership chain resolves through the middle term —
    // entry.backgroundTurn.turnId (currentTurnMetadata) — before falling
    // back to activePromptId. A background-only execution must therefore
    // drain and stamp its injected frames with the background turn id even
    // though the caller sent no promptId.
    const publish = vi.fn().mockReturnValue(true);
    const queue = [{ messageId: 'mid-1', text: 'Check the result' }];
    const settledMidTurnMessageIds: string[] = [];
    const client = makeClientWithEntry('sess:drain', {
      sessionId: 'sess:drain',
      promptActive: false,
      activePromptId: 'stale-prompt',
      backgroundTurn: {
        turnId: 'bg-turn-1',
        taskId: 'task',
        kind: 'agent',
        startedAt: 1,
      },
      midTurnMessageQueue: queue,
      settledMidTurnMessageIds,
      pendingPromptList: [],
      events: { publish },
    });

    const result = await client.extMethod('craft/drainMidTurnQueue', {
      sessionId: 'sess:drain',
    });

    expect(result['messages']).toEqual(['Check the result']);
    expect(queue).toEqual([]);
    expect(settledMidTurnMessageIds).toEqual(['mid-1']);
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ promptId: 'bg-turn-1' }),
    );
  });

  it('drains the queue, returns the messages, and publishes one injected frame', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const entry = {
      sessionId: 'sess:drain',
      activePromptId: 'prompt-drain',
      midTurnMessageQueue: [
        {
          messageId: 'mid-1',
          text: 'first',
          originatorClientId: 'client-1',
        },
        {
          messageId: 'internal',
          text: '<realtime_delegation />',
          queueOnly: true,
        },
        {
          messageId: 'anonymous-ui',
          text: 'anonymous ordinary',
        },
        {
          messageId: 'mid-2',
          text: 'second',
          originatorClientId: 'client-2',
        },
      ],
      settledMidTurnMessageIds: [],
      events: { publish },
    };
    const client = makeClientWithEntry('sess:drain', entry);

    const result = await client.extMethod('craft/drainMidTurnQueue', {
      sessionId: 'sess:drain',
    });

    expect(result).toEqual({
      messages: [
        'first',
        '<realtime_delegation />',
        'anonymous ordinary',
        'second',
      ],
      items: [
        {
          messageId: 'mid-1',
          displayText: 'first',
          content: [{ type: 'text', text: 'first' }],
        },
        {
          messageId: 'internal',
          displayText: '<realtime_delegation />',
          content: [{ type: 'text', text: '<realtime_delegation />' }],
          queueOnly: true,
        },
        {
          messageId: 'anonymous-ui',
          displayText: 'anonymous ordinary',
          content: [{ type: 'text', text: 'anonymous ordinary' }],
        },
        {
          messageId: 'mid-2',
          displayText: 'second',
          content: [{ type: 'text', text: 'second' }],
        },
      ],
      hasQueuedPrompt: false,
    });
    // Queue emptied so the same messages can't be re-injected on the next batch.
    expect(entry.midTurnMessageQueue).toEqual([]);
    // Stable ids land in the reconciliation ring so a client that missed the
    // echo frame (or refreshed) can tell "already injected" from "dropped".
    expect(entry.settledMidTurnMessageIds).toEqual([
      'mid-1',
      'internal',
      'anonymous-ui',
      'mid-2',
    ]);
    // Exactly one SSE frame carrying the drained text for the browser to dedupe.
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0][0]).toMatchObject({
      type: 'mid_turn_message_injected',
      promptId: 'prompt-drain',
      data: {
        sessionId: 'sess:drain',
        messages: ['first', 'anonymous ordinary', 'second'],
        messageIds: ['mid-1', 'anonymous-ui', 'mid-2'],
        // Echo frame carries content blocks per message (empty here — text-only).
        items: [{}, {}, {}],
      },
    });
    // The session-wide frame omits internal anonymous steering while the child
    // still receives it in queue order.
    expect(publish.mock.calls[0][0].originatorClientId).toBeUndefined();
  });

  it('echo frame carries media content blocks for image-bearing messages', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const image = {
      type: 'image',
      data: 'base64data',
      mimeType: 'image/png',
    } as const;
    const entry = {
      sessionId: 'sess:media',
      activePromptId: 'prompt-media',
      midTurnMessageQueue: [
        {
          messageId: 'mid-text',
          text: 'plain',
        },
        {
          messageId: 'mid-image',
          text: 'look at this',
          content: [image],
        },
      ],
      settledMidTurnMessageIds: [],
      events: { publish },
    };
    const client = makeClientWithEntry('sess:media', entry);

    await client.extMethod('craft/drainMidTurnQueue', {
      sessionId: 'sess:media',
    });

    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0][0]).toMatchObject({
      type: 'mid_turn_message_injected',
      data: {
        sessionId: 'sess:media',
        messages: ['plain', 'look at this'],
        messageIds: ['mid-text', 'mid-image'],
        items: [{}, { content: [image] }],
      },
    });
  });

  it('resolves attachment references for the child and preserves their replay metadata', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const media = new SessionAttachmentStore();
    try {
      const reference = await media.putAttachment(
        Uint8Array.of(1, 2, 3),
        'image/png',
      );
      const entry = {
        sessionId: 'sess:media-reference',
        midTurnMessageQueue: [
          {
            messageId: 'mid-reference',
            text: 'look',
            content: [reference],
          },
        ],
        settledMidTurnMessageIds: [] as string[],
        events: { publish },
        attachments: media,
      };
      const client = makeClientWithEntry('sess:media-reference', entry);

      await expect(
        client.extMethod('craft/drainMidTurnQueue', {
          sessionId: 'sess:media-reference',
        }),
      ).resolves.toMatchObject({
        items: [
          {
            content: [
              { type: 'text', text: 'look' },
              { type: 'image', data: 'AQID', mimeType: 'image/png' },
            ],
            attachmentReferences: [reference],
          },
        ],
      });
    } finally {
      await media.close();
    }
  });

  it('degrades a attachmentId reused across drained messages after its first use', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const media = new SessionAttachmentStore();
    const read = vi.spyOn(fsp, 'readFile');
    try {
      const reference = await media.putAttachment(
        Uint8Array.of(1, 2, 3),
        'image/png',
      );
      read.mockClear();
      const entry = {
        sessionId: 'sess:shared-media',
        midTurnMessageQueue: [
          { messageId: 'mid-a', text: 'a', content: [reference] },
          { messageId: 'mid-b', text: 'b', content: [reference] },
          { messageId: 'mid-c', text: 'c', content: [reference] },
          { messageId: 'mid-d', text: 'd', content: [reference] },
        ],
        settledMidTurnMessageIds: [] as string[],
        events: { publish },
        attachments: media,
      };
      const client = makeClientWithEntry('sess:shared-media', entry);

      await expect(
        client.extMethod('craft/drainMidTurnQueue', {
          sessionId: 'sess:shared-media',
        }),
      ).resolves.toMatchObject({
        items: [
          {
            content: [
              { type: 'text', text: 'a' },
              { type: 'image', data: 'AQID', mimeType: 'image/png' },
            ],
          },
          {
            content: [
              {
                type: 'text',
                text: 'b\n[Attachment is no longer available]',
              },
            ],
          },
          {
            content: [
              {
                type: 'text',
                text: 'c\n[Attachment is no longer available]',
              },
            ],
          },
          {
            content: [
              {
                type: 'text',
                text: 'd\n[Attachment is no longer available]',
              },
            ],
          },
        ],
      });
      // Cross-message reuse is unsupported: only the first occurrence is
      // serialized, so one stored blob cannot amplify the drain response.
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      read.mockRestore();
      await media.close();
    }
  });
  it('claims drained ids before media resolution yields', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const media = {
      resolveContent: vi.fn(async (content: MidTurnQueueEntry['content']) => {
        await gate;
        return content ?? [];
      }),
    } as unknown as SessionAttachmentStore;
    const entry = {
      sessionId: 'sess:slow-media',
      midTurnMessageQueue: [
        {
          messageId: 'mid-slow',
          text: 'look',
          content: [
            { type: 'image' as const, data: 'AQID', mimeType: 'image/png' },
          ],
        },
      ],
      settledMidTurnMessageIds: [] as string[],
      events: { publish: vi.fn().mockReturnValue(true) },
      attachments: media,
    };
    const client = makeClientWithEntry('sess:slow-media', entry);

    const drain = client.extMethod('craft/drainMidTurnQueue', {
      sessionId: 'sess:slow-media',
    });
    await Promise.resolve();

    expect(entry.midTurnMessageQueue).toEqual([]);
    expect(entry.settledMidTurnMessageIds).toEqual(['mid-slow']);

    release();
    await expect(drain).resolves.toMatchObject({
      messages: ['look'],
      items: [{ messageId: 'mid-slow' }],
    });
  });

  it('degrades an expired media item without blocking later messages', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const queued = {
      messageId: 'mid-expired',
      text: 'look at this',
      content: [
        {
          type: 'image' as const,
          attachmentId: 'expired',
          mimeType: 'image/png',
          size: 3,
        },
      ],
    };
    const entry = {
      sessionId: 'sess:expired',
      midTurnMessageQueue: [
        queued,
        { messageId: 'mid-ok', text: 'keep going' },
      ],
      settledMidTurnMessageIds: [] as string[],
      events: { publish },
    };
    const client = makeClientWithEntry('sess:expired', entry);

    await expect(
      client.extMethod('craft/drainMidTurnQueue', {
        sessionId: 'sess:expired',
      }),
    ).resolves.toMatchObject({
      messages: ['look at this', 'keep going'],
      items: [
        {
          messageId: 'mid-expired',
          content: [
            {
              type: 'text',
              text: 'look at this\n[Attachment is no longer available]',
            },
          ],
        },
        {
          messageId: 'mid-ok',
          content: [{ type: 'text', text: 'keep going' }],
        },
      ],
    });

    expect(entry.midTurnMessageQueue).toEqual([]);
    expect(entry.settledMidTurnMessageIds).toEqual(['mid-expired', 'mid-ok']);
    expect(publish).toHaveBeenCalledOnce();
  });

  it('drains every valid attachment reference even when their total exceeds 16 MiB', async () => {
    const media = new SessionAttachmentStore();
    try {
      const large = new Uint8Array(SESSION_ATTACHMENT_MAX_ITEM_BYTES);
      const refs = [
        await media.putAttachment(large, 'image/png'),
        await media.putAttachment(large, 'image/png'),
        await media.putAttachment(Uint8Array.of(1), 'image/png'),
      ];
      const entry = {
        sessionId: 'sess:large-drain',
        midTurnMessageQueue: [
          { messageId: 'mid-large', text: 'all images', content: refs },
        ],
        settledMidTurnMessageIds: [] as string[],
        events: { publish: vi.fn().mockReturnValue(true) },
        attachments: media,
      };
      const client = makeClientWithEntry('sess:large-drain', entry);

      const result = (await client.extMethod('craft/drainMidTurnQueue', {
        sessionId: 'sess:large-drain',
      })) as {
        items: Array<{
          content: Array<Record<string, unknown>>;
          attachmentReferences?: unknown[];
        }>;
      };

      expect(
        result.items[0]?.content.filter((block) => block['type'] === 'image'),
      ).toHaveLength(3);
      expect(result.items[0]?.attachmentReferences).toEqual(refs);
    } finally {
      await media.close();
    }
  });

  it('requeues drained messages when media resolution fails with a non-media error', async () => {
    // A transient fs error (fd exhaustion) must not silently degrade the
    // media of every queued message: the store still holds the bytes, so the
    // drain surfaces the error and hands the messages back for the next one.
    const publish = vi.fn().mockReturnValue(true);
    const media = new SessionAttachmentStore();
    const readFile = vi
      .spyOn(fsp, 'readFile')
      .mockRejectedValueOnce(
        Object.assign(new Error('too many open files'), { code: 'EMFILE' }),
      );
    try {
      const reference = await media.putAttachment(
        Uint8Array.of(1, 2, 3),
        'image/png',
      );
      const entry = {
        sessionId: 'sess:emfile',
        midTurnMessageQueue: [
          { messageId: 'mid-a', text: 'a', content: [reference] },
          { messageId: 'mid-b', text: 'b' },
        ],
        settledMidTurnMessageIds: [] as string[],
        events: { publish },
        attachments: media,
      };
      const client = makeClientWithEntry('sess:emfile', entry);

      await expect(
        client.extMethod('craft/drainMidTurnQueue', {
          sessionId: 'sess:emfile',
        }),
      ).rejects.toThrow('too many open files');
      // Requeued for the next drain; the settled ring no longer claims the
      // ids, and nothing was echoed to the browser.
      expect(entry.midTurnMessageQueue.map((item) => item.messageId)).toEqual([
        'mid-a',
        'mid-b',
      ]);
      expect(entry.settledMidTurnMessageIds).toEqual([]);
      expect(publish).not.toHaveBeenCalled();

      // The retry drain re-reads the still-stored bytes and delivers both.
      await expect(
        client.extMethod('craft/drainMidTurnQueue', {
          sessionId: 'sess:emfile',
        }),
      ).resolves.toMatchObject({
        items: [
          {
            messageId: 'mid-a',
            content: [
              { type: 'text', text: 'a' },
              { type: 'image', data: 'AQID', mimeType: 'image/png' },
            ],
          },
          { messageId: 'mid-b', content: [{ type: 'text', text: 'b' }] },
        ],
      });
    } finally {
      readFile.mockRestore();
      await media.close();
    }
  });

  it('requeues a failed send-now drain in its original order', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const media = new SessionAttachmentStore();
    const queue: MidTurnQueueEntry[] = [];
    const readFile = vi
      .spyOn(fsp, 'readFile')
      .mockImplementationOnce(async () => {
        // Typed while the drain reads the attachment.
        queue.push({ messageId: 'u3', text: 'u3' });
        throw Object.assign(new Error('too many open files'), {
          code: 'EMFILE',
        });
      });
    try {
      const reference = await media.putAttachment(
        Uint8Array.of(1, 2, 3),
        'image/png',
      );
      queue.push(
        { messageId: 'u1', text: 'u1', content: [reference] },
        { messageId: 'q1', text: 'q1', queueOnly: true },
        { messageId: 'u2', text: 'u2' },
      );
      const entry = {
        sessionId: 'sess:emfile-partial',
        midTurnMessageQueue: queue,
        settledMidTurnMessageIds: [] as string[],
        events: { publish },
        attachments: media,
      };
      const client = makeClientWithEntry('sess:emfile-partial', entry);

      await expect(
        client.extMethod('craft/drainMidTurnQueue', {
          sessionId: 'sess:emfile-partial',
          userInputOnly: true,
        }),
      ).rejects.toThrow('too many open files');
      expect(queue.map((item) => item.messageId)).toEqual([
        'u1',
        'q1',
        'u2',
        'u3',
      ]);
      expect(entry.settledMidTurnMessageIds).toEqual([]);
      expect(publish).not.toHaveBeenCalled();

      await expect(
        client.extMethod('craft/drainMidTurnQueue', {
          sessionId: 'sess:emfile-partial',
        }),
      ).resolves.toMatchObject({ messages: ['u1', 'q1', 'u2', 'u3'] });
    } finally {
      readFile.mockRestore();
      await media.close();
    }
  });

  it('does not requeue a queue-only entry settled while a send-now drain failed', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const media = new SessionAttachmentStore();
    const queue: MidTurnQueueEntry[] = [];
    const readFile = vi
      .spyOn(fsp, 'readFile')
      .mockImplementationOnce(async () => {
        // The turn ends and settles the queue-only entry meanwhile.
        queue.splice(
          queue.findIndex((item) => item.messageId === 'q1'),
          1,
        );
        queue.push({ messageId: 'u3', text: 'u3' });
        throw Object.assign(new Error('too many open files'), {
          code: 'EMFILE',
        });
      });
    try {
      const reference = await media.putAttachment(
        Uint8Array.of(1, 2, 3),
        'image/png',
      );
      queue.push(
        { messageId: 'u1', text: 'u1', content: [reference] },
        { messageId: 'q1', text: 'q1', queueOnly: true },
        { messageId: 'u2', text: 'u2' },
      );
      const client = makeClientWithEntry('sess:emfile-settled', {
        sessionId: 'sess:emfile-settled',
        midTurnMessageQueue: queue,
        settledMidTurnMessageIds: [] as string[],
        events: { publish },
        attachments: media,
      });

      await expect(
        client.extMethod('craft/drainMidTurnQueue', {
          sessionId: 'sess:emfile-settled',
          userInputOnly: true,
        }),
      ).rejects.toThrow('too many open files');
      expect(queue.map((item) => item.messageId)).toEqual(['u1', 'u2', 'u3']);
    } finally {
      readFile.mockRestore();
      await media.close();
    }
  });

  it('keeps a resolvable sibling when one reference is gone at drain', async () => {
    // One dead reference must drop only itself, not the whole message's
    // media: the sibling the store still holds reaches the child.
    const publish = vi.fn().mockReturnValue(true);
    const media = new SessionAttachmentStore();
    try {
      const live = await media.putAttachment(
        Uint8Array.of(1, 2, 3),
        'image/png',
      );
      const gone = await media.putAttachment(Uint8Array.of(4, 5), 'image/png');
      await media.remove(gone.attachmentId);
      const entry = {
        sessionId: 'sess:mixed',
        midTurnMessageQueue: [
          { messageId: 'mid-mixed', text: 'mixed', content: [gone, live] },
        ],
        settledMidTurnMessageIds: [] as string[],
        events: { publish },
        attachments: media,
      };
      const client = makeClientWithEntry('sess:mixed', entry);

      await expect(
        client.extMethod('craft/drainMidTurnQueue', {
          sessionId: 'sess:mixed',
        }),
      ).resolves.toMatchObject({
        items: [
          {
            messageId: 'mid-mixed',
            content: [
              {
                type: 'text',
                text: 'mixed\n[Attachment is no longer available]',
              },
              { type: 'image', data: 'AQID', mimeType: 'image/png' },
            ],
            attachmentReferences: [live],
          },
        ],
      });
    } finally {
      await media.close();
    }
  });

  it('does not publish an injected frame for anonymous steering', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const entry = {
      sessionId: 'sess:anonymous',
      midTurnMessageQueue: [
        {
          messageId: 'internal',
          text: '<realtime_delegation />',
          queueOnly: true,
        },
      ],
      settledMidTurnMessageIds: [],
      events: { publish },
    };
    const client = makeClientWithEntry('sess:anonymous', entry);

    await expect(
      client.extMethod('craft/drainMidTurnQueue', {
        sessionId: 'sess:anonymous',
      }),
    ).resolves.toEqual({
      messages: ['<realtime_delegation />'],
      items: [
        {
          messageId: 'internal',
          displayText: '<realtime_delegation />',
          content: [{ type: 'text', text: '<realtime_delegation />' }],
          queueOnly: true,
        },
      ],
      hasQueuedPrompt: false,
    });
    expect(entry.settledMidTurnMessageIds).toEqual(['internal']);
    expect(publish).not.toHaveBeenCalled();
  });

  it('publishes one session-wide frame for messages from every client', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const entry = {
      sessionId: 'sess:multi',
      activePromptId: 'prompt-multi',
      midTurnMessageQueue: [
        {
          messageId: 'mid-a',
          text: 'a',
          originatorClientId: 'client-1',
        },
        {
          messageId: 'mid-b',
          text: 'b',
          originatorClientId: 'client-2',
        },
        {
          messageId: 'mid-c',
          text: 'c',
          originatorClientId: 'client-1',
        },
      ],
      settledMidTurnMessageIds: [],
      events: { publish },
    };
    const client = makeClientWithEntry('sess:multi', entry);

    // The child still receives the full drained set, in queue order.
    const result = await client.extMethod('craft/drainMidTurnQueue', {
      sessionId: 'sess:multi',
    });
    expect(result).toEqual({
      messages: ['a', 'b', 'c'],
      items: [
        {
          messageId: 'mid-a',
          displayText: 'a',
          content: [{ type: 'text', text: 'a' }],
        },
        {
          messageId: 'mid-b',
          displayText: 'b',
          content: [{ type: 'text', text: 'b' }],
        },
        {
          messageId: 'mid-c',
          displayText: 'c',
          content: [{ type: 'text', text: 'c' }],
        },
      ],
      hasQueuedPrompt: false,
    });
    expect(entry.midTurnMessageQueue).toEqual([]);
    expect(entry.settledMidTurnMessageIds).toEqual(['mid-a', 'mid-b', 'mid-c']);

    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0][0]).toMatchObject({
      type: 'mid_turn_message_injected',
      promptId: 'prompt-multi',
      data: {
        sessionId: 'sess:multi',
        messages: ['a', 'b', 'c'],
        messageIds: ['mid-a', 'mid-b', 'mid-c'],
      },
    });
  });

  it('still returns the drained messages to the child when the echo frame is dropped (bus closed)', async () => {
    // Teardown-only degradation: `publish()` returns falsy on a closed bus. The
    // child has already been handed the messages (the model sees them), but the
    // browser never gets the echo — log that reconciliation is required. The
    // drain itself must NOT fail.
    const publish = vi.fn().mockReturnValue(undefined);
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    try {
      const entry = {
        sessionId: 'sess:closed',
        midTurnMessageQueue: [
          {
            messageId: 'mid-delivered',
            text: 'still-delivered',
            originatorClientId: 'client-1',
          },
        ],
        settledMidTurnMessageIds: [],
        events: { publish },
      };
      const client = makeClientWithEntry('sess:closed', entry);

      const result = await client.extMethod('craft/drainMidTurnQueue', {
        sessionId: 'sess:closed',
      });

      // (a) the child still receives the message despite the dropped echo.
      expect(result).toEqual({
        messages: ['still-delivered'],
        items: [
          {
            messageId: 'mid-delivered',
            displayText: 'still-delivered',
            content: [{ type: 'text', text: 'still-delivered' }],
          },
        ],
        hasQueuedPrompt: false,
      });
      expect(entry.midTurnMessageQueue).toEqual([]);
      // The ring records the handoff even when the echo is dropped — this is
      // exactly the lost-echo case the reconciliation query exists for.
      expect(entry.settledMidTurnMessageIds).toEqual(['mid-delivered']);
      // (b) the dropped-echo degradation is logged.
      const logged = stderr.mock.calls.map((c) => String(c[0])).join('');
      expect(logged).toContain('echo frame dropped (bus closed)');
    } finally {
      stderr.mockRestore();
    }
  });

  it('returns an empty drain and publishes nothing when the queue is empty', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const entry = {
      sessionId: 'sess:empty',
      midTurnMessageQueue: [] as MidTurnQueueEntry[],
      settledMidTurnMessageIds: [] as string[],
      events: { publish },
    };
    const client = makeClientWithEntry('sess:empty', entry);

    const result = await client.extMethod('craft/drainMidTurnQueue', {
      sessionId: 'sess:empty',
    });

    expect(result).toEqual({
      messages: [],
      items: [],
      hasQueuedPrompt: false,
    });
    expect(publish).not.toHaveBeenCalled();
  });

  it('bounds the settled-id ring, evicting oldest ids past the cap', async () => {
    // The ring exists for reconciliation after a missed echo / page refresh;
    // it must not grow unboundedly across a long session's many drains.
    const publish = vi.fn().mockReturnValue(true);
    const prefilled = Array.from(
      { length: MID_TURN_RECONCILIATION_RING_SIZE - 1 },
      (_, index) => `old-${index}`,
    );
    const entry = {
      sessionId: 'sess:ring',
      midTurnMessageQueue: [
        { messageId: 'new-1', text: 'x' },
        { messageId: 'new-2', text: 'y' },
        { messageId: 'new-3', text: 'z' },
      ],
      settledMidTurnMessageIds: [...prefilled],
      events: { publish },
    };
    const client = makeClientWithEntry('sess:ring', entry);

    await client.extMethod('craft/drainMidTurnQueue', {
      sessionId: 'sess:ring',
    });

    expect(entry.settledMidTurnMessageIds).toHaveLength(
      MID_TURN_RECONCILIATION_RING_SIZE,
    );
    // Oldest prefilled ids evicted; the freshly drained ids are retained.
    expect(entry.settledMidTurnMessageIds.slice(-3)).toEqual([
      'new-1',
      'new-2',
      'new-3',
    ]);
    expect(entry.settledMidTurnMessageIds).not.toContain('old-0');
    expect(entry.settledMidTurnMessageIds).not.toContain('old-1');
  });

  it('returns an empty drain for an unknown session without throwing', async () => {
    const client = makeClientWithEntry('sess:known', undefined);
    const result = await client.extMethod('craft/drainMidTurnQueue', {
      sessionId: 'sess:absent',
    });
    expect(result).toEqual({ messages: [], items: [], hasQueuedPrompt: false });
  });

  it('short-circuits to an empty drain when no sessionId is supplied', async () => {
    // resolveEntry(undefined) throws on a multi-session channel, so extMethod
    // must answer before ever calling it when the sessionId is missing.
    const resolveThatThrowsOnUndefined = (sid?: string) => {
      if (!sid) {
        throw new Error('resolveEntry must not run without a sessionId');
      }
      return undefined;
    };
    const client = new BridgeClient(
      resolveThatThrowsOnUndefined as never,
      thrower as never,
      { request: thrower } as never,
      0,
      Infinity,
    );
    const result = await client.extMethod('craft/drainMidTurnQueue', {});
    expect(result).toEqual({ messages: [], items: [], hasQueuedPrompt: false });
  });

  it('does not drain a session not owned by this channel', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const entry = {
      sessionId: 'sess:other-channel',
      midTurnMessageQueue: [{ messageId: 'mid-1', text: 'private message' }],
      settledMidTurnMessageIds: [] as string[],
      events: { publish },
    };
    const client = makeClientWithEntry(
      'sess:other-channel',
      entry,
      () => false,
    );

    await expect(
      client.extMethod('craft/drainMidTurnQueue', {
        sessionId: 'sess:other-channel',
      }),
    ).resolves.toEqual({
      messages: [],
      items: [],
      hasQueuedPrompt: false,
    });
    expect(entry.midTurnMessageQueue).toHaveLength(1);
    expect(entry.settledMidTurnMessageIds).toEqual([]);
    expect(publish).not.toHaveBeenCalled();
  });

  it('reports only complete, non-aborted queued prompts', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const queued = {
      promptId: 'queued',
      queuedAt: Date.now(),
      text: 'next',
      state: 'queued' as const,
      abortController: new AbortController(),
    };
    const running = {
      promptId: 'running',
      queuedAt: Date.now(),
      text: 'current',
      state: 'running' as const,
      abortController: new AbortController(),
    };
    const entry = {
      sessionId: 'sess:queued',
      midTurnMessageQueue: [] as MidTurnQueueEntry[],
      settledMidTurnMessageIds: [] as string[],
      pendingPromptList: [running, queued],
      events: { publish },
    };
    const client = makeClientWithEntry('sess:queued', entry);

    await expect(
      client.extMethod('craft/drainMidTurnQueue', {
        sessionId: 'sess:queued',
      }),
    ).resolves.toEqual({ messages: [], items: [], hasQueuedPrompt: true });

    queued.abortController.abort();
    await expect(
      client.extMethod('craft/drainMidTurnQueue', {
        sessionId: 'sess:queued',
      }),
    ).resolves.toEqual({ messages: [], items: [], hasQueuedPrompt: false });
  });

  it('claims only for the live running owner and reports queued competition', async () => {
    const running = {
      promptId: 'running',
      queuedAt: Date.now(),
      text: 'current',
      state: 'running' as const,
      abortController: new AbortController(),
    };
    const queued = {
      promptId: 'queued',
      queuedAt: Date.now(),
      text: 'next',
      state: 'queued' as const,
      abortController: new AbortController(),
    };
    const entry = {
      sessionId: 'sess:claim',
      activePromptId: 'running',
      promptActive: true,
      midTurnMessageQueue: [],
      settledMidTurnMessageIds: [],
      pendingPromptList: [running, queued],
      events: { publish: vi.fn() },
      todoStopGuardAwaitingQueuedPromptOwnerPromptId: undefined as
        | string
        | undefined,
    };
    const client = new BridgeClient(
      ((sessionId: string) =>
        sessionId === 'sess:claim' ? entry : undefined) as never,
      thrower as never,
      { request: thrower } as never,
      0,
      Infinity,
    );

    await expect(
      client.extMethod(TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD, {
        sessionId: 'sess:claim',
        promptId: 'wrong-owner',
      }),
    ).resolves.toEqual({ claimed: false, hasQueuedPrompt: false });
    await expect(
      client.extMethod(TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD, {
        sessionId: 'sess:claim',
        promptId: 'running',
      }),
    ).resolves.toEqual({ claimed: false, hasQueuedPrompt: true });

    queued.abortController.abort();
    const competing = {
      promptId: 'competing',
      queuedAt: Date.now(),
      text: 'competing',
      state: 'running' as const,
      abortController: new AbortController(),
    };
    entry.pendingPromptList.push(competing);
    await expect(
      client.extMethod(TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD, {
        sessionId: 'sess:claim',
        promptId: 'running',
      }),
    ).resolves.toEqual({ claimed: false, hasQueuedPrompt: false });
    expect(entry.todoStopGuardAwaitingQueuedPromptOwnerPromptId).toBe(
      'running',
    );

    competing.abortController.abort();
    await expect(
      client.extMethod(TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD, {
        sessionId: 'sess:claim',
        promptId: 'running',
      }),
    ).resolves.toEqual({ claimed: true, hasQueuedPrompt: false });
  });

  it('allows ownerless automatic claims only while no bridge prompt is live', async () => {
    const running = {
      promptId: 'running',
      queuedAt: Date.now(),
      text: 'current',
      state: 'running' as const,
      abortController: new AbortController(),
    };
    const activeClient = makeClientWithEntry('sess:active', {
      sessionId: 'sess:active',
      activePromptId: 'running',
      promptActive: true,
      midTurnMessageQueue: [],
      settledMidTurnMessageIds: [],
      pendingPromptList: [running],
      events: { publish: vi.fn() },
    });
    const idleClient = makeClientWithEntry('sess:idle', {
      sessionId: 'sess:idle',
      promptActive: false,
      midTurnMessageQueue: [],
      settledMidTurnMessageIds: [],
      pendingPromptList: [],
      events: { publish: vi.fn() },
    });

    await expect(
      activeClient.extMethod(TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD, {
        sessionId: 'sess:active',
      }),
    ).resolves.toEqual({ claimed: false, hasQueuedPrompt: false });
    await expect(
      idleClient.extMethod(TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD, {
        sessionId: 'sess:idle',
      }),
    ).resolves.toEqual({ claimed: true, hasQueuedPrompt: false });
    await expect(
      idleClient.extMethod(TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD, {
        sessionId: 'missing',
      }),
    ).resolves.toEqual({ claimed: false, hasQueuedPrompt: false });
  });

  it('rejects claims for sessions not owned by this ACP channel', async () => {
    const entry = {
      sessionId: 'sess:not-owned',
      promptActive: false,
      midTurnMessageQueue: [],
      settledMidTurnMessageIds: [],
      pendingPromptList: [],
      events: { publish: vi.fn() },
    };
    const client = makeClientWithEntry('sess:not-owned', entry, () => false);

    await expect(
      client.extMethod(TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD, {
        sessionId: 'sess:not-owned',
      }),
    ).resolves.toEqual({ claimed: false, hasQueuedPrompt: false });
  });

  it('rejects an unknown ext-method with JSON-RPC methodNotFound (-32601)', async () => {
    const client = makeClientWithEntry('sess:x', undefined);
    const err = await client
      .extMethod('craft/somethingElse', { sessionId: 'sess:x' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RequestError);
    expect((err as RequestError).code).toBe(-32601);
  });
});

/**
 * Reverse tool channel (issue #5626, Phase 2). The ACP child's session
 * `McpClientManager` routes a client-hosted (extension) MCP server's
 * `sendSdkMcpMessage` UP to the parent via the
 * `qwen/control/client_mcp/message` ext-method. `BridgeClient.extMethod`
 * answers it by reaching the per-WS-connection `ClientMcpRegistrar` (looked up
 * by `server` name through the injected `clientMcpSender`), which carries the
 * JSON-RPC frame down the daemon WS and resolves with the correlated response.
 *
 * These tests exercise the REAL `BridgeClient.extMethod` + the REAL
 * `ClientMcpRegistrar` round-trip (the child side is simulated by calling
 * `extMethod` directly with the exact param shape `acpAgent.buildClientMcpSender`
 * sends; the WS/extension side is simulated by answering frames via
 * `resolveMessage`). Server-name routing + the `{ payload }` envelope are
 * the contract this method owns.
 */
describe('BridgeClient — reverse tool channel (qwen/control/client_mcp/message)', () => {
  const thrower = () => {
    throw new Error('test: permission flow should not run');
  };

  /**
   * Build a `BridgeClient` whose `clientMcpSender` resolves `server` to a real
   * `ClientMcpRegistrar`'s sender (mirroring `ClientMcpSenderRegistry.lookup` in
   * the serve layer). The registrar pushes outbound frames to `onFrame` so the
   * test can answer them like the extension's WS would.
   */
  function makeClientWithRegistrar(
    registrar: ClientMcpRegistrar,
  ): BridgeClient {
    const sender: ClientMcpMessageSender = (serverName: string) =>
      registrar.hasServer(serverName)
        ? (payload: unknown) =>
            registrar.sendSdkMcpMessage(serverName, payload as JSONRPCMessage)
        : undefined;
    return new BridgeClient(
      (() => undefined) as never, // resolveEntry: client_mcp/message is sessionless
      (() => undefined) as never, // resolvePendingRestoreEvents
      { request: thrower } as never,
      0,
      Infinity,
      undefined, // fileSystem
      undefined, // onModelPromoted
      undefined, // onModePromoted
      sender, // clientMcpSender
    );
  }

  it('round-trips a JSON-RPC request through the registrar and returns { payload }', async () => {
    const outbound: ClientMcpFrame[] = [];
    const registrar = new ClientMcpRegistrar({
      sendFrame: (frame) => {
        outbound.push(frame);
      },
    });
    registrar.registerServer('chrome-tools');
    const client = makeClientWithRegistrar(registrar);

    // Simulate the child's `buildClientMcpSender` call shape exactly.
    const callP = client.extMethod('qwen/control/client_mcp/message', {
      server: 'chrome-tools',
      payload: { jsonrpc: '2.0', id: 7, method: 'tools/list' },
    });

    // The registrar put one outbound frame on the (simulated) WS — answer it
    // like the extension would, echoing the correlation id.
    await vi.waitFor(() => expect(outbound).toHaveLength(1));
    const frame = outbound[0];
    expect(frame.server).toBe('chrome-tools');
    expect(frame.payload).toMatchObject({ method: 'tools/list', id: 7 });
    registrar.resolveMessage(frame.id, {
      jsonrpc: '2.0',
      id: 7,
      result: { tools: [{ name: 'chrome_read_page' }] },
    } as JSONRPCMessage);

    const result = await callP;
    // The ext-method wraps the client-hosted reply in `{ payload }`.
    expect(result).toEqual({
      payload: {
        jsonrpc: '2.0',
        id: 7,
        result: { tools: [{ name: 'chrome_read_page' }] },
      },
    });
  });

  it('round-trips a notification (no id) as a synthetic ack envelope', async () => {
    const outbound: ClientMcpFrame[] = [];
    const registrar = new ClientMcpRegistrar({
      sendFrame: (frame) => {
        outbound.push(frame);
      },
    });
    registrar.registerServer('chrome-tools');
    const client = makeClientWithRegistrar(registrar);

    // `notifications/initialized` has no JSON-RPC id — the registrar
    // fire-and-forgets and resolves with a synthetic ack (no WS response).
    const result = await client.extMethod('qwen/control/client_mcp/message', {
      server: 'chrome-tools',
      payload: { jsonrpc: '2.0', method: 'notifications/initialized' },
    });
    expect(outbound).toHaveLength(1);
    expect((result as { payload?: unknown }).payload).toBeDefined();
  });

  it('forwards the originating session id to the client MCP sender', async () => {
    const contexts: unknown[] = [];
    const sender: ClientMcpMessageSender = () => async (_payload, context) => {
      contexts.push(context);
      return { jsonrpc: '2.0', id: 1, result: {} };
    };
    const client = new BridgeClient(
      (() => undefined) as never,
      (() => undefined) as never,
      { request: thrower } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      sender,
    );

    await client.extMethod('qwen/control/client_mcp/message', {
      server: 'channel-loop',
      sessionId: 'session-channel-1',
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });

    expect(contexts).toEqual([{ sessionId: 'session-channel-1' }]);
  });

  it('rejects a malformed optional session id', async () => {
    const sender: ClientMcpMessageSender = () => async () => ({
      jsonrpc: '2.0',
      id: 1,
      result: {},
    });
    const client = new BridgeClient(
      (() => undefined) as never,
      (() => undefined) as never,
      { request: thrower } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      sender,
    );

    await expect(
      client.extMethod('qwen/control/client_mcp/message', {
        server: 'channel-loop',
        sessionId: '',
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      }),
    ).rejects.toMatchObject({ code: -32602 });
  });

  it('forwards a pre-registration session frame without trusted context', async () => {
    const contexts: unknown[] = [];
    const send = vi.fn().mockImplementation(async (_payload, context) => {
      contexts.push(context);
      return {
        jsonrpc: '2.0',
        id: 1,
        result: {},
      };
    });
    const sender: ClientMcpMessageSender = () => send;
    const client = new BridgeClient(
      (() => undefined) as never,
      (() => undefined) as never,
      { request: thrower } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      sender,
      () => false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => true,
    );
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);

    try {
      await expect(
        client.extMethod('qwen/control/client_mcp/message', {
          server: 'channel-loop',
          sessionId: 'unowned-session',
          payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        }),
      ).resolves.toEqual({
        payload: { jsonrpc: '2.0', id: 1, result: {} },
      });
      expect(contexts).toEqual([undefined]);
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining(
          'type=client_mcp_message action=forwarded_without_session',
        ),
      );
    } finally {
      stderr.mockRestore();
    }
  });

  it('rejects a session id owned by another ACP channel', async () => {
    const send = vi.fn().mockResolvedValue({
      jsonrpc: '2.0',
      id: 1,
      result: {},
    });
    const sender: ClientMcpMessageSender = () => send;
    const client = new BridgeClient(
      (() => undefined) as never,
      (() => undefined) as never,
      { request: thrower } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      sender,
      () => false,
    );

    await expect(
      client.extMethod('qwen/control/client_mcp/message', {
        server: 'channel-loop',
        sessionId: 'foreign-session',
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      }),
    ).rejects.toMatchObject({ code: -32602 });
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects (invalidParams) when the named server is not connected', async () => {
    const registrar = new ClientMcpRegistrar({ sendFrame: () => {} });
    // No registerServer call — the lookup returns undefined.
    const client = makeClientWithRegistrar(registrar);
    const err = await client
      .extMethod('qwen/control/client_mcp/message', {
        server: 'gone',
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RequestError);
    expect((err as RequestError).code).toBe(-32602);
  });

  it('rejects (invalidParams) on a malformed frame (missing server)', async () => {
    const registrar = new ClientMcpRegistrar({ sendFrame: () => {} });
    const client = makeClientWithRegistrar(registrar);
    const err = await client
      .extMethod('qwen/control/client_mcp/message', {
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RequestError);
    expect((err as RequestError).code).toBe(-32602);
  });

  it('rejects (methodNotFound) when no clientMcpSender is wired (Mode A / tests)', async () => {
    // The default 5-arg construction omits the sender entirely.
    const client = new BridgeClient(
      (() => undefined) as never,
      (() => undefined) as never,
      { request: thrower } as never,
      0,
      Infinity,
    );
    const err = await client
      .extMethod('qwen/control/client_mcp/message', {
        server: 'chrome-tools',
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RequestError);
    expect((err as RequestError).code).toBe(-32601);
  });
});

describe('background execution ownership', () => {
  it.each(['rpc', 'background', 'ordinary'] as const)(
    'keeps terminal sequence ownership during %s execution',
    async (owner) => {
      const publish = vi.fn();
      const entry = {
        sessionId: 'session',
        promptActive: owner !== 'background',
        activePromptId: 'P',
        activePromptOriginatorClientId: 'C',
        backgroundTurn:
          owner === 'ordinary'
            ? undefined
            : {
                turnId: 'B',
                taskId: 'task',
                kind: 'agent',
                startedAt: 1,
              },
        events: { publish },
      };
      const client = new BridgeClient(
        (() => entry) as never,
        vi.fn(),
        {
          request: vi.fn(),
          cancelForPrompt: vi.fn(),
          cancelWorkflowApproval: vi.fn(),
          policy: 'first-responder',
          vote: vi.fn(),
        },
        0,
        Infinity,
      );
      await client.extNotification('qwen/notify/session/terminal-sequence', {
        v: 1,
        sessionId: 'session',
        sequence: '\u001b]0;title\u0007',
      });
      expect(publish).toHaveBeenCalledExactlyOnceWith({
        type: 'terminal_sequence',
        data: { sequence: '\u001b]0;title\u0007' },
        promptId: owner === 'background' ? 'B' : 'P',
        ...(owner === 'background' ? {} : { originatorClientId: 'C' }),
      });
    },
  );

  it('rejects malformed background descriptors before resolving a session', async () => {
    const client = makeClient();
    await expect(
      client.extMethod('_qwencode/start_turn', {
        sessionId: 'session',
        source: 'background_notification',
        turnId: 'notification',
        taskId: 'task',
        kind: ['agent'],
        startedAt: 1000,
      }),
    ).resolves.toEqual({ accepted: false });
  });

  it('keeps explicit updates and permission requests off a preadmitted user prompt', async () => {
    const backgroundTurn = {
      turnId: 'notification-1',
      taskId: 'Explore-1',
      kind: 'agent' as const,
      startedAt: 1000,
    };
    const publish = vi.fn().mockReturnValue(true);
    const entry = {
      sessionId: 'session',
      activePromptId: 'new-user',
      promptActive: true,
      activePromptOriginatorClientId: 'new-client',
      backgroundTurn,
      events: { publish },
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map(),
    };
    const request = vi.fn(async () => ({
      kind: 'cancelled' as const,
      reason: 'session_closed' as const,
    }));
    const client = new BridgeClient(
      (() => entry) as never,
      () => undefined,
      { request } as never,
      0,
      Infinity,
    );
    const prepared = client.prepareSessionUpdateFrames(
      {
        sessionId: 'session',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'old task result' },
          _meta: { backgroundTurn },
        },
      },
      entry as never,
    );
    expect(prepared.frames[0]).toMatchObject({ promptId: 'notification-1' });
    expect(prepared.frames[0].originatorClientId).toBeUndefined();
    const deferredTool = client.prepareSessionUpdateFrames(
      {
        sessionId: 'session',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'old-tool',
          status: 'completed',
          _meta: { promptId: 'old-user', originatorClientId: 'old-client' },
        },
      },
      entry as never,
    );
    expect(deferredTool.frames[0]).toMatchObject({
      promptId: 'old-user',
      originatorClientId: 'old-client',
    });
    const completed = client.prepareSessionUpdateFrames(
      {
        sessionId: 'session',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'completed' },
          _meta: { source: 'background_task_completed' },
        },
      },
      entry as never,
    );
    expect(completed.frames[0].promptId).toBeUndefined();
    await client.requestPermission({
      sessionId: 'session',
      _meta: { backgroundTurn },
      toolCall: { toolCallId: 'call', title: 'run', kind: 'execute' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
    await expect(
      client.requestPermission({
        sessionId: 'session',
        _meta: {
          backgroundTurn: { ...backgroundTurn, turnId: 'finished-old-turn' },
        },
        toolCall: { toolCallId: 'stale', title: 'stale tool', kind: 'execute' },
        options: [],
      }),
    ).resolves.toEqual({ outcome: { outcome: 'cancelled' } });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        promptId: 'notification-1',
        originatorClientId: undefined,
      }),
      0,
    );
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'permission_request',
        promptId: 'notification-1',
      }),
    );
  });

  it('keeps background workflow approvals unbound while teammate approvals retain the prompt voter', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const entry = {
      sessionId: 'session',
      promptActive: true,
      activePromptId: 'leader-turn',
      activePromptOriginatorClientId: 'client-a',
      events: { publish },
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map<string, unknown>(),
    };
    const request = vi.fn(async () => ({
      kind: 'cancelled' as const,
      reason: 'session_closed' as const,
    }));
    const client = new BridgeClient(
      (() => entry) as never,
      () => undefined,
      { request } as never,
      0,
      Infinity,
    );

    await client.requestPermission({
      sessionId: 'session',
      toolCall: {
        toolCallId: 'background-workflow',
        title: 'run',
        kind: 'execute',
        _meta: {
          workflowApproval: true,
          backgroundWorkflowApproval: true,
        },
      },
      options: [],
    });
    expect(request).toHaveBeenLastCalledWith(
      expect.objectContaining({ originatorClientId: undefined }),
      0,
    );
    const workflowFrame = publish.mock.calls.at(-1)![0];
    expect(workflowFrame.type).toBe('permission_request');
    expect(workflowFrame.originatorClientId).toBeUndefined();

    await client.requestPermission({
      sessionId: 'session',
      _meta: { permissionScope: 'session' },
      toolCall: { toolCallId: 'teammate', title: 'run', kind: 'execute' },
      options: [],
    });
    expect(request).toHaveBeenLastCalledWith(
      expect.objectContaining({ originatorClientId: 'client-a' }),
      0,
    );
    expect(publish).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'permission_request',
        originatorClientId: 'client-a',
      }),
    );
  });

  it('binds a session-scoped approval to the last prompt originator after the leader turn settles', async () => {
    // A teammate approval outlives the leader turn that started the team.
    // `settleActivePromptState` deletes `activePromptOriginatorClientId` when
    // that turn ends, and a session-scoped request that read only the live
    // field reached the mediator with no originator — so `voteDesignated` fell
    // back to first-responder and ANY attached client could answer an approval
    // the `designated` policy exists to reserve.
    const publish = vi.fn().mockReturnValue(true);
    const entry = {
      sessionId: 'session',
      promptActive: false,
      lastPromptOriginatorClientId: 'client-a',
      events: { publish },
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map<string, unknown>(),
    };
    const mediator = new MultiClientPermissionMediator('designated', {
      emit: () => {},
      audit: {
        recordRequested: () => {},
        recordVoted: () => {},
        recordForbidden: () => {},
        recordResolved: () => {},
        recordTimeout: () => {},
      },
      now: () => Date.now(),
      votersForSession: () => new Set(['client-a', 'client-b']),
    });
    const records: Array<Parameters<typeof mediator.request>[0]> = [];
    const request = mediator.request.bind(mediator);
    vi.spyOn(mediator, 'request').mockImplementation((record, timeoutMs) => {
      records.push(record);
      return request(record, timeoutMs);
    });
    const client = new BridgeClient(
      (() => entry) as never,
      () => undefined,
      mediator,
      0,
      Infinity,
    );

    const answer = client.requestPermission({
      sessionId: 'session',
      _meta: { permissionScope: 'session' },
      toolCall: {
        toolCallId: 'teammate-write',
        title: 'Write report',
        kind: 'edit',
      },
      options: [
        { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
      ],
    });

    const record = records[0]!;
    expect(record.originatorClientId).toBe('client-a');
    // The client that did not start the team cannot answer it.
    expect(
      mediator.vote({
        requestId: record.requestId,
        sessionId: 'session',
        clientId: 'client-b',
        optionId: 'proceed_once',
        receivedAtMs: Date.now(),
        fromLoopback: false,
      }),
    ).toEqual({ kind: 'forbidden', reason: 'designated_mismatch' });
    // The prompt voter still can.
    expect(
      mediator.vote({
        requestId: record.requestId,
        sessionId: 'session',
        clientId: 'client-a',
        optionId: 'proceed_once',
        receivedAtMs: Date.now(),
        fromLoopback: false,
      }),
    ).toEqual({ kind: 'resolved', resolvedOptionId: 'proceed_once' });
    await expect(answer).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
    });
  });

  it('cancels the finished turn’s orphaned approvals but not a live prompt’s', async () => {
    const backgroundTurn = {
      turnId: 'notification-1',
      taskId: 'task',
      kind: 'agent' as const,
      startedAt: 1000,
    };
    const publish = vi.fn().mockReturnValue(true);
    const entry = {
      sessionId: 'session',
      promptActive: true,
      activePromptId: 'user-1',
      backgroundTurn,
      events: { publish },
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map<string, unknown>(),
    };
    const mediator = new MultiClientPermissionMediator('first-responder', {
      emit: () => {},
      audit: {
        recordRequested: () => {},
        recordVoted: () => {},
        recordForbidden: () => {},
        recordResolved: () => {},
        recordTimeout: () => {},
      },
      now: () => Date.now(),
      votersForSession: () => new Set<string>(),
    });
    const client = new BridgeClient(
      (() => entry) as never,
      () => undefined,
      mediator,
      0,
      Infinity,
    );

    const turnApproval = client.requestPermission({
      sessionId: 'session',
      _meta: { backgroundTurn },
      toolCall: { toolCallId: 'call-bg', title: 'run', kind: 'execute' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
    const promptApproval = client.requestPermission({
      sessionId: 'session',
      toolCall: { toolCallId: 'call-fg', title: 'run', kind: 'execute' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
    entry.promptActive = false;
    const teammateApproval = client.requestPermission({
      sessionId: 'session',
      _meta: { permissionScope: 'session', backgroundTurn },
      toolCall: {
        toolCallId: 'teammate-write',
        title: 'Write report',
        kind: 'edit',
      },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
    entry.promptActive = true;
    const teammateFrame = publish.mock.calls.at(-1)![0];
    expect(teammateFrame.promptId).toBeUndefined();
    expect(teammateFrame.originatorClientId).toBeUndefined();
    expect(teammateFrame.data.backgroundTurn).toBeUndefined();
    expect(entry.pendingPermissionIds.size).toBe(3);

    client.finishBackgroundTurn('session', 'notification-1', 'end_turn');

    await expect(turnApproval).resolves.toMatchObject({
      outcome: { outcome: 'cancelled' },
    });
    expect(entry.pendingPermissionIds.size).toBe(2);
    expect(entry.pendingInteractions.size).toBe(2);
    // The live prompt and teammate approvals survive the background turn.
    mediator.forgetSession('session');
    await expect(promptApproval).resolves.toMatchObject({
      outcome: { outcome: 'cancelled' },
    });
    await expect(teammateApproval).resolves.toMatchObject({
      outcome: { outcome: 'cancelled' },
    });
    expect(entry.pendingPermissionIds.size).toBe(0);
  });

  function teammatePermissionClient(cap: number) {
    const publish = vi.fn().mockReturnValue(true);
    const makeEntry = (sessionId: string) => ({
      sessionId,
      promptActive: true,
      activePromptId: 'leader-turn',
      events: { publish },
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map<string, unknown>(),
    });
    const entry = makeEntry('session');
    // A multiplexed channel resolves DIFFERENT entries per session id, so
    // the per-entry teammate state — not the ownsSession stub — is what
    // isolates one session's retirement from another's pending approvals.
    const secondEntry = makeEntry('session-2');
    const entries = new Map([
      ['session', entry],
      ['session-2', secondEntry],
    ]);
    const ownsSession = vi.fn((sessionId: string) => entries.has(sessionId));
    const mediator = new MultiClientPermissionMediator('first-responder', {
      emit: (_sessionId, event) => publish(event),
      audit: {
        recordRequested: () => {},
        recordVoted: () => {},
        recordForbidden: () => {},
        recordResolved: () => {},
        recordTimeout: () => {},
      },
      now: Date.now,
      votersForSession: () => new Set<string>(),
    });
    const client = new BridgeClient(
      ((sessionId: string) => entries.get(sessionId)) as never,
      () => undefined,
      mediator,
      0,
      cap,
      undefined,
      undefined,
      undefined,
      undefined,
      ownsSession,
    );
    const request = (
      bindingId?: number,
      teammateName?: string,
      sessionId = 'session',
    ) =>
      client.requestPermission({
        sessionId,
        ...(bindingId !== undefined
          ? {
              _meta: {
                permissionScope: 'session',
                teammateBindingId: bindingId,
              },
            }
          : {}),
        toolCall: {
          toolCallId: `call-${sessionId}-${bindingId ?? 'leader'}-${teammateName ?? 'leader'}`,
          title: 'Write',
          ...(teammateName ? { _meta: { teammateName } } : {}),
        },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      });
    const retire = (bindingId: number, sessionId = 'session') =>
      client.extNotification('qwen/notify/session/teammate-binding-ended', {
        v: 1,
        sessionId,
        bindingId,
      });
    return {
      client,
      entry,
      secondEntry,
      mediator,
      ownsSession,
      publish,
      request,
      retire,
    };
  }

  it.each([
    [
      'string binding id',
      { permissionScope: 'session', teammateBindingId: '1' },
    ],
    [
      'fractional binding id',
      { permissionScope: 'session', teammateBindingId: 1.5 },
    ],
    ['missing session scope', { teammateBindingId: 1 }],
  ] as const)(
    'cancels a teammate approval with a malformed binding (%s) before publishing',
    async (_name, meta) => {
      // R3-3: each fail-closed disjunct is load-bearing — a published
      // approval that never enters teammateState.pending can never be
      // retracted when the teammate exits.
      const { client, entry, publish } = teammatePermissionClient(1);
      await expect(
        client.requestPermission({
          sessionId: 'session',
          _meta: { ...meta },
          toolCall: { toolCallId: 'call-malformed', title: 'Write' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        }),
      ).resolves.toMatchObject({ outcome: { outcome: 'cancelled' } });
      expect(publish).not.toHaveBeenCalled();
      expect(entry.pendingPermissionIds.size).toBe(0);
    },
  );

  it('retracts a retired team approval and releases capacity for the new team', async () => {
    const { entry, mediator, publish, request, retire } =
      teammatePermissionClient(1);
    const old = request(1);
    await retire(1);
    await expect(old).resolves.toMatchObject({
      outcome: { outcome: 'cancelled' },
    });
    expect(entry.pendingPermissionIds.size).toBe(0);
    expect(entry.pendingInteractions.size).toBe(0);
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'permission_resolved' }),
    );
    const current = request(2);
    const requestId = [...entry.pendingPermissionIds][0]!;
    expect(requestId).toBeDefined();
    mediator.vote({
      sessionId: 'session',
      requestId,
      optionId: 'allow',
      clientId: undefined,
      receivedAtMs: Date.now(),
      fromLoopback: true,
    });
    await expect(current).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow' },
    });
    expect(entry.pendingPermissionIds.size).toBe(0);
  });

  it("retires the exited teammate's approval and leaves its neighbour pending", async () => {
    const { client, entry, mediator, request } = teammatePermissionClient(4);
    const security = request(1, 'security');
    const tests = request(1, 'tests');
    expect(entry.pendingPermissionIds.size).toBe(2);

    await client.extNotification('qwen/notify/session/teammate-exited', {
      v: 1,
      sessionId: 'session',
      teammateName: 'security',
    });

    await expect(security).resolves.toMatchObject({
      outcome: { outcome: 'cancelled' },
    });
    // The session must stop advertising the dead teammate's prompt — and only
    // that one: its neighbour is still running and still answerable.
    expect(entry.pendingPermissionIds.size).toBe(1);
    expect(entry.pendingInteractions.size).toBe(1);

    mediator.forgetSession('session');
    await expect(tests).resolves.toMatchObject({
      outcome: { outcome: 'cancelled' },
    });
    expect(entry.pendingPermissionIds.size).toBe(0);
  });

  it('retires only the owned old binding, leaving leader and replacement approvals pending', async () => {
    const { entry, mediator, ownsSession, request, retire } =
      teammatePermissionClient(3);
    const old = request(1);
    const leader = request();
    const current = request(2);
    ownsSession.mockReturnValueOnce(false);
    await retire(1);
    await retire(1, 'other-session');
    expect(entry.pendingPermissionIds.size).toBe(3);
    await retire(1);
    await expect(old).resolves.toMatchObject({
      outcome: { outcome: 'cancelled' },
    });
    expect(entry.pendingPermissionIds.size).toBe(2);
    mediator.forgetSession('session');
    await Promise.all([leader, current]);
    expect(entry.pendingPermissionIds.size).toBe(0);
  });

  it('keeps a binding retirement inside its own session entry', async () => {
    // Both sessions are owned and resolved on this multiplexed channel, so
    // only the per-entry state can isolate them: retiring session A's
    // binding must neither cancel nor fence session B's pending approval
    // or its future bindings. An instance-level { retiredThrough, pending }
    // in place of the WeakMap fails this case.
    const { entry, secondEntry, mediator, request, retire } =
      teammatePermissionClient(4);
    const mine = request(1, 'security');
    const theirs = request(1, 'security', 'session-2');
    expect(entry.pendingPermissionIds.size).toBe(1);
    expect(secondEntry.pendingPermissionIds.size).toBe(1);

    await retire(1);
    await expect(mine).resolves.toMatchObject({
      outcome: { outcome: 'cancelled' },
    });
    expect(entry.pendingPermissionIds.size).toBe(0);
    // Session B's approval is untouched — no client voted on it.
    expect(secondEntry.pendingPermissionIds.size).toBe(1);
    expect(secondEntry.pendingInteractions.size).toBe(1);

    // A's retirement fence must not leak into B either: the same binding
    // id is still answerable there, and a NEW binding on B is admitted.
    const theirsNext = request(2, 'tests', 'session-2');
    expect(secondEntry.pendingPermissionIds.size).toBe(2);
    const requestId = [...secondEntry.pendingPermissionIds][0]!;
    mediator.vote({
      sessionId: 'session-2',
      requestId,
      optionId: 'allow',
      clientId: undefined,
      receivedAtMs: Date.now(),
      fromLoopback: true,
    });
    await expect(theirs).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow' },
    });
    mediator.forgetSession('session-2');
    await expect(theirsNext).resolves.toMatchObject({
      outcome: { outcome: 'cancelled' },
    });
    expect(secondEntry.pendingPermissionIds.size).toBe(0);
  });

  it.each(['before request', 'during publication'])(
    'fences a retired binding %s so a late request cannot remain pending',
    async (boundary) => {
      const { entry, publish, request, retire } = teammatePermissionClient(1);
      if (boundary === 'before request') {
        await retire(1);
      } else {
        publish.mockImplementation((event) => {
          if (event.type === 'permission_request') void retire(1);
          return true;
        });
      }
      await expect(request(1)).resolves.toMatchObject({
        outcome: { outcome: 'cancelled' },
      });
      expect(entry.pendingPermissionIds.size).toBe(0);
      expect(entry.pendingInteractions.size).toBe(0);
      if (boundary === 'before request') expect(publish).not.toHaveBeenCalled();
      else
        expect(
          publish.mock.calls.filter(
            ([event]) => event.type === 'permission_resolved',
          ),
        ).toHaveLength(1);
    },
  );
});

describe('MCP reload capability invalidation', () => {
  it('publishes only a current owning-session invalidation', async () => {
    const publish = vi.fn();
    const entry = { events: { publish } };
    const client = makeClient(undefined, {
      resolveEntry: () => entry,
      ownsSession: (id) => id === 'owner',
      handler: vi.fn(),
    });
    const method = 'qwen/notify/session/mcp-changed';
    for (const params of [{}, { sessionId: 42 }, { sessionId: 'foreign' }]) {
      await client.extNotification(method, params);
    }
    expect(publish).not.toHaveBeenCalled();
    await client.extNotification(method, {
      sessionId: 'owner',
      generatedUi: { version: 1, enabled: true },
    });
    expect(publish).toHaveBeenCalledExactlyOnceWith({
      type: 'settings_changed',
      data: { key: 'mcp' },
    });
    const retired = makeClient(undefined, {
      resolveEntry: () => entry,
      ownsSession: () => false,
      handler: vi.fn(),
    });
    await retired.extNotification(method, { sessionId: 'owner' });
    const missing = makeClient(undefined, {
      resolveEntry: () => undefined,
      ownsSession: () => true,
      handler: vi.fn(),
    });
    await missing.extNotification(method, { sessionId: 'owner' });
    expect(publish).toHaveBeenCalledTimes(1);
  });
});

describe('persisted last user prompt metadata', () => {
  const sessionId = 'prompt-time-session';
  const timestamp = '2026-11-07T02:03:04.000Z';
  const entry = {
    sessionId,
    workspaceCwd: '/workspace',
  } as BridgeClientSessionEntry;

  function client(owned = true) {
    const changed = vi.fn();
    const recorded = vi.fn().mockResolvedValue(undefined);
    const args: ConstructorParameters<typeof BridgeClient> = [
      (id) => (id === sessionId ? entry : undefined),
      () => undefined,
      {
        request: vi.fn(),
        cancelForPrompt: vi.fn(),
        cancelWorkflowApproval: vi.fn(),
        policy: 'first-responder',
        vote: vi.fn(),
      },
      0,
      Infinity,
    ];
    args[9] = () => owned;
    args[21] = changed;
    args[27] = recorded;
    return { bridge: new BridgeClient(...args), changed, recorded };
  }

  it('updates owner-scoped hot metadata before advancing the catalog version', async () => {
    const { bridge, changed, recorded } = client();
    recorded.mockImplementationOnce(async () => {
      expect(changed).not.toHaveBeenCalled();
    });
    await bridge.extNotification('qwen/notify/session/last-user-prompt', {
      v: 1,
      sessionId,
      timestamp,
    });
    expect(recorded).toHaveBeenCalledExactlyOnceWith(entry, timestamp);
    expect(changed).toHaveBeenCalledTimes(1);
    await bridge.extNotification('qwen/notify/session/last-user-prompt', {
      v: 1,
      sessionId,
      timestamp: null,
    });
    expect(recorded).toHaveBeenLastCalledWith(entry, undefined);
  });

  it('advances the catalog version for recovery when a hot update fails', async () => {
    const { bridge, recorded, changed } = client();
    recorded.mockRejectedValueOnce(new Error('stat failed'));
    await expect(
      bridge.extNotification('qwen/notify/session/last-user-prompt', {
        v: 1,
        sessionId,
        timestamp,
      }),
    ).rejects.toThrow('stat failed');
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('rejects foreign owners and malformed timestamps', async () => {
    const { bridge, recorded, changed } = client(false);
    await bridge.extNotification('qwen/notify/session/last-user-prompt', {
      v: 1,
      sessionId,
      timestamp,
    });
    expect(recorded).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    const local = client();
    for (const invalid of [
      undefined,
      'invalid',
      '2026-02-30T00:00:00.000Z',
      123,
    ]) {
      await local.bridge.extNotification(
        'qwen/notify/session/last-user-prompt',
        { v: 1, sessionId, timestamp: invalid },
      );
    }
    expect(local.recorded).not.toHaveBeenCalled();
    expect(local.changed).not.toHaveBeenCalled();
  });
});
