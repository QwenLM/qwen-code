/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type {
  RequestPermissionRequest,
  SessionNotification,
  StopReason,
} from '@agentclientprotocol/sdk';
import {
  CHILD_NOTIFICATIONS,
  START_TURN_METHOD,
} from '@qwen-code/acp-protocol/child/methods.js';
import { normalizeSessionId } from './session-id.js';

export type BackgroundTaskKind =
  | 'agent'
  | 'monitor'
  | 'shell'
  | 'workflow'
  | 'video'
  | 'peer';

export interface BackgroundTurnMetadata {
  readonly turnId: string;
  readonly taskId: string;
  readonly kind: BackgroundTaskKind;
  readonly startedAt: number;
  readonly toolUseId?: string;
  readonly sourceTurnId?: string;
  readonly label?: string;
}

export interface TurnLifecycleThreadEvent {
  kind: string;
  commandUuid?: string;
  state?: string;
  message?: unknown;
  notice?: {
    kind: string;
    goal?: unknown;
  };
}

export interface PendingBackgroundNotificationMetadata {
  readonly taskId: string;
  readonly kind: BackgroundTaskKind;
  readonly label?: string;
  readonly toolUseId?: string;
}

export interface TurnLifecycleHost {
  isDaemonChild(): boolean;
  isForegroundPrompt(sessionId: string, commandUuid?: string): boolean;
  getGoalTurnsUsed?(sessionId: string): number | undefined;
  consumePendingBackgroundNotification?(
    sessionId: string,
    modelText: string | undefined,
  ): PendingBackgroundNotificationMetadata | undefined;
  shouldAdmitMcpEventNotice?(sessionId: string): boolean;
  extMethod?: (
    method: string,
    params: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  extNotification?: (
    method: string,
    params: Record<string, unknown>,
  ) => Promise<void>;
  interruptTurn?(sessionId: string): Promise<void>;
  flushSessionUpdates?(sessionId: string): Promise<void> | void;
  now?: () => number;
  admissionTimeoutMs?: number;
}

interface BackgroundTurnState {
  readonly kind: 'background_notification';
  readonly sessionId: string;
  readonly commandUuid: string;
  readonly turn: BackgroundTurnMetadata;
  admission: Promise<boolean>;
  admitted: boolean;
  rejected: boolean;
  settled: boolean;
}

interface GoalTurnState {
  readonly kind: 'goal';
  readonly sessionId: string;
  readonly commandUuid: string;
  readonly turnId: string;
  admission: Promise<void>;
  lastTurnsUsed: number;
  aborted: boolean;
  settled: boolean;
}

type AutomaticTurnState = BackgroundTurnState | GoalTurnState;

interface ParsedTaskNotification {
  readonly taskId: string;
  readonly agentId?: string;
  readonly toolUseId?: string;
  readonly summary?: string;
  readonly status?: string;
}

const DEFAULT_ADMISSION_TIMEOUT_MS = 5_000;
const MAX_ID_CHARS = 256;
const MAX_OPTIONAL_META_CHARS = 4_096;

/**
 * Coordinates ACP turn lifecycle signals (`_qwencode/start_turn` outbound
 * admission requests/notifications and `_qwencode/end_turn` notifications) for
 * non-foreground turns without interfering with foreground `session/prompt`
 * RPC settlement.
 */
export class TurnLifecycleController {
  private readonly activeTurns = new Map<string, AutomaticTurnState>();
  private readonly lastCompletedRpcPromptId = new Map<string, string>();
  private disposed = false;

  constructor(private readonly host: TurnLifecycleHost) {}

  recordForegroundPrompt(sessionId: string, promptId?: string): void {
    const key = normalizeSessionId(sessionId);
    const active = this.activeTurns.get(key);
    if (
      active?.kind === 'background_notification' &&
      active.rejected === true
    ) {
      this.settleTurn(key, active, 'cancelled', { skipFlush: true });
    }
    if (!promptId) return;
    this.lastCompletedRpcPromptId.set(
      key,
      promptId.slice(0, MAX_OPTIONAL_META_CHARS),
    );
  }

  recordCompletedPrompt(sessionId: string, promptId: string): void {
    this.recordForegroundPrompt(sessionId, promptId);
  }

