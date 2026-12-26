/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { timingSafeEqual } from 'node:crypto';
import { access } from 'node:fs/promises';
import {
  RequestError,
  type InitializeRequest,
  type InitializeResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
} from '@agentclientprotocol/sdk';
import {
  CHANNEL_LIVENESS_META_KEY,
  EXTERNAL_TOOL_GUARD_READY_META_KEY,
  PRIVATE_PARENT_CAPABILITY_META_KEY,
  REQUESTED_SESSION_ID_META_KEY,
} from '@qwen-code/acp-protocol/child/meta-keys.js';
import {
  CHILD_NOTIFICATIONS,
  MID_TURN_SEND_NOW_METHOD,
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '@qwen-code/acp-protocol/child/methods.js';
import { AcpServer, type AcpServerParams } from '@qwen-code/cli/acp';
import { getSessionTranscriptPath } from '@qwen-code/core';
import {
  CHANNEL_LIVENESS_VERSION,
  TOOL_GUARD_REQUIRED_VALUE,
} from './daemon-protocol.js';
import { handleChannelPing } from './ext/channel-ping.js';
import {
  describeApprovalMode,
  handleSessionApprovalMode,
} from './ext/session-approval-mode.js';
import { handleSessionClose } from './ext/session-close.js';
import type { DaemonMidTurnPlugin, MidTurnEvent } from './daemon-mid-turn.js';
import { createWorkspaceResourceHandler } from './ext/workspace-resource.js';
import { createWorkspaceStatusHandlers } from './ext/workspace-status.js';
import { parseRequestedSessionId, sessionIdConflict } from './session-id.js';

type ThreadUserMessage = Parameters<
  AcpServerParams['manager']['submitMessage']
>[2];

type ExtHandler = (
  params: Record<string, unknown>,
) => Record<string, unknown> | Promise<Record<string, unknown>>;

export interface QwenAcpServerOptions {
  /** The secret a private parent must repeat in `initialize`. */
  readonly parentCapability: string | undefined;
  readonly toolGuardInstalled: boolean;
  readonly midTurn?: DaemonMidTurnPlugin;
}

export class QwenAcpServer extends AcpServer {
  private parentState: 'pending' | 'accepted' | 'rejected' = 'pending';
  private readonly reportedModes = new WeakMap<object, string>();
  private readonly startingSessionIds = new Set<string>();
  private readonly mcpUnsubscribers = new Map<
    string,
    { readonly session: object; readonly unsubscribe: () => void }
  >();
  private unsubscribeManager: (() => void) | undefined;
  private readonly extHandlers: ReadonlyMap<string, ExtHandler>;

  constructor(
    params: AcpServerParams,
    private readonly options: QwenAcpServerOptions,
  ) {
    super(params);
    options.midTurn?.connect(params.connection, {
      isLive: (sessionId) => this.manager.isLive(sessionId),
      submit: async (sessionId, uuid, content) => {
        await this.manager.submitMessage(
          this.getCallContext(sessionId),
          sessionId,
          {
            type: 'user',
            message: {
              role: 'user',
              content: content as ThreadUserMessage['message']['content'],
            },
            parent_tool_use_id: null,
            uuid,
          },
        );
      },
      // Not the manager's method, which is async: this must take effect before
      // the kernel looks for the next turn.
      recall: (sessionId, uuid) =>
        void this.manager.requireSession(sessionId).cancelQueuedMessage(uuid),
    });
    this.extHandlers = new Map<string, ExtHandler>([
      [SERVE_STATUS_EXT_METHODS.channelPing, handleChannelPing],
      [
        SERVE_STATUS_EXT_METHODS.workspaceResource,
        createWorkspaceResourceHandler(),
      ],
      [
        SERVE_CONTROL_EXT_METHODS.sessionClose,
        (request) =>
          handleSessionClose(request, {
            isLive: (sessionId) => this.manager.isLive(sessionId),
            persist: (sessionId) =>
              this.manager.requireSession(sessionId).persistSessionCheckpoint(),
            close: (sessionId) => this.closeSession({ sessionId }),
          }),
      ],
      [
        SERVE_CONTROL_EXT_METHODS.sessionApprovalMode,
        (request) =>
          handleSessionApprovalMode(request, {
            isLive: (sessionId) => this.manager.isLive(sessionId),
            config: (sessionId) =>
              this.manager.requireSession(sessionId).requireConfig(),
            setPlanMode: (sessionId, active) =>
              this.manager.setPlanMode(
                this.getCallContext(sessionId),
                sessionId,
                active,
              ),
          }),
      ],
      [MID_TURN_SEND_NOW_METHOD, (request) => this.sendMidTurnNow(request)],
      ...createWorkspaceStatusHandlers({
        getActiveSessionIds: () => this.manager.getActiveSessionIds?.() ?? [],
        getSessionConfig: (sessionId) =>
          this.manager.get?.(sessionId)?.requireConfig?.(),
        listDaemonMcpServers:
          typeof this.manager.listMcpServers === 'function'
            ? () => this.manager.listMcpServers()
            : undefined,
        getDaemonMcpServer:
          typeof this.manager.getMcpServer === 'function'
            ? (serverId) => this.manager.getMcpServer(serverId)
            : undefined,
        listDaemonMcpResources:
          typeof this.manager.listMcpServerResources === 'function'
            ? (serverId) => this.manager.listMcpServerResources(serverId)
            : undefined,
      }),
    ]);
    this.unsubscribeManager = this.manager.subscribe?.((event) => {
      if (event.type === 'sessionOpened') {
        this.attachSessionMcpListener(event.sessionId);
      } else if (
        event.type === 'sessionClosed' ||
        event.type === 'sessionTerminated'
      ) {
        this.detachStaleSessionMcpListener(event.sessionId);
      }
    });
  }

  override async dispose(): Promise<void> {
    this.unsubscribeManager?.();
    this.unsubscribeManager = undefined;
    for (const { unsubscribe } of this.mcpUnsubscribers.values()) {
      unsubscribe();
    }
    this.mcpUnsubscribers.clear();
    await super.dispose();
  }

  override async initialize(
    args: InitializeRequest,
  ): Promise<InitializeResponse> {
    this.verifyParent(args._meta?.[PRIVATE_PARENT_CAPABILITY_META_KEY]);
    const response = await super.initialize(args);
    const meta: Record<string, unknown> = {};
    const liveness = args._meta?.[CHANNEL_LIVENESS_META_KEY] as
      | { v?: unknown }
      | null
      | undefined;
    if (liveness?.v === CHANNEL_LIVENESS_VERSION) {
      meta[CHANNEL_LIVENESS_META_KEY] = { v: CHANNEL_LIVENESS_VERSION };
    }
    if (this.options.toolGuardInstalled) {
      meta[EXTERNAL_TOOL_GUARD_READY_META_KEY] = TOOL_GUARD_REQUIRED_VALUE;
    }
    return Object.keys(meta).length > 0
      ? { ...response, _meta: { ...response._meta, ...meta } }
      : response;
  }

  override async newSession(
    params: NewSessionRequest,
  ): Promise<NewSessionResponse> {
    const sessionId = requestedSessionId(params);
    if (sessionId === undefined) return super.newSession(params);
    if (
      this.startingSessionIds.has(sessionId) ||
      this.manager.isLive(sessionId)
    ) {
      throw sessionIdConflict(sessionId, 'is already active or starting');
    }
    this.startingSessionIds.add(sessionId);
    try {
      if (await exists(getSessionTranscriptPath(params.cwd, sessionId))) {
        throw sessionIdConflict(sessionId, 'already exists');
      }
      return await super.newSession(params);
    } finally {
      this.startingSessionIds.delete(sessionId);
    }
  }

  async extMethod(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const handler = this.extHandlers.get(method);
    if (!handler) throw RequestError.methodNotFound(method);
    return handler(params);
  }

  protected override resolveNewSessionId(params: NewSessionRequest): string {
    return requestedSessionId(params) ?? super.resolveNewSessionId(params);
  }

  /**
   * Ends the turn. The daemon asks for this only while it holds a message, and
   * prompts with what it holds as soon as the turn is over.
   */
  private async sendMidTurnNow(
    request: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const { sessionId } = request;
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid or missing sessionId',
      );
    }
    // Not just an interrupt, which would show the aborted turn as an error.
    if (this.manager.isLive(sessionId)) await this.cancel({ sessionId });
    return {};
  }

  /** Puts the messages the last turn did not read ahead of the prompt. */
  protected override decorateUserMessage(
    params: PromptRequest,
    message: ThreadUserMessage,
  ): ThreadUserMessage {
    const [first] = params.prompt;
    // A command has to stay the first text of its message.
    if (first?.type === 'text' && first.text.trimStart().startsWith('/')) {
      return message;
    }
    const held =
      this.options.midTurn?.takeHeld(params.sessionId, message.uuid!) ?? [];
    if (held.length === 0) return message;
    const { content } = message.message;
    return {
      ...message,
      message: {
        ...message.message,
        content: [
          ...held,
          ...(typeof content === 'string'
            ? [{ type: 'text', text: content }]
            : content),
        ] as ThreadUserMessage['message']['content'],
      },
    };
  }

  /**
   * Tells the daemon about a mode the session changed by itself, such as by
   * leaving plan. The kernel's own ACP update does not cover plan.
   */
  protected override onThreadEvent(
    sessionId: string,
    event: MidTurnEvent & { notice?: { kind: string } },
  ): void {
    this.options.midTurn?.onThreadEvent(sessionId, event);
    if (this.options.parentCapability === undefined) return;
    if (
      event.notice?.kind === 'mcpServerUpdated' &&
      !this.mcpUnsubscribers.has(sessionId) &&
      this.manager.isLive(sessionId)
    ) {
      this.emitSessionMcpChanged(sessionId);
      return;
    }
    if (
      (event.notice?.kind !== 'statusChanged' &&
        event.notice?.kind !== 'planModeChanged') ||
      !this.manager.isLive(sessionId)
    ) {
      return;
    }
    const config = this.manager.requireSession(sessionId).requireConfig();
    const { mode, planExecutionMode } = describeApprovalMode(config);
    const key = `${mode}:${planExecutionMode}`;
    if (this.reportedModes.get(config) === key) return;
    this.reportedModes.set(config, key);
    void this.connection
      .extNotification(CHILD_NOTIFICATIONS.modeUpdate, {
        v: 1,
        sessionId,
        currentModeId: mode,
        ...(planExecutionMode ? { planExecutionMode } : {}),
      })
      .catch(() => {
        // Advisory: the connection is gone, and the daemon with it.
      });
  }

  private attachSessionMcpListener(sessionId: string): void {
    if (this.options.parentCapability === undefined) return;
    this.detachSessionMcpListener(sessionId);
    const session = this.manager.get?.(sessionId);
    const mcpManager = session?.getSessionMcpManager?.();
    if (!session || !mcpManager) return;
    const unsubscribe = mcpManager.onServerEvent((_key, event) => {
      if (
        event.type !== 'status' &&
        event.type !== 'tools' &&
        event.type !== 'prompts' &&
        event.type !== 'resources'
      ) {
        return;
      }
      if (!this.manager.isLive(sessionId)) return;
      this.emitSessionMcpChanged(sessionId);
    });
    this.mcpUnsubscribers.set(sessionId, { session, unsubscribe });
  }

  private detachStaleSessionMcpListener(sessionId: string): void {
    const entry = this.mcpUnsubscribers.get(sessionId);
    if (!entry) return;
    // A late sessionClosed from an earlier retiring generation must not detach
    // a listener already attached to a freshly reopened session with the same id.
    if (
      this.manager.isLive(sessionId) &&
      this.manager.get?.(sessionId) === entry.session
    ) {
      return;
    }
    this.detachSessionMcpListener(sessionId);
  }

  private detachSessionMcpListener(sessionId: string): void {
    const entry = this.mcpUnsubscribers.get(sessionId);
    if (!entry) return;
    this.mcpUnsubscribers.delete(sessionId);
    entry.unsubscribe();
  }

  private emitSessionMcpChanged(sessionId: string): void {
    void this.connection
      .extNotification(CHILD_NOTIFICATIONS.mcpChanged, { sessionId })
      .catch(() => {
        // Advisory: the connection is gone, and the daemon with it.
      });
  }

  private verifyParent(supplied: unknown): void {
    if (this.parentState === 'pending') {
      this.parentState = matchesCapability(
        this.options.parentCapability,
        supplied,
      )
        ? 'accepted'
        : 'rejected';
    }
    if (this.parentState === 'rejected') {
      throw RequestError.invalidParams(
        undefined,
        'Invalid private ACP parent capability',
      );
    }
  }
}

function requestedSessionId(params: NewSessionRequest): string | undefined {
  return parseRequestedSessionId(
    params._meta?.[REQUESTED_SESSION_ID_META_KEY],
    REQUESTED_SESSION_ID_META_KEY,
  );
}

function matchesCapability(
  expected: string | undefined,
  supplied: unknown,
): boolean {
  if (expected === undefined) return true;
  if (typeof supplied !== 'string') return false;
  const expectedBytes = Buffer.from(expected);
  const suppliedBytes = Buffer.from(supplied);
  return (
    suppliedBytes.length === expectedBytes.length &&
    timingSafeEqual(suppliedBytes, expectedBytes)
  );
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
