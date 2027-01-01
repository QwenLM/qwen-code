/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { CreateSubSessionInfo } from '@qwen-code/acp-bridge/bridgeOptions';
import type {
  BridgeBackgroundNotification,
  BridgeSessionExternalRecordRequest,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type {
  CreateSubSessionResult,
  OutgoingSubSessionStatus,
  OutgoingSubSessionTrackingStatus,
  SubSessionWorkspaceBinding,
} from '@qwen-code/acp-protocol/child/families/sub-sessions.js';
import {
  MANAGED_SUB_SESSION_WORKSPACE_PREFIX,
  parseManagedSubSessionWorkspace,
} from '@qwen-code/acp-protocol/child/sub-session-limits.js';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import {
  escapeXml,
  escapeXmlWithinBudget,
} from '@qwen-code/qwen-code-core/utils/xml.js';
import {
  buildManagedCancelIdempotencyKey,
  buildManagedCreateIdempotencyKey,
  buildManagedTurnIdempotencyKey,
  createManagedLocalSubSessionClient,
  deriveManagedWorkspaceGeneration,
  extractAssistantTextForTurn,
  findTerminalTurnOutcomeInTranscript,
  ManagedLocalSubSessionClientError,
  type ManagedLocalSubSessionClient,
  type ManagedLocalSubSessionClientOptions,
} from './managed-local-sub-session-client.js';
import type { ManagedLocalWebOptions } from './managed-local-web.js';
import {
  sentCompletionStatus,
  sentMessageRecord,
  subSessionName,
  truncateUtf16,
} from './sub-session-completion-notification.js';

const MAX_MANAGED_RESULT_CHARS = 16_000;
const MAX_NOTIFICATION_MODEL_TEXT_CHARS = 32_768;
const NOTIFICATION_RESULT_SUFFIX = '</result></task-notification>';
const NOTIFICATION_RESULT_TRUNCATION_MARKER = '\n[…result truncated]';
const DEFAULT_RECONNECT_DELAYS_MS = [500, 1500, 3000, 5000] as const;
const MAX_RESYNC_CYCLES = 8;

const TERMINAL_SESSION_STATUSES = new Set(['archived', 'closed', 'deleted']);

const APPROVAL_MODE_RANK = {
  default: 0,
  'auto-edit': 1,
  auto: 2,
  yolo: 3,
} as const;

type KnownManagedApprovalMode = keyof typeof APPROVAL_MODE_RANK;

function callerApprovalRank(mode: string | undefined): number | undefined {
  if (mode === 'plan') return APPROVAL_MODE_RANK.default;
  if (mode !== undefined && mode in APPROVAL_MODE_RANK) {
    return APPROVAL_MODE_RANK[mode as KnownManagedApprovalMode];
  }
  return undefined;
}

function targetApprovalRank(mode: string | undefined): number | undefined {
  if (mode !== undefined && mode in APPROVAL_MODE_RANK) {
    return APPROVAL_MODE_RANK[mode as KnownManagedApprovalMode];
  }
  return undefined;
}

export type ManagedApprovalResolution =
  | { ok: true; approvalMode: KnownManagedApprovalMode }
  | { ok: false; reason: string };

/**
 * Monotonic non-escalating approval selection:
 * `effective = max { m in available | rank(m) <= min(rank(caller), rank(targetDefault)) }`.
 * Fails closed when caller/target mode is unrecognized or no safe mode exists.
 */
export function resolveManagedDelegatedApprovalMode(
  callerMode: string | undefined,
  targetDefaultMode: string | undefined,
  availableApprovalModes: readonly string[],
): ManagedApprovalResolution {
  const callerRank = callerApprovalRank(callerMode);
  if (callerRank === undefined) {
    return {
      ok: false,
      reason: `Unrecognized caller approval mode "${String(callerMode)}".`,
    };
  }
  const defaultRank = targetApprovalRank(targetDefaultMode);
  if (defaultRank === undefined) {
    return {
      ok: false,
      reason: `Target managed workspace reported an unrecognized default approval mode "${String(targetDefaultMode)}".`,
    };
  }
  const capRank = Math.min(callerRank, defaultRank);
  let best: { mode: KnownManagedApprovalMode; rank: number } | undefined;
  for (const mode of availableApprovalModes) {
    const rank = targetApprovalRank(mode);
    if (rank === undefined || rank > capRank) continue;
    if (!best || rank > best.rank) {
      best = { mode: mode as KnownManagedApprovalMode, rank };
    }
  }
  if (!best) {
    return {
      ok: false,
      reason:
        `Target managed workspace offers approval modes [${availableApprovalModes.join(', ') || 'none'}], ` +
        `none of which are permitted without escalating beyond caller mode "${callerMode}".`,
    };
  }
  return { ok: true, approvalMode: best.mode };
}

export function isManagedFollowUpApprovalAllowed(
  callerMode: string | undefined,
  existingSessionMode: string | undefined,
): boolean {
  const callerRank = callerApprovalRank(callerMode);
  const existingRank = targetApprovalRank(existingSessionMode);
  if (callerRank === undefined || existingRank === undefined) return false;
  return existingRank <= callerRank;
}

export function isManagedWorkspaceSelector(workspace: string): boolean {
  return parseManagedSubSessionWorkspace(workspace.trim()) !== undefined;
}

export function pickManagedTaskFields(record: {
  managedWorkspaceId?: string;
  managedWorkspaceDisplayName?: string;
  managedTurnId?: string;
}): {
  managedWorkspaceId?: string;
  managedWorkspaceDisplayName?: string;
  managedTurnId?: string;
} {
  return {
    ...(record.managedWorkspaceId !== undefined
      ? { managedWorkspaceId: record.managedWorkspaceId }
      : {}),
    ...(record.managedWorkspaceDisplayName !== undefined
      ? { managedWorkspaceDisplayName: record.managedWorkspaceDisplayName }
      : {}),
    ...(record.managedTurnId !== undefined
      ? { managedTurnId: record.managedTurnId }
      : {}),
  };
}

export interface ManagedLocalSubSessionCoordinatorAvailable {
  readonly available: true;
  readonly client: ManagedLocalSubSessionClient;
  readonly reconnectDelaysMs: readonly number[];
  readonly createAttemptToken: () => string;
  cancelTask(taskId: string, signal?: AbortSignal): Promise<boolean>;
  hasActiveTask(taskId: string): boolean;
  trackActiveTurn(
    taskId: string,
    entry: { sessionId: string; turnId: string },
  ): void;
  untrackActiveTurn(taskId: string): void;
}

export interface ManagedLocalSubSessionCoordinatorUnavailable {
  readonly available: false;
  readonly reason: string;
}

export type ManagedLocalSubSessionBridge =
  | ManagedLocalSubSessionCoordinatorAvailable
  | ManagedLocalSubSessionCoordinatorUnavailable;

export interface CreateManagedCoordinatorOptions {
  client?: ManagedLocalSubSessionClient;
  clientOptions?: ManagedLocalSubSessionClientOptions;
  reconnectDelaysMs?: readonly number[];
  createAttemptToken?: () => string;
}

export function createManagedLocalSubSessionCoordinator(
  options: CreateManagedCoordinatorOptions,
): ManagedLocalSubSessionCoordinatorAvailable {
  const client =
    options.client ??
    (options.clientOptions
      ? createManagedLocalSubSessionClient(options.clientOptions)
      : undefined);
  if (!client) {
    throw new Error(
      'createManagedLocalSubSessionCoordinator requires either client or clientOptions.',
    );
  }
  const activeTurns = new Map<string, { sessionId: string; turnId: string }>();
  const reconnectDelaysMs =
    options.reconnectDelaysMs ?? DEFAULT_RECONNECT_DELAYS_MS;
  const createAttemptToken = options.createAttemptToken ?? (() => randomUUID());

  return {
    available: true,
    client,
    reconnectDelaysMs,
    createAttemptToken,
    trackActiveTurn(taskId, entry) {
      activeTurns.set(taskId, entry);
    },
    untrackActiveTurn(taskId) {
      activeTurns.delete(taskId);
    },
    hasActiveTask(taskId) {
      return activeTurns.has(taskId);
    },
    async cancelTask(taskId, signal) {
      const entry = activeTurns.get(taskId);
      if (!entry) return false;
      await client.cancelTurn(
        {
          sessionId: entry.sessionId,
          turnId: entry.turnId,
          idempotencyKey: buildManagedCancelIdempotencyKey(
            entry.sessionId,
            entry.turnId,
          ),
        },
        signal,
      );
      return true;
    },
  };
}

export function createManagedLocalSubSessionCoordinatorFromWebOptions(
  managedLocalWeb: ManagedLocalWebOptions | undefined,
): ManagedLocalSubSessionBridge | undefined {
  if (!managedLocalWeb) return undefined;
  if (managedLocalWeb.managedOnly) {
    return {
      available: false,
      reason:
        'Managed workspace delegation is not supported in --managed-only or multi-tenant --team mode.',
    };
  }
  return createManagedLocalSubSessionCoordinator({
    clientOptions: {
      javaUrl: managedLocalWeb.javaUrl,
      signingKey: managedLocalWeb.signingKey,
      tenantId: managedLocalWeb.tenantId,
      actorId: managedLocalWeb.actorId,
      agentId: managedLocalWeb.agentId,
      productScope: managedLocalWeb.productScope,
      ...(managedLocalWeb.workerManagement
        ? {
            workerManagement: {
              publicUrl: managedLocalWeb.workerManagement.publicUrl,
              managementToken: managedLocalWeb.workerManagement.managementToken,
              tenantId: managedLocalWeb.workerManagement.tenantId,
              actorId: managedLocalWeb.workerManagement.actorId,
            },
          }
        : {}),
    },
  });
}

export interface ManagedCallerApprovalState {
  mode: string | undefined;
  canAcceptBackgroundNotifications: boolean;
  assertCurrent: () => void;
}

export interface ManagedOutgoingReport {
  reserve(): () => void;
  reserveFirstTurn(): (() => void) | undefined;
  started(
    task: {
      id: string;
      sessionId: string;
      label: string;
      workspaceCwd: string;
      workspaceId?: string;
      workspaceGeneration?: string;
      managedWorkspaceId?: string;
      managedWorkspaceDisplayName?: string;
      managedTurnId?: string;
      byPerson: boolean;
      promptDerivedLabel?: boolean;
    },
    sentRecord?: BridgeSessionExternalRecordRequest,
  ): void;
  waiting(waitingForInput: boolean): void;
  tracking?(trackingStatus: OutgoingSubSessionTrackingStatus | undefined): void;
  settled(
    status: Exclude<OutgoingSubSessionStatus, 'running'>,
    result?: string,
    lostContact?: boolean,
  ): void;
  pendingNotification?: (notification: BridgeBackgroundNotification) => void;
  notificationDelivered?: (notification: BridgeBackgroundNotification) => void;
}

export interface ResolveManagedDestinationDeps<
  TBridge = unknown,
  TCaller = unknown,
> {
  managedLocal: ManagedLocalSubSessionBridge | undefined;
  callerSessionId: string;
  workspace: string;
  daemon?: string;
  checkCaller: (callerSessionId: string) => {
    bridge: TBridge;
    caller: TCaller;
    assertCallerCurrent: () => void;
  };
  assertMayDelegate: (bridge: TBridge, caller: TCaller) => Promise<void>;
  readApprovalMode?: (
    bridge: TBridge,
    callerSessionId: string,
  ) => Promise<ManagedCallerApprovalState>;
  refuse: (code: string, message: string) => Error;
  signal: AbortSignal;
}

export interface RunManagedSubSessionDeps<
  TBridge = unknown,
  TCaller = unknown,
> {
  managedLocal: ManagedLocalSubSessionBridge | undefined;
  info: CreateSubSessionInfo;
  byPerson: boolean;
  callerWorkspaceId: string;
  notifySentCompletion: boolean;
  firstTurnTimeoutMs: number;
  stopSignal: AbortSignal;
  checkCaller: (callerSessionId: string) => {
    bridge: TBridge;
    caller: TCaller;
    assertCallerCurrent: () => void;
  };
  assertMayDelegate: (bridge: TBridge, caller: TCaller) => Promise<void>;
  readApprovalMode: (
    bridge: TBridge,
    callerSessionId: string,
  ) => Promise<ManagedCallerApprovalState>;
  takeConcurrencySlot: (callerSessionId: string) => () => void;
  report: ManagedOutgoingReport;
  deliverCompletion: (
    bridge: TBridge,
    callerSessionId: string,
    notification: BridgeBackgroundNotification,
    assertCallerCurrent: () => void,
  ) => Promise<void>;
  trackBackgroundWork: (work: Promise<void>) => void;
  refuse: (code: string, message: string) => Error;
  logWarning?: (message: string) => void;
}

function parseValidatedManagedWorkspaceId(
  workspace: string,
  daemon: string | undefined,
  refuse: (code: string, message: string) => Error,
): string {
  const managedId = parseManagedSubSessionWorkspace(workspace.trim());
  if (managedId === null || managedId === undefined) {
    throw refuse(
      'invalid_managed_workspace',
      `Invalid managed workspace target "${workspace}". Expected "managed:<workspaceId>" with 1-128 characters from [A-Za-z0-9._:-].`,
    );
  }
  if (daemon !== undefined) {
    throw refuse(
      'invalid_managed_target',
      'Cannot combine a "managed:" workspace target with `daemon`.',
    );
  }
  return managedId;
}

function requireManagedCoordinator(
  managedLocal: ManagedLocalSubSessionBridge | undefined,
  refuse: (code: string, message: string) => Error,
): ManagedLocalSubSessionCoordinatorAvailable {
  if (!managedLocal) {
    throw refuse(
      'managed_unavailable',
      'Managed workspace delegation requires a local `qwen serve --managed` instance.',
    );
  }
  if (!managedLocal.available) {
    throw refuse('managed_unavailable', managedLocal.reason);
  }
  return managedLocal;
}

function mapClientError(
  error: unknown,
  refuse: (code: string, message: string) => Error,
): Error {
  if (error instanceof ManagedLocalSubSessionClientError) {
    return refuse(error.code, error.message);
  }
  if (error instanceof Error) return error;
  return new Error(String(error));
}

export async function resolveManagedDestination<
  TBridge = unknown,
  TCaller = unknown,
>(
  deps: ResolveManagedDestinationDeps<TBridge, TCaller>,
): Promise<SubSessionWorkspaceBinding> {
  const managedWorkspaceId = parseValidatedManagedWorkspaceId(
    deps.workspace,
    deps.daemon,
    deps.refuse,
  );
  const { bridge, caller, assertCallerCurrent } = deps.checkCaller(
    deps.callerSessionId,
  );
  await deps.assertMayDelegate(bridge, caller);
  const coordinator = requireManagedCoordinator(deps.managedLocal, deps.refuse);

  try {
    const ws = await coordinator.client.getWorkspace(
      managedWorkspaceId,
      deps.signal,
    );
    if (ws.state && ws.state !== 'ACTIVE') {
      throw deps.refuse(
        'workspace_inactive',
        `Managed workspace "${managedWorkspaceId}" is not active (state: ${ws.state}).`,
      );
    }
    if (!ws.canCreateSessions) {
      throw deps.refuse(
        'workspace_cannot_create_sessions',
        `Managed workspace "${managedWorkspaceId}" does not allow creating sessions.`,
      );
    }
    await coordinator.client.checkPersonalWorkerAvailability(
      managedWorkspaceId,
      deps.signal,
    );

    let managedApprovalMode: string | undefined;
    if (deps.readApprovalMode) {
      const callerApproval = await deps.readApprovalMode(
        bridge,
        deps.callerSessionId,
      );
      if (callerApproval.mode !== undefined) {
        const sessionOptions = await coordinator.client.getSessionOptions(
          managedWorkspaceId,
          deps.signal,
        );
        const resolved = resolveManagedDelegatedApprovalMode(
          callerApproval.mode,
          sessionOptions.approvalMode,
          sessionOptions.availableApprovalModes,
        );
        if (!resolved.ok) {
          throw deps.refuse('approval_mode_not_permitted', resolved.reason);
        }
        managedApprovalMode = resolved.approvalMode;
      }
    }

    assertCallerCurrent();
    const workspaceGeneration = deriveManagedWorkspaceGeneration(
      coordinator.client.productScope,
      coordinator.client.tenantId,
      managedWorkspaceId,
    );
    return {
      workspaceId: managedWorkspaceId,
      workspaceCwd: `${MANAGED_SUB_SESSION_WORKSPACE_PREFIX}${managedWorkspaceId}`,
      workspaceGeneration,
      sameWorkspace: false,
      managedWorkspaceId,
      managedWorkspaceDisplayName: ws.displayName,
      ...(managedApprovalMode ? { managedApprovalMode } : {}),
    };
  } catch (error) {
    throw mapClientError(error, deps.refuse);
  }
}

export function buildManagedCompletionNotification(params: {
  managedSessionId: string;
  managedTurnId: string;
  managedWorkspaceId: string;
  managedWorkspaceDisplayName: string;
  label: string;
  taskId: string;
  stopReason: string;
  result: string;
  personMessage?: string;
}): BridgeBackgroundNotification {
  const status = sentCompletionStatus(params.stopReason);
  const statusText =
    status === 'completed'
      ? 'completed'
      : status === 'cancelled'
        ? 'was cancelled'
        : `failed (${params.stopReason})`;
  const safeLabel =
    subSessionName(params.label) || params.managedSessionId.slice(0, 8);
  const safeWorkspaceName =
    subSessionName(params.managedWorkspaceDisplayName) ||
    params.managedWorkspaceId;
  const safeResult =
    params.result.trim() ||
    `No text output (stopReason: ${params.stopReason}).`;
  const summaryLine =
    params.personMessage === undefined
      ? `Managed sub-session &quot;${escapeXml(safeLabel)}&quot; in workspace &quot;${escapeXml(safeWorkspaceName)}&quot; (${escapeXml(params.managedWorkspaceId)}) ${escapeXml(statusText)}.`
      : `Managed sub-session in workspace &quot;${escapeXml(safeWorkspaceName)}&quot; (${escapeXml(params.managedWorkspaceId)}) replied (${escapeXml(statusText)}).`;
  const prefix = [
    '<task-notification>',
    `<task-id>${escapeXml(truncateUtf16(params.taskId, 256))}</task-id>`,
    `<status>${status}</status>`,
    `<summary>${summaryLine}</summary>`,
    `<managed-workspace-id>${escapeXml(params.managedWorkspaceId)}</managed-workspace-id>`,
    `<managed-session-id>${escapeXml(params.managedSessionId)}</managed-session-id>`,
    `<managed-turn-id>${escapeXml(params.managedTurnId)}</managed-turn-id>`,
    '<result>',
  ].join('');
  const budget = Math.max(
    0,
    MAX_NOTIFICATION_MODEL_TEXT_CHARS -
      prefix.length -
      NOTIFICATION_RESULT_SUFFIX.length,
  );
  const escaped = escapeXmlWithinBudget(safeResult, budget);
  const marker = NOTIFICATION_RESULT_TRUNCATION_MARKER;
  const body =
    escaped.truncated && marker.length <= budget
      ? escapeXmlWithinBudget(safeResult, budget - marker.length).text + marker
      : escaped.text;
  return {
    displayText: `Managed sub-session "${safeLabel}" (${params.managedSessionId.slice(0, 8)}) in Managed workspace "${safeWorkspaceName}" (${params.managedWorkspaceId}) ${statusText}.`,
    modelText: `${prefix}${body}${NOTIFICATION_RESULT_SUFFIX}`,
    taskId: params.taskId,
    status,
    kind: 'agent',
    ...(safeLabel.trim() ? { label: safeLabel } : {}),
    fromSession: {
      sessionId: params.managedSessionId,
      workspaceCwd: `${MANAGED_SUB_SESSION_WORKSPACE_PREFIX}${params.managedWorkspaceId}`,
    },
  };
}

interface ObservedTurnOutcome {
  status: Exclude<OutgoingSubSessionStatus, 'running'>;
  result: string;
  stopReason: string;
  lostContact: boolean;
}

async function delayAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function appendBounded(current: string, delta: string): string {
  if (delta.length === 0 || current.length >= MAX_MANAGED_RESULT_CHARS) {
    return current;
  }
  const remaining = MAX_MANAGED_RESULT_CHARS - current.length;
  return delta.length <= remaining
    ? current + delta
    : current + delta.slice(0, remaining);
}

function extractDeltaText(data: Record<string, unknown>): string {
  if (typeof data['text'] === 'string') return data['text'];
  if (typeof data['delta'] === 'string') return data['delta'];
  return '';
}

function extractFailureMessage(data: Record<string, unknown>): string {
  if (
    typeof data['message'] === 'string' &&
    data['message'].trim().length > 0
  ) {
    return data['message'].trim();
  }
  if (typeof data['code'] === 'string' && data['code'].trim().length > 0) {
    return data['code'].trim();
  }
  if (typeof data['error'] === 'string' && data['error'].trim().length > 0) {
    return data['error'].trim();
  }
  return 'Managed turn failed.';
}

async function observeManagedTurn(params: {
  client: ManagedLocalSubSessionClient;
  sessionId: string;
  turnId: string;
  initialAfterSequence: number;
  reconnectDelaysMs: readonly number[];
  stopSignal: AbortSignal;
  onWaiting: (waiting: boolean) => void;
  onTracking: (status: OutgoingSubSessionTrackingStatus | undefined) => void;
  onOutputUpdate: (text: string) => void;
}): Promise<ObservedTurnOutcome> {
  const {
    client,
    sessionId,
    turnId,
    reconnectDelaysMs,
    stopSignal,
    onWaiting,
    onTracking,
    onOutputUpdate,
  } = params;

  let afterSequence = params.initialAfterSequence;
  let outputText = '';
  const pendingActions = new Set<string>();
  let reconnectAttempt = 0;
  let resyncCycles = 0;

  const syncWaiting = () => {
    onWaiting(pendingActions.size > 0);
  };

  const setOutput = (next: string) => {
    outputText =
      next.length > MAX_MANAGED_RESULT_CHARS
        ? next.slice(0, MAX_MANAGED_RESULT_CHARS)
        : next;
    onOutputUpdate(outputText);
  };

  const resync = async (): Promise<ObservedTurnOutcome | undefined> => {
    const [session, transcript, actions] = await Promise.all([
      client.getSession(sessionId, stopSignal),
      client.queryTranscript(sessionId, 100, stopSignal),
      client.queryActions(sessionId, 50, stopSignal).catch(() => []),
    ]);

    afterSequence = Math.max(
      afterSequence,
      transcript.coveredSequence,
      transcript.lastSequence,
      session.lastSequence,
    );

    const transcriptText = extractAssistantTextForTurn(transcript, turnId);
    if (transcriptText.length > 0) {
      setOutput(transcriptText);
    }

    pendingActions.clear();
    for (const action of actions) {
      if (
        action.state === 'requested' &&
        (action.turnId === undefined || action.turnId === turnId)
      ) {
        pendingActions.add(action.actionId);
      }
    }
    syncWaiting();

    const terminalEvent = findTerminalTurnOutcomeInTranscript(
      transcript,
      turnId,
    );
    if (terminalEvent) {
      pendingActions.clear();
      syncWaiting();
      if (terminalEvent.status === 'completed') {
        return {
          status: 'completed',
          result: outputText,
          stopReason: 'end_turn',
          lostContact: false,
        };
      }
      if (terminalEvent.status === 'cancelled') {
        return {
          status: 'cancelled',
          result: outputText,
          stopReason: 'cancelled',
          lostContact: false,
        };
      }
      const errText = terminalEvent.error ?? 'Managed turn failed.';
      const combined = outputText
        ? `${outputText}\n\n[turn error] ${errText}`
        : `[turn error] ${errText}`;
      return {
        status: 'failed',
        result: combined,
        stopReason: 'error',
        lostContact: false,
      };
    }

    if (session.activeTurn?.turnId === turnId) {
      const turnStatus = session.activeTurn.status?.toLowerCase();
      if (turnStatus === 'completed') {
        pendingActions.clear();
        syncWaiting();
        return {
          status: 'completed',
          result: outputText,
          stopReason: 'end_turn',
          lostContact: false,
        };
      }
      if (turnStatus === 'cancelled') {
        pendingActions.clear();
        syncWaiting();
        return {
          status: 'cancelled',
          result: outputText,
          stopReason: 'cancelled',
          lostContact: false,
        };
      }
      if (turnStatus === 'failed') {
        pendingActions.clear();
        syncWaiting();
        const errCode = session.activeTurn.errorCode ?? 'Managed turn failed.';
        const combined = outputText
          ? `${outputText}\n\n[turn error] ${errCode}`
          : `[turn error] ${errCode}`;
        return {
          status: 'failed',
          result: combined,
          stopReason: 'error',
          lostContact: false,
        };
      }
    }
    return undefined;
  };

  while (!stopSignal.aborted) {
    let needsResync = false;
    let streamErrored = false;

    try {
      for await (const frame of client.streamEvents(
        sessionId,
        afterSequence,
        stopSignal,
      )) {
        if (stopSignal.aborted) break;
        if (frame.kind === 'resync_required') {
          needsResync = true;
          break;
        }
        const event = frame.event;
        if (typeof event.sequenceId === 'number') {
          afterSequence = Math.max(afterSequence, event.sequenceId);
        }
        reconnectAttempt = 0;
        onTracking(undefined);

        if (event.turnId && event.turnId !== turnId) {
          continue;
        }
        if (event.type === 'item.output_text.delta') {
          const delta = extractDeltaText(event.data);
          if (delta.length > 0) {
            setOutput(appendBounded(outputText, delta));
          }
          continue;
        }
        if (event.type === 'action.updated') {
          const actionId =
            typeof event.data['actionId'] === 'string'
              ? event.data['actionId']
              : typeof event.data['id'] === 'string'
                ? event.data['id']
                : undefined;
          const state =
            typeof event.data['state'] === 'string'
              ? event.data['state']
              : undefined;
          if (actionId && state) {
            if (state === 'requested') pendingActions.add(actionId);
            else pendingActions.delete(actionId);
            syncWaiting();
          }
          continue;
        }
        if (event.type === 'turn.completed') {
          pendingActions.clear();
          syncWaiting();
          return {
            status: 'completed',
            result: outputText,
            stopReason: 'end_turn',
            lostContact: false,
          };
        }
        if (event.type === 'turn.cancelled') {
          pendingActions.clear();
          syncWaiting();
          return {
            status: 'cancelled',
            result: outputText,
            stopReason: 'cancelled',
            lostContact: false,
          };
        }
        if (event.type === 'turn.failed') {
          pendingActions.clear();
          syncWaiting();
          const errMessage = extractFailureMessage(event.data);
          const combined = outputText
            ? `${outputText}\n\n[turn error] ${errMessage}`
            : `[turn error] ${errMessage}`;
          return {
            status: 'failed',
            result: combined,
            stopReason: 'error',
            lostContact: false,
          };
        }
      }
    } catch {
      if (stopSignal.aborted) break;
      streamErrored = true;
    }

    if (stopSignal.aborted) break;

    if (needsResync) {
      resyncCycles += 1;
      if (resyncCycles > MAX_RESYNC_CYCLES) {
        return {
          status: 'interrupted',
          result: outputText,
          stopReason: 'lost-contact',
          lostContact: true,
        };
      }
      try {
        const reconciled = await resync();
        if (reconciled) return reconciled;
        onTracking(undefined);
        continue;
      } catch {
        if (stopSignal.aborted) break;
        streamErrored = true;
      }
    } else {
      try {
        const reconciled = await resync();
        if (reconciled) return reconciled;
      } catch {
        if (stopSignal.aborted) break;
        streamErrored = true;
      }
    }

    if (reconnectAttempt >= reconnectDelaysMs.length) {
      return {
        status: 'interrupted',
        result: outputText,
        stopReason: 'lost-contact',
        lostContact: true,
      };
    }
    if (streamErrored || reconnectAttempt > 0) {
      onTracking('lost-contact');
    }
    const waitMs = reconnectDelaysMs[reconnectAttempt] ?? 500;
    reconnectAttempt += 1;
    try {
      await delayAbortable(waitMs, stopSignal);
    } catch {
      break;
    }
  }

  return {
    status: 'interrupted',
    result: outputText,
    stopReason: 'shutdown',
    lostContact: true,
  };
}

export async function runManagedSubSession<
  TBridge = unknown,
  TCaller = unknown,
>(
  deps: RunManagedSubSessionDeps<TBridge, TCaller>,
): Promise<CreateSubSessionResult> {
  const { info, byPerson, refuse } = deps;
  const workspace = info.workspace;
  if (workspace === undefined) {
    throw refuse(
      'invalid_managed_workspace',
      'Managed workspace delegation requires a "managed:<workspaceId>" workspace target.',
    );
  }
  const managedWorkspaceId = parseValidatedManagedWorkspaceId(
    workspace,
    info.daemon,
    refuse,
  );

  if (
    info.isolation !== undefined ||
    info.baseRef !== undefined ||
    info.baseSessionId !== undefined ||
    info.dependsOnSessionIds !== undefined
  ) {
    throw refuse(
      'unsupported_managed_option',
      'Managed workspace delegation does not support worktree isolation or stacked worktree parameters.',
    );
  }
  if (info.sourceType === 'scheduled_task_run') {
    throw refuse(
      'unsupported_managed_option',
      'Scheduled-task runs cannot target a managed workspace.',
    );
  }
  if (info.approvedPlan !== undefined) {
    throw refuse(
      'unsupported_managed_option',
      'Plan execution requires a local workspace and cannot target a managed workspace.',
    );
  }
  if (
    info.sessionId !== undefined &&
    (info.model !== undefined ||
      info.name !== undefined ||
      info.reasoningEffort !== undefined)
  ) {
    throw refuse(
      'unsupported_managed_option',
      'Parameters "model", "name", and "reasoningEffort" apply to a new session and cannot be combined with "sessionId".',
    );
  }

  const callerSessionId = info.callerSessionId;
  const { bridge, caller, assertCallerCurrent } =
    deps.checkCaller(callerSessionId);
  if (!byPerson) {
    await deps.assertMayDelegate(bridge, caller);
  }
  const coordinator = requireManagedCoordinator(deps.managedLocal, refuse);

  const callerApproval = await deps.readApprovalMode(bridge, callerSessionId);
  if (
    (!byPerson &&
      info.requiresYolo &&
      callerApproval.mode !== ApprovalMode.YOLO) ||
    (!byPerson &&
      info.requiresAutoMode &&
      callerApproval.mode !== ApprovalMode.AUTO)
  ) {
    throw refuse(
      'approval_required',
      'A named workspace requires one-time approval.',
    );
  }
  if (callerApproval.mode === undefined) {
    throw refuse(
      'missing_approval_mode',
      'This session did not report its approval mode, so it cannot run sub-sessions in a managed workspace.',
    );
  }
  if (!byPerson && callerApproval.mode === ApprovalMode.PLAN) {
    throw refuse(
      'plan_mode_disallowed',
      'Managed workspace delegation is not allowed in Plan mode.',
    );
  }

  const sent = info.completion === 'sent';
  const shouldNotify =
    sent &&
    (byPerson || Boolean(info.notifyOnCompletion) || deps.notifySentCompletion);
  if (shouldNotify && !callerApproval.canAcceptBackgroundNotifications) {
    throw refuse(
      'background_notifications_unavailable',
      'A managed sub-session reports back only to a session that records its chat. Use first-turn to wait for the result.',
    );
  }

  const expectedGeneration = deriveManagedWorkspaceGeneration(
    coordinator.client.productScope,
    coordinator.client.tenantId,
    managedWorkspaceId,
  );
  if (!byPerson && info.workspaceGeneration !== expectedGeneration) {
    throw refuse(
      'workspace_generation_mismatch',
      'The managed workspace target changed. Request approval again.',
    );
  }

  let workspaceDisplayName = managedWorkspaceId;
  let negotiatedApprovalMode: KnownManagedApprovalMode | undefined;
  let initialAfterSequence = 0;

  try {
    const ws = await coordinator.client.getWorkspace(
      managedWorkspaceId,
      deps.stopSignal,
    );
    workspaceDisplayName = ws.displayName;
    if (ws.state && ws.state !== 'ACTIVE') {
      throw refuse(
        'workspace_inactive',
        `Managed workspace "${managedWorkspaceId}" is not active (state: ${ws.state}).`,
      );
    }
    if (info.sessionId === undefined && !ws.canCreateSessions) {
      throw refuse(
        'workspace_cannot_create_sessions',
        `Managed workspace "${managedWorkspaceId}" does not allow creating sessions.`,
      );
    }
    await coordinator.client.checkPersonalWorkerAvailability(
      managedWorkspaceId,
      deps.stopSignal,
    );

    if (info.sessionId === undefined) {
      const sessionOptions = await coordinator.client.getSessionOptions(
        managedWorkspaceId,
        deps.stopSignal,
      );
      const resolved = resolveManagedDelegatedApprovalMode(
        callerApproval.mode,
        sessionOptions.approvalMode,
        sessionOptions.availableApprovalModes,
      );
      if (!resolved.ok) {
        throw refuse('approval_mode_not_permitted', resolved.reason);
      }
      negotiatedApprovalMode = resolved.approvalMode;
    } else {
      const existing = await coordinator.client.getSession(
        info.sessionId,
        deps.stopSignal,
      );
      if (existing.workspaceId !== managedWorkspaceId) {
        throw refuse(
          'session_workspace_mismatch',
          `Managed session "${info.sessionId}" does not belong to managed workspace "${managedWorkspaceId}".`,
        );
      }
      if (
        existing.status &&
        TERMINAL_SESSION_STATUSES.has(existing.status.toLowerCase())
      ) {
        throw refuse(
          'session_closed',
          `Managed session "${info.sessionId}" is ${existing.status} and cannot accept follow-up turns.`,
        );
      }
      const approval = await coordinator.client.getSessionApproval(
        info.sessionId,
        deps.stopSignal,
      );
      const effectiveExistingMode =
        approval.approvalMode ?? existing.approvalMode;
      if (
        !isManagedFollowUpApprovalAllowed(
          callerApproval.mode,
          effectiveExistingMode,
        )
      ) {
        throw refuse(
          'approval_escalation_refused',
          `Cannot follow up on managed session "${info.sessionId}" because its approval mode ("${effectiveExistingMode ?? 'unknown'}") exceeds caller mode "${callerApproval.mode}".`,
        );
      }
      initialAfterSequence = existing.lastSequence;
    }
  } catch (error) {
    throw mapClientError(error, refuse);
  }

  const releaseLaunchSlot = deps.takeConcurrencySlot(callerSessionId);
  let releaseListed: (() => void) | undefined;
  let listedReleased = false;
  const releaseAllSlots = () => {
    releaseLaunchSlot();
    if (!listedReleased) {
      listedReleased = true;
      releaseListed?.();
    }
  };

  try {
    releaseListed = sent
      ? deps.report.reserve()
      : deps.report.reserveFirstTurn();
    assertCallerCurrent();
    callerApproval.assertCurrent();
  } catch (error) {
    releaseAllSlots();
    throw error;
  }

  const record = releaseListed ? deps.report : undefined;
  const attemptToken = coordinator.createAttemptToken();
  const explicitName = info.name ? subSessionName(info.name) : '';
  const prompt = info.prompt.trim();

  let admission: { sessionId: string; turnId: string };
  try {
    if (info.sessionId === undefined) {
      const idempotencyKey = buildManagedCreateIdempotencyKey(
        deps.callerWorkspaceId,
        callerSessionId,
        attemptToken,
      );
      const reasoningEffort =
        info.reasoningEffort && info.reasoningEffort !== 'default'
          ? info.reasoningEffort
          : undefined;
      admission = await coordinator.client.createSession(
        {
          workspaceId: managedWorkspaceId,
          prompt,
          idempotencyKey,
          ...(explicitName ? { title: explicitName } : {}),
          approvalMode: negotiatedApprovalMode,
          ...(info.model ? { modelId: info.model } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
        },
        deps.stopSignal,
      );
    } else {
      const idempotencyKey = buildManagedTurnIdempotencyKey(
        deps.callerWorkspaceId,
        callerSessionId,
        attemptToken,
      );
      admission = await coordinator.client.submitTurn(
        {
          sessionId: info.sessionId,
          prompt,
          idempotencyKey,
        },
        deps.stopSignal,
      );
    }
  } catch (error) {
    releaseAllSlots();
    throw mapClientError(error, refuse);
  }

  const taskId = `${admission.sessionId}:${admission.turnId}`;
  const label =
    explicitName || subSessionName(prompt) || admission.sessionId.slice(0, 8);

  const managedWorkspaceCwd = `${MANAGED_SUB_SESSION_WORKSPACE_PREFIX}${managedWorkspaceId}`;
  record?.started(
    {
      id: taskId,
      sessionId: admission.sessionId,
      label,
      workspaceCwd: managedWorkspaceCwd,
      workspaceId: managedWorkspaceId,
      workspaceGeneration: expectedGeneration,
      managedWorkspaceId,
      managedWorkspaceDisplayName: workspaceDisplayName,
      managedTurnId: admission.turnId,
      byPerson,
      promptDerivedLabel: !explicitName,
    },
    byPerson
      ? sentMessageRecord(
          {
            id: taskId,
            sessionId: admission.sessionId,
            workspaceCwd: managedWorkspaceCwd,
            label,
          },
          prompt,
        )
      : undefined,
  );

  coordinator.trackActiveTurn(taskId, {
    sessionId: admission.sessionId,
    turnId: admission.turnId,
  });

  let latestOutput = '';
  const observation = observeManagedTurn({
    client: coordinator.client,
    sessionId: admission.sessionId,
    turnId: admission.turnId,
    initialAfterSequence,
    reconnectDelaysMs: coordinator.reconnectDelaysMs,
    stopSignal: deps.stopSignal,
    onWaiting: (waiting) => record?.waiting(waiting),
    onTracking: (tracking) => record?.tracking?.(tracking),
    onOutputUpdate: (text) => {
      latestOutput = text;
    },
  })
    .then(async (outcome) => {
      coordinator.untrackActiveTurn(taskId);
      record?.settled(
        outcome.status,
        outcome.result.length > 0 ? outcome.result : undefined,
        outcome.lostContact,
      );
      if (shouldNotify && !deps.stopSignal.aborted) {
        const notification = buildManagedCompletionNotification({
          managedSessionId: admission.sessionId,
          managedTurnId: admission.turnId,
          managedWorkspaceId,
          managedWorkspaceDisplayName: workspaceDisplayName,
          label,
          taskId,
          stopReason: outcome.stopReason,
          result: outcome.result,
          personMessage: byPerson ? prompt : undefined,
        });
        const pendingCopy =
          !byPerson && !explicitName
            ? buildManagedCompletionNotification({
                managedSessionId: admission.sessionId,
                managedTurnId: admission.turnId,
                managedWorkspaceId,
                managedWorkspaceDisplayName: workspaceDisplayName,
                label: admission.sessionId.slice(0, 8),
                taskId,
                stopReason: outcome.stopReason,
                result: outcome.result,
              })
            : notification;
        record?.pendingNotification?.(pendingCopy);
        try {
          await deps.deliverCompletion(
            bridge,
            callerSessionId,
            notification,
            assertCallerCurrent,
          );
          record?.notificationDelivered?.(notification);
        } catch (error) {
          deps.logWarning?.(
            `qwen serve: could not deliver managed sub-session ${taskId} completion: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      return outcome;
    })
    .finally(() => {
      coordinator.untrackActiveTurn(taskId);
      releaseAllSlots();
    });

  deps.trackBackgroundWork(
    observation.then(
      () => undefined,
      () => undefined,
    ),
  );

  if (sent) {
    return {
      sessionId: admission.sessionId,
      taskId,
      managedWorkspaceId,
      managedWorkspaceDisplayName: workspaceDisplayName,
      managedTurnId: admission.turnId,
    };
  }

  return new Promise<CreateSubSessionResult>((resolve, reject) => {
    let settled = false;
    const finish = (value: CreateSubSessionResult | Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      deps.stopSignal.removeEventListener('abort', onStop);
      releaseLaunchSlot();
      if (value instanceof Error) reject(value);
      else resolve(value);
    };

    const onStop = () => {
      finish(
        new Error('Daemon stopped while waiting for managed sub-session.'),
      );
    };
    if (deps.stopSignal.aborted) {
      onStop();
      return;
    }
    deps.stopSignal.addEventListener('abort', onStop, { once: true });

    const timer = setTimeout(() => {
      finish({
        sessionId: admission.sessionId,
        taskId,
        managedWorkspaceId,
        managedWorkspaceDisplayName: workspaceDisplayName,
        managedTurnId: admission.turnId,
        stopReason: 'timeout',
        ...(latestOutput.length > 0 ? { result: latestOutput } : {}),
      });
    }, deps.firstTurnTimeoutMs);

    void observation.then(
      (outcome) => {
        finish({
          sessionId: admission.sessionId,
          taskId,
          managedWorkspaceId,
          managedWorkspaceDisplayName: workspaceDisplayName,
          managedTurnId: admission.turnId,
          stopReason: outcome.stopReason,
          ...(outcome.result.length > 0 ? { result: outcome.result } : {}),
        });
      },
      (error) => {
        finish(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export interface ManagedSubSessionDelegateHost<
  TBridge = unknown,
  TCaller = unknown,
> {
  managedLocal: ManagedLocalSubSessionBridge | undefined;
  callerWorkspaceId: string;
  notifySentCompletion: boolean;
  firstTurnTimeoutMs: number;
  stopSignal: AbortSignal;
  checkCaller: (callerSessionId: string) => {
    bridge: TBridge;
    caller: TCaller;
    assertCallerCurrent: () => void;
  };
  assertMayDelegate: (bridge: TBridge, caller: TCaller) => Promise<void>;
  readApprovalMode: (
    bridge: TBridge,
    callerSessionId: string,
  ) => Promise<ManagedCallerApprovalState>;
  takeConcurrencySlot: (callerSessionId: string) => () => void;
  deliverCompletion: RunManagedSubSessionDeps<
    TBridge,
    TCaller
  >['deliverCompletion'];
  trackBackgroundWork: (work: Promise<void>) => void;
  refuse: (code: string, message: string) => Error;
  logWarning?: (message: string) => void;
}

export function createManagedSubSessionDelegate<
  TBridge = unknown,
  TCaller = unknown,
>(host: ManagedSubSessionDelegateHost<TBridge, TCaller>) {
  return {
    resolve(
      callerSessionId: string,
      workspace: string,
      daemon?: string,
    ): Promise<SubSessionWorkspaceBinding> {
      return resolveManagedDestination({
        managedLocal: host.managedLocal,
        callerSessionId,
        workspace,
        daemon,
        checkCaller: host.checkCaller,
        assertMayDelegate: host.assertMayDelegate,
        readApprovalMode: host.readApprovalMode,
        refuse: host.refuse,
        signal: host.stopSignal,
      });
    },
    run(
      info: CreateSubSessionInfo,
      byPerson: boolean,
      report: ManagedOutgoingReport,
    ): Promise<CreateSubSessionResult> {
      return runManagedSubSession({
        ...host,
        info,
        byPerson,
        report,
      });
    },
  };
}