  onThreadEvent(sessionId: string, event: TurnLifecycleThreadEvent): void {
    if (this.disposed) return;
    const key = normalizeSessionId(sessionId);

    if (
      event.kind === 'commandLifecycle' &&
      typeof event.commandUuid === 'string' &&
      event.commandUuid.length > 0
    ) {
      if (
        event.state === 'completed' ||
        event.state === 'cancelled' ||
        event.state === 'discarded'
      ) {
        const active = this.activeTurns.get(key);
        if (active && active.commandUuid === event.commandUuid) {
          this.settleTurn(
            key,
            active,
            event.state === 'completed' ? 'end_turn' : 'cancelled',
          );
        }
      }
      return;
    }

    if (event.kind === 'messageReplay') {
      const inbound = event.message as
        | {
            isSynthetic?: boolean;
            isMeta?: boolean;
            commandMode?: string;
            origin?: { kind?: string; taskType?: string };
            message?: { content?: unknown };
          }
        | undefined;
      if (inbound?.isSynthetic !== true) return;
      const commandUuid =
        typeof event.commandUuid === 'string' && event.commandUuid.length > 0
          ? event.commandUuid
          : randomUUID();
      if (this.host.isForegroundPrompt(sessionId, commandUuid)) return;

      const text = extractInboundText(inbound.message?.content);
      const parsedXml = text ? parseTaskNotificationXml(text) : undefined;
      const isBackgroundNotification =
        inbound.commandMode === 'task-notification' ||
        inbound.origin?.kind === 'task-notification' ||
        inbound.origin?.kind === 'peer' ||
        parsedXml !== undefined;

      if (isBackgroundNotification) {
        const pendingMeta =
          inbound.commandMode === 'task-notification'
            ? this.host.consumePendingBackgroundNotification?.(sessionId, text)
            : undefined;
        this.startBackgroundTurn(
          sessionId,
          key,
          commandUuid,
          inbound.origin,
          parsedXml,
          pendingMeta,
        );
      } else if (inbound.commandMode === 'prompt' && inbound.isMeta === true) {
        this.startGoalTurn(sessionId, key, commandUuid);
      }
      return;
    }

    if (event.kind === 'threadMessage') {
      const message = event.message as
        | {
            type?: string;
            subtype?: string;
            stop_reason?: string;
            is_error?: boolean;
          }
        | undefined;
      if (message?.type === 'result') {
        const active = this.activeTurns.get(key);
        if (active) {
          this.settleTurn(key, active, mapResultStopReason(message));
        }
      }
      return;
    }

    if (event.kind === 'notice' && event.notice?.kind === 'goalChanged') {
      const active = this.activeTurns.get(key);
      if (!active || active.kind !== 'goal' || active.settled) return;
      const goal = isRecord(event.notice.goal) ? event.notice.goal : undefined;
      const turnsUsed = goal?.['turns_used'];
      const status = goal?.['status'];
      if (
        typeof turnsUsed !== 'number' ||
        !Number.isFinite(turnsUsed) ||
        turnsUsed <= active.lastTurnsUsed
      ) {
        return;
      }
      if (status === 'active') {
        const ended = this.settleTurn(key, active, 'end_turn');
        this.startGoalTurn(sessionId, key, active.commandUuid, {
          turnId: randomUUID(),
          after: ended,
          initialTurnsUsed: turnsUsed,
        });
      } else {
        active.lastTurnsUsed = turnsUsed;
      }
      return;
    }

    if (event.kind === 'turnFailed') {
      const active = this.activeTurns.get(key);
      if (active) {
        this.settleTurn(key, active, 'cancelled');
      }
    }
  }

  onCancel(sessionId: string): void {
    const key = normalizeSessionId(sessionId);
    const active = this.activeTurns.get(key);
    if (active) {
      this.settleTurn(key, active, 'cancelled');
    }
  }

  getOutboundGate(sessionId: string): Promise<void> | undefined {
    const active = this.activeTurns.get(normalizeSessionId(sessionId));
    if (!active) return undefined;
    return active.admission.then(
      () => undefined,
      () => undefined,
    );
  }

  async waitForOutboundGate(sessionId: string): Promise<void> {
    await this.getOutboundGate(sessionId);
  }

