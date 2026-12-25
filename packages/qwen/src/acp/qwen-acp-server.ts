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
} from '@agentclientprotocol/sdk';
import {
  CHANNEL_LIVENESS_META_KEY,
  EXTERNAL_TOOL_GUARD_READY_META_KEY,
  PRIVATE_PARENT_CAPABILITY_META_KEY,
  REQUESTED_SESSION_ID_META_KEY,
} from '@qwen-code/acp-protocol/child/meta-keys.js';
import {
  CHILD_NOTIFICATIONS,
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
import { createWorkspaceResourceHandler } from './ext/workspace-resource.js';
import { parseRequestedSessionId, sessionIdConflict } from './session-id.js';

type ExtHandler = (
  params: Record<string, unknown>,
) => Record<string, unknown> | Promise<Record<string, unknown>>;

export interface QwenAcpServerOptions {
  /** The secret a private parent must repeat in `initialize`. */
  readonly parentCapability: string | undefined;
  readonly toolGuardInstalled: boolean;
}

export class QwenAcpServer extends AcpServer {
  private parentState: 'pending' | 'accepted' | 'rejected' = 'pending';
  private readonly reportedModes = new WeakMap<object, string>();
  private readonly startingSessionIds = new Set<string>();
  private readonly extHandlers: ReadonlyMap<string, ExtHandler>;

  constructor(
    params: AcpServerParams,
    private readonly options: QwenAcpServerOptions,
  ) {
    super(params);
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
    ]);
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
   * Tells the daemon about a mode the session changed by itself, such as by
   * leaving plan. The kernel's own ACP update does not cover plan.
   */
  protected override onThreadEvent(
    sessionId: string,
    event: { kind: string; notice?: { kind: string } },
  ): void {
    if (
      this.options.parentCapability === undefined ||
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