  shouldSuppressOutboundUpdate(
    sessionId: string,
    updateKind?: SessionNotification['update']['sessionUpdate'],
  ): boolean {
    if (updateKind !== undefined && !isTurnScopedSessionUpdate(updateKind)) {
      return false;
    }
    if (this.host.isForegroundPrompt(sessionId)) {
      return false;
    }
    const active = this.activeTurns.get(normalizeSessionId(sessionId));
    return (
      active?.kind === 'background_notification' && active.rejected === true
    );
  }

  decorateOutboundUpdate(
    notification: SessionNotification,
  ): SessionNotification {
    if (!isTurnScopedSessionUpdate(notification.update.sessionUpdate)) {
      return notification;
    }
    const active = this.activeTurns.get(
      normalizeSessionId(notification.sessionId),
    );
    if (
      !active ||
      active.kind !== 'background_notification' ||
      !active.admitted ||
      this.host.isForegroundPrompt(notification.sessionId)
    ) {
      return notification;
    }
    const update = notification.update as Record<string, unknown>;
    const existingMeta = isRecord(update['_meta'])
      ? update['_meta']
      : undefined;
    if (
      existingMeta?.['backgroundTurn'] !== undefined ||
      existingMeta?.['source'] === 'background_task_completed'
    ) {
      return notification;
    }
    return {
      ...notification,
      update: {
        ...notification.update,
        _meta: {
          ...existingMeta,
          backgroundTurn: active.turn,
        },
      },
    };
  }

  decorateOutboundPermission(
    params: RequestPermissionRequest,
  ): RequestPermissionRequest {
    const active = this.activeTurns.get(normalizeSessionId(params.sessionId));
    if (!active || this.host.isForegroundPrompt(params.sessionId)) {
      return params;
    }
    const existingMeta = isRecord(params._meta) ? params._meta : undefined;
    if (active.kind === 'background_notification') {
      if (!active.admitted || existingMeta?.['backgroundTurn'] !== undefined) {
        return params;
      }
      return {
        ...params,
        _meta: {
          ...existingMeta,
          backgroundTurn: active.turn,
        },
      };
    }
    if (existingMeta?.['goalTurnId'] !== undefined) {
      return params;
    }
    return {
      ...params,
      _meta: {
        ...existingMeta,
        goalTurnId: active.turnId,
      },
    };
  }

  isActiveTurnCommand(sessionId: string, commandUuid: string): boolean {
    const active = this.activeTurns.get(normalizeSessionId(sessionId));
    return active !== undefined && active.commandUuid === commandUuid;
  }

  clearSession(sessionId: string): void {
    const key = normalizeSessionId(sessionId);
    const active = this.activeTurns.get(key);
    if (active) {
      this.settleTurn(key, active, 'cancelled', { skipFlush: true });
    }
    this.lastCompletedRpcPromptId.delete(key);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const [key, active] of [...this.activeTurns.entries()]) {
      this.settleTurn(key, active, 'cancelled', { skipFlush: true });
    }
    this.activeTurns.clear();
    this.lastCompletedRpcPromptId.clear();
  }

  private startBackgroundTurn(
    sessionId: string,
    key: string,
    commandUuid: string,
    origin: { kind?: string; taskType?: string } | undefined,
    parsed: ParsedTaskNotification | undefined,
    pendingMeta?: PendingBackgroundNotificationMetadata,
  ): void {
    const existing = this.activeTurns.get(key);
    if (existing && !existing.settled) {
      this.settleTurn(key, existing, 'cancelled', { skipFlush: true });
    }

    const turnId = commandUuid.slice(0, MAX_ID_CHARS);
    const taskId = (pendingMeta?.taskId || parsed?.taskId || turnId).slice(
      0,
      MAX_ID_CHARS,
    );
    const afterPromptId = this.lastCompletedRpcPromptId.get(key);
    const toolUseId = pendingMeta?.toolUseId ?? parsed?.toolUseId;
    const label = pendingMeta?.label ?? parsed?.summary;
    const turn: BackgroundTurnMetadata = {
      turnId,
      taskId,
      kind: pendingMeta?.kind ?? inferBackgroundTaskKind(origin, parsed),
      startedAt: (this.host.now ?? Date.now)(),
      ...(toolUseId
        ? { toolUseId: toolUseId.slice(0, MAX_OPTIONAL_META_CHARS) }
        : {}),
      ...(afterPromptId ? { sourceTurnId: afterPromptId } : {}),
      ...(label ? { label: label.slice(0, MAX_OPTIONAL_META_CHARS) } : {}),
    };

    const state: BackgroundTurnState = {
      kind: 'background_notification',
      sessionId,
      commandUuid,
      turn,
      admission: Promise.resolve(true),
      admitted: false,
      rejected: false,
      settled: false,
    };

    if (
      isMcpEventUnreadNotice(origin, parsed) &&
      this.host.shouldAdmitMcpEventNotice &&
      !this.host.shouldAdmitMcpEventNotice(sessionId)
    ) {
      state.rejected = true;
      state.admission = Promise.resolve(false);
      this.activeTurns.set(key, state);
      if (!this.host.isForegroundPrompt(sessionId)) {
        void this.host.interruptTurn?.(sessionId).catch(() => {});
      }
      return;
    }

    if (
      this.host.isDaemonChild() &&
      typeof this.host.extMethod === 'function'
    ) {
      const extMethod = this.host.extMethod;
      const timeoutMs =
        this.host.admissionTimeoutMs ?? DEFAULT_ADMISSION_TIMEOUT_MS;
      const requestPayload: Record<string, unknown> = {
        sessionId,
        source: 'background_notification',
        ...turn,
        ...(afterPromptId ? { afterPromptId } : {}),
      };

      const admissionPromise = new Promise<boolean>((resolve) => {
        let done = false;
        const finish = (
          admitted: boolean,
          rejected: boolean,
          interrupt = false,
        ) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          state.admitted = admitted;
          state.rejected = rejected;
          if (interrupt) {
            void this.host.interruptTurn?.(sessionId).catch(() => {});
          }
          resolve(!rejected);
        };
        const timer = setTimeout(() => {
          finish(false, true, !this.disposed);
        }, timeoutMs);
        timer.unref?.();

        let requestPromise: Promise<Record<string, unknown>>;
        try {
          requestPromise = extMethod(START_TURN_METHOD, requestPayload);
        } catch (error) {
          requestPromise = Promise.reject(error);
        }

        requestPromise.then(
          (response) => {
            if (this.disposed) {
              finish(false, true);
              return;
            }
            if (response?.['accepted'] === false) {
              finish(false, true, true);
              return;
            }
            finish(true, false);
          },
          (error) => {
            if (this.disposed) {
              finish(false, true);
              return;
            }
            const code =
              typeof error === 'object' && error !== null && 'code' in error
                ? (error as { code?: unknown }).code
                : undefined;
            if (code === -32601) {
              finish(false, false);
              return;
            }
            finish(false, true, true);
          },
        );
      });
      state.admission = admissionPromise;
    }

    this.activeTurns.set(key, state);
  }

  private startGoalTurn(
    sessionId: string,
    key: string,
    commandUuid: string,
    options: {
      turnId?: string;
      after?: Promise<void>;
      initialTurnsUsed?: number;
    } = {},
  ): void {
    const existing = this.activeTurns.get(key);
    if (existing && !existing.settled) {
      this.settleTurn(key, existing, 'cancelled', { skipFlush: true });
    }

    const turnId = (options.turnId ?? commandUuid).slice(0, MAX_ID_CHARS);
    const initialTurnsUsed =
      options.initialTurnsUsed ?? this.host.getGoalTurnsUsed?.(sessionId) ?? 0;
    const state: GoalTurnState = {
      kind: 'goal',
      sessionId,
      commandUuid,
      turnId,
      admission: Promise.resolve(),
      lastTurnsUsed: initialTurnsUsed,
      aborted: false,
      settled: false,
    };
    const admission = (async () => {
      if (options.after) {
        await options.after.catch(() => {});
      }
      if (this.disposed) {
        state.aborted = true;
        return;
      }
      if (
        !this.host.isDaemonChild() ||
        typeof this.host.extNotification !== 'function'
      ) {
        return;
      }
      await this.host
        .extNotification(START_TURN_METHOD, {
          sessionId,
          source: 'goal',
          turnId,
        })
        .catch(() => {});
    })();
    state.admission = admission;

    this.activeTurns.set(key, state);
  }

  private settleTurn(
    key: string,
    turn: AutomaticTurnState,
    reason: StopReason,
    options: { skipFlush?: boolean } = {},
  ): Promise<void> {
    if (turn.settled) return Promise.resolve();
    turn.settled = true;

    const settled = (async () => {
      try {
        try {
          await turn.admission;
        } catch {
          // Admission rejections are tracked on the turn state.
        }
        if (!options.skipFlush && this.host.flushSessionUpdates) {
          const pendingFlush = this.host.flushSessionUpdates(turn.sessionId);
          if (pendingFlush) {
            await pendingFlush.catch(() => {});
          }
        }
      } finally {
        if (this.activeTurns.get(key) === turn) {
          this.activeTurns.delete(key);
        }
      }

      if (typeof this.host.extNotification !== 'function') return;
      if (turn.kind === 'background_notification') {
        if (turn.rejected) return;
        await this.host.extNotification(CHILD_NOTIFICATIONS.endTurn, {
          sessionId: turn.sessionId,
          reason,
          source: 'background_notification',
          ...(turn.admitted ? { turnId: turn.turn.turnId } : {}),
        });
        return;
      }

      if (turn.aborted) return;
      await this.host.extNotification(CHILD_NOTIFICATIONS.endTurn, {
        sessionId: turn.sessionId,
        reason,
        source: 'goal',
        turnId: turn.turnId,
        promptId: turn.turnId,
      });
    })().catch(() => {});

    return settled;
  }
}

function mapResultStopReason(result: {
  subtype?: string;
  stop_reason?: string;
  is_error?: boolean;
}): StopReason {
  if (result.stop_reason === 'refusal') return 'refusal';
  if (result.subtype === 'error_max_turns') return 'max_turn_requests';
  if (result.is_error === true || result.subtype === 'error_during_execution') {
    return 'cancelled';
  }
  return 'end_turn';
}

function inferBackgroundTaskKind(
  origin: { kind?: string; taskType?: string } | undefined,
  parsed: ParsedTaskNotification | undefined,
): BackgroundTaskKind {
  if (origin?.kind === 'peer') return 'peer';
  if (origin?.taskType === 'local_bash') return 'shell';
  if (origin?.taskType === 'local_agent' || parsed?.agentId) return 'agent';
  if (
    origin?.taskType === 'monitor' ||
    parsed?.summary?.startsWith('Monitor ')
  ) {
    return 'monitor';
  }
  if (origin?.taskType === 'workflow') return 'workflow';
  if (parsed?.summary?.startsWith('Background command ')) return 'shell';
  return 'agent';
}

function extractInboundText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    if (
      isRecord(block) &&
      block['type'] === 'text' &&
      typeof block['text'] === 'string'
    ) {
      parts.push(block['text']);
    }
  }
  return parts.length > 0 ? parts.join('\n') : undefined;
}

function isTurnScopedSessionUpdate(
  kind: SessionNotification['update']['sessionUpdate'],
): boolean {
  return (
    kind === 'agent_message_chunk' ||
    kind === 'agent_thought_chunk' ||
    kind === 'user_message_chunk' ||
    kind === 'tool_call' ||
    kind === 'tool_call_update' ||
    kind === 'plan'
  );
}

function isMcpEventUnreadNotice(
  origin: { kind?: string; taskType?: string } | undefined,
  parsed: ParsedTaskNotification | undefined,
): boolean {
  const isMcpEvent =
    origin?.taskType === 'mcp_events' ||
    parsed?.taskId.startsWith('mcpev_') === true ||
    parsed?.summary?.startsWith('MCP events ') === true;
  if (!isMcpEvent) return false;
  // Terminal subscription-ending notices are never held back by unattended pause.
  if (
    parsed?.status === 'completed' ||
    parsed?.status === 'failed' ||
    parsed?.status === 'killed' ||
    parsed?.status === 'stopped' ||
    parsed?.status === 'cancelled'
  ) {
    return false;
  }
  return true;
}

function parseTaskNotificationXml(
  input: string,
): ParsedTaskNotification | undefined {
  const start = input.indexOf('<task-notification>');
  if (start === -1) return undefined;
  const end = input.indexOf('</task-notification>', start);
  if (end === -1) return undefined;
  const body = input.slice(start, end);
  const readTag = (tag: string): string | undefined => {
    const match = body.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
    const value = match?.[1]?.trim();
    return value ? unescapeXml(value) : undefined;
  };
  const taskId = readTag('task-id');
  if (!taskId) return undefined;
  return {
    taskId,
    agentId: readTag('agent-id'),
    toolUseId: readTag('tool-use-id'),
    summary: readTag('summary'),
    status: readTag('status'),
  };
}

function unescapeXml(value: string): string {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
