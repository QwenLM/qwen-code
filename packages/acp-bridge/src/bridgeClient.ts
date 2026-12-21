/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type {
  Client,
  ContentBlock,
  ReadTextFileRequest,
  ReadTextFileResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
  SessionUpdate,
  WriteTextFileRequest,
  WriteTextFileResponse,
} from '@agentclientprotocol/sdk';
import { RequestError } from '@agentclientprotocol/sdk';
import { APPROVAL_MODES } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { MAX_CRON_GATE_CHARS } from '@qwen-code/qwen-code-core/services/cron-gate.js';
import {
  isValidCronTaskRoutingId,
  MAX_CRON_TASK_ROUTING_ID_LENGTH,
  MAX_SCHEDULED_TASK_DELIVERIES,
} from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  SESSION_PR_URL_MAX_LENGTH,
  canonicalSessionPrUrl,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import {
  MAX_CONCURRENT_SUB_SESSION_QUERIES,
  MAX_SUB_SESSION_QUERY_TASK_IDS,
  MAX_SUB_SESSION_QUERY_TIMEOUT_MS,
  MAX_SUB_SESSION_TASK_ID_CHARS,
} from '@qwen-code/qwen-code-core/subSessionConstants';
import {
  hasOwnMetaKey,
  readAndUnlinkStagedPayload,
  STAGED_WRITE_MAX_BYTES,
  STAGED_WRITE_META_KEY,
} from './utils/same-host-staging.js';
import type { BridgeEvent, EventBus } from './eventBus.js';
// Wire constants shared with the child-side caller (`Session.ts`) and, for the
// SSE event type, the SDK validator + browser consumer — single sources of truth
// so a rename can't silently break the protocol.
import {
  MID_TURN_MESSAGE_INJECTED_EVENT,
  WORKSPACE_REGISTRATION_CHANGED_EVENT,
} from './daemonEventTypes.js';
import {
  parseBackgroundNotificationTurn,
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_HOLD_CATEGORIES,
  ACTIVE_WORK_MAX_SESSION_HOLDS,
  ACTIVE_WORK_MAX_SNAPSHOT_SESSIONS,
  ACTIVE_WORK_NOTIFICATION_METHOD,
  DAEMON_PERMISSION_CANCEL_REASON_META_KEY,
  MID_TURN_GOAL_HANDOFF_METHOD,
  MID_TURN_RECONCILIATION_RING_SIZE,
  MID_TURN_QUEUE_DRAIN_METHOD,
  TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD,
  type ActiveWorkHoldV1,
  type ActiveWorkSnapshotV1,
} from './bridgeTypes.js';
import type {
  BackgroundNotificationTurn,
  BridgeSessionState,
  BridgeWorkspaceGenerationNotificationEvent,
  BridgeGenerationNotificationEvent,
  BridgePendingInteraction,
  MidTurnQueueEntry,
  PendingPromptEntry,
  SessionPrInfo,
  SessionRetryStatus,
} from './bridgeTypes.js';
import type { ModelRouteHealthEvent } from '@qwen-code/qwen-code-core/telemetry/model-route-health.js';
import {
  clearSessionRetryStatus,
  parseRetryStatusNotification,
  RETRY_STATUS_EVENT_TYPE,
  RETRY_STATUS_NOTIFICATION_METHOD,
  updateSessionRetryStatus,
} from './utils/retry-status.js';
import {
  MODEL_ROUTE_HEALTH_NOTIFICATION_METHOD,
  parseModelRouteHealthNotification,
  SERVE_CONTROL_EXT_METHODS,
} from './status.js';
import {
  isWorkflowAncestorTrustResponse,
  parseWorkflowAncestorTrustRequest,
  WORKFLOW_ANCESTOR_TRUST_METHOD,
  type WorkflowAncestorTrustHandler,
} from './session/workflow-ancestor-trust.js';
import { isValidExternalToolGuardDenialReason } from './permission/externalToolGuard.js';
import type {
  BridgeOptions,
  ChannelDeliveryErrorCode,
  ChannelDeliveryHandler,
  ChannelDeliveryHostResult,
  ChannelDeliveryInfo,
  ChannelDeliverySingleHostResult,
  ChannelDeliveryTarget,
  ClientMcpMessageSender,
  CreateSubSessionHandler,
  CurrentSessionScheduledTaskCreateHandler,
  ExternalToolGuardHandler,
  LiveScreenContextCaptureHandler,
  LiveSpeakToUserHandler,
  LiveTaskToolRequestHandler,
  ResolveSubSessionWorkspaceHandler,
} from './bridgeOptions.js';

import {
  CHANNEL_DELIVERY_ERROR_CODES,
  LIVE_TASK_TOOL_NAMES,
  MAX_LIVE_SCREEN_CONTEXT_TEXT_CHARS,
  MAX_LIVE_SPEAK_TO_USER_MESSAGE_CHARS,
  MAX_SUB_SESSION_DEPENDENCIES,
  MAX_SUB_SESSION_NAME_CHARS,
  MAX_SUB_SESSION_WORKSPACE_CHARS,
  MAX_SUB_SESSION_PROMPT_CHARS,
} from './bridgeOptions.js';
import {
  isValidSubSessionBaseRef,
  mergeSubSessionDependencies,
} from '@qwen-code/qwen-code-core/subSessionConstants';
import type { ProjectOperation } from './bridgeOptions.js';
import type { BridgeFileSystem } from './bridgeFileSystem.js';
import { CANCEL_VOTE_SENTINEL } from './permission/permissionMediator.js';
import {
  isScheduledTaskRunSource,
  parseSessionSource,
  SCHEDULED_TASK_RUN_SOURCE_TYPE,
} from './session/session-source.js';
import type { PermissionMediator } from './permission/permission.js';
import type {
  PermissionRequestRecord,
  PermissionResolution,
} from './permission/permission.js';
import { CancelSentinelCollisionError } from './bridgeErrors.js';
import { writeStderrLine } from './internal/stderrLine.js';
import type {
  SessionArtifactChange,
  SessionArtifactInput,
  SessionArtifactStore,
} from './session/sessionArtifacts.js';
import {
  isSessionAttachmentReference,
  SessionAttachmentReferenceError,
  withAttachmentDegradationMarker,
  type SessionAttachmentReference,
  type SessionAttachmentStore,
} from './session/sessionAttachments.js';

const MAX_SCHEDULED_TASK_CRON_CHARS = 200;
const MAX_SCHEDULED_TASK_PROMPT_CHARS = 100_000;
/**
 * A per-run scheduled task prompt is the task's own prompt (already capped at
 * the same ceiling by the scheduled-task REST route) plus a short execution
 * context header. Allow that header on top of the ceiling so a task written at
 * the limit still dispatches.
 */
const SCHEDULED_TASK_RUN_CONTEXT_HEADROOM_CHARS = 1024;

/**
 * Validate a channel-wide active-work snapshot off the wire.
 *
 * Returns `undefined` for anything malformed so a bad report is ignored
 * outright: the daemon's cached copy then simply ages, which its freshness
 * grading already treats as untrustworthy. Partially applying a half-parsed
 * snapshot would be worse than applying none, because full-snapshot semantics
 * are what let a Session's absence mean "released".
 */
function parseActiveWorkSnapshot(
  params: Record<string, unknown>,
): ActiveWorkSnapshotV1 | undefined {
  const seq = params['seq'];
  const sessions = params['sessions'];
  if (
    params['v'] !== ACTIVE_WORK_HEARTBEAT_VERSION ||
    typeof seq !== 'number' ||
    !Number.isSafeInteger(seq) ||
    seq <= 0 ||
    !Array.isArray(sessions) ||
    sessions.length > ACTIVE_WORK_MAX_SNAPSHOT_SESSIONS
  ) {
    return undefined;
  }
  const parsed: ActiveWorkSnapshotV1['sessions'] = [];
  for (const raw of sessions) {
    if (typeof raw !== 'object' || raw === null) return undefined;
    const entry = raw as Record<string, unknown>;
    const sessionId = entry['sessionId'];
    const holds = entry['holds'];
    if (
      typeof sessionId !== 'string' ||
      !Array.isArray(holds) ||
      holds.length > ACTIVE_WORK_MAX_SESSION_HOLDS
    ) {
      return undefined;
    }
    const finishedBackgroundTurnId = entry['finishedBackgroundTurnId'];
    if (
      finishedBackgroundTurnId !== undefined &&
      (typeof finishedBackgroundTurnId !== 'string' ||
        !finishedBackgroundTurnId ||
        finishedBackgroundTurnId.length > 256)
    )
      return undefined;
    const parsedHolds: ActiveWorkHoldV1[] = [];
    for (const rawHold of holds) {
      if (typeof rawHold !== 'object' || rawHold === null) return undefined;
      const hold = rawHold as Record<string, unknown>;
      const category = hold['category'];
      const id = hold['id'];
      if (
        typeof id !== 'string' ||
        typeof category !== 'string' ||
        !ACTIVE_WORK_HOLD_CATEGORIES.includes(
          category as ActiveWorkHoldV1['category'],
        )
      ) {
        return undefined;
      }
      parsedHolds.push({
        category: category as ActiveWorkHoldV1['category'],
        id,
      });
    }
    parsed.push({
      sessionId,
      holds: parsedHolds,
      ...(finishedBackgroundTurnId ? { finishedBackgroundTurnId } : {}),
      ...(typeof entry['hasRunningBackgroundTasks'] === 'boolean'
        ? { hasRunningBackgroundTasks: entry['hasRunningBackgroundTasks'] }
        : {}),
    });
  }
  return { v: ACTIVE_WORK_HEARTBEAT_VERSION, seq, sessions: parsed };
}

// Keep in sync with core `ToolNames.ARTIFACT`; acp-bridge avoids a runtime
// import from core for this hot demux path.
const PUBLISH_ARTIFACT_TOOL_NAME = 'artifact';
const MAX_CHANNEL_DELIVERY_TEXT_CHARS = 100_000;
const MAX_CHANNEL_DELIVERY_FIELD_CHARS = 2048;
const MAX_CHANNEL_DELIVERY_ERROR_CHARS = 500;

/**
 * Duck-type check for `FsError` from `cli/src/serve/fs/errors.ts`.
 * FsError lives in `cli`, but this class lives in `acp-bridge` — a
 * direct import would invert the dependency. Uses `.name`-based duck
 * typing (same pattern as `mapDomainErrorToErrorKind` in status.ts).
 *
 * Without this: when the `BridgeFileSystem` adapter throws an
 * `FsError`, the ACP SDK's default RPC error path serializes only
 * `error.message` — the structured `kind` / `status` / `hint` are
 * lost. With this: the bridge catches FsError and rethrows as ACP
 * `RequestError(-32603, message, {errorKind, hint, status})` so the
 * agent's RPC client can branch on `data.errorKind`.
 */
interface FsErrorShape {
  name: 'FsError';
  message: string;
  kind: string;
  status?: number;
  hint?: string;
}

function isFsErrorShape(err: unknown): err is FsErrorShape {
  return (
    err instanceof Error &&
    err.name === 'FsError' &&
    typeof (err as { kind?: unknown }).kind === 'string'
  );
}

interface ExistingSessionScheduledTaskCreateErrorShape {
  name: 'ExistingSessionScheduledTaskCreateError';
  message: string;
  status: number;
  code: string;
}

function isExistingSessionScheduledTaskCreateErrorShape(
  err: unknown,
): err is ExistingSessionScheduledTaskCreateErrorShape {
  if (!(err instanceof Error)) return false;
  const status = (err as Error & { status?: unknown }).status;
  const code = (err as Error & { code?: unknown }).code;
  return (
    err.name === 'ExistingSessionScheduledTaskCreateError' &&
    typeof status === 'number' &&
    Number.isFinite(status) &&
    typeof code === 'string' &&
    code.length > 0
  );
}

function isSubSessionWorkspaceSelector(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= MAX_SUB_SESSION_WORKSPACE_CHARS &&
    // eslint-disable-next-line no-control-regex -- rejecting C0 control chars
    !/[\x00-\x1f\x7f]/.test(value)
  );
}

/** A link name on the operator's daemon, as `qwen daemon link add` takes it. */
function isDaemonLinkName(value: unknown): value is string {
  return (
    typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)
  );
}

function parseProjectOperation(value: unknown): ProjectOperation {
  if (isRecord(value)) {
    const { action, id, name, kind, path, url, expectedDirectory } = value;
    const only = (...keys: string[]) =>
      Object.keys(value).every((key) => keys.includes(key));
    if (action === 'list' && only('action')) return { action };
    if (typeof id === 'string' && id.length > 0 && id.length <= 256) {
      if (action === 'remove' && only('action', 'id')) return { action, id };
      if (
        action === 'rename' &&
        typeof name === 'string' &&
        only('action', 'id', 'name')
      )
        return { action, id, name };
    }
    if (
      action === 'create' &&
      typeof path === 'string' &&
      (name === undefined || typeof name === 'string') &&
      only('action', 'kind', 'path', 'name', 'url', 'expectedDirectory') &&
      isRecord(expectedDirectory) &&
      typeof expectedDirectory['dev'] === 'number' &&
      Number.isSafeInteger(expectedDirectory['dev']) &&
      typeof expectedDirectory['ino'] === 'number' &&
      Number.isSafeInteger(expectedDirectory['ino']) &&
      (kind === 'git'
        ? typeof url === 'string'
        : (kind === 'empty' || kind === 'existing') && url === undefined)
    ) {
      return {
        action,
        kind: kind as 'git' | 'empty' | 'existing',
        path,
        expectedDirectory: {
          dev: expectedDirectory['dev'],
          ino: expectedDirectory['ino'],
        },
        ...(name === undefined ? {} : { name }),
        ...(typeof url === 'string' ? { url } : {}),
      };
    }
  }
  throw RequestError.invalidParams(undefined, 'Invalid project operation.');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeExternalToolGuardResult(
  value: unknown,
): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error('External tool guard handler returned an invalid result.');
  }
  const keys = Object.keys(value);
  if (value['allowed'] === true && keys.length === 1 && keys[0] === 'allowed') {
    return { allowed: true };
  }
  if (
    value['allowed'] !== false ||
    keys.some((key) => key !== 'allowed' && key !== 'reason')
  ) {
    throw new Error('External tool guard handler returned an invalid result.');
  }
  if (!Object.hasOwn(value, 'reason')) return { allowed: false };
  const reason = value['reason'];
  if (!isValidExternalToolGuardDenialReason(reason)) {
    throw new Error('External tool guard handler returned an invalid result.');
  }
  return { allowed: false, reason };
}

function isBoundedChannelDeliveryString(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= MAX_CHANNEL_DELIVERY_FIELD_CHARS
  );
}

function isChannelDeliveryTarget(
  value: unknown,
): value is ChannelDeliveryTarget {
  if (!isRecord(value)) return false;
  return (
    isBoundedChannelDeliveryString(value['channelName']) &&
    (value['type'] === 'user' || value['type'] === 'chat') &&
    isBoundedChannelDeliveryString(value['id']) &&
    Object.keys(value).every(
      (key) => key === 'channelName' || key === 'type' || key === 'id',
    )
  );
}

function isScheduledDeliveryTargetList(
  value: unknown,
): value is ChannelDeliveryTarget[] {
  return (
    Array.isArray(value) &&
    value.length >= 2 &&
    value.length <= MAX_SCHEDULED_TASK_DELIVERIES &&
    value.every(isChannelDeliveryTarget) &&
    new Set(value.map((target) => target.channelName)).size === value.length
  );
}

function normalizeChannelDeliveryOutcome(
  value: ChannelDeliverySingleHostResult,
): ChannelDeliverySingleHostResult {
  if (value.status === 'delivered') return { status: 'delivered' };
  if (value.status === 'skipped') return { status: 'skipped' };
  const code = CHANNEL_DELIVERY_ERROR_CODES.has(value.code)
    ? value.code
    : 'channel_delivery_failed';
  const error =
    typeof value.error === 'string' && value.error.length > 0
      ? value.error.slice(0, MAX_CHANNEL_DELIVERY_ERROR_CHARS)
      : 'Channel delivery failed.';
  return { status: 'failed', code: code as ChannelDeliveryErrorCode, error };
}

function normalizeChannelDeliveryHostResult(
  value: ChannelDeliveryHostResult,
  info: ChannelDeliveryInfo,
): ChannelDeliveryHostResult {
  if (value.status !== 'batch') {
    if ('targets' in info && value.status !== 'failed') {
      throw new Error('Expected one delivery result per target.');
    }
    return normalizeChannelDeliveryOutcome(value);
  }
  if (!('targets' in info) || value.results.length !== info.targets.length) {
    throw new Error('Unexpected scheduled delivery results.');
  }
  const deliveryIds = new Set<string>();
  const results = value.results.map((outcome, index) => {
    if (
      outcome.channelName !== info.targets[index]?.channelName ||
      !isBoundedChannelDeliveryString(outcome.deliveryId) ||
      deliveryIds.has(outcome.deliveryId)
    ) {
      throw new Error('Invalid scheduled delivery result identity.');
    }
    deliveryIds.add(outcome.deliveryId);
    return {
      deliveryId: outcome.deliveryId,
      channelName: outcome.channelName,
      ...normalizeChannelDeliveryOutcome(outcome),
    };
  });
  return { status: 'batch', results };
}

function pendingInteractionOptions(
  options: RequestPermissionRequest['options'],
): BridgePendingInteraction['options'] {
  return options.map((option) => ({
    optionId: String((option as { optionId?: unknown }).optionId ?? ''),
    ...(typeof (option as { name?: unknown }).name === 'string'
      ? { label: (option as { name: string }).name }
      : {}),
    ...(typeof (option as { kind?: unknown }).kind === 'string'
      ? { kind: (option as { kind: string }).kind }
      : {}),
  }));
}

function pendingInteractionFromRequest(
  requestId: string,
  params: RequestPermissionRequest,
): BridgePendingInteraction {
  const toolCall = params.toolCall as unknown as Record<string, unknown>;
  const meta = isRecord(toolCall['_meta']) ? toolCall['_meta'] : undefined;
  const rawInput = toolCall['rawInput'];
  const options = pendingInteractionOptions(
    Array.isArray(params.options) ? params.options : [],
  );
  const isUserQuestion = meta?.['qwenInteractionKind'] === 'user_question';

  if (isUserQuestion) {
    const rawQuestions = Array.isArray(meta?.['qwenQuestions'])
      ? meta['qwenQuestions']
      : isRecord(rawInput) && Array.isArray(rawInput['questions'])
        ? rawInput['questions']
        : [];
    return {
      requestId,
      kind: 'user_question',
      createdAt: new Date().toISOString(),
      ...(typeof toolCall['title'] === 'string'
        ? { title: toolCall['title'] }
        : {}),
      questions: rawQuestions.flatMap((question, index) =>
        isRecord(question) ? [{ ...question, answerKey: String(index) }] : [],
      ),
      options,
    };
  }

  return {
    requestId,
    kind: 'permission',
    createdAt: new Date().toISOString(),
    action: {
      ...(typeof toolCall['kind'] === 'string'
        ? { type: toolCall['kind'] }
        : {}),
      ...(typeof toolCall['title'] === 'string'
        ? { title: toolCall['title'] }
        : {}),
      ...(toolCall['content'] !== undefined
        ? { content: toolCall['content'] }
        : {}),
      ...(toolCall['locations'] !== undefined
        ? { locations: toolCall['locations'] }
        : {}),
      ...(rawInput !== undefined ? { input: rawInput } : {}),
    },
    options,
  };
}

function fallbackPendingPermissionInteraction(
  requestId: string,
  options: RequestPermissionRequest['options'],
): BridgePendingInteraction {
  return {
    requestId,
    kind: 'permission',
    createdAt: new Date().toISOString(),
    action: {},
    options: pendingInteractionOptions(options),
  };
}

function artifactPayloadFields(
  artifact: Record<string, unknown>,
): SessionArtifactInput {
  return {
    title: artifact['title'] as string,
    kind: artifact['kind'] as SessionArtifactInput['kind'],
    storage: artifact['storage'] as SessionArtifactInput['storage'],
    description: artifact['description'] as string | undefined,
    workspacePath: artifact['workspacePath'] as string | undefined,
    managedId: artifact['managedId'] as string | undefined,
    url: artifact['url'] as string | undefined,
    mimeType: artifact['mimeType'] as string | undefined,
    sizeBytes: artifact['sizeBytes'] as number | undefined,
    metadata: artifact['metadata'] as SessionArtifactInput['metadata'],
    retention: artifact['retention'] as SessionArtifactInput['retention'],
    updateOnly: artifact['updateOnly'] as boolean | undefined,
  };
}

function extractCappedArtifactInputs(
  rawArtifacts: unknown[],
  limit: number,
  sessionId: string,
  source: 'tool' | 'hook',
  toInput: (artifact: Record<string, unknown>) => SessionArtifactInput,
): SessionArtifactInput[] {
  const artifacts: SessionArtifactInput[] = [];
  for (let index = 0; index < rawArtifacts.length; index++) {
    const artifact = rawArtifacts[index];
    if (!isRecord(artifact)) {
      writeStderrLine(
        `[artifacts] session=${sessionId} action=dropped reason=malformed source=${source} index=${index}`,
      );
      continue;
    }
    if (artifacts.length >= limit) {
      writeStderrLine(
        `[artifacts] session=${sessionId} action=dropped reason="artifact batch limit exceeded" source=${source} dropped=${rawArtifacts.length - index}`,
      );
      break;
    }
    artifacts.push(toInput(artifact));
  }
  return artifacts;
}

function artifactIngestionErrorReason(error: unknown): unknown {
  if (!(error instanceof Error)) {
    return String(error);
  }
  return {
    name: error.name,
    message: error.message,
    stack: error.stack?.split('\n').slice(0, 4).join('\n'),
  };
}

function extractSessionUpdateArtifacts(
  params: SessionNotification,
  updateMeta: Record<string, unknown> | undefined,
  limit: number,
  sessionId: string,
  turnId?: string,
  turnOrder?: number,
): SessionArtifactInput[] {
  const rawArtifacts = updateMeta?.['artifacts'];
  if (!Array.isArray(rawArtifacts)) {
    return [];
  }
  const update = params.update as {
    sessionUpdate?: unknown;
    status?: unknown;
    toolCallId?: unknown;
  };
  if (
    update.sessionUpdate !== 'tool_call_update' ||
    (update.status !== 'completed' &&
      update.status !== 'failed' &&
      update.status !== 'cancelled')
  ) {
    return [];
  }
  const toolCallId =
    typeof update.toolCallId === 'string' ? update.toolCallId : undefined;
  const toolName =
    typeof updateMeta?.['toolName'] === 'string'
      ? updateMeta['toolName']
      : undefined;
  return extractCappedArtifactInputs(
    rawArtifacts,
    limit,
    sessionId,
    'tool',
    (artifact) => ({
      ...artifactPayloadFields(artifact),
      source: 'tool' as const,
      ...(turnId ? { turnId } : {}),
      ...(turnOrder !== undefined ? { turnOrder } : {}),
      toolCallId,
      toolName,
    }),
  );
}

function sanitizeSessionUpdateArtifacts(
  params: SessionNotification,
  updateMeta: Record<string, unknown> | undefined,
): SessionNotification {
  if (!Array.isArray(updateMeta?.['artifacts'])) {
    return params;
  }
  const sanitizedMeta = { ...updateMeta };
  delete sanitizedMeta['artifacts'];
  const update = {
    ...(params.update as Record<string, unknown>),
    _meta: sanitizedMeta,
  } as SessionNotification['update'];
  return {
    ...params,
    update,
  };
}

function isTrustedArtifactToolUpdate(
  params: SessionNotification,
  updateMeta: Record<string, unknown> | undefined,
): boolean {
  const update = params.update as {
    sessionUpdate?: unknown;
    status?: unknown;
  };
  // ToolCallEmitter stamps _meta.toolName from the actual tool invocation. The
  // artifact payload itself is never allowed to self-declare publisher trust.
  return (
    update.sessionUpdate === 'tool_call_update' &&
    update.status === 'completed' &&
    updateMeta?.['toolName'] === PUBLISH_ARTIFACT_TOOL_NAME
  );
}

/**
 * Rethrow an FsError as a structured ACP `RequestError` so the
 * agent's RPC client sees `data.errorKind` / `data.hint` /
 * `data.status` rather than just the human-readable message.
 * Non-FsError errors are rethrown unchanged — the default ACP
 * serialization is fine for unstructured errors.
 */
function preserveFsErrorOverAcp(err: unknown): never {
  if (isFsErrorShape(err)) {
    const code = err.kind === 'parse_error' ? -32602 : -32603;
    throw new RequestError(code, err.message, {
      errorKind: err.kind,
      ...(err.hint !== undefined ? { hint: err.hint } : {}),
      ...(err.status !== undefined ? { status: err.status } : {}),
    });
  }
  throw err;
}

function preserveScheduledTaskCreateErrorOverAcp(err: unknown): never {
  if (isExistingSessionScheduledTaskCreateErrorShape(err)) {
    throw new RequestError(err.status >= 500 ? -32603 : -32602, err.message, {
      errorKind: err.code,
      status: err.status,
      hint: err.message,
    });
  }
  throw err;
}

/**
 * Translate the mediator's internal `PermissionResolution` to the
 * ACP-shaped `RequestPermissionResponse` the agent expects.
 * Voter-cancel, timeout, and session-closed all project to the same
 * `{outcome: 'cancelled'}` shape — the ACP wire frame doesn't
 * distinguish them. The audit log carries `decisionReason.type`
 * for forensic discrimination. The cancel reason also rides in
 * response `_meta` so the child can tell an unattended timeout
 * apart from a deliberate user cancel.
 */
function resolutionToAcpResponse(
  resolution: PermissionResolution,
): RequestPermissionResponse & Record<string, unknown> {
  if (resolution.kind === 'option') {
    return {
      outcome: { outcome: 'selected', optionId: resolution.optionId },
      ...(resolution.metadata ?? {}),
    };
  }
  return {
    outcome: { outcome: 'cancelled' },
    _meta: {
      [DAEMON_PERMISSION_CANCEL_REASON_META_KEY]: resolution.reason,
    },
  };
}

/**
 * Bounded buffering for ACP `extNotification` frames that arrive on
 * `BridgeClient` before the matching session has been registered in
 * `byId`. The bridge populates `byId` only AFTER `connection.newSession`
 * returns, but child initialization may fire notifications synchronously
 * before the response makes it back. Without buffering, those frames are
 * silently dropped.
 *
 * The triple bound (max sessions x max events per session x TTL)
 * caps worst-case heap retention even if a malicious / buggy child
 * spammed `extNotification` for sessionIds that never register:
 * 64 x 32 x ~200B = 400 KB total. TTL is generous (60s) so brief
 * scheduling pauses don't cause real warnings to be evicted.
 */
const MAX_EARLY_EVENT_SESSIONS = 64;
const MAX_EARLY_EVENTS_PER_SESSION = 32;
const MAX_SUGGESTION_LENGTH = 500;
const EARLY_EVENT_TTL_MS = 60_000;

// Known approval-mode ids accepted on the in-session `current_mode_update`
// demux path. An id outside this set is dropped before it fans out to SSE
// clients / the SDK reducer. Exported so the bridge's reconcile and
// snapshot-seed paths apply the same enum backstop to agent-supplied mode ids.
export const KNOWN_APPROVAL_MODES: ReadonlySet<string> = new Set(
  APPROVAL_MODES,
);

/**
 * Human-readable label for a `fs.Stats` object's kind, used in the
 * `readTextFile` "not a regular file" rejection message (BX8YO).
 * Sockets, pipes, char-devices etc. all report `size: 0` but stream
 * unbounded data; the operator wants to know which one they hit so
 * the path-mistake is obvious.
 */
function describeStatKind(stats: import('node:fs').Stats): string {
  if (stats.isDirectory()) return 'directory';
  if (stats.isSymbolicLink()) return 'symlink';
  if (stats.isCharacterDevice()) return 'character device';
  if (stats.isBlockDevice()) return 'block device';
  if (stats.isFIFO()) return 'named pipe (FIFO)';
  if (stats.isSocket()) return 'socket';
  return 'non-regular file';
}

/**
 * Extract the line range `[startLine, endLine)` (0-based) from a string
 * without allocating a per-line array. Equivalent to
 * `content.split('\n').slice(startLine, endLine).join('\n')` but
 * O(file size) string scan rather than O(file size) string + O(line
 * count) array. Matters for the partial-read path of `readTextFile`
 * where the limit is small and the file is large.
 */
function sliceLineRange(
  content: string,
  startLine: number,
  endLine: number | undefined,
): string {
  // Find the byte offset where line `startLine` begins.
  let offset = 0;
  for (let i = 0; i < startLine; i++) {
    const nl = content.indexOf('\n', offset);
    if (nl === -1) return '';
    offset = nl + 1;
  }
  if (endLine === undefined) return content.slice(offset);
  // Walk `endLine - startLine` newlines forward to find the end byte.
  let end = offset;
  const want = endLine - startLine;
  for (let i = 0; i < want; i++) {
    const nl = content.indexOf('\n', end);
    if (nl === -1) return content.slice(offset);
    end = nl + 1;
  }
  // Trim the trailing `\n` so the slice mirrors `lines.slice(...).join('\n')`.
  return content.slice(offset, end > offset ? end - 1 : end);
}

/**
 * Minimal session-entry shape `BridgeClient` reads via its
 * `resolveEntry` callback. Defined here (rather than importing the
 * factory's richer `SessionEntry`) to keep the bridge package free of
 * daemon-host session-bookkeeping types: the factory's `SessionEntry`
 * structurally satisfies this interface, so no explicit conversion
 * is required.
 *
 * Only the fields declared on this narrowed interface cross the boundary:
 * `sessionId`, `events`,
 * `clientIds`, `suspendedWorkflowApprovalRefs`, `pendingPermissionIds`,
 * `pendingInteractions`, `activePromptId`,
 * `activePromptOriginatorClientId`. New fields
 * BridgeClient grows must be added here too (and the factory's
 * `SessionEntry` is required to provide them — TS enforces the
 * structural match at the callback signature).
 */
export interface BridgeClientSessionEntry {
  sessionId: string;
  workspaceCwd: string;
  effectiveCwd: string;
  displayName?: string;
  prs?: SessionPrInfo[];
  parentSessionId?: string;
  sourceType?: string;
  sourceId?: string;
  displayNameSource?: 'auto' | 'manual';
  pendingInitialTitle?: { displayName: string; token: symbol };
  events: EventBus;
  restoreState?: BridgeSessionState;
  artifacts: SessionArtifactStore;
  artifactWorkspaceReady: boolean;
  prepareArtifactWorkspace?: () => Promise<void>;
  artifactWorkspacePreparation?: Promise<void>;
  deferredArtifactBatches: BridgeClientDeferredArtifactBatch[];
  deferredArtifactInputCount: number;
  attachments: SessionAttachmentStore;
  recordingDegraded: boolean;
  clientIds: ReadonlyMap<string, number>;
  suspendedWorkflowApprovalRefs?: ReadonlyMap<string, ReadonlySet<symbol>>;
  pendingPermissionIds: Set<string>;
  /** Pollable pending human interactions, keyed by permission request id. */
  pendingInteractions: Map<string, BridgePendingInteraction>;
  /**
   * Mid-turn user messages queued by the browser, drained here when the ACP
   * child calls the `craft/drainMidTurnQueue` ext-method. Owned by the full
   * `SessionEntry` in `bridge.ts`; surfaced on this narrowed view so
   * `extMethod` can splice it. See `SessionEntry.midTurnMessageQueue`.
   */
  midTurnMessageQueue: MidTurnQueueEntry[];
  wakeUserInputWait?: () => void;
  /**
   * Bounded ring of drained mid-turn message ids. Owned by the full
   * `SessionEntry` in `bridge.ts`; surfaced on this narrowed view so the
   * drain in `extMethod` can record what it handed to the child. See
   * `SessionEntry.settledMidTurnMessageIds`.
   */
  settledMidTurnMessageIds: string[];
  /** Drains that took messages and have not answered the child yet. */
  midTurnDrainsAnswering?: number;
  /** A send-now request held until those drains have answered. */
  sendNowAfterDrains?: () => void;
  /** Complete prompts waiting behind the currently running prompt. */
  pendingPromptList: PendingPromptEntry[];
  /** Tail of the session's prompt FIFO, including prompts not yet dispatched. */
  promptQueue?: Promise<void>;
  /**
   * True while a child-driven Goal turn is running. Set by the
   * `_qwencode/start_turn` notification and cleared by the matching
   * `_qwencode/end_turn`; OR-ed into `hasActivePrompt` summaries so
   * live-state consumers (sidebar activity, daemon status) see Goal turns
   * that never cross the bridge's `session/prompt` RPC boundary.
   */
  goalTurnActive?: boolean;
  goalTurnId?: string;
  /** Goal preempted by an RPC prompt, still owed its terminal event. */
  retiringGoalTurnId?: string;
  backgroundTurn?: BackgroundNotificationTurn;
  /** Live model-retry backoff state; cleared on terminal/clear frames. */
  retryStatus?: SessionRetryStatus;
  /** Bridge prompt that owns the child Guard wait for this FIFO. */
  todoStopGuardAwaitingQueuedPromptOwnerPromptId?: string;
  /** True while a prompt is executing for this session. */
  promptActive?: boolean;
  /** Admitted id for the prompt currently executing on this session. */
  activePromptId?: string;
  activePromptOriginatorClientId?: string;
  activePromptCanManageProjects?: boolean;
  activePromptTerminal?: { promptId: string; promise: Promise<void> };
  mcpAppCalls?: Map<string, { clientId: string; cancel: () => void }>;
  /**
   * True while the bridge drives a model roundtrip; the
   * `current_model_update` extNotification demux reads it to suppress
   * promotion during a bridge-driven change. Set on the full `SessionEntry`
   * in `bridge.ts`; surfaced here for the demux.
   */
  modelRoundtripInFlight?: boolean;
  /** A2: mirrors `modelRoundtripInFlight` for approval-mode roundtrips. */
  approvalModeRoundtripInFlight?: boolean;
  /**
   * Set while the session's channel is quarantined for a missing workspace
   * change that tightened permissions: permission requests are refused.
   */
  workspaceChangeFence?: number;
  /** Prompt id whose cancellation has already been broadcast. */
  cancelBroadcastPromptId?: string;
  closing?: boolean;
  cwdChangeEpoch?: number;
}

export interface BridgeClientDeferredArtifactBatch {
  artifacts: SessionArtifactInput[];
  options?: Parameters<SessionArtifactStore['upsertMany']>[1];
  turn: Pick<BridgeEvent, 'promptId' | 'originatorClientId'>;
}

export function hasAvailableWorkflowApprovalClient(
  entry: Pick<
    BridgeClientSessionEntry,
    'clientIds' | 'suspendedWorkflowApprovalRefs'
  >,
  clientId: string,
): boolean {
  return (
    (entry.clientIds.get(clientId) ?? 0) >
    (entry.suspendedWorkflowApprovalRefs?.get(clientId)?.size ?? 0)
  );
}

interface PreparedSessionUpdateFrames {
  frames: Array<Omit<BridgeEvent, 'id' | 'v'>>;
  artifacts: SessionArtifactInput[];
  trustedPublisher: boolean;
  turn: Pick<BridgeEvent, 'promptId' | 'originatorClientId'>;
}

function currentTurnMetadata(
  entry?: BridgeClientSessionEntry,
): Pick<BridgeEvent, 'promptId' | 'originatorClientId'> {
  const background = entry?.promptActive ? undefined : entry?.backgroundTurn;
  const promptId = background?.turnId ?? entry?.activePromptId;
  return {
    ...(promptId ? { promptId } : {}),
    ...(!background && entry?.activePromptOriginatorClientId
      ? { originatorClientId: entry.activePromptOriginatorClientId }
      : {}),
  };
}

function ownsActivePrompt(
  entry: BridgeClientSessionEntry,
  promptId: string,
): boolean {
  if (entry.workspaceChangeFence !== undefined) return false;
  if (entry.cancelBroadcastPromptId === promptId) return false;
  if (entry.closing === true) return false;
  return (
    entry.backgroundTurn?.turnId === promptId ||
    (entry.promptActive === true && entry.activePromptId === promptId)
  );
}

/**
 * Puts the messages a failed drain took back where they were, ahead of
 * anything queued while it was out.
 */
function requeueMidTurnMessages(
  queue: MidTurnQueueEntry[],
  queuedBefore: readonly MidTurnQueueEntry[],
  drained: readonly MidTurnQueueEntry[],
): void {
  const restored = new Set([...drained, ...queue]);
  const earlier = new Set(queuedBefore);
  queue.splice(
    0,
    queue.length,
    ...queuedBefore.filter((message) => restored.has(message)),
    ...queue.filter((message) => !earlier.has(message)),
  );
}

/** Removes and returns the queued messages that are not queue-only, in order. */
function takeUserMidTurnMessages(
  queue: MidTurnQueueEntry[],
): MidTurnQueueEntry[] {
  const taken = queue.filter((message) => !message.queueOnly);
  if (taken.length > 0) {
    queue.splice(
      0,
      queue.length,
      ...queue.filter((message) => message.queueOnly),
    );
  }
  return taken;
}

export function clearGoalTurn(
  entry: Pick<
    BridgeClientSessionEntry,
    'sessionId' | 'goalTurnActive' | 'goalTurnId'
  >,
  mediator: Pick<PermissionMediator, 'cancelForPrompt'>,
): void {
  const turnId = entry.goalTurnId;
  entry.goalTurnActive = false;
  delete entry.goalTurnId;
  if (turnId) mediator.cancelForPrompt(entry.sessionId, turnId);
}

/**
 * Bridge `Client` implementation — the daemon's response surface for things
 * the agent asks the client (file reads/writes, permission prompts).
 *
 * Stage 1 behavior:
 *   - `requestPermission` publishes a `permission_request` event onto the
 *     session bus and awaits the first HTTP `POST /permission/:requestId`
 *     vote (first-responder wins). When the session is cancelled or the
 *     daemon shuts down, the pending promise resolves with
 *     `{ outcome: { outcome: 'cancelled' } }` per ACP spec.
 *   - `sessionUpdate` notifications publish onto the session's EventBus; SSE
 *     subscribers (`GET /session/:id/events`) drain it.
 *   - File reads/writes proxy to local fs (daemon and agent share the host).
 *
 * Stage 1 trust model: the spawned `qwen --acp` child runs as the same user
 * as the daemon, so the file-proxy methods do NOT enforce a workspace-cwd
 * sandbox. The agent could already read or write the same files via its
 * built-in tools (e.g. shell). Restricting the bridge here would be
 * theatre. Stage 4+ remote-sandbox deployments swap this `Client` for a
 * sandbox-aware variant.
 */
export class BridgeClient implements Client {
  constructor(
    /**
     * Look up the `SessionEntry` for an ACP call. Stage 1.5 multi-
     * session on one channel means `BridgeClient` is shared across
     * many sessions, so we can't bind the entry in a closure — we
     * dispatch by the `sessionId` ACP includes in every per-session
     * notification / request. `undefined` sessionId is the fallback
     * for ACP calls that don't carry one (none expected on the
     * client surface as of this writing) and resolves to whatever
     * the channel's most-recent entry is — kept defensive to avoid
     * silent drops if ACP grows a no-sessionId call.
     */
    private readonly resolveEntry: (
      sessionId?: string,
    ) => BridgeClientSessionEntry | undefined,
    private readonly resolvePendingRestoreEvents: (
      sessionId?: string,
    ) => EventBus | undefined,
    /** The multi-client permission coordinator. Owns ALL pending +
     * resolved permission state; this client just plumbs
     * `requestPermission` into `mediator.request` and forwards
     * the resolution to the agent. Strategy dispatch and audit/emit
     * fan-out live inside the mediator.
     */
    private readonly mediator: Pick<
      PermissionMediator,
      'policy' | 'request' | 'cancelForPrompt' | 'cancelWorkflowApproval'
    >,
    /**
     * Bd1yh: wall-clock ms before `requestPermission` resolves as cancelled
     * if no client vote arrives. 0 = disabled. Forwarded directly to
     * `mediator.request`; the mediator owns the timer.
     */
    private readonly permissionTimeoutMs: number,
    /**
     * Bd1z5: per-session cap on in-flight permissions. New requests
     * past this cap resolve as cancelled with a stderr warning.
     * Infinity = disabled. The bridge keeps `entry.pendingPermissionIds`
     * as a fast cap-check index; the mediator is still the source of
     * truth for the pending registry.
     */
    private readonly maxPendingPerSession: number,
    /**
     * Optional fs injection seam. When provided, `writeTextFile` /
     * `readTextFile` delegate to this implementation instead of running
     * the inline `fs.realpath` / `fs.writeFile` / `fs.readFile` proxy
     * below. Production `qwen serve` wires a serve-side adapter
     * wrapping `WorkspaceFileSystem` here so writes get the TOCTOU +
     * symlink + trust-gate + audit machinery the inline proxy lacks.
     * Omitted by tests + Mode A in-process consumers + channels / IDE
     * companion — preserves the inline proxy behavior.
     */
    private readonly fileSystem?: BridgeFileSystem,
    /**
     * §2.3 callback: centralised `model_switched` publish through the
     * bridge factory's cache-updating helper. The BridgeClient calls
     * this instead of inlining `entry.events.publish(...)` so the
     * cache update + generation bump stays atomic in one place.
     */
    private readonly onModelPromoted?: (
      entry: BridgeClientSessionEntry,
      modelId: string,
      originatorClientId: string | undefined,
      subscriptionSignedOut?: boolean,
    ) => void,
    /**
     * §2.3 / A2 callback: centralised `approval_mode_changed` publish.
     * Called by the A2 `current_mode_update` demux when the agent
     * switches approval mode in-session (exit_plan_mode, ProceedAlways,
     * /mode). `previous` is read from the bridge state cache.
     * `planExecutionMode` is the validated non-Plan execution policy while
     * modeId is Plan; undefined outside Plan or when no valid policy is sent.
     */
    private readonly onModePromoted?: (
      entry: BridgeClientSessionEntry,
      modeId: string,
      originatorClientId: string | undefined,
      planExecutionMode?: string,
    ) => void,
    /**
     * Reverse tool channel (issue #5626, Phase 2). Resolves the
     * `sendSdkMcpMessage`-shaped sender for a client-hosted MCP server name so
     * the `qwen/control/client_mcp/message` ext-method (child → parent) can
     * deliver a JSON-RPC frame to the extension and return the response.
     * Omitted by tests / Mode A consumers — the method then rejects with
     * `methodNotFound` (no client-hosted server can exist without it).
     */
    private readonly clientMcpSender?: ClientMcpMessageSender,
    private readonly ownsSession: (sessionId: string) => boolean = () => true,
    /**
     * Optional daemon token-usage hook. Called once per model round with the
     * per-round input/output token increments read from
     * `agent_message_chunk._meta.usage` at {@link sessionUpdate} (the single
     * session/update fan-in). Wired only by the daemon host for the Daemon
     * Status token-burn chart; omitted by tests / Mode A in-process consumers.
     * `apiErrors` / `apiRetries` are the per-round model-API-error and
     * automatic-retry increments riding the same `_meta` frame (0 when the
     * round had none), for the daemon's model-API-health charts.
     */
    private readonly onTokenUsage?: (
      inputTokens: number,
      outputTokens: number,
      durationMs?: number,
      apiErrors?: number,
      apiRetries?: number,
    ) => void,
    /**
     * Daemon-host seam for the `create_sub_session` tool. Invoked from the
     * `extMethod` dispatch (a child→daemon REQUEST, so it returns a Promise the
     * child awaits) with the prompt, completion mode, and optional model/name;
     * the host spawns a sub-session and, for `'first-turn'`, returns its result.
     * Omitted by tests / Mode A / non-daemon — the method then reports
     * `methodNotFound` and the tool surfaces itself as daemon-only.
     */
    private readonly onCreateSubSession?: CreateSubSessionHandler,
    /** Request-scoped generation events are routed to a private bridge queue,
     * never to the session EventBus. */
    private readonly onGenerationEvent?: (
      sessionId: string,
      event: BridgeGenerationNotificationEvent,
    ) => void,
    /** Workspace generation events are session-less and routed to a
     * private bridge queue keyed by requestId. */
    private readonly onWorkspaceGenerationEvent?: (
      event: BridgeWorkspaceGenerationNotificationEvent,
    ) => void,
    private readonly onChannelDelivery?: ChannelDeliveryHandler,
    /** Permits pre-registration client-MCP discovery without trusting its id. */
    private readonly hasSessionSpawnInFlight: () => boolean = () => false,
    private readonly getLiveScreenContextCaptureHandler: () =>
      | LiveScreenContextCaptureHandler
      | undefined = () => undefined,
    private readonly getLiveTaskToolRequestHandler: () =>
      | LiveTaskToolRequestHandler
      | undefined = () => undefined,
    private readonly getLiveSpeakToUserHandler: () =>
      | LiveSpeakToUserHandler
      | undefined = () => undefined,
    /**
     * Managed tool guard hosted by the daemon. Kept after the Live handlers so
     * existing direct BridgeClient constructors remain source-compatible.
     */
    private readonly externalToolGuard?: ExternalToolGuardHandler,
    private readonly onActiveWork?: (snapshot: ActiveWorkSnapshotV1) => void,
    /**
     * Catalog-clock mark forwarded from the bridge factory. Invoked when a
     * child-side notification changes persisted catalog metadata the bridge
     * never sees directly (currently: automatic title updates). Trailing and
     * optional so existing direct constructors stay source-compatible.
     */
    private readonly onSessionCatalogChanged?: () => void,
    /**
     * Invoked after a child-driven Goal or background turn ends. The
     * bridge settles whatever the ending turn's last mid-turn drain missed —
     * a Goal turn owns no prompt slot, so its terminal is the only signal.
     * Trailing and optional so existing direct constructors stay
     * source-compatible.
     */
    private readonly onAutomaticTurnEnded?: (sessionId: string) => void,
    private readonly onCreateCurrentSessionScheduledTask?: CurrentSessionScheduledTaskCreateHandler,
    private readonly onBackgroundTurnStart?: (
      sessionId: string,
      turn: BackgroundNotificationTurn,
      afterPromptId?: string,
    ) => Promise<boolean>,
    /** Invoked after the child reports that it started a Goal turn. */
    private readonly onGoalTurnStart?: (sessionId: string) => void,
    private readonly onWorkflowAncestorTrust?: WorkflowAncestorTrustHandler,
    private readonly onLastUserPromptRecorded?: (
      entry: BridgeClientSessionEntry,
      timestamp: string | undefined,
    ) => Promise<void>,
    private readonly onResolveSubSessionWorkspace?: ResolveSubSessionWorkspaceHandler,
    private readonly getSameHostStagingDir?: () => string | undefined,
    private readonly onRecencyRecorded?: (
      entry: BridgeClientSessionEntry,
      timestamp: string,
    ) => void,
    private readonly onQuerySubSessions?: BridgeOptions['onQuerySubSessions'],
    private readonly onModelRouteHealth?: (
      event: ModelRouteHealthEvent,
    ) => void,
    private readonly onUpdateAutofixWatch?: BridgeOptions['onUpdateAutofixWatch'],
    private readonly onSessionReference?: BridgeOptions['onSessionReference'],
    private readonly projectManagement?: BridgeOptions['projectManagement'],
  ) {}

  private readonly subSessionQueries = new Map<string, AbortController>();

  async requestPermission(
    params: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse> {
    const entry = this.resolveEntry(params.sessionId);
    if (!entry || entry.workspaceChangeFence !== undefined) {
      return { outcome: { outcome: 'cancelled' } };
    }

    const appCallId =
      typeof params._meta?.['mcpAppCallId'] === 'string'
        ? params._meta['mcpAppCallId']
        : undefined;
    const appClientId = appCallId
      ? entry.mcpAppCalls?.get(appCallId)?.clientId
      : undefined;
    if (
      appCallId &&
      (!appClientId || appCallId !== params.toolCall?.toolCallId)
    ) {
      return { outcome: { outcome: 'cancelled' } };
    }
    const backgroundWorkflowApproval =
      !appClientId &&
      params.toolCall?._meta?.['workflowApproval'] === true &&
      params.toolCall._meta?.['backgroundWorkflowApproval'] === true;
    const explicitBackgroundTurn = backgroundWorkflowApproval
      ? undefined
      : parseBackgroundNotificationTurn(params._meta?.['backgroundTurn']);
    if (
      explicitBackgroundTurn &&
      entry.backgroundTurn?.turnId !== explicitBackgroundTurn.turnId
    ) {
      return { outcome: { outcome: 'cancelled' } };
    }
    const usesPrompt = !appClientId && !backgroundWorkflowApproval;
    const goalTurnId = usesPrompt ? params._meta?.['goalTurnId'] : undefined;
    if (
      goalTurnId !== undefined &&
      (typeof goalTurnId !== 'string' || goalTurnId !== entry.goalTurnId)
    ) {
      return { outcome: { outcome: 'cancelled' } };
    }
    const backgroundTurn =
      usesPrompt && !goalTurnId
        ? (explicitBackgroundTurn ??
          (entry.promptActive ? undefined : entry.backgroundTurn))
        : undefined;
    const permissionPromptId = usesPrompt
      ? (goalTurnId ?? backgroundTurn?.turnId ?? entry.activePromptId)
      : undefined;
    let permissionOriginator =
      appClientId ??
      (usesPrompt && !backgroundTurn && !goalTurnId
        ? entry.activePromptOriginatorClientId
        : undefined);
    const workflowOriginatorClientId =
      params._meta?.['workflowOriginatorClientId'];
    if (
      backgroundWorkflowApproval &&
      typeof workflowOriginatorClientId === 'string'
    ) {
      if (
        this.mediator.policy === 'designated' &&
        !hasAvailableWorkflowApprovalClient(entry, workflowOriginatorClientId)
      ) {
        // No permission_request is published for this one, so leave a line
        // that tells it apart from an agent-side cancel. The client id comes
        // from request meta: quote it rather than print it raw.
        writeStderrLine(
          `qwen serve: session ${entry.sessionId} cancelled a background ` +
            `workflow approval: its launching client ` +
            `${JSON.stringify(workflowOriginatorClientId.slice(0, 64))} ` +
            `is not connected.`,
        );
        return resolutionToAcpResponse({
          kind: 'cancelled',
          reason: 'agent_cancelled',
        });
      }
      permissionOriginator = workflowOriginatorClientId;
    }
    const isProjectRemoval =
      params.toolCall._meta?.['toolName'] === 'remove_project';
    const input = params.toolCall.rawInput;
    const removalId =
      isProjectRemoval && isRecord(input) && typeof input['id'] === 'string'
        ? input['id']
        : undefined;
    const removalTarget =
      removalId &&
      permissionPromptId &&
      !appClientId &&
      !backgroundTurn &&
      !goalTurnId &&
      !backgroundWorkflowApproval &&
      this.canManageProjects(entry, permissionPromptId)
        ? this.projectManagement?.bindRemovalTarget(removalId)
        : undefined;
    if (isProjectRemoval && !removalTarget) {
      return { outcome: { outcome: 'cancelled' } };
    }
    const targetIsCurrent = removalTarget?.isCurrent;
    const toolCall = removalTarget
      ? {
          ...params.toolCall,
          title: `Remove project ${JSON.stringify(removalTarget.name)}`,
          content: [
            {
              type: 'content' as const,
              content: {
                type: 'text' as const,
                text: `Remove ${JSON.stringify(removalTarget.name)} at ${JSON.stringify(removalTarget.path)} from the sidebar. The folder and its files will be kept.`,
              },
            },
          ],
        }
      : params.toolCall;
    // Reserve model permission capacity within the existing session cap.
    if (
      appClientId &&
      entry.pendingPermissionIds.size >=
        Math.min(8, Math.max(0, this.maxPendingPerSession - 1))
    ) {
      return { outcome: { outcome: 'cancelled' } };
    }

    // Bd1z5: per-session cap. Reject before issuing so we never
    // grow `pendingPermissionIds` past the limit.
    if (entry.pendingPermissionIds.size >= this.maxPendingPerSession) {
      writeStderrLine(
        `qwen serve: session ${entry.sessionId} exceeded ` +
          `maxPendingPermissionsPerSession (${this.maxPendingPerSession}) — ` +
          `resolving new permission as cancelled.`,
      );
      return { outcome: { outcome: 'cancelled' } };
    }

    // BkwQI: snapshot the option-id set the agent is offering for
    // this prompt. The mediator validates the voter's `optionId`
    // against this set so a malicious client can't forge an option
    // (e.g. `ProceedAlways*`) the agent intentionally hid.
    const offeredOptions = Array.isArray(params.options) ? params.options : [];
    const options = isProjectRemoval
      ? offeredOptions.filter(
          (option) =>
            option.optionId === 'proceed_once' || option.kind === 'reject_once',
        )
      : offeredOptions;
    const allowedOptionIds = new Set(
      options.map((o: { optionId?: unknown }) => String(o.optionId ?? '')),
    );
    allowedOptionIds.delete('');

    // Pre-flight the cancel-vote sentinel collision BEFORE publishing
    // the `permission_request` SSE event. The mediator also checks
    // defensively at issue time, but if we publish first and the
    // mediator throws, SSE subscribers see an orphan event with no
    // resolution.
    const requestId = randomUUID();
    if (allowedOptionIds.has(CANCEL_VOTE_SENTINEL)) {
      throw new CancelSentinelCollisionError(requestId, CANCEL_VOTE_SENTINEL);
    }

    // Publish AFTER the collision check so a violating agent never
    // leaves an orphan `permission_request` on the SSE bus. If the
    // bus is closed (shutdown race), bail before touching the
    // mediator. The mediator's N1 invariant (synchronous register
    // inside the Promise executor) protects against the
    // forgetSession-races-with-issue case ONLY when register runs;
    // refusing to enter the mediator on a publish-failure is the
    // symmetric defense for the publish-failure case.
    const published = entry.events.publish({
      type: 'permission_request',
      ...(permissionPromptId ? { promptId: permissionPromptId } : {}),
      data: {
        ...(backgroundTurn ? { backgroundTurn } : {}),
        requestId,
        sessionId: entry.sessionId,
        toolCall,
        options,
      },
      ...(permissionOriginator
        ? { originatorClientId: permissionOriginator }
        : {}),
    });
    if (!published) return { outcome: { outcome: 'cancelled' } };

    // Index only published requests and remove them when the mediator settles.
    let interaction: BridgePendingInteraction | undefined;
    try {
      interaction = pendingInteractionFromRequest(requestId, {
        ...params,
        toolCall,
        options,
      });
    } catch (error) {
      writeStderrLine(
        `qwen serve: failed to snapshot pending interaction ${requestId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      interaction = fallbackPendingPermissionInteraction(requestId, options);
    }
    entry.pendingPermissionIds.add(requestId);
    if (interaction) entry.pendingInteractions.set(requestId, interaction);
    try {
      const record: PermissionRequestRecord = {
        requestId,
        sessionId: entry.sessionId,
        promptId: appClientId ? appCallId : permissionPromptId,
        ...(backgroundWorkflowApproval
          ? { workflowApprovalToolCallId: params.toolCall.toolCallId }
          : {}),
        originatorClientId: permissionOriginator,
        allowedOptionIds,
        issuedAtMs: Date.now(),
      };
      const resolution = await this.mediator.request(
        record,
        this.permissionTimeoutMs,
      );
      if (
        isProjectRemoval &&
        resolution.kind === 'option' &&
        resolution.optionId === 'proceed_once' &&
        removalId &&
        targetIsCurrent &&
        permissionPromptId
      ) {
        if (
          !this.canManageProjects(entry, permissionPromptId) ||
          !targetIsCurrent()
        ) {
          return { outcome: { outcome: 'cancelled' } };
        }
        let batch = this.removalApprovals.get(entry);
        if (batch?.promptId !== permissionPromptId) {
          batch = { promptId: permissionPromptId, approvals: new Map() };
          this.removalApprovals.set(entry, batch);
        }
        batch.approvals.set(params.toolCall.toolCallId, {
          id: removalId,
          targetIsCurrent,
        });
      }
      return resolutionToAcpResponse(resolution);
    } finally {
      entry.pendingPermissionIds.delete(requestId);
      entry.pendingInteractions.delete(requestId);
    }
  }

  async sessionUpdate(params: SessionNotification): Promise<void> {
    if (this.abandonedRestoreIds.has(params.sessionId)) {
      return;
    }
    if (
      !this.ownsSession(params.sessionId) &&
      !this.inFlightRestoreIds.has(params.sessionId)
    ) {
      writeStderrLine(
        `[demux] session=${params.sessionId} type=session_update action=dropped reason=session_not_owned`,
      );
      return;
    }
    const entry = this.resolveEntry(params.sessionId);
    const events =
      entry?.events ?? this.resolvePendingRestoreEvents(params.sessionId);
    if (!events) return;
    if (
      entry?.restoreState &&
      params.update.sessionUpdate === 'config_option_update'
    ) {
      entry.restoreState.configOptions = params.update.configOptions;
    }
    const update = params.update;
    if (
      entry &&
      update.sessionUpdate === 'tool_call_update' &&
      update._meta?.['backgroundWorkflowApproval'] === true &&
      (update.status === 'completed' || update.status === 'failed')
    ) {
      this.mediator.cancelWorkflowApproval(entry.sessionId, update.toolCallId);
    }
    const prepared = this.prepareSessionUpdateFrames(params, entry);
    for (const frame of prepared.frames) {
      events.publish(frame);
    }
    // Daemon token-burn accounting for LIVE turns only (see method doc). Batch
    // load-replay routes through seedSessionUpdates, not here, so replayed
    // history never lands in the current metrics window. Wrapped so a throwing
    // injected onTokenUsage callback can't skip the critical artifact processing
    // below — metrics are optional, artifacts are not.
    try {
      this.recordLiveTokenUsage(params, entry);
    } catch {
      // Metrics callback failed; artifact processing must still run.
    }
    if (entry && prepared.artifacts.length > 0) {
      await this.upsertAndPublishArtifacts(
        entry,
        prepared.artifacts,
        {
          trustedPublisher: prepared.trustedPublisher,
        },
        prepared.turn,
      );
    }
  }

  prepareSessionUpdateFrames(
    params: SessionNotification,
    entry?: BridgeClientSessionEntry,
    source: 'live' | 'replay' = 'live',
  ): PreparedSessionUpdateFrames {
    const executionMeta = params.update._meta;
    const backgroundWorkflowApproval =
      executionMeta?.['backgroundWorkflowApproval'] === true;
    const outsideTurn =
      executionMeta?.['source'] === 'background_task_completed' ||
      backgroundWorkflowApproval;
    const backgroundTurn = backgroundWorkflowApproval
      ? undefined
      : parseBackgroundNotificationTurn(executionMeta?.['backgroundTurn']);
    const rawPromptId = executionMeta?.['promptId'];
    const metadataPromptId =
      typeof rawPromptId === 'string' && rawPromptId.length > 0
        ? rawPromptId
        : undefined;
    const explicitToolPromptId =
      params.update.sessionUpdate === 'tool_call_update'
        ? metadataPromptId
        : undefined;
    const promptId = outsideTurn
      ? undefined
      : (backgroundTurn?.turnId ??
        explicitToolPromptId ??
        entry?.activePromptId);
    const toolOriginator = executionMeta?.['originatorClientId'];
    const activeOriginator =
      (entry?.promptActive || !entry?.backgroundTurn) &&
      entry?.activePromptOriginatorClientId
        ? entry.activePromptOriginatorClientId
        : undefined;
    const toolOriginatorClientId =
      typeof toolOriginator === 'string' ? toolOriginator : undefined;
    const originatorClientId =
      outsideTurn || backgroundTurn
        ? undefined
        : explicitToolPromptId
          ? toolOriginatorClientId
          : activeOriginator;
    const turn = {
      ...(promptId ? { promptId } : {}),
      ...(originatorClientId ? { originatorClientId } : {}),
    };
    const frames: Array<Omit<BridgeEvent, 'id' | 'v'>> = [];
    // A2UI-over-MCP: tool_call_update results from an A2UI UI server carry
    // the A2UI command JSON flattened by core (EmbeddedResource -> text, the
    // application/a2ui+json mime is dropped, so detection keys off the
    // server/tool identity). Extract the commands, publish them as a separate
    // `sessionUpdate:'a2ui'` frame for renderer clients, and sanitize the
    // original tool frame so raw command JSON never reaches transcripts/SSE.
    const a2ui = extractA2uiToolUpdate(params);
    if (a2ui) {
      // One frame per surface: tool results carrying commands for multiple
      // surfaces are split so every consumer sees a single-surface frame.
      for (const surface of a2ui.surfaces) {
        frames.push({
          type: 'session_update',
          data: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'a2ui',
              a2ui: {
                surfaceId: surface.surfaceId,
                callId: a2ui.callId,
                commands: surface.commands,
              },
              _meta: { serverTimestamp: Date.now(), source: 'a2ui-bridge' },
            },
          },
          ...turn,
        });
      }
      params = a2ui.sanitizedParams;
    }
    // History replay re-emits each persisted record carrying its ORIGINAL
    // wall-clock time as an epoch-ms `timestamp` nested in `update._meta` (set
    // by the message/tool emitters). Lift it to the envelope-level
    // `serverTimestamp` so `EventBus.publish` preserves it instead of stamping
    // publish-time `Date.now()` — otherwise a resumed session renders every
    // historical message at the resume moment instead of when it was sent.
    // Live updates without such a timestamp pass no envelope `_meta` and keep
    // the EventBus `Date.now()` fallback unchanged.
    const updateMeta = (params.update as { _meta?: Record<string, unknown> })
      ._meta;
    const originalTs =
      updateMeta?.['serverTimestamp'] ?? updateMeta?.['timestamp'];
    const serverTimestamp =
      typeof originalTs === 'number' && Number.isFinite(originalTs)
        ? originalTs
        : undefined;
    // Foreground replay carries the admitted id on the user frame, not the
    // tool result. Remember it for late writes without changing the envelope.
    const orderTurnId =
      source === 'replay' &&
      params.update.sessionUpdate === 'user_message_chunk'
        ? (metadataPromptId ?? turn.promptId)
        : turn.promptId;
    const turnOrder =
      orderTurnId && entry?.artifacts
        ? entry.artifacts.resolveTurnOrder?.(orderTurnId, source)
        : undefined;
    const artifacts = entry?.artifacts
      ? extractSessionUpdateArtifacts(
          params,
          updateMeta,
          entry.artifacts.inputBatchLimit(),
          entry.sessionId,
          turn.promptId,
          turnOrder,
        )
      : [];
    const publishParams = sanitizeSessionUpdateArtifacts(params, updateMeta);
    frames.push({
      type: 'session_update',
      data: publishParams,
      ...turn,
      ...(serverTimestamp !== undefined ? { _meta: { serverTimestamp } } : {}),
    });
    return {
      frames,
      artifacts,
      trustedPublisher: isTrustedArtifactToolUpdate(params, updateMeta),
      turn,
    };
  }

  async seedSessionUpdates(
    entry: BridgeClientSessionEntry,
    updates: SessionUpdate[],
    options: { ingestArtifacts?: boolean } = {},
  ): Promise<void> {
    const frames: Array<Omit<BridgeEvent, 'id' | 'v'>> = [];
    const artifactBatches: Array<{
      artifacts: SessionArtifactInput[];
      trustedPublisher: boolean;
      turn: Pick<BridgeEvent, 'promptId' | 'originatorClientId'>;
    }> = [];
    for (const update of updates) {
      const prepared = this.prepareSessionUpdateFrames(
        { sessionId: entry.sessionId, update },
        entry,
        'replay',
      );
      frames.push(...prepared.frames);
      if (options.ingestArtifacts !== false && prepared.artifacts.length > 0) {
        artifactBatches.push({
          artifacts: prepared.artifacts,
          trustedPublisher: prepared.trustedPublisher,
          turn: prepared.turn,
        });
      }
    }
    entry.events.seedReplayEvents(frames);
    for (const batch of artifactBatches) {
      await this.upsertAndPublishArtifacts(
        entry,
        batch.artifacts,
        {
          trustedPublisher: batch.trustedPublisher,
        },
        batch.turn,
      );
    }
  }

  async ingestSessionUpdateArtifactsReady(
    entry: BridgeClientSessionEntry,
    updates: SessionUpdate[],
  ): Promise<void> {
    for (const update of updates) {
      const prepared = this.prepareSessionUpdateFrames(
        { sessionId: entry.sessionId, update },
        entry,
        'replay',
      );
      if (prepared.artifacts.length === 0) continue;
      const ingested = await this.upsertAndPublishArtifactsReady(
        entry,
        prepared.artifacts,
        { trustedPublisher: prepared.trustedPublisher },
        prepared.turn,
      );
      if (!ingested) throw new Error('Artifact ingestion failed.');
    }
  }

  async drainDeferredSessionArtifacts(
    entry: BridgeClientSessionEntry,
  ): Promise<void> {
    while (entry.deferredArtifactBatches.length > 0) {
      const batch = entry.deferredArtifactBatches[0];
      const ingested = await this.upsertAndPublishArtifactsReady(
        entry,
        batch.artifacts,
        batch.options,
        batch.turn,
      );
      if (!ingested) throw new Error('Deferred artifact ingestion failed.');
      entry.deferredArtifactBatches.shift();
      entry.deferredArtifactInputCount -= batch.artifacts.length;
    }
  }

  /**
   * Daemon token-burn accounting for LIVE model turns. Called only from
   * `sessionUpdate` (the live session/update fan-in), never from
   * `seedSessionUpdates` — so batch load-replay never lands historical usage in
   * the current metrics window. Additionally guarded on a live `entry`: a stray
   * pending-restore frame (entry not yet registered) is skipped too, so replayed
   * history can't post a phantom burn spike with no model call.
   *
   * Usage rides an otherwise-empty `agent_message_chunk` as `update._meta.usage`
   * with per-round camelCase increments; subagent frames carry their own usage
   * (tagged `parentToolCallId`) and are independent turns, so counting each
   * frame once is the correct total. `_meta`/`usage` are optional and untyped.
   */
  private recordLiveTokenUsage(
    params: SessionNotification,
    entry: BridgeClientSessionEntry | undefined,
  ): void {
    if (!this.onTokenUsage || !entry) return;
    const updateMeta = (params.update as { _meta?: Record<string, unknown> })
      ._meta;
    const usage = updateMeta?.['usage'];
    if (usage === null || typeof usage !== 'object') return;
    const inputTokens = (usage as { inputTokens?: unknown }).inputTokens;
    const outputTokens = (usage as { outputTokens?: unknown }).outputTokens;
    if (typeof inputTokens !== 'number' && typeof outputTokens !== 'number') {
      return;
    }
    // `_meta.durationMs` (the LLM API round-trip) rides the same frame, as do
    // the per-round model-API-error / auto-retry increments (absent → 0).
    const durationMs = updateMeta?.['durationMs'];
    const apiErrors = updateMeta?.['apiErrors'];
    const apiRetries = updateMeta?.['apiRetries'];
    this.onTokenUsage(
      typeof inputTokens === 'number' ? inputTokens : 0,
      typeof outputTokens === 'number' ? outputTokens : 0,
      typeof durationMs === 'number' ? durationMs : undefined,
      typeof apiErrors === 'number' ? apiErrors : 0,
      typeof apiRetries === 'number' ? apiRetries : 0,
    );
  }

  /**
   * Bounded early-event buffer. The map is scoped to this BridgeClient and
   * therefore to one channel; a stale channel cannot seed a fresh channel's
   * future session. Frames are keyed by sessionId; each entry tracks its
   * `expiresAt` for lazy TTL-based eviction in `bufferEarlyEvent`. Drained by
   * `drainEarlyEvents` whenever the bridge registers a session with a matching
   * id. See MAX_EARLY_EVENT_* constants for capacity bounds.
   */
  private readonly earlyEvents = new Map<
    string,
    {
      frames: Array<Omit<BridgeEvent, 'id' | 'v'>>;
      expiresAt: number;
    }
  >();

  /**
   * Tombstone for closed/killed session ids. Prevents late
   * `extNotification` from a dying child from leaking into the
   * early-event buffer and being replayed onto a future session
   * that reuses the same id via `session/load` or `session/resume`.
   *
   * Tombstone semantics:
   * - Marked when the bridge removes a sessionId from `byId` (kill
   *   path, channel.exited handler, closeSession).
   * - Concurrently purges any in-flight `earlyEvents[id]`.
   * - `bufferEarlyEvent` rejects tombstoned ids.
   * - `drainEarlyEvents` clears the tombstone — a fresh
   *   `createSessionEntry` for the same id is a legitimate
   *   "load/resume of a persisted session id" case.
   * - TTL = `EARLY_EVENT_TTL_MS` (60s) — same as the early-event
   *   buffer, so by the time a tombstone expires there can be no
   *   stale frame for that id anywhere in the system.
   */
  private readonly tombstonedSessionIds = new Map<string, number>();

  /** Restore ownership for `sessionUpdate` and artifact demultiplexing. */
  private readonly inFlightRestoreIds = new Set<string>();

  /**
   * Registrations allowed to buffer early extended notifications through an
   * ordinary close tombstone. This includes restores and caller-supplied-id
   * spawns, and lasts only until their ACP registration attempt settles.
   */
  private readonly inFlightSessionRegistrationIds = new Set<string>();

  /**
   * Restore ids whose caller timed out while the non-cancellable ACP request
   * continues.
   */
  private readonly abandonedRestoreIds = new Set<string>();

  finishBackgroundTurn(
    sessionId: string,
    turnId: string,
    reason: string,
  ): void {
    const entry = this.resolveEntry(sessionId);
    if (
      !entry ||
      !this.ownsSession(sessionId) ||
      entry.backgroundTurn?.turnId !== turnId
    )
      return;
    const backgroundTurn = entry.backgroundTurn;
    delete entry.backgroundTurn;
    clearSessionRetryStatus(entry);
    // The turn's own permission requests are attributed to its turnId
    // (`requestPermission`). Ending the turn must cancel them: the child has
    // stopped waiting on the RPC, and with the mediator timer disabled an
    // orphaned approval would otherwise pend for the life of the session.
    this.mediator.cancelForPrompt(sessionId, turnId);
    entry.events.publish({
      type: 'turn_complete',
      promptId: turnId,
      data: {
        sessionId,
        promptId: turnId,
        stopReason: reason,
        backgroundTurn,
      },
    });
    entry.events.publish({
      type: 'background_notification_turn_complete',
      promptId: turnId,
      data: { sessionId, reason, turnId },
    });
    this.onAutomaticTurnEnded?.(sessionId);
  }

  /**
   * Handle child->bridge ACP `extMethod` requests (calls that expect a
   * response, unlike `extNotification`). Served methods:
   * `qwen/control/client_mcp/message` (reverse tool channel),
   * `qwen/control/create-sub-session` (the `create_sub_session` tool → daemon
   * spawns a sub-session and, for `'first-turn'`, returns its first-turn
   * result), and `craft/drainMidTurnQueue`: the ACP child calls the last one
   * between tool batches to pull any messages the browser queued mid-turn. We splice the per-session
   * queue, return them to the child as the response, and — when non-empty —
   * publish a `mid_turn_message_injected` SSE frame so the browser can move
   * those messages out of its pending queue and render the immediate echo.
   * Unknown methods reject with ACP `methodNotFound` (-32601), matching
   * the SDK's
   * default for an unimplemented client surface; the child's drain caller
   * treats that as "drain unsupported" and stops asking.
   */
  async extMethod(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (method === WORKFLOW_ANCESTOR_TRUST_METHOD) {
      return this.handleWorkflowAncestorTrust(params);
    }
    if (method === '_qwencode/start_turn') {
      const sessionId = params['sessionId'];
      const turn = parseBackgroundNotificationTurn(params);
      const afterPromptId = params['afterPromptId'];
      if (
        typeof sessionId !== 'string' ||
        !this.ownsSession(sessionId) ||
        params['source'] !== 'background_notification' ||
        !turn ||
        (afterPromptId !== undefined && typeof afterPromptId !== 'string')
      )
        return { accepted: false };
      const entry = this.resolveEntry(sessionId);
      if (!entry) return { accepted: false };
      const alreadyStarted = entry.backgroundTurn?.turnId === turn.turnId;
      if (this.onBackgroundTurnStart) {
        if (!(await this.onBackgroundTurnStart(sessionId, turn, afterPromptId)))
          return { accepted: false };
      } else {
        if (
          !alreadyStarted &&
          (entry.promptActive || entry.goalTurnActive || entry.backgroundTurn)
        )
          return { accepted: false };
        entry.backgroundTurn = turn;
      }
      if (alreadyStarted) return { accepted: true };
      clearSessionRetryStatus(entry);
      entry.events.publish({
        type: 'session_update',
        promptId: turn.turnId,
        data: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: turn.label ?? turn.taskId },
            _meta: {
              source: 'background_notification_turn_started',
              qwenDiscreteMessage: true,
              backgroundTurn: turn,
            },
          },
        },
      });
      return { accepted: true };
    }
    // Reverse tool channel (issue #5626, Phase 2): the child's session
    // `McpClientManager` routes a client-hosted MCP server's
    // `sendSdkMcpMessage` UP to the parent through this method. We hand the
    // JSON-RPC `payload` to the per-WS-connection `ClientMcpRegistrar` (looked
    // up by `server` name), which carries it down the daemon WS to the
    // extension and returns the correlated response.
    if (method === SERVE_CONTROL_EXT_METHODS.clientMcpMessage) {
      return this.handleClientMcpMessage(params);
    }
    if (method === SERVE_CONTROL_EXT_METHODS.resolveSubSessionWorkspace) {
      const resolve = this.onResolveSubSessionWorkspace;
      if (!resolve) throw RequestError.methodNotFound(method);

      const callerSessionId = this.requireCallerSessionId(params);
      const workspace = params['workspace'];
      if (!isSubSessionWorkspaceSelector(workspace)) {
        throw RequestError.invalidParams(
          undefined,
          'Invalid workspace selector',
        );
      }
      const daemon = params['daemon'];
      if (daemon !== undefined && !isDaemonLinkName(daemon)) {
        throw RequestError.invalidParams(undefined, 'Invalid daemon link name');
      }
      return { ...(await resolve(callerSessionId, workspace, daemon)) };
    }
    if (
      method === SERVE_CONTROL_EXT_METHODS.querySubSessions ||
      method === SERVE_CONTROL_EXT_METHODS.cancelSubSessionQuery
    ) {
      return this.handleSubSessionQuery(method, params);
    }
    if (method === SERVE_CONTROL_EXT_METHODS.createSubSession) {
      return this.handleCreateSubSession(params);
    }
    if (method === SERVE_CONTROL_EXT_METHODS.projectOperation) {
      return this.handleProjectOperation(params);
    }
    if (method === SERVE_CONTROL_EXT_METHODS.sessionReference) {
      if (!this.onSessionReference) throw RequestError.methodNotFound(method);
      const callerSessionId = this.requireCallerSessionId(params);
      const { promptId, sessionId, workspaceGeneration, cursor } = params;
      if (
        typeof promptId !== 'string' ||
        !promptId ||
        typeof sessionId !== 'string' ||
        !sessionId ||
        sessionId.toLowerCase() === callerSessionId.toLowerCase() ||
        (workspaceGeneration !== undefined &&
          (typeof workspaceGeneration !== 'string' || !workspaceGeneration)) ||
        (cursor !== undefined &&
          (!workspaceGeneration || typeof cursor !== 'string' || !cursor))
      ) {
        throw RequestError.invalidParams(
          undefined,
          'Invalid session reference',
        );
      }
      const entry = this.resolveEntry(callerSessionId);
      const active = () =>
        entry?.sessionId === callerSessionId &&
        this.ownsSession(callerSessionId) &&
        this.resolveEntry(callerSessionId) === entry &&
        entry.activePromptId === promptId &&
        ownsActivePrompt(entry, promptId);
      if (!active()) return {};
      const result = await this.onSessionReference({
        sessionId,
        ...(workspaceGeneration ? { workspaceGeneration } : {}),
        ...(cursor ? { cursor } : {}),
      }).catch(() => undefined);
      if (!active() || !result) return {};
      if (!workspaceGeneration) {
        return 'workspaceGeneration' in result
          ? { workspaceGeneration: result.workspaceGeneration }
          : {};
      }
      return 'text' in result ? result : {};
    }
    if (
      method === SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask
    ) {
      return this.handleCreateCurrentSessionScheduledTask(params);
    }
    if (method === SERVE_CONTROL_EXT_METHODS.updateAutofixWatch) {
      if (!this.onUpdateAutofixWatch) throw RequestError.methodNotFound(method);
      const {
        callerSessionId,
        promptId,
        action,
        prUrl,
        task,
        autonomous,
        takeOver,
      } = params;
      if (
        typeof callerSessionId !== 'string' ||
        !callerSessionId ||
        !this.ownsSession(callerSessionId) ||
        typeof promptId !== 'string' ||
        !promptId ||
        (action !== 'register' && action !== 'disable') ||
        typeof prUrl !== 'string' ||
        !prUrl ||
        prUrl.length > 2048 ||
        typeof task !== 'string' ||
        !/^[0-9a-f]{12}$/.test(task) ||
        typeof autonomous !== 'boolean' ||
        (takeOver !== undefined && typeof takeOver !== 'boolean') ||
        (takeOver !== undefined && action !== 'disable')
      ) {
        throw RequestError.invalidParams(
          undefined,
          'Invalid watch registration',
        );
      }
      const entry = this.resolveEntry(callerSessionId);
      const assertCallerPromptActive = () => {
        if (
          !entry ||
          entry.sessionId !== callerSessionId ||
          this.resolveEntry(callerSessionId) !== entry ||
          !ownsActivePrompt(entry, promptId)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'The caller session does not own the active prompt',
          );
        }
      };
      assertCallerPromptActive();
      await this.onUpdateAutofixWatch({
        callerSessionId,
        action,
        prUrl,
        task,
        autonomous,
        ...(takeOver === true ? { takeOver: true } : {}),
        assertCallerPromptActive,
      });
      return { ok: true, task };
    }
    if (method === SERVE_CONTROL_EXT_METHODS.liveCaptureScreenContext) {
      return this.handleLiveScreenContextCapture(params);
    }
    if (method === SERVE_CONTROL_EXT_METHODS.liveTaskTool) {
      return this.handleLiveTaskTool(params);
    }
    if (method === SERVE_CONTROL_EXT_METHODS.liveSpeakToUser) {
      return this.handleLiveSpeakToUser(params);
    }
    if (method === SERVE_CONTROL_EXT_METHODS.channelDelivery) {
      return this.handleChannelDelivery(params);
    }
    if (method === SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare) {
      return this.handleExternalToolGuardPrepare(params);
    }
    if (method === TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD) {
      return this.handleTodoStopGuardContinuationClaim(params);
    }
    if (method === MID_TURN_GOAL_HANDOFF_METHOD) {
      const sessionId = params['sessionId'];
      if (typeof sessionId !== 'string' || !this.ownsSession(sessionId))
        return {};
      const entry = this.resolveEntry(sessionId);
      if (!entry) return {};
      // A prompt admitted during settlement can take the tail before the
      // queued correction is promoted. Keep waiting through that promotion.
      let current: Promise<void> | undefined;
      do {
        current = entry.promptQueue;
        await current;
      } while (
        entry.promptQueue !== current &&
        this.resolveEntry(sessionId) === entry
      );
      return {};
    }
    if (method !== MID_TURN_QUEUE_DRAIN_METHOD) {
      throw RequestError.methodNotFound(method);
    }
    const sessionId =
      typeof params['sessionId'] === 'string'
        ? (params['sessionId'] as string)
        : undefined;
    // The drain always carries a sessionId; without one we can't route it on a
    // multi-session channel (and `resolveEntry(undefined)` would throw there),
    // so answer with an empty drain rather than poisoning the turn.
    if (!sessionId) return { messages: [], items: [], hasQueuedPrompt: false };
    if (!this.ownsSession(sessionId)) {
      return { messages: [], items: [], hasQueuedPrompt: false };
    }
    const entry = this.resolveEntry(sessionId);
    if (!entry) return { messages: [], items: [], hasQueuedPrompt: false };
    // A turn cancelled by a permission fence takes no new input.
    if (entry.workspaceChangeFence !== undefined) {
      return { messages: [], items: [], hasQueuedPrompt: false };
    }
    const requestedPromptId = params['promptId'];
    if (
      requestedPromptId !== undefined &&
      (typeof requestedPromptId !== 'string' ||
        !ownsActivePrompt(entry, requestedPromptId) ||
        (entry.promptActive === true &&
          requestedPromptId !== entry.activePromptId))
    ) {
      return { messages: [], items: [], hasQueuedPrompt: false };
    }
    // Waiting observes the queue. Only the normal tool boundary takes and
    // acknowledges input, even if the tool is cancelled while it waits.
    if (params['waitForUserInput'] === true) {
      if (
        !entry.promptActive ||
        !requestedPromptId ||
        entry.wakeUserInputWait
      ) {
        return { available: false };
      }
      const hasInput = () =>
        entry.midTurnMessageQueue.some((item) => !item.queueOnly);
      if (!hasInput()) {
        await new Promise<void>((resolve) => {
          const wake = () => {
            clearTimeout(timer);
            delete entry.wakeUserInputWait;
            resolve();
          };
          const timer = setTimeout(wake, 30_000);
          entry.wakeUserInputWait = wake;
        });
      }
      return {
        available:
          entry.promptActive &&
          entry.activePromptId === requestedPromptId &&
          hasInput(),
      };
    }
    // The child knows which execution is draining during a prompt handoff.
    // Capture ownership before attachment I/O can yield to the next turn.
    const promptId = requestedPromptId ?? currentTurnMetadata(entry).promptId;
    const queuedBefore = [...entry.midTurnMessageQueue];
    // A send-now request that arrives while this drain resolves attachments
    // waits for its answer, so the child never sees the request ahead of a
    // drain that did not take that request's messages.
    entry.midTurnDrainsAnswering = (entry.midTurnDrainsAnswering ?? 0) + 1;
    const answered = () => {
      entry.midTurnDrainsAnswering = (entry.midTurnDrainsAnswering ?? 1) - 1;
      const sendNow = entry.sendNowAfterDrains;
      if (entry.midTurnDrainsAnswering > 0 || !sendNow) return;
      // Keep the request revocable until the drain answer is written.
      setImmediate(() => {
        if (
          entry.sendNowAfterDrains !== sendNow ||
          (entry.midTurnDrainsAnswering ?? 0) > 0
        ) {
          return;
        }
        delete entry.sendNowAfterDrains;
        sendNow();
      });
    };
    // A send-now drain takes only the user's own messages: queue-only steering
    // keeps its tool-boundary delivery and the settle path its caller drives.
    const drained =
      params['userInputOnly'] === true
        ? takeUserMidTurnMessages(entry.midTurnMessageQueue)
        : entry.midTurnMessageQueue.splice(0);
    if (drained.length > 0) {
      // Claim the ids before media I/O yields so retries and removals cannot
      // observe a drained message as neither queued nor settled.
      for (const item of drained) {
        entry.settledMidTurnMessageIds.push(item.messageId);
      }
      if (
        entry.settledMidTurnMessageIds.length >
        MID_TURN_RECONCILIATION_RING_SIZE
      ) {
        entry.settledMidTurnMessageIds.splice(
          0,
          entry.settledMidTurnMessageIds.length -
            MID_TURN_RECONCILIATION_RING_SIZE,
        );
      }
    }
    // Shared across every message in this drain: one stored attachment that
    // several queued messages reference is read and base64-encoded once
    // instead of once per message.
    const attachmentMemo = new Map<string, Promise<ContentBlock>>();
    const serializedAttachmentIds = new Set<string>();
    const items: Array<{
      messageId: string;
      displayText: string;
      content: ContentBlock[];
      queueOnly?: true;
      _meta?: Record<string, unknown>;
      attachmentReferences?: SessionAttachmentReference[];
    }> = [];
    try {
      for (const item of drained) {
        let degraded = 0;
        const planned = (item.content ?? []).filter((block) => {
          if (!isSessionAttachmentReference(block)) return true;
          if (serializedAttachmentIds.has(block.attachmentId)) {
            degraded += 1;
            return false;
          }
          serializedAttachmentIds.add(block.attachmentId);
          return true;
        });
        let resolvedBlocks: ContentBlock[];
        let attachmentReferences: SessionAttachmentReference[];
        try {
          resolvedBlocks = await entry.attachments.resolveContent(
            planned,
            attachmentMemo,
          );
          attachmentReferences = planned.filter(isSessionAttachmentReference);
        } catch (error) {
          // Only a gone/invalid reference degrades — per block, so one dead
          // reference drops itself and keeps its siblings. Any other error
          // (fd exhaustion, I/O failure) propagates instead of silently
          // destroying every message sharing the attachment.
          if (!(error instanceof SessionAttachmentReferenceError)) throw error;
          writeStderrLine(
            `[mid-turn] session=${JSON.stringify(entry.sessionId)} degraded attachment for message ${JSON.stringify(item.messageId)}: ${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
          );
          const perBlock = await entry.attachments.resolveContentDegrading(
            planned,
            attachmentMemo,
          );
          resolvedBlocks = perBlock.resolvedBlocks;
          attachmentReferences = perBlock.retainedBlocks.filter(
            isSessionAttachmentReference,
          );
          degraded += perBlock.degraded;
        }
        let content: ContentBlock[] = [
          ...(item.text ? [{ type: 'text' as const, text: item.text }] : []),
          ...resolvedBlocks,
        ];
        if (degraded > 0) content = withAttachmentDegradationMarker(content);
        items.push({
          messageId: item.messageId,
          displayText: item.text,
          content,
          ...(item.queueOnly ? { queueOnly: true } : {}),
          ...(attachmentReferences.length > 0 ? { attachmentReferences } : {}),
        });
      }
    } catch (error) {
      // Non-media resolution failure after the splice + settle above: the
      // store still holds the bytes, so hand the messages back to the queue
      // for the next drain instead of losing them, and take their ids back
      // out of the settled ring so a same-id retry is not acked as already
      // delivered.
      const requeued = new Set(drained.map((queued) => queued.messageId));
      const ring = entry.settledMidTurnMessageIds;
      const kept = ring.filter((id) => !requeued.has(id));
      ring.splice(0, ring.length, ...kept);
      requeueMidTurnMessages(entry.midTurnMessageQueue, queuedBefore, drained);
      writeStderrLine(
        `[mid-turn] session=${JSON.stringify(entry.sessionId)} drain failed, requeued ${drained.length} message(s): ${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
      );
      answered();
      throw error;
    }
    // Queue-only entries are private coordinator steering, not UI transcript.
    const echoed = drained.filter((item) => !item.queueOnly);
    const messages = drained.map((item) => item.text);
    // Structured twin of `messages` carrying any queued media blocks. The ACP
    // child prefers `items` when present and falls back to `messages`, so
    // text-only entries surface as a single text block and old children keep
    // working unchanged. References travel beside the resolved content so the
    // child can persist replay-safe metadata rather than inline bytes.
    const hasQueuedPrompt = entry.pendingPromptList.some(
      (prompt) =>
        prompt.state === 'queued' && !prompt.abortController.signal.aborted,
    );
    if (echoed.length > 0) {
      // `publish()` never throws — it returns `undefined` on a closed bus (see
      // EventBus.publish's never-throws contract: "Don't add try/catch wrappers
      // around publish()"). Capture the result instead. A dropped frame is
      // teardown-only: the child still gets the spliced messages below, but the
      // browser must recover the handoff from the reconciliation ring.
      const published = entry.events.publish({
        type: MID_TURN_MESSAGE_INJECTED_EVENT,
        ...(promptId ? { promptId } : {}),
        data: {
          sessionId: entry.sessionId,
          messages: echoed.map((item) => item.text),
          messageIds: echoed.map((item) => item.messageId),
          // Carry the structured `items` twin (content blocks per message) so
          // the browser-side echo renderer can show attached images alongside
          // the message text. Older consumers that don't read this field keep
          // working unchanged.
          items: echoed.map((item) => ({
            ...(item.content && item.content.length > 0
              ? { content: item.content }
              : {}),
          })),
        },
      });
      writeStderrLine(
        published
          ? `[mid-turn] session=${entry.sessionId} drained=${messages.length} echoed=${echoed.length} injected into running turn`
          : `[mid-turn] session=${entry.sessionId} drained=${messages.length} echoed=${echoed.length} echo frame dropped (bus closed); reconciliation required`,
      );
    }
    answered();
    return { messages, items, hasQueuedPrompt };
  }

  private async handleExternalToolGuardPrepare(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!this.externalToolGuard) {
      throw RequestError.methodNotFound(
        SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare,
      );
    }
    const sessionId = params['sessionId'];
    const promptId = params['promptId'];
    const toolCallId = params['toolCallId'];
    const toolName = params['toolName'];
    const args = params['arguments'];
    const permissionChecked = params['permissionChecked'];
    if (
      typeof sessionId !== 'string' ||
      sessionId.length === 0 ||
      (promptId !== undefined &&
        (typeof promptId !== 'string' || promptId.length === 0)) ||
      typeof toolCallId !== 'string' ||
      toolCallId.length === 0 ||
      typeof toolName !== 'string' ||
      toolName.length === 0 ||
      !isRecord(args) ||
      (permissionChecked !== undefined &&
        typeof permissionChecked !== 'boolean')
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid external tool guard request',
      );
    }
    // Context-less shell checks (subagents, cron turns, resumed background
    // agents) carry no prompt binding; they are validated by session
    // ownership alone. The host handler decides whether its policy can run
    // without a live prompt.
    const promptScoped = promptId !== undefined;
    if (!this.ownsSession(sessionId)) {
      throw RequestError.invalidParams(
        undefined,
        'External tool guard session is not owned by this connection',
      );
    }
    const entry = this.resolveEntry(sessionId);
    if (!entry || (promptScoped && !ownsActivePrompt(entry, promptId))) {
      throw RequestError.invalidParams(
        undefined,
        'External tool guard prompt is not the active prompt',
      );
    }
    const invocationCwd = params['invocationCwd'];
    const decision: unknown = await this.externalToolGuard({
      sessionId: entry.sessionId,
      ...(promptScoped ? { promptId } : {}),
      toolCallId,
      toolName,
      arguments: args,
      ...(permissionChecked === true ? { permissionChecked: true } : {}),
      effectiveCwd: entry.effectiveCwd,
      // Forwarded verbatim and explicitly untrusted: the host policy decides
      // whether it can establish this scope from state it owns.
      ...(typeof invocationCwd === 'string' && invocationCwd.length > 0
        ? { invocationCwd }
        : {}),
    });
    const currentEntry = this.resolveEntry(sessionId);
    if (
      !this.ownsSession(sessionId) ||
      currentEntry !== entry ||
      (promptScoped && !ownsActivePrompt(currentEntry, promptId))
    ) {
      throw RequestError.invalidParams(
        undefined,
        'External tool guard prompt is no longer active',
      );
    }
    return normalizeExternalToolGuardResult(decision);
  }

  private async handleWorkflowAncestorTrust(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!this.onWorkflowAncestorTrust) {
      throw RequestError.methodNotFound(WORKFLOW_ANCESTOR_TRUST_METHOD);
    }
    const request = parseWorkflowAncestorTrustRequest(params);
    if (!request) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid workflow ancestor trust request',
      );
    }
    const { sessionId, canonicalTargetDir, ancestorDirs } = request;
    const count = ancestorDirs.length;
    const denied = () => ({ v: 1, trusted: Array<boolean>(count).fill(false) });
    if (count === 0) return { v: 1, trusted: [] };
    if (!this.ownsSession(sessionId)) return denied();
    const entry = this.resolveEntry(sessionId);
    if (!entry || entry.sessionId !== sessionId) return denied();
    const { effectiveCwd, workspaceCwd } = entry;
    const cwdChangeEpoch = entry.cwdChangeEpoch ?? 0;
    const isCurrent = () =>
      this.ownsSession(sessionId) &&
      this.resolveEntry(sessionId) === entry &&
      entry.sessionId === sessionId &&
      entry.effectiveCwd === effectiveCwd &&
      entry.workspaceCwd === workspaceCwd &&
      cwdChangeEpoch % 2 === 0 &&
      (entry.cwdChangeEpoch ?? 0) === cwdChangeEpoch &&
      !entry.closing &&
      entry.workspaceChangeFence === undefined;
    if (!isCurrent()) return denied();
    try {
      if (
        (await fs.realpath(effectiveCwd)) !== canonicalTargetDir ||
        !isCurrent()
      )
        return denied();
      const decision = await this.onWorkflowAncestorTrust({
        sessionId,
        workspaceCwd,
        effectiveCwd,
        canonicalTargetDir,
        ancestorDirs,
      });
      const response: unknown = { v: 1, trusted: decision?.trusted };
      if (
        !isWorkflowAncestorTrustResponse(response, count) ||
        typeof decision.isCurrent !== 'function'
      )
        return denied();
      const decisions = [...response.trusted];
      if (
        (await fs.realpath(effectiveCwd)) !== canonicalTargetDir ||
        !isCurrent() ||
        decision.isCurrent() !== true
      )
        return denied();
      return { v: 1, trusted: decisions };
    } catch {
      return denied();
    }
  }

  private handleTodoStopGuardContinuationClaim(
    params: Record<string, unknown>,
  ): Record<string, unknown> {
    const sessionId =
      typeof params['sessionId'] === 'string' && params['sessionId'].length > 0
        ? params['sessionId']
        : undefined;
    if (!sessionId) return { claimed: false, hasQueuedPrompt: false };
    if (!this.ownsSession(sessionId)) {
      return { claimed: false, hasQueuedPrompt: false };
    }
    const entry = this.resolveEntry(sessionId);
    if (!entry) return { claimed: false, hasQueuedPrompt: false };

    const livePrompts = entry.pendingPromptList.filter(
      (prompt) => !prompt.abortController.signal.aborted,
    );
    const promptId =
      typeof params['promptId'] === 'string' && params['promptId'].length > 0
        ? params['promptId']
        : undefined;

    if (promptId) {
      const ownsRunningPrompt =
        entry.backgroundTurn?.turnId === promptId ||
        (entry.activePromptId === promptId &&
          livePrompts.some(
            (prompt) =>
              prompt.promptId === promptId && prompt.state === 'running',
          ));
      const hasCompetingRunningPrompt = livePrompts.some(
        (prompt) => prompt.promptId !== promptId && prompt.state === 'running',
      );
      if (!ownsRunningPrompt || hasCompetingRunningPrompt) {
        return { claimed: false, hasQueuedPrompt: false };
      }

      const hasQueuedPrompt = livePrompts.some(
        (prompt) => prompt.state === 'queued',
      );
      if (hasQueuedPrompt) {
        entry.todoStopGuardAwaitingQueuedPromptOwnerPromptId = promptId;
        return { claimed: false, hasQueuedPrompt: true };
      }
      if (entry.todoStopGuardAwaitingQueuedPromptOwnerPromptId === promptId) {
        delete entry.todoStopGuardAwaitingQueuedPromptOwnerPromptId;
      }
      return { claimed: true, hasQueuedPrompt: false };
    }

    if (entry.promptActive || entry.backgroundTurn || livePrompts.length > 0) {
      return { claimed: false, hasQueuedPrompt: false };
    }
    return { claimed: true, hasQueuedPrompt: false };
  }

  private async handleChannelDelivery(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!this.onChannelDelivery) {
      throw RequestError.methodNotFound(
        SERVE_CONTROL_EXT_METHODS.channelDelivery,
      );
    }
    const sessionId = params['sessionId'];
    if (
      typeof sessionId !== 'string' ||
      sessionId.length === 0 ||
      !this.ownsSession(sessionId)
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`sessionId` must name a session owned by this connection',
      );
    }
    const entry = this.resolveEntry(sessionId);
    if (!entry) {
      throw RequestError.invalidParams(undefined, 'Unknown `sessionId`');
    }
    const deliveryId = params['deliveryId'];
    const source = params['source'];
    const text = params['text'];
    if (
      !isBoundedChannelDeliveryString(deliveryId) ||
      (source !== 'prompt' && source !== 'scheduled') ||
      typeof text !== 'string' ||
      text.length > MAX_CHANNEL_DELIVERY_TEXT_CHARS
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid channel delivery request',
      );
    }
    const promptId = params['promptId'];
    const taskId = params['taskId'];
    const firedAt = params['firedAt'];
    const allowedKeys =
      source === 'prompt'
        ? new Set([
            'sessionId',
            'deliveryId',
            'source',
            'target',
            'text',
            'promptId',
          ])
        : new Set([
            'sessionId',
            'deliveryId',
            'source',
            Object.hasOwn(params, 'targets') ? 'targets' : 'target',
            'text',
            'taskId',
            'firedAt',
          ]);
    const correlationValid =
      source === 'prompt'
        ? isBoundedChannelDeliveryString(promptId) && promptId === deliveryId
        : isBoundedChannelDeliveryString(taskId) &&
          typeof firedAt === 'number' &&
          Number.isFinite(firedAt) &&
          deliveryId === `${taskId}:${firedAt}`;
    if (
      !correlationValid ||
      !Object.keys(params).every((key) => allowedKeys.has(key))
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid channel delivery correlation',
      );
    }

    const common = { sessionId, deliveryId, text };
    const origin =
      source === 'scheduled'
        ? ({
            source,
            taskId: taskId as string,
            firedAt: firedAt as number,
          } as const)
        : ({ source, promptId: promptId as string } as const);
    let info: ChannelDeliveryInfo;
    if (origin.source === 'scheduled' && Object.hasOwn(params, 'targets')) {
      const targets = params['targets'];
      if (!isScheduledDeliveryTargetList(targets)) {
        throw RequestError.invalidParams(
          undefined,
          'Invalid scheduled delivery targets',
        );
      }
      info = { ...common, ...origin, targets };
    } else {
      const target = params['target'];
      if (!isChannelDeliveryTarget(target)) {
        throw RequestError.invalidParams(
          undefined,
          'Invalid channel delivery target',
        );
      }
      info = { ...common, ...origin, target };
    }

    let result: ChannelDeliveryHostResult;
    try {
      result = normalizeChannelDeliveryHostResult(
        await this.onChannelDelivery(info),
        info,
      );
    } catch {
      result = {
        status: 'failed',
        code: 'channel_delivery_failed',
        error: 'Channel delivery failed.',
      };
    }
    const outcomes =
      result.status === 'batch' ? result.results : [{ deliveryId, ...result }];
    for (const outcome of outcomes) {
      try {
        entry.events.publish({
          type: 'channel_delivery_result',
          ...(origin.source === 'prompt' ? { promptId: origin.promptId } : {}),
          data: { sessionId, ...origin, ...outcome },
        });
      } catch {
        // Best-effort: delivery already completed.
      }
    }
    return result;
  }

  /**
   * Reverse tool channel (issue #5626, Phase 2) — answer the child's
   * `qwen/control/client_mcp/message` ext-method. The child's session
   * `McpClientManager` calls this when its agent drives a client-hosted
   * (extension) MCP server: `params` carries the advertised `server` name and
   * the JSON-RPC `payload` (initialize / tools/list / tools/call / a
   * notification). We resolve the per-WS-connection sender via the injected
   * `clientMcpSender` lookup, deliver the payload over the daemon WS, and
   * return the correlated response as `{ payload }`.
   *
   * Rejects with ACP `methodNotFound` when no `clientMcpSender` is wired (Mode
   * A / tests can't host a client MCP server), and `invalidParams` when the
   * frame is malformed or the named server is no longer hosted (e.g. the
   * extension disconnected mid-turn) — the agent's `SdkControlClientTransport`
   * surfaces that as a transport error rather than hanging.
   */
  private async handleClientMcpMessage(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!this.clientMcpSender) {
      throw RequestError.methodNotFound(
        SERVE_CONTROL_EXT_METHODS.clientMcpMessage,
      );
    }
    const server = params['server'];
    if (typeof server !== 'string' || server.length === 0) {
      throw RequestError.invalidParams(
        undefined,
        '`server` must be a non-empty string',
      );
    }
    const payload = params['payload'];
    if (payload === null || typeof payload !== 'object') {
      throw RequestError.invalidParams(
        undefined,
        '`payload` must be a JSON-RPC message object',
      );
    }
    const send = this.clientMcpSender(server);
    if (!send) {
      // The client that hosted this server is gone (WS closed / unregistered).
      throw RequestError.invalidParams(
        undefined,
        `client-hosted MCP server '${server}' is not currently connected`,
      );
    }
    const sessionId = params['sessionId'];
    if (
      sessionId !== undefined &&
      (typeof sessionId !== 'string' || sessionId.length === 0)
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`sessionId` must be a non-empty string when provided',
      );
    }
    const ownsSession =
      typeof sessionId === 'string' && this.ownsSession(sessionId);
    if (
      typeof sessionId === 'string' &&
      !ownsSession &&
      !this.hasSessionSpawnInFlight()
    ) {
      throw RequestError.invalidParams(
        undefined,
        `Session not owned by this channel: ${sessionId}`,
      );
    }
    if (typeof sessionId === 'string' && !ownsSession) {
      writeStderrLine(
        `[demux] session=${sessionId} type=client_mcp_message action=forwarded_without_session reason=session_registration_pending`,
      );
    }
    const response = await send(
      payload,
      typeof sessionId === 'string' && ownsSession ? { sessionId } : undefined,
    );
    return { payload: response as Record<string, unknown> };
  }

  /**
   * Handle the `create_sub_session` tool's request: validate, then forward to
   * the daemon-host `onCreateSubSession` callback (which spawns a fresh
   * top-level sub-session and, for `'first-turn'`, waits for its first turn and
   * returns the result). No host wired → `methodNotFound`, which the tool
   * surfaces as "daemon-only".
   */
  private async handleCreateSubSession(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!this.onCreateSubSession) {
      throw RequestError.methodNotFound(
        SERVE_CONTROL_EXT_METHODS.createSubSession,
      );
    }
    const prompt = params['prompt'];
    if (typeof prompt !== 'string' || prompt.length === 0) {
      throw RequestError.invalidParams(
        undefined,
        '`prompt` must be a non-empty string',
      );
    }
    const source = parseSessionSource(params['sourceType'], params['sourceId']);
    if ('error' in source) {
      throw RequestError.invalidParams(undefined, source.error);
    }
    if (
      source.sourceType !== undefined &&
      source.sourceType !== SCHEDULED_TASK_RUN_SOURCE_TYPE
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`sourceType` is not settable on a sub-session',
      );
    }
    const promptLimit = isScheduledTaskRunSource(source)
      ? MAX_SUB_SESSION_PROMPT_CHARS + SCHEDULED_TASK_RUN_CONTEXT_HEADROOM_CHARS
      : MAX_SUB_SESSION_PROMPT_CHARS;
    // The child is a separate process; this is a trust boundary. Without a cap
    // it can hand the daemon a multi-MB string to deserialize, copy for the
    // display name, and dispatch into a new session. Same ceiling the
    // scheduled-task REST route applies to the prompts it accepts.
    if (prompt.length > promptLimit) {
      throw RequestError.invalidParams(
        undefined,
        `\`prompt\` exceeds the ${promptLimit}-character limit`,
      );
    }
    const completion = params['completion'];
    if (completion !== 'sent' && completion !== 'first-turn') {
      throw RequestError.invalidParams(
        undefined,
        "`completion` must be 'sent' or 'first-turn'",
      );
    }
    const name = params['name'];
    if (typeof name === 'string' && name.length > MAX_SUB_SESSION_NAME_CHARS) {
      throw RequestError.invalidParams(
        undefined,
        `\`name\` exceeds the ${MAX_SUB_SESSION_NAME_CHARS}-character limit`,
      );
    }
    const callerSessionId = this.requireCallerSessionId(params);
    const workspace = params['workspace'];
    const workspaceGeneration = params['workspaceGeneration'];
    const requiresYolo = params['requiresYolo'];
    const requiresAutoMode = params['requiresAutoMode'];
    const daemon = params['daemon'];
    if (
      daemon !== undefined &&
      (!isDaemonLinkName(daemon) || workspace === undefined)
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`daemon` must be a link name and requires `workspace`',
      );
    }
    if (
      workspace !== undefined &&
      (!isSubSessionWorkspaceSelector(workspace) ||
        isScheduledTaskRunSource(source))
    ) {
      throw RequestError.invalidParams(
        undefined,
        `\`workspace\` must be a non-empty string of at most ${MAX_SUB_SESSION_WORKSPACE_CHARS} characters without control characters, and is not supported for scheduled-task runs`,
      );
    }
    if (
      workspace === undefined
        ? workspaceGeneration !== undefined
        : typeof workspaceGeneration !== 'string' ||
          workspaceGeneration.length !== 36
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Named sub-sessions require a workspace generation from approval',
      );
    }
    if (
      requiresYolo !== undefined &&
      (requiresYolo !== true || workspace === undefined)
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`requiresYolo` is only supported for named workspaces and must be true',
      );
    }
    if (
      requiresAutoMode !== undefined &&
      (requiresAutoMode !== true || workspace === undefined)
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`requiresAutoMode` is only supported for named workspaces and must be true',
      );
    }
    const sessionId = params['sessionId'];
    if (
      sessionId !== undefined &&
      (!isValidCronTaskRoutingId(sessionId) ||
        isScheduledTaskRunSource(source) ||
        params['model'] !== undefined ||
        params['name'] !== undefined)
    ) {
      throw RequestError.invalidParams(
        undefined,
        `\`sessionId\` must be a non-empty string of at most ${MAX_CRON_TASK_ROUTING_ID_LENGTH} characters without control characters, and cannot be combined with \`model\`, \`name\` or a scheduled-task run`,
      );
    }
    const model = params['model'];
    const groupId = params['groupId'];
    if (model !== undefined && !isValidCronTaskRoutingId(model)) {
      throw RequestError.invalidParams(
        undefined,
        `\`model\` must be a non-empty string of at most ${MAX_CRON_TASK_ROUTING_ID_LENGTH} characters without control characters`,
      );
    }
    if (
      groupId !== undefined &&
      (!isScheduledTaskRunSource(source) || !isValidCronTaskRoutingId(groupId))
    ) {
      throw RequestError.invalidParams(
        undefined,
        `\`groupId\` must be a non-empty string of at most ${MAX_CRON_TASK_ROUTING_ID_LENGTH} characters without control characters and is only supported for scheduled-task runs`,
      );
    }
    const isolation = params['isolation'];
    if (
      isolation !== undefined &&
      (isolation !== 'worktree' ||
        workspace !== undefined ||
        sessionId !== undefined ||
        isScheduledTaskRunSource(source))
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Only new local, unscheduled sub-sessions support isolation: "worktree".',
      );
    }
    const baseSessionId = params['baseSessionId'];
    const baseRef = params['baseRef'];
    const rawDependencies = params['dependsOnSessionIds'];
    if (
      (baseSessionId !== undefined ||
        baseRef !== undefined ||
        rawDependencies !== undefined) &&
      isolation !== 'worktree'
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`baseSessionId`, `baseRef` and `dependsOnSessionIds` require isolation: "worktree".',
      );
    }
    if (baseSessionId !== undefined && baseRef !== undefined) {
      throw RequestError.invalidParams(
        undefined,
        '`baseSessionId` and `baseRef` are mutually exclusive',
      );
    }
    if (
      baseSessionId !== undefined &&
      !isValidCronTaskRoutingId(baseSessionId)
    ) {
      throw RequestError.invalidParams(
        undefined,
        `\`baseSessionId\` must be a non-empty string of at most ${MAX_CRON_TASK_ROUTING_ID_LENGTH} characters without control characters`,
      );
    }
    if (baseRef !== undefined && !isValidSubSessionBaseRef(baseRef)) {
      throw RequestError.invalidParams(
        undefined,
        '`baseRef` must be a single Git ref or commit SHA: no leading "-", no whitespace or control characters, and no "..", "@{" or "\\"',
      );
    }
    let dependsOnSessionIds: string[] | undefined;
    if (rawDependencies !== undefined) {
      if (
        !Array.isArray(rawDependencies) ||
        rawDependencies.length === 0 ||
        rawDependencies.length > MAX_SUB_SESSION_DEPENDENCIES
      ) {
        throw RequestError.invalidParams(
          undefined,
          `\`dependsOnSessionIds\` must be a non-empty array of at most ${MAX_SUB_SESSION_DEPENDENCIES} session ids`,
        );
      }
      const ids: string[] = [];
      for (const id of rawDependencies) {
        if (!isValidCronTaskRoutingId(id)) {
          throw RequestError.invalidParams(
            undefined,
            `\`dependsOnSessionIds\` entries must be non-empty strings of at most ${MAX_CRON_TASK_ROUTING_ID_LENGTH} characters without control characters`,
          );
        }
        ids.push(id);
      }
      dependsOnSessionIds = ids;
    }
    const dependencies = mergeSubSessionDependencies(
      dependsOnSessionIds,
      typeof baseSessionId === 'string' ? baseSessionId : undefined,
    );
    if (dependencies && dependencies.length > MAX_SUB_SESSION_DEPENDENCIES) {
      throw RequestError.invalidParams(
        undefined,
        `\`dependsOnSessionIds\` plus \`baseSessionId\` exceeds the ${MAX_SUB_SESSION_DEPENDENCIES}-dependency limit after deduplication`,
      );
    }
    const result = await this.onCreateSubSession({
      prompt,
      ...(isolation === 'worktree' ? { isolation } : {}),
      ...(typeof baseSessionId === 'string' ? { baseSessionId } : {}),
      ...(typeof baseRef === 'string' ? { baseRef } : {}),
      ...(dependencies ? { dependsOnSessionIds: dependencies } : {}),
      completion,
      ...(typeof model === 'string' ? { model } : {}),
      ...(typeof groupId === 'string' ? { groupId } : {}),
      ...(typeof name === 'string' && name.length > 0 ? { name } : {}),
      ...(typeof workspace === 'string' &&
      typeof workspaceGeneration === 'string'
        ? {
            workspace,
            workspaceGeneration,
            ...(typeof daemon === 'string' ? { daemon } : {}),
            ...(requiresYolo === true ? { requiresYolo } : {}),
            ...(requiresAutoMode === true ? { requiresAutoMode } : {}),
          }
        : {}),
      ...(typeof sessionId === 'string' ? { sessionId } : {}),
      ...source,
      callerSessionId,
    });
    return {
      sessionId: result.sessionId,
      ...(result.worktreePath ? { worktreePath: result.worktreePath } : {}),
      ...(result.workspaceCwd !== undefined
        ? { workspaceCwd: result.workspaceCwd }
        : {}),
      ...(result.result !== undefined ? { result: result.result } : {}),
      ...(result.stopReason !== undefined
        ? { stopReason: result.stopReason }
        : {}),
      ...(result.parentSessionPersisted !== undefined
        ? { parentSessionPersisted: result.parentSessionPersisted }
        : {}),
      ...(result.taskId !== undefined ? { taskId: result.taskId } : {}),
    };
  }

  abortSubSessionQueries(): void {
    for (const controller of this.subSessionQueries.values())
      controller.abort();
  }

  private async handleSubSessionQuery(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!this.onQuerySubSessions) throw RequestError.methodNotFound(method);
    const callerSessionId = this.requireCallerSessionId(params);
    const { requestId, taskIds, mode, timeoutMs } = params;
    if (
      typeof requestId !== 'string' ||
      requestId.length > MAX_SUB_SESSION_TASK_ID_CHARS ||
      !requestId.trim()
    ) {
      throw RequestError.invalidParams(undefined, 'Invalid query requestId');
    }
    const key = JSON.stringify([callerSessionId, requestId]);
    if (method === SERVE_CONTROL_EXT_METHODS.cancelSubSessionQuery) {
      this.subSessionQueries.get(key)?.abort();
      return {};
    }
    if (this.subSessionQueries.has(key)) {
      throw RequestError.invalidParams(undefined, 'Duplicate query requestId');
    }
    if (this.subSessionQueries.size >= MAX_CONCURRENT_SUB_SESSION_QUERIES) {
      throw RequestError.invalidParams(
        undefined,
        'Too many concurrent sub-session queries',
      );
    }
    const controller = new AbortController();
    this.subSessionQueries.set(key, controller);
    try {
      if (
        taskIds === undefined &&
        mode === undefined &&
        timeoutMs === undefined
      ) {
        return await this.onQuerySubSessions(
          { callerSessionId },
          controller.signal,
        );
      }
      if (
        !Array.isArray(taskIds) ||
        taskIds.length < 1 ||
        taskIds.length > MAX_SUB_SESSION_QUERY_TASK_IDS ||
        !taskIds.every(
          (id): id is string =>
            typeof id === 'string' &&
            id.length <= MAX_SUB_SESSION_TASK_ID_CHARS &&
            /^\S+$/.test(id),
        ) ||
        new Set(taskIds).size !== taskIds.length ||
        (mode !== 'all' && mode !== 'any') ||
        typeof timeoutMs !== 'number' ||
        !Number.isInteger(timeoutMs) ||
        timeoutMs < 0 ||
        timeoutMs > MAX_SUB_SESSION_QUERY_TIMEOUT_MS
      ) {
        throw RequestError.invalidParams(
          undefined,
          'Invalid sub-session query',
        );
      }
      return await this.onQuerySubSessions(
        { callerSessionId, taskIds, mode, timeoutMs },
        controller.signal,
      );
    } finally {
      this.subSessionQueries.delete(key);
    }
  }

  private requireCallerSessionId(params: Record<string, unknown>): string {
    const callerSessionId = params['callerSessionId'];
    if (
      typeof callerSessionId !== 'string' ||
      callerSessionId.length === 0 ||
      !this.ownsSession(callerSessionId)
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`callerSessionId` is required and must name a session owned by this connection',
      );
    }
    return callerSessionId;
  }

  private readonly removalApprovals = new WeakMap<
    BridgeClientSessionEntry,
    {
      promptId: string;
      approvals: Map<string, { id: string; targetIsCurrent: () => boolean }>;
    }
  >();

  private canManageProjects(
    entry: BridgeClientSessionEntry,
    promptId: string,
  ): boolean {
    return (
      entry.activePromptCanManageProjects === true &&
      entry.promptActive === true &&
      entry.activePromptId === promptId &&
      entry.activePromptOriginatorClientId !== undefined &&
      entry.clientIds.has(entry.activePromptOriginatorClientId) &&
      this.ownsSession(entry.sessionId) &&
      this.resolveEntry(entry.sessionId) === entry &&
      ownsActivePrompt(entry, promptId) &&
      this.projectManagement?.available() === true
    );
  }

  private async handleProjectOperation(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const sessionId = this.requireCallerSessionId(params);
    const { promptId, operation, toolCallId } = params;
    const entry = this.resolveEntry(sessionId);
    const host = this.projectManagement;
    if (
      !host ||
      !entry ||
      typeof promptId !== 'string' ||
      !this.canManageProjects(entry, promptId)
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Project management requires an active local user prompt.',
      );
    }
    const request = parseProjectOperation(operation);
    let targetIsCurrent: (() => boolean) | undefined;
    if (request.action === 'remove') {
      const receipts = this.removalApprovals.get(entry);
      const receipt =
        typeof toolCallId === 'string' && receipts?.promptId === promptId
          ? receipts.approvals.get(toolCallId)
          : undefined;
      if (
        !receipt ||
        receipt.id !== request.id ||
        typeof toolCallId !== 'string'
      ) {
        throw RequestError.invalidParams(
          undefined,
          'Removing a project requires explicit confirmation.',
        );
      }
      receipts!.approvals.delete(toolCallId);
      targetIsCurrent = receipt.targetIsCurrent;
    }
    const originatorClientId = entry.activePromptOriginatorClientId;
    const controller = new AbortController();
    void entry.activePromptTerminal?.promise.then(() => controller.abort());
    const assertCurrent = () => {
      controller.signal.throwIfAborted();
      if (
        !this.canManageProjects(entry, promptId) ||
        (targetIsCurrent && !targetIsCurrent())
      ) {
        throw RequestError.invalidParams(
          undefined,
          'The project or caller changed. Start a new request.',
        );
      }
    };
    assertCurrent();
    const result = await host.execute(
      request,
      assertCurrent,
      controller.signal,
    );
    if (result.changed) {
      entry.events.publish({
        type: WORKSPACE_REGISTRATION_CHANGED_EVENT,
        promptId,
        originatorClientId,
        data: { sessionId },
      });
    }
    return { ...result };
  }

  private async handleCreateCurrentSessionScheduledTask(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!this.onCreateCurrentSessionScheduledTask) {
      throw RequestError.methodNotFound(
        SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask,
      );
    }
    const callerSessionId = params['callerSessionId'];
    const promptId = params['promptId'];
    const cron = params['cron'];
    const prompt = params['prompt'];
    const recurring = params['recurring'];
    if (
      typeof callerSessionId !== 'string' ||
      callerSessionId.length === 0 ||
      !this.ownsSession(callerSessionId)
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`callerSessionId` must name a session owned by this connection',
      );
    }
    if (typeof promptId !== 'string' || promptId.length === 0) {
      throw RequestError.invalidParams(
        undefined,
        '`promptId` must be a non-empty string',
      );
    }
    if (
      typeof cron !== 'string' ||
      cron.length === 0 ||
      cron.length > MAX_SCHEDULED_TASK_CRON_CHARS
    ) {
      throw RequestError.invalidParams(
        undefined,
        `\`cron\` must be a non-empty string within the ${MAX_SCHEDULED_TASK_CRON_CHARS}-character limit`,
      );
    }
    if (
      typeof prompt !== 'string' ||
      prompt.length === 0 ||
      prompt.length > MAX_SCHEDULED_TASK_PROMPT_CHARS
    ) {
      throw RequestError.invalidParams(
        undefined,
        `\`prompt\` must be non-empty and within the ${MAX_SCHEDULED_TASK_PROMPT_CHARS}-character limit`,
      );
    }
    if (typeof recurring !== 'boolean') {
      throw RequestError.invalidParams(
        undefined,
        '`recurring` must be a boolean',
      );
    }
    // Shape only: the daemon route validates the command itself with the
    // same rule `cron_create` applies.
    const gate = params['gate'];
    if (
      gate !== undefined &&
      (typeof gate !== 'string' ||
        gate.trim().length === 0 ||
        gate.length > MAX_CRON_GATE_CHARS)
    ) {
      throw RequestError.invalidParams(
        undefined,
        `\`gate\` must be a non-empty string within the ${MAX_CRON_GATE_CHARS}-character limit`,
      );
    }

    const entry = this.resolveEntry(callerSessionId);
    if (
      !entry ||
      entry.sessionId !== callerSessionId ||
      !ownsActivePrompt(entry, promptId)
    ) {
      throw RequestError.invalidParams(
        undefined,
        'The caller session does not own the active prompt',
      );
    }
    if (
      entry.parentSessionId !== undefined ||
      entry.sourceId !== undefined ||
      (entry.sourceType !== undefined && entry.sourceType !== 'default')
    ) {
      throw RequestError.invalidParams(
        undefined,
        'The caller session source cannot own a scheduled task',
      );
    }

    const result = await this.onCreateCurrentSessionScheduledTask({
      callerSessionId,
      promptId,
      cron,
      prompt,
      recurring,
      ...(gate !== undefined ? { gate } : {}),
      assertCallerPromptActive: () => {
        const currentEntry = this.resolveEntry(callerSessionId);
        if (
          currentEntry !== entry ||
          !ownsActivePrompt(currentEntry, promptId)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'The caller session no longer owns the active prompt',
          );
        }
      },
    }).catch((error: unknown) =>
      preserveScheduledTaskCreateErrorOverAcp(error),
    );
    if (
      typeof result.id !== 'string' ||
      result.id.length === 0 ||
      typeof result.cron !== 'string' ||
      result.cron.length === 0
    ) {
      throw RequestError.internalError(
        undefined,
        'Scheduled-task host returned an invalid result',
      );
    }
    return {
      id: result.id,
      cron: result.cron,
      ...(result.gate !== undefined ? { gate: result.gate } : {}),
    };
  }

  private async handleLiveScreenContextCapture(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const handler = this.getLiveScreenContextCaptureHandler();
    if (!handler) {
      throw RequestError.methodNotFound(
        SERVE_CONTROL_EXT_METHODS.liveCaptureScreenContext,
      );
    }
    const callerSessionId = params['callerSessionId'];
    if (
      typeof callerSessionId !== 'string' ||
      callerSessionId.length === 0 ||
      !this.ownsSession(callerSessionId)
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`callerSessionId` is required and must name a session owned by this connection',
      );
    }
    const result = await handler({ callerSessionId });
    if (
      result.appName.length === 0 ||
      result.appName.length > 512 ||
      (result.windowTitle !== undefined && result.windowTitle.length > 2_048) ||
      result.accessibilityText.length > MAX_LIVE_SCREEN_CONTEXT_TEXT_CHARS ||
      result.screenshotPath.length === 0 ||
      result.screenshotPath.length > 4_096
    ) {
      throw RequestError.internalError(undefined, 'Invalid Appshot result.');
    }
    return {
      appName: result.appName,
      ...(result.windowTitle ? { windowTitle: result.windowTitle } : {}),
      accessibilityText: result.accessibilityText,
      screenshotPath: result.screenshotPath,
    };
  }

  private async handleLiveTaskTool(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const handler = this.getLiveTaskToolRequestHandler();
    if (!handler) {
      throw RequestError.methodNotFound(SERVE_CONTROL_EXT_METHODS.liveTaskTool);
    }
    const callerSessionId = params['callerSessionId'];
    const name = params['name'];
    const args = params['arguments'];
    if (
      typeof callerSessionId !== 'string' ||
      callerSessionId.length === 0 ||
      !this.ownsSession(callerSessionId) ||
      typeof name !== 'string' ||
      !LIVE_TASK_TOOL_NAMES.includes(
        name as (typeof LIVE_TASK_TOOL_NAMES)[number],
      ) ||
      typeof args !== 'object' ||
      args === null ||
      Array.isArray(args)
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid Live task-tool request.',
      );
    }
    return handler({
      callerSessionId,
      name: name as (typeof LIVE_TASK_TOOL_NAMES)[number],
      arguments: args as Record<string, unknown>,
    });
  }

  private async handleLiveSpeakToUser(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const handler = this.getLiveSpeakToUserHandler();
    if (!handler) {
      throw RequestError.methodNotFound(
        SERVE_CONTROL_EXT_METHODS.liveSpeakToUser,
      );
    }
    const callerSessionId = params['callerSessionId'];
    const message = params['message'];
    if (
      typeof callerSessionId !== 'string' ||
      callerSessionId.length === 0 ||
      !this.ownsSession(callerSessionId) ||
      typeof message !== 'string' ||
      message.trim().length === 0 ||
      message.length > MAX_LIVE_SPEAK_TO_USER_MESSAGE_CHARS
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid Live speak-to-user request.',
      );
    }
    const delivered = await handler({ callerSessionId, message });
    return { accepted: delivered !== false };
  }

  /**
   * Handle child->bridge ACP `extNotification` calls. Recognized methods are
   * `qwen/notify/session/model-update`,
   * `qwen/notify/session/mode-update`,
   * `qwen/notify/session/title-update` (auto/in-process session titles),
   * `qwen/notify/session/recording-degraded`,
   * `qwen/notify/session/prompt-suggestion` (followup assist),
   * `qwen/notify/session/artifact-event` (hook artifacts),
   * `qwen/notify/session/terminal-sequence`,
   * `qwen/notify/session/pr-binding` (shell-detected `gh pr create`
   * bindings — catalog mark only, the child persists the sidecar), and
   * `_qwencode/end_turn` (background-notification and goal turns), and
   * `qwen/notify/session/mcp-changed`,
   * `qwen/notify/session/mcp-budget-event`,
   * `qwen/notify/session/mod-log` (a Mod's log line) — each translated into a
   * session-scoped SSE frame. Unknown methods are dropped silently for
   * forward-compat.
   */
  async extNotification(
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    const notificationSessionId = params['sessionId'];
    if (
      typeof notificationSessionId === 'string' &&
      this.abandonedRestoreIds.has(notificationSessionId)
    ) {
      return;
    }
    if (method === RETRY_STATUS_NOTIFICATION_METHOD) {
      const sessionId = params['sessionId'];
      if (typeof sessionId !== 'string' || !this.ownsSession(sessionId)) {
        return;
      }
      const parsed = parseRetryStatusNotification(params);
      if (!parsed) return;
      const entry = this.resolveEntry(sessionId);
      if (!entry) return;
      updateSessionRetryStatus(entry, parsed, (data) => {
        this.publishExtNotification(
          sessionId,
          RETRY_STATUS_EVENT_TYPE,
          data,
          true,
        );
      });
      return;
    }
    if (method === 'qwen/notify/session/mcp-changed') {
      const sessionId = params['sessionId'];
      if (typeof sessionId !== 'string' || !this.ownsSession(sessionId)) return;
      const entry = this.resolveEntry(sessionId);
      if (!entry) return;
      entry.events.publish({
        type: 'settings_changed',
        data: { key: 'mcp' },
      });
      return;
    }
    if (method === 'qwen/notify/session/sources-changed') {
      const sessionId = params['sessionId'];
      const revision = params['revision'];
      if (
        typeof sessionId !== 'string' ||
        typeof revision !== 'number' ||
        !Number.isSafeInteger(revision) ||
        revision < 0 ||
        !this.ownsSession(sessionId)
      )
        return;
      const entry = this.resolveEntry(sessionId);
      if (!entry) return;
      entry.events.publish({
        type: 'source_changed',
        data: { sessionId, revision },
      });
      return;
    }
    if (method === MODEL_ROUTE_HEALTH_NOTIFICATION_METHOD) {
      const event = parseModelRouteHealthNotification(params);
      if (event) {
        this.onModelRouteHealth?.(event);
      }
      return;
    }
    if (method === ACTIVE_WORK_NOTIFICATION_METHOD) {
      const snapshot = parseActiveWorkSnapshot(params);
      if (snapshot) {
        // Retain rows while a Session is registering so the bridge can apply
        // a report that races the newSession response.
        this.onActiveWork?.({
          v: ACTIVE_WORK_HEARTBEAT_VERSION,
          seq: snapshot.seq,
          sessions: snapshot.sessions.filter(
            (session) =>
              this.ownsSession(session.sessionId) ||
              this.hasSessionSpawnInFlight(),
          ),
        });
      }
      return;
    }
    if (method === '_qwencode/start_turn') {
      const sessionId = params['sessionId'];
      if (
        typeof sessionId !== 'string' ||
        sessionId.length === 0 ||
        params['source'] !== 'goal'
      ) {
        return;
      }
      const entry = this.resolveEntry(sessionId);
      if (!entry || !this.ownsSession(sessionId)) return;
      const turnId = params['turnId'];
      const goalTurnId =
        typeof turnId === 'string' && turnId.length > 0 && turnId.length <= 256
          ? turnId
          : undefined;
      if (entry.goalTurnId !== goalTurnId) clearGoalTurn(entry, this.mediator);
      clearSessionRetryStatus(entry);
      entry.goalTurnActive = true;
      entry.goalTurnId = goalTurnId;
      this.onGoalTurnStart?.(sessionId);
      return;
    }
    if (method === '_qwencode/end_turn') {
      const sessionId = params['sessionId'];
      if (typeof sessionId !== 'string' || sessionId.length === 0) return;
      const entry = this.resolveEntry(sessionId);
      if (!entry || !this.ownsSession(sessionId)) return;
      const reason = params['reason'];
      const source = params['source'];
      const turnId = params['turnId'];
      const retiringGoal =
        typeof turnId === 'string' && turnId === entry.retiringGoalTurnId;
      // A malformed Goal terminal must not pin future loads to live replay
      // or strand the queue when its turn_complete cannot be published.
      if (source === 'goal' && !retiringGoal) {
        if (turnId !== entry.goalTurnId) return;
        clearGoalTurn(entry, this.mediator);
        this.onAutomaticTurnEnded?.(sessionId);
      }
      if (
        typeof reason !== 'string' ||
        reason.length === 0 ||
        reason.length > 128 ||
        (source !== 'background_notification' && source !== 'goal')
      ) {
        return;
      }
      if (source === 'goal') {
        const promptId = params['promptId'];
        if (
          typeof promptId !== 'string' ||
          promptId.length === 0 ||
          promptId.length > 256
        ) {
          return;
        }
        if (retiringGoal) delete entry.retiringGoalTurnId;
        clearSessionRetryStatus(entry);
        entry.events.publish({
          type: 'turn_complete',
          promptId,
          data: { sessionId, stopReason: reason, promptId },
        });
        return;
      }
      if (turnId !== undefined) {
        if (
          typeof turnId !== 'string' ||
          entry.backgroundTurn?.turnId !== turnId
        )
          return;
        this.finishBackgroundTurn(sessionId, turnId, reason);
        return;
      }
      if (entry.backgroundTurn) return;
      clearSessionRetryStatus(entry);
      entry.events.publish({
        type: 'background_notification_turn_complete',
        data: { sessionId, reason },
      });
      return;
    }
    if (method === 'qwen/notify/session/generation/event') {
      const sessionId = params['sessionId'];
      const requestId = params['requestId'];
      const event = params['event'];
      if (
        params['v'] !== 1 ||
        typeof sessionId !== 'string' ||
        typeof requestId !== 'string' ||
        !event ||
        typeof event !== 'object' ||
        Array.isArray(event)
      ) {
        return;
      }
      const record = event as Record<string, unknown>;
      if (record['type'] === 'started') {
        const model = record['model'];
        const modelSource = record['modelSource'];
        if (
          typeof model !== 'string' ||
          (modelSource !== 'fast' && modelSource !== 'main')
        ) {
          return;
        }
        this.onGenerationEvent?.(sessionId, {
          type: 'started',
          requestId,
          model,
          modelSource,
        });
        return;
      }
      if (record['type'] === 'thinking') {
        this.onGenerationEvent?.(sessionId, {
          type: 'thinking',
          requestId,
        });
        return;
      }
      if (record['type'] === 'reset') {
        this.onGenerationEvent?.(sessionId, { type: 'reset', requestId });
        return;
      }
      if (record['type'] === 'delta') {
        const seq = record['seq'];
        const text = record['text'];
        if (
          typeof seq !== 'number' ||
          !Number.isSafeInteger(seq) ||
          seq < 0 ||
          typeof text !== 'string' ||
          text.length === 0
        ) {
          return;
        }
        this.onGenerationEvent?.(sessionId, {
          type: 'delta',
          requestId,
          seq,
          text,
        });
        return;
      }
      return;
    }
    if (method === 'qwen/notify/workspace/generation/event') {
      const requestId = params['requestId'];
      const event = params['event'];
      if (
        params['v'] !== 1 ||
        typeof requestId !== 'string' ||
        !event ||
        typeof event !== 'object' ||
        Array.isArray(event)
      ) {
        return;
      }
      const record = event as Record<string, unknown>;
      if (record['type'] === 'started') {
        const model = record['model'];
        const modelSource = record['modelSource'];
        if (
          typeof model !== 'string' ||
          (modelSource !== 'fast' && modelSource !== 'main')
        ) {
          return;
        }
        this.onWorkspaceGenerationEvent?.({
          type: 'started',
          requestId,
          model,
          modelSource,
        });
        return;
      }
      if (record['type'] === 'thinking') {
        this.onWorkspaceGenerationEvent?.({ type: 'thinking', requestId });
        return;
      }
      if (record['type'] === 'delta') {
        const seq = record['seq'];
        const text = record['text'];
        if (
          typeof seq !== 'number' ||
          !Number.isSafeInteger(seq) ||
          seq < 0 ||
          typeof text !== 'string' ||
          text.length === 0
        ) {
          return;
        }
        this.onWorkspaceGenerationEvent?.({
          type: 'delta',
          requestId,
          seq,
          text,
        });
        return;
      }
      return;
    }
    if (method === 'qwen/notify/session/model-update') {
      this.handleInSessionModelUpdate(params);
      return;
    }
    if (method === 'qwen/notify/session/mode-update') {
      this.handleInSessionModeUpdate(params);
      return;
    }
    if (method === 'qwen/notify/session/recency') {
      const sessionId = params['sessionId'];
      const timestamp = params['timestamp'];
      if (
        params['v'] !== 1 ||
        typeof sessionId !== 'string' ||
        typeof timestamp !== 'string' ||
        !Number.isFinite(Date.parse(timestamp)) ||
        new Date(timestamp).toISOString() !== timestamp
      )
        return;
      const entry = this.resolveEntry(sessionId);
      if (!entry || !this.ownsSession(sessionId)) return;
      this.onRecencyRecorded?.(entry, timestamp);
      this.onSessionCatalogChanged?.();
      return;
    }
    if (method === 'qwen/notify/session/last-user-prompt') {
      const sessionId = params['sessionId'];
      const timestamp = params['timestamp'];
      if (
        params['v'] !== 1 ||
        typeof sessionId !== 'string' ||
        (timestamp !== null &&
          (typeof timestamp !== 'string' ||
            !Number.isFinite(Date.parse(timestamp)) ||
            new Date(timestamp).toISOString() !== timestamp))
      )
        return;
      const entry = this.resolveEntry(sessionId);
      if (!entry || !this.ownsSession(sessionId)) return;
      try {
        await this.onLastUserPromptRecorded?.(entry, timestamp ?? undefined);
      } finally {
        this.onSessionCatalogChanged?.();
      }
      return;
    }
    if (method === 'qwen/notify/session/title-update') {
      // Child-side title updates (auto-generated titles land in the child's
      // chat recording — the bridge never sees the write) are rebroadcast as
      // the canonical `session_metadata_updated` envelope, the same event
      // manual HTTP renames publish, so clients have ONE signal for
      // "this session's name changed".
      const sessionId = params['sessionId'];
      const title = params['title'];
      if (typeof sessionId !== 'string' || typeof title !== 'string' || !title)
        return;
      const entry = this.resolveEntry(sessionId);
      if (!entry) return;
      const titleSource =
        typeof params['titleSource'] === 'string'
          ? params['titleSource']
          : undefined;
      // A manual rename held in memory outranks a late background auto title,
      // the same precedence the persist path enforces; applying it here would
      // regress the live summary until the next catalog refresh. An explicit
      // `/rename --auto` writes `titleSource: 'auto'` too, so the child marks
      // it to keep that user action from being mistaken for a background one.
      if (
        titleSource !== 'manual' &&
        entry.displayNameSource === 'manual' &&
        params['explicitRename'] !== true
      ) {
        return;
      }
      entry.pendingInitialTitle = undefined;
      entry.displayName = title;
      entry.displayNameSource = titleSource === 'manual' ? 'manual' : 'auto';
      // The child appends the automatic title as a `custom_title` record to
      // the session's JSONL — the same file the persisted catalog scan reads
      // — before notifying, so this is a daemon-observed catalog change. The
      // live-state route invalidates the catalog cache when it first exposes
      // the bumped revision, so the next full-catalog reload serves this
      // title. Mark before the SSE publish so the revision never trails the
      // client-visible event.
      this.onSessionCatalogChanged?.();
      try {
        entry.events.publish({
          type: 'session_metadata_updated',
          data: {
            sessionId,
            displayName: title,
            ...(typeof params['titleSource'] === 'string'
              ? { titleSource: params['titleSource'] }
              : {}),
          },
        });
      } catch {
        /* bus already closed */
      }
      return;
    }
    if (method === 'qwen/notify/session/pr-binding') {
      // The child persists the PR sidecar itself (the daemon never sees the
      // write); this notification only carries the catalog-clock mark so
      // version-watching clients refetch the catalog that now includes the
      // binding — the same propagation automatic title updates use. Validate
      // the payload anyway: sessionId becomes a log/lookup key and the url a
      // rendered link target on other consumers of this channel.
      const sessionId = params['sessionId'];
      const pr = params['pr'];
      if (
        params['v'] !== 1 ||
        typeof sessionId !== 'string' ||
        sessionId.length === 0 ||
        pr === null ||
        typeof pr !== 'object' ||
        Array.isArray(pr)
      ) {
        return;
      }
      const record = pr as Record<string, unknown>;
      const number = record['number'];
      const url = record['url'];
      if (
        typeof number !== 'number' ||
        !Number.isInteger(number) ||
        number <= 0 ||
        typeof url !== 'string' ||
        url.length === 0 ||
        url.length > SESSION_PR_URL_MAX_LENGTH ||
        !/^https?:\/\//i.test(url) ||
        // Mirrors the bridge's hasControlCharacter: the url lands in an
        // audit line, so control characters would forge log lines.
        Array.from(url).some((character) => {
          const code = character.charCodeAt(0);
          return code <= 31 || code === 127;
        })
      ) {
        return;
      }
      const action = params['action'];
      if (action !== undefined && action !== 'bind' && action !== 'unbind') {
        return;
      }
      const entry = this.resolveEntry(sessionId);
      if (!entry || !this.ownsSession(sessionId)) return;
      if (action === 'unbind' && entry.prs) {
        const targetCanonical = canonicalSessionPrUrl(url);
        const next = entry.prs.filter(
          (p) =>
            !(
              p.number === number &&
              canonicalSessionPrUrl(p.url) === targetCanonical
            ),
        );
        if (next.length !== entry.prs.length) {
          entry.prs = next;
          this.onSessionCatalogChanged?.();
          try {
            entry.events.publish({
              type: 'session_metadata_updated',
              data: {
                sessionId,
                ...(entry.displayName !== undefined
                  ? { displayName: entry.displayName }
                  : {}),
                prs: entry.prs,
              },
            });
          } catch {
            /* bus already closed */
          }
          return;
        }
      }
      this.onSessionCatalogChanged?.();
      return;
    }
    if (method === 'qwen/notify/session/goal-changed') {
      // The child persists the goal sidecar itself; this notification is a
      // pure catalog-clock mark so version-watching clients refetch the
      // marker — the same propagation pr-binding uses. No projection values
      // travel here: the sidecar on disk is the catalog's single source.
      const sessionId = params['sessionId'];
      if (
        params['v'] !== 1 ||
        typeof sessionId !== 'string' ||
        sessionId.length === 0
      ) {
        return;
      }
      const entry = this.resolveEntry(sessionId);
      if (!entry || !this.ownsSession(sessionId)) return;
      this.onSessionCatalogChanged?.();
      return;
    }
    if (method === 'qwen/notify/session/recording-degraded') {
      const sessionId = params['sessionId'];
      if (
        params['v'] !== 1 ||
        typeof sessionId !== 'string' ||
        sessionId.length === 0 ||
        params['reason'] !== 'write_failed'
      ) {
        writeStderrLine(
          `[demux] session=${typeof sessionId === 'string' ? sessionId : '<missing>'} type=session_recording_degraded action=dropped reason=malformed`,
        );
        return;
      }
      const entry = this.resolveEntry(sessionId);
      if (entry && !this.ownsSession(sessionId)) {
        writeStderrLine(
          `[demux] session=${sessionId} type=session_recording_degraded action=dropped reason=session_not_owned`,
        );
        return;
      }
      if (entry) entry.recordingDegraded = true;
      this.publishExtNotification(sessionId, 'session_recording_degraded', {
        sessionId,
        reason: 'write_failed',
      });
      return;
    }
    if (method === 'qwen/notify/session/mod-log') {
      const { sessionId, plugin, text } = params;
      if (
        typeof sessionId !== 'string' ||
        typeof plugin !== 'string' ||
        typeof text !== 'string' ||
        !this.ownsSession(sessionId)
      )
        return;
      this.publishExtNotification(sessionId, 'mod_log', {
        sessionId,
        plugin,
        text,
      });
      return;
    }
    if (method === 'qwen/notify/session/prompt-suggestion') {
      const sessionId = params['sessionId'];
      const suggestion = params['suggestion'];
      const promptId = params['promptId'];
      const rawSuggestions = params['suggestions'];
      const daemonPromptId = params['daemonPromptId'];
      const suggestions = Array.isArray(rawSuggestions)
        ? rawSuggestions
            .filter(
              (s): s is string =>
                typeof s === 'string' &&
                s.length > 0 &&
                s.length <= MAX_SUGGESTION_LENGTH,
            )
            .slice(0, 3)
        : [];
      const hasSuggestion = typeof suggestion === 'string' && !!suggestion;
      if (
        typeof sessionId !== 'string' ||
        typeof promptId !== 'string' ||
        (!hasSuggestion && suggestions.length === 0) ||
        (hasSuggestion && suggestion.length > MAX_SUGGESTION_LENGTH)
      ) {
        writeStderrLine(
          `[demux] session=${typeof sessionId === 'string' ? sessionId : '<missing>'} type=prompt_suggestion action=dropped reason=malformed`,
        );
        return;
      }
      const entry = this.resolveEntry(sessionId);
      if (!entry) return;
      // This child-generated promptId identifies a persisted history turn, not
      // the daemon's admitted HTTP prompt UUID. Keep it in the legacy payload
      // and do not promote it to the envelope correlation field.
      // `suggestions` (follow-up chips) is an additive field: old clients read
      // only `suggestion`, so this does not require a protocol bump.
      entry.events.publish({
        type: 'followup_suggestion',
        data: {
          sessionId,
          suggestion: hasSuggestion ? suggestion : '',
          suggestions,
          promptId,
          ...(typeof daemonPromptId === 'string' && daemonPromptId
            ? { daemonPromptId }
            : {}),
        },
      });
      return;
    }
    if (method === 'qwen/notify/session/terminal-sequence') {
      const sessionId = params['sessionId'];
      if (typeof sessionId !== 'string') return;
      const { v: _v, sessionId: _sid, ...rest } = params;
      void _v;
      void _sid;
      this.publishExtNotification(sessionId, 'terminal_sequence', rest, true);
      return;
    }
    if (method === 'qwen/notify/session/artifact-event') {
      await this.handleArtifactEvent(params);
      return;
    }
    if (method !== 'qwen/notify/session/mcp-budget-event') return;
    const sessionId = params['sessionId'];
    if (typeof sessionId !== 'string') return;
    const kind = params['kind'];
    let type: string;
    if (kind === 'budget_warning') {
      type = 'mcp_budget_warning';
    } else if (kind === 'refused_batch') {
      type = 'mcp_child_refused_batch';
    } else {
      return;
    }
    // Strip the routing fields (`v`, `sessionId`, `kind`) from the
    // outbound `data` payload — the SSE frame already carries `v` at
    // the envelope level (`EVENT_SCHEMA_VERSION`) and the session id
    // is implicit from the endpoint, so duplicating them in `data`
    // would be noise. `kind` is encoded as the frame `type`.
    const { v: _v, sessionId: _sid, kind: _kind, ...rest } = params;
    void _v;
    void _sid;
    void _kind;
    this.publishExtNotification(sessionId, type, rest);
  }

  private async handleArtifactEvent(
    params: Record<string, unknown>,
  ): Promise<void> {
    const sessionId = params['sessionId'];
    const rawArtifacts = params['artifacts'];
    if (typeof sessionId !== 'string' || !Array.isArray(rawArtifacts)) {
      writeStderrLine(
        `[demux] session=${typeof sessionId === 'string' ? sessionId : '<missing>'} type=artifact_event action=dropped reason=malformed`,
      );
      return;
    }
    if (
      !this.ownsSession(sessionId) &&
      !this.inFlightRestoreIds.has(sessionId)
    ) {
      writeStderrLine(
        `[demux] session=${sessionId} type=artifact_event action=dropped reason=session_not_owned`,
      );
      return;
    }
    const entry = this.resolveEntry(sessionId);
    if (!entry) {
      writeStderrLine(
        `[demux] session=${sessionId} type=artifact_event action=dropped reason=session_not_found`,
      );
      return;
    }
    const hookEventName =
      typeof params['hookEventName'] === 'string'
        ? params['hookEventName']
        : undefined;
    const toolName =
      typeof params['toolName'] === 'string' ? params['toolName'] : undefined;
    const toolCallId =
      typeof params['toolCallId'] === 'string'
        ? params['toolCallId']
        : undefined;
    const daemonPromptId =
      typeof params['daemonPromptId'] === 'string' &&
      params['daemonPromptId'].trim()
        ? params['daemonPromptId'].trim()
        : undefined;
    const fallbackPromptId =
      typeof params['promptId'] === 'string' && params['promptId'].trim()
        ? params['promptId'].trim()
        : undefined;
    const baseTurn = currentTurnMetadata(entry);
    // Prefer the daemon's admitted turn ID (`daemonPromptId` from invocation
    // context, then active daemon turn metadata) over the child-generated
    // history `promptId`, and never promote a child history key to the SSE
    // envelope's `promptId` correlation field.
    const envelopePromptId = daemonPromptId ?? baseTurn.promptId;
    const turnId = envelopePromptId ?? fallbackPromptId;
    const turnOrder = turnId
      ? entry.artifacts.resolveTurnOrder?.(turnId)
      : undefined;
    const turn =
      envelopePromptId === baseTurn.promptId
        ? baseTurn
        : { promptId: envelopePromptId };
    const artifacts = extractCappedArtifactInputs(
      rawArtifacts,
      entry.artifacts.inputBatchLimit(),
      entry.sessionId,
      'hook',
      (artifact) => ({
        ...artifactPayloadFields(artifact),
        source: 'hook' as const,
        ...(turnId ? { turnId } : {}),
        ...(turnOrder !== undefined ? { turnOrder } : {}),
        hookEventName,
        toolName,
        toolCallId,
      }),
    );
    await this.upsertAndPublishArtifacts(entry, artifacts, undefined, turn);
  }

  private async upsertAndPublishArtifacts(
    entry: BridgeClientSessionEntry,
    artifacts: SessionArtifactInput[],
    options?: Parameters<SessionArtifactStore['upsertMany']>[1],
    turn: Pick<BridgeEvent, 'promptId' | 'originatorClientId'> = {},
  ): Promise<void> {
    if (!entry.artifactWorkspaceReady) {
      this.deferArtifactBatch(entry, artifacts, options, turn);
      writeStderrLine(
        `[artifacts] session=${entry.sessionId} action=deferred reason=workspace_not_bound`,
      );
      return;
    }
    try {
      await entry.prepareArtifactWorkspace?.();
    } catch {
      // A failing prepare rejects the whole update and would silently drop the
      // batch; park it in the deferred queue so a later drain retries it.
      this.deferArtifactBatch(entry, artifacts, options, turn);
      writeStderrLine(
        `[artifacts] session=${entry.sessionId} action=deferred reason=workspace_prepare_failed`,
      );
      return;
    }
    await this.upsertAndPublishArtifactsReady(entry, artifacts, options, turn);
  }

  private deferArtifactBatch(
    entry: BridgeClientSessionEntry,
    artifacts: SessionArtifactInput[],
    options: Parameters<SessionArtifactStore['upsertMany']>[1] | undefined,
    turn: Pick<BridgeEvent, 'promptId' | 'originatorClientId'>,
  ): void {
    if (artifacts.length === 0) return;
    entry.deferredArtifactBatches.push({ artifacts, options, turn });
    entry.deferredArtifactInputCount += artifacts.length;
    const limit = entry.artifacts.inputBatchLimit();
    let truncated = false;
    while (entry.deferredArtifactInputCount > limit) {
      const first = entry.deferredArtifactBatches[0];
      if (!first) break;
      const overflow = entry.deferredArtifactInputCount - limit;
      if (first.artifacts.length <= overflow) {
        entry.deferredArtifactBatches.shift();
        entry.deferredArtifactInputCount -= first.artifacts.length;
      } else {
        first.artifacts = first.artifacts.slice(overflow);
        entry.deferredArtifactInputCount -= overflow;
      }
      truncated = true;
    }
    if (truncated) {
      writeStderrLine(
        `[artifacts] session=${entry.sessionId} action=deferred_truncated reason=workspace_not_bound`,
      );
    }
  }

  private async upsertAndPublishArtifactsReady(
    entry: BridgeClientSessionEntry,
    artifacts: SessionArtifactInput[],
    options?: Parameters<SessionArtifactStore['upsertMany']>[1],
    turn: Pick<BridgeEvent, 'promptId' | 'originatorClientId'> = {},
  ): Promise<boolean> {
    try {
      const result = await entry.artifacts.upsertMany(artifacts, options);
      for (const warning of result.warnings ?? []) {
        writeStderrLine(
          `[artifacts] session=${entry.sessionId} action=warning reason=${JSON.stringify(
            warning,
          )}`,
        );
      }
      this.publishArtifactChanges(entry, result.changes, turn);
      return true;
    } catch (error) {
      writeStderrLine(
        `[artifacts] session=${entry.sessionId} action=dropped reason=${JSON.stringify(
          artifactIngestionErrorReason(error),
        )}`,
      );
      return false;
    }
  }

  private publishArtifactChanges(
    entry: BridgeClientSessionEntry,
    changes: SessionArtifactChange[],
    turn: Pick<BridgeEvent, 'promptId' | 'originatorClientId'>,
  ): void {
    for (const change of changes) {
      entry.events.publish({
        type: 'artifact_changed',
        data: { sessionId: entry.sessionId, change },
        ...turn,
      });
    }
  }

  private publishExtNotification(
    sessionId: string,
    type: string,
    data: Record<string, unknown>,
    turnScoped = false,
  ): void {
    if (this.abandonedRestoreIds.has(sessionId)) {
      return;
    }
    const entry = this.resolveEntry(sessionId);
    const { promptId, ...originator } = currentTurnMetadata(entry);
    const frame: Omit<BridgeEvent, 'id' | 'v'> = {
      type,
      data,
      ...originator,
      ...(turnScoped && promptId ? { promptId } : {}),
    };
    if (entry) {
      entry.events.publish(frame);
      return;
    }
    // No entry yet — buffer for `drainEarlyEvents`. The bridge calls
    // `drainEarlyEvents` immediately after `byId.set(sessionId, entry)`
    // in `createSessionEntry`; if the session never registers (spawn
    // failure), the event is GC'd by TTL after EARLY_EVENT_TTL_MS.
    this.bufferEarlyEvent(sessionId, frame);
  }

  /**
   * Promote an in-session `current_model_update` extNotification to a
   * `model_switched` bus event. Suppressed while the bridge is driving
   * its own model roundtrip (`entry.modelRoundtripInFlight`) — there the
   * bridge publishes the authoritative `model_switched`, so promoting
   * here too would double-publish. A structured log records the decision
   * so the `dropped` case is observable.
   */
  private handleInSessionModelUpdate(params: Record<string, unknown>): void {
    const sessionId = params['sessionId'];
    const currentModelId = params['currentModelId'];
    if (typeof sessionId !== 'string' || typeof currentModelId !== 'string') {
      return;
    }
    const entry = this.resolveEntry(sessionId);
    if (!entry) {
      // No live session — a model switch only happens on an established
      // session, so unlike the MCP-budget path there is nothing to buffer.
      writeStderrLine(
        `[demux] session=${sessionId} type=current_model_update action=dropped reason=no_entry`,
      );
      return;
    }
    if (entry.modelRoundtripInFlight) {
      // Bridge owns this change and will publish model_switched itself.
      writeStderrLine(
        `[demux] session=${sessionId} type=current_model_update action=suppressed reason=bridge_roundtrip_in_flight`,
      );
      return;
    }
    if (this.onModelPromoted) {
      this.onModelPromoted(
        entry,
        currentModelId,
        entry.activePromptOriginatorClientId,
        params['subscriptionSignedOut'] === true,
      );
    } else {
      // `EventBus.publish` never throws (closed bus → undefined no-op); per
      // its documented contract we don't wrap it.
      entry.events.publish({
        type: 'model_switched',
        ...currentTurnMetadata(entry),
        data: {
          sessionId,
          modelId: currentModelId,
          ...(params['subscriptionSignedOut'] === true
            ? { subscriptionSignedOut: true }
            : {}),
        },
      });
    }
    writeStderrLine(
      `[demux] session=${sessionId} type=current_model_update action=promoted model=${currentModelId}`,
    );
  }

  /**
   * A2: promote an in-session `current_mode_update` extNotification to
   * `approval_mode_changed`. Uses the same suppression pattern as
   * `handleInSessionModelUpdate` — suppressed while the bridge is driving
   * its own approval-mode roundtrip (`entry.approvalModeRoundtripInFlight`)
   * — but diverges with two additions the model handler lacks: enum
   * validation against `KNOWN_APPROVAL_MODES`, and a legacy
   * `session_update{current_mode_update}` dual-emit for IDE companion
   * compat (transition — see §6 of the design doc), itself deduped via the
   * `legacyFrameSent` flag.
   */
  private handleInSessionModeUpdate(params: Record<string, unknown>): void {
    const sessionId = params['sessionId'];
    const currentModeId = params['currentModeId'];
    if (typeof sessionId !== 'string' || typeof currentModeId !== 'string') {
      return;
    }
    // Validate against the known approval-mode enum before it fans out.
    // `Session.setMode` guards the symmetric send path with the same set
    // ("an unknown id would call setApprovalMode(undefined), leaving the
    // permission system undefined"); this is the receive path the agent
    // can reach without that validation, so an unknown id here would
    // propagate through `approval_mode_changed` to every SSE client and
    // land in the SDK reducer's `state.approvalMode`. Keep in lockstep
    // with `Session.setMode`'s `modeMap` keys (includes `auto`).
    if (!KNOWN_APPROVAL_MODES.has(currentModeId)) {
      writeStderrLine(
        `[demux] session=${sessionId} type=current_mode_update action=dropped reason=unknown_mode mode=${currentModeId}`,
      );
      return;
    }
    const selected = params['planExecutionMode'];
    const planExecutionMode =
      currentModeId === 'plan' &&
      typeof selected === 'string' &&
      selected !== 'plan' &&
      KNOWN_APPROVAL_MODES.has(selected)
        ? selected
        : undefined;
    const entry = this.resolveEntry(sessionId);
    if (!entry) {
      writeStderrLine(
        `[demux] session=${sessionId} type=current_mode_update action=dropped reason=no_entry`,
      );
      return;
    }
    if (entry.approvalModeRoundtripInFlight) {
      writeStderrLine(
        `[demux] session=${sessionId} type=current_mode_update action=suppressed reason=bridge_roundtrip_in_flight`,
      );
      return;
    }
    if (this.onModePromoted) {
      this.onModePromoted(
        entry,
        currentModeId,
        entry.activePromptOriginatorClientId,
        planExecutionMode,
      );
    } else {
      // Fallback path (no `onModePromoted` injected — tests / non-bridge
      // consumers; production always wires the bridge callback). Mirror
      // the main path's full payload: the SDK's
      // `isApprovalModeChangedData` requires `previous` (non-empty
      // string) and `persisted` (boolean), so a `{ sessionId, next }`
      // shape fails validation and `asKnownDaemonEvent` drops the event.
      // `previous` is unavailable on this path (the cache lives on the
      // bridge's `SessionEntry`, not the demux interface), so seed it
      // with the protocol default.
      //
      // `EventBus.publish` never throws (a closed bus is a return-undefined
      // no-op and subscriber-enqueue failures are caught internally), so
      // per its documented contract we don't wrap it in try/catch.
      entry.events.publish({
        type: 'approval_mode_changed',
        ...currentTurnMetadata(entry),
        data: {
          sessionId,
          previous: 'default',
          next: currentModeId,
          persisted: false,
          ...(planExecutionMode ? { planExecutionMode } : {}),
        },
      });
    }
    // TODO(dual-emit-removal): also emit the legacy generic
    // `session_update{current_mode_update}` for one release cycle so the
    // VS Code IDE companion's existing `case 'current_mode_update'`
    // handler keeps working. Remove this block (and its tracking issue)
    // once the companion ships an `approval_mode_changed` handler.
    //
    // Skip it when the producer already sent the legacy frame itself: the
    // `exit_plan_mode` path (`Session.sendCurrentModeUpdateNotification`)
    // calls `sendUpdate` before this extNotification, which
    // `BridgeClient.sessionUpdate` already fanned onto the bus as the same
    // `session_update{current_mode_update}` frame. Dual-emitting here would
    // deliver it twice. The `setMode` path omits the flag (it has no
    // `sendUpdate`), so its dual-emit still fires.
    //
    // Use the canonical ACP-nested shape (`data.update.sessionUpdate`),
    // matching what `BridgeClient.sessionUpdate` publishes for a real
    // `current_mode_update` notification. A flat
    // `{ sessionId, sessionUpdate, currentModeId }` would (a) not be
    // recognised by the companion's standard `data.update.sessionUpdate`
    // switch, and (b) collide structurally with the real `session_update`
    // the agent already emits on the `exit_plan_mode` path — leaving two
    // incompatible shapes on the bus for one change.
    if (params['legacyFrameSent'] === true) {
      writeStderrLine(
        `[demux] session=${sessionId} type=current_mode_update action=promoted mode=${currentModeId} legacy_frame=skipped`,
      );
      return;
    }
    // `EventBus.publish` never throws (closed bus → undefined no-op); per its
    // documented contract we don't wrap it in try/catch.
    entry.events.publish({
      type: 'session_update',
      ...currentTurnMetadata(entry),
      data: {
        sessionId,
        update: {
          sessionUpdate: 'current_mode_update',
          currentModeId,
        },
      },
    });
    writeStderrLine(
      `[demux] session=${sessionId} type=current_mode_update action=promoted mode=${currentModeId}`,
    );
  }

  /**
   * Enqueue `frame` for `sessionId`. Lazy TTL sweep runs first so
   * caller doesn't pay for stale entries before deciding whether
   * the session-cap is reached. New sessionIds past
   * `MAX_EARLY_EVENT_SESSIONS` are dropped (defense against a
   * malicious / buggy child fanning out fake sessionIds); same-
   * sessionId frames past `MAX_EARLY_EVENTS_PER_SESSION` are
   * dropped to bound per-session memory.
   */
  private bufferEarlyEvent(
    sessionId: string,
    frame: Omit<BridgeEvent, 'id' | 'v'>,
  ): void {
    if (this.abandonedRestoreIds.has(sessionId)) {
      return;
    }
    const now = Date.now();
    // Drop frames for ids the bridge has already marked closed/killed.
    // Sweep + check before any other work so a malicious / buggy child
    // can't keep appending post-mortem frames against an old id. Live
    // ids that re-register (load/resume or a caller-supplied-id spawn) clear
    // their tombstone in `drainEarlyEvents`.
    //
    // Skip the tombstone check for ids currently being registered so a
    // legitimate owner can receive its ACP-call-time extended notifications.
    this.sweepExpiredTombstones(now);
    if (
      this.tombstonedSessionIds.has(sessionId) &&
      !this.inFlightSessionRegistrationIds.has(sessionId)
    ) {
      writeStderrLine(
        `qwen serve: dropping early extNotification ` +
          `for tombstoned session ${JSON.stringify(sessionId)} ` +
          `(post-close stale event)`,
      );
      return;
    }
    this.sweepExpiredEarlyEvents(now);
    let buf = this.earlyEvents.get(sessionId);
    if (!buf) {
      if (this.earlyEvents.size >= MAX_EARLY_EVENT_SESSIONS) {
        // Hitting this cap means the daemon is under notification
        // pressure from 64+ concurrent sessions — worth surfacing.
        writeStderrLine(
          `qwen serve: dropping early extNotification — ` +
            `early-event buffer at MAX_EARLY_EVENT_SESSIONS ` +
            `(${MAX_EARLY_EVENT_SESSIONS}); possible session-id fanout abuse`,
        );
        return;
      }
      buf = { frames: [], expiresAt: now + EARLY_EVENT_TTL_MS };
      this.earlyEvents.set(sessionId, buf);
    }
    if (buf.frames.length >= MAX_EARLY_EVENTS_PER_SESSION) {
      writeStderrLine(
        `qwen serve: dropping early extNotification ` +
          `for session ${JSON.stringify(sessionId)} — per-session ` +
          `cap (${MAX_EARLY_EVENTS_PER_SESSION}) reached`,
      );
      return;
    }
    buf.frames.push(frame);
  }

  private sweepExpiredEarlyEvents(now: number): void {
    for (const [sid, buf] of this.earlyEvents) {
      if (buf.expiresAt <= now) this.earlyEvents.delete(sid);
    }
  }

  private sweepExpiredTombstones(now: number): void {
    for (const [sid, expiresAt] of this.tombstonedSessionIds) {
      if (expiresAt <= now) this.tombstonedSessionIds.delete(sid);
    }
  }

  /**
   * Mark a sessionId as closed so a late `extNotification` from the
   * dying child can't leak into the early-event buffer. Bridge factory
   * calls this from every `byId.delete(sid)` site (kill path,
   * channel.exited handler, closeSession). Idempotent on already-
   * tombstoned ids — refreshes the TTL so a recently-killed id stays
   * dead long enough for any in-flight stale frames to expire.
   */
  markSessionClosed(sessionId: string): void {
    const now = Date.now();
    // Bound `tombstonedSessionIds` under session churn. On a daemon
    // that closes/kills many sessions but rarely receives
    // extNotifications, the map would grow monotonically without this
    // sweep. O(map size) but cheap (one integer compare per entry);
    // under any realistic workload the map stays small.
    this.sweepExpiredTombstones(now);
    this.tombstonedSessionIds.set(sessionId, now + EARLY_EVENT_TTL_MS);
    // Purge any frames already buffered for this id — they're now
    // stale by definition (their session is dead).
    this.earlyEvents.delete(sessionId);
  }

  /**
   * Mark a sessionId as currently being restored via `session/load` /
   * `session/resume`. While in this set, `bufferEarlyEvent` accepts
   * frames for the id even if it's tombstoned — so restore-time
   * early events from the freshly-restored child reach
   * `drainEarlyEvents` instead of being rejected by the tombstone.
   *
   * Bridge factory calls this BEFORE awaiting the ACP restore call.
   * `clearRestoreInFlight` is paired in the matching `finally` so a
   * failed restore doesn't leave a dangling allow-list entry.
   */
  markRestoreInFlight(sessionId: string): void {
    this.markSessionRegistrationInFlight(sessionId);
    this.inFlightRestoreIds.add(sessionId);
  }

  /**
   * Transfer an id from closed/abandoned ownership to a new registration
   * attempt before its ACP call starts. The in-flight allow-list is what lets
   * legitimate early notifications bypass the ordinary close tombstone until
   * `createSessionEntry` can drain them.
   */
  markSessionRegistrationInFlight(sessionId: string): void {
    this.clearAbandonedRestoreFence(sessionId);
    this.inFlightSessionRegistrationIds.add(sessionId);
  }

  /**
   * Drop the abandoned-restore fence for `sessionId`.
   *
   * The fence has no TTL and suppresses session updates, guardrail events,
   * and child notifications, so it must not outlive the abandoned attempt it
   * was raised for. The bridge clears it whenever a legitimate owner takes
   * the id — a new restore, or `createSessionEntry` registering a session
   * from any other route.
   */
  clearAbandonedRestoreFence(sessionId: string): void {
    this.abandonedRestoreIds.delete(sessionId);
  }

  /**
   * Companion to `markRestoreInFlight`. Bridge factory calls this when
   * the restore IIFE settles — after `createSessionEntry` runs
   * (success) or after the ACP restore call fails (error). Cleared to
   * prevent the Set from growing forever under high restore churn.
   */
  clearRestoreInFlight(sessionId: string): void {
    this.inFlightRestoreIds.delete(sessionId);
    this.clearSessionRegistrationInFlight(sessionId);
  }

  clearSessionRegistrationInFlight(sessionId: string): void {
    this.inFlightSessionRegistrationIds.delete(sessionId);
  }

  markRestoreAbandoned(sessionId: string): void {
    this.inFlightRestoreIds.delete(sessionId);
    this.inFlightSessionRegistrationIds.delete(sessionId);
    this.abandonedRestoreIds.add(sessionId);
    this.earlyEvents.delete(sessionId);
  }

  /**
   * Drain any frames buffered for `sessionId` onto `entry.events`.
   * Bridge calls this immediately after `byId.set(sessionId, entry)`
   * in `createSessionEntry`. The frames were captured before the
   * entry existed (e.g. MCP discovery during the child's `newSession`
   * handler), so draining them now lands them in the replay ring as
   * the FIRST events of this session.
   *
   * Public so the bridge factory can call it directly. Idempotent on
   * unknown sessionIds.
   */
  drainEarlyEvents(sessionId: string, entry: BridgeClientSessionEntry): void {
    // A fresh registration clears any tombstone for this id — this is
    // the legitimate "load/resume of a persisted session id" case.
    // Any stale pre-tombstone frame was already rejected by
    // `bufferEarlyEvent`; clearing the tombstone now means subsequent
    // notifications flow through the normal `entry.events.publish`
    // path.
    this.tombstonedSessionIds.delete(sessionId);
    const buf = this.earlyEvents.get(sessionId);
    if (!buf) return;
    for (const frame of buf.frames) {
      if (frame.type === 'session_recording_degraded') {
        entry.recordingDegraded = true;
      }
      entry.events.publish(frame);
    }
    this.earlyEvents.delete(sessionId);
  }

  async writeTextFile(
    params: WriteTextFileRequest,
  ): Promise<WriteTextFileResponse> {
    if (hasOwnMetaKey(params._meta, STAGED_WRITE_META_KEY)) {
      const stagingDir = this.getSameHostStagingDir?.();
      if (!stagingDir) {
        throw RequestError.invalidParams(
          { errorKind: 'staged_write_failed' },
          'Staged write metadata is not enabled for this client',
        );
      }
      if (params.content !== '') {
        throw RequestError.invalidParams(
          { errorKind: 'staged_write_failed' },
          'Staged write request must carry empty inline content',
        );
      }
      const rawMeta = params._meta as Record<string, unknown>;
      let stagedContent: string;
      try {
        stagedContent = await readAndUnlinkStagedPayload(
          stagingDir,
          rawMeta[STAGED_WRITE_META_KEY],
          'txt',
          STAGED_WRITE_MAX_BYTES,
        );
      } catch (err) {
        throw RequestError.invalidParams(
          { errorKind: 'staged_write_failed' },
          err instanceof Error ? err.message : String(err),
        );
      }
      const nextMeta = { ...rawMeta };
      delete nextMeta[STAGED_WRITE_META_KEY];
      params =
        Object.keys(nextMeta).length > 0
          ? { ...params, content: stagedContent, _meta: nextMeta }
          : (() => {
              const { _meta: _omitted, ...rest } = params;
              return { ...rest, content: stagedContent };
            })();
    }
    // Delegate to the injected `BridgeFileSystem` when present.
    // Production `qwen serve` wires `WorkspaceFileSystem` through a
    // serve-side adapter so writes get the trust-gate + TOCTOU +
    // symlink + `.gitignore` + audit machinery the inline proxy below
    // lacks. Tests, Mode A consumers, channels, and IDE companion
    // fall through to the inline path.
    if (this.fileSystem) {
      // Preserve FsError structure over ACP wire. Without this catch,
      // an `FsError({kind:'untrusted_workspace'})` from the adapter
      // would land at the agent with the kind/status/hint stripped.
      // See `preserveFsErrorOverAcp` for rationale.
      try {
        return await this.fileSystem.writeText(params);
      } catch (err) {
        preserveFsErrorOverAcp(err);
      }
    }
    // Stage 1 known divergence: this raw `fs.writeFile` reimplements file
    // I/O instead of delegating to core's filesystem service. The
    // user-visible scenarios where they differ:
    //   - BOM handling: this drops/re-encodes whatever the agent passed;
    //     core would preserve.
    //   - Non-UTF-8 source files: round-tripping through utf8 mangles
    //     content.
    //   - Original line endings: core preserves CRLF on Windows files;
    //     this writes whatever the agent buffered.
    // Wiring core's FileSystemService through the bridge requires
    // exposing it as a constructor dep; the cost-benefit is low for
    // Stage 1 (most agent-side tools call core directly, NOT through
    // these ACP fs methods) and Stage 2 in-process eliminates the
    // bridge fs proxy entirely. Tracked as a Stage 2 prerequisite —
    // the `BridgeFileSystem` injection addresses exactly this seam.
    //
    // BSA0D: write-then-rename so a SIGKILL / OOM mid-write doesn't
    // leave the target truncated. POSIX `rename` is atomic within the
    // same filesystem; on Windows it's atomic when the target doesn't
    // exist (we tolerate the race-on-overwrite case as a Stage 2
    // gap). The tmp file lives in the same directory so the rename
    // can't cross filesystem boundaries (which would degrade to a
    // copy + race re-emerges).
    //
    // BX8Yw: rename would replace a symlink at the target path with a
    // regular file, leaving the original symlink target unchanged
    // while the write appears successful. Resolve symlinks via
    // `realpath` first so the atomic write lands at the actual file.
    //
    // BfFvO: dangling-symlink case — `realpath` throws ENOENT when
    // the symlink's target doesn't exist. A blanket catch then
    // silently falls back to `params.path` (the symlink itself), and
    // `rename(tmp, params.path)` would replace the symlink with a
    // regular file — exactly the bug BX8Yw was supposed to fix.
    // Distinguish "path doesn't exist at all" (truly new file →
    // write through) from "dangling symlink" (symlink exists, target
    // doesn't → write through to the symlink's intended target so
    // the symlink stays a symlink and points at a fresh file).
    let realTarget = params.path;
    try {
      realTarget = await fs.realpath(params.path);
    } catch (err) {
      const code =
        err && typeof err === 'object' && 'code' in err
          ? (err as { code?: unknown }).code
          : undefined;
      if (code !== 'ENOENT') throw err;
      // realpath ENOENT can mean (a) path doesn't exist at all, or
      // (b) the path is a symlink whose target doesn't exist. Use
      // `readlink` to disambiguate. If it succeeds we've got a
      // dangling symlink → resolve its target manually so the
      // subsequent rename creates the target instead of replacing
      // the symlink.
      try {
        const linkTarget = await fs.readlink(params.path);
        realTarget = path.resolve(path.dirname(params.path), linkTarget);
      } catch {
        // readlink also failed → truly non-existent path → write
        // through to the original (it'll be created).
      }
    }
    // BX8Yp + BX9_h: temp filename must include random bytes —
    // PID+ms alone collides under `sessionScope: 'thread'` (two
    // concurrent sessions writing the same path in the same ms) AND
    // can collide between concurrent prompts in one session. Add a
    // UUID and create exclusively (`flag: 'wx'`) so any residual
    // collision fails before content is overwritten.
    const tmp = `${realTarget}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
    // BkwQW: preserve the existing target's mode bits (and owner/group
    // where possible) so editing a `0600` secret doesn't downgrade
    // it to `0644` via the process umask, and an executable file
    // doesn't lose its `+x` bit. Snapshot before write — if the
    // target doesn't exist yet, `preserveMode` stays undefined and
    // the new file gets the `0o600` default applied at the
    // `fs.writeFile` call below (NOT umask defaults — the explicit
    // `mode` argument bypasses umask for atomicity, see the `Blehd`
    // comment on `writeFile` for why).
    let preserveMode: { mode: number; uid: number; gid: number } | undefined;
    try {
      const targetStat = await fs.stat(realTarget);
      preserveMode = {
        mode: targetStat.mode & 0o7777,
        uid: targetStat.uid,
        gid: targetStat.gid,
      };
    } catch (err) {
      const code =
        err && typeof err === 'object' && 'code' in err
          ? (err as { code?: unknown }).code
          : undefined;
      if (code !== 'ENOENT') throw err;
      // New file — leave `preserveMode` undefined; the writeFile call
      // below substitutes the `0o600` default via `?? 0o600`.
    }
    try {
      // Blehd: pass `mode` to `writeFile` so the temp file is
      // CREATED with the preserved mode (atomically, via the
      // syscall's open(O_CREAT, mode)). The previous "create with
      // umask defaults → chmod after" had a window where a `0600`
      // secret-edit existed at `0644` on disk before chmod ran,
      // briefly readable by anyone with directory access. Passing
      // `mode` shrinks that window to "doesn't exist". On Windows
      // the mode bits are mostly ignored by the OS; that's fine
      // since the platform has no equivalent threat model here.
      await fs.writeFile(tmp, params.content, {
        encoding: 'utf8',
        flag: 'wx',
        mode: preserveMode?.mode ?? 0o600,
      });
      if (preserveMode) {
        // `writeFile`'s `mode` option is `mode & ~umask` on POSIX,
        // so a tight umask (e.g. operator's shell `umask 077` for
        // 0o600 default) could still drop bits we wanted preserved.
        // Belt-and-suspenders chmod brings the file to EXACTLY the
        // target's preserved mode regardless of umask interference.
        await fs.chmod(tmp, preserveMode.mode).catch(() => {
          /* chmod failed (Windows / fs without permission bits) */
        });
        // chown is owner-restricted on POSIX; non-root daemons hit
        // EPERM here. Silent ignore — preserving mode is the
        // first-order goal, ownership is a stretch goal.
        await fs.chown(tmp, preserveMode.uid, preserveMode.gid).catch(() => {
          /* expected EPERM for non-root operators */
        });
      }
      await fs.rename(tmp, realTarget);
    } catch (err) {
      // Best-effort cleanup if the write succeeded but rename failed
      // (e.g. permission change between calls). Swallow cleanup
      // errors — the original failure is the meaningful one.
      await fs.unlink(tmp).catch(() => {});
      throw err;
    }
    return {};
  }

  async readTextFile(
    params: ReadTextFileRequest,
  ): Promise<ReadTextFileResponse> {
    // Delegate to the injected `BridgeFileSystem` when present
    // (parallels the write path above). Production `qwen serve` wires
    // `WorkspaceFileSystem` adapter; tests + Mode A + channels + IDE
    // companion fall through to the inline proxy below.
    if (this.fileSystem) {
      // Preserve FsError structure over ACP wire.
      // See sibling block in `writeTextFile` for rationale.
      try {
        return await this.fileSystem.readText(params);
      } catch (err) {
        preserveFsErrorOverAcp(err);
      }
    }
    // Reject obviously-degenerate `limit` up front. Without this,
    // `sliceLineRange` hits the `end < start` path and returns an
    // unexpectedly-larger slice (or empty depending on internals).
    // ACP doesn't define semantics for limit ≤ 0, so treat as "no
    // bytes wanted".
    if (typeof params.limit === 'number' && params.limit <= 0) {
      return { content: '' };
    }
    if (
      typeof params.limit === 'number' &&
      params.limit > 0 &&
      !Number.isSafeInteger(params.limit)
    ) {
      throw RequestError.invalidParams(
        undefined,
        `\`limit\` must be a positive integer, got ${params.limit}`,
      );
    }
    if (
      typeof params.line === 'number' &&
      params.line > 0 &&
      !Number.isSafeInteger(params.line)
    ) {
      throw RequestError.invalidParams(
        undefined,
        `\`line\` must be a positive integer, got ${params.line}`,
      );
    }
    // BSA0E: cap the file size we'll buffer into RSS at 100 MiB so a
    // request like `{ line: 1, limit: 10 }` against a 500 MB log
    // doesn't cost the daemon 500 MB of memory just to return 10
    // lines. Stage 2's in-process refactor will replace this proxy
    // with a streaming readline implementation that stops at the
    // requested range; until then the cap is the cheapest defense.
    //
    // BX8YO: also reject non-regular files. Character devices, named
    // pipes (FIFOs), procfs / sysfs entries, sockets etc. can report
    // `stats.size === 0` while producing unbounded data on read, so
    // a size-only cap doesn't protect against `/dev/zero` /
    // `/dev/urandom` / `/proc/kcore`-style inputs. ACP's contract
    // for `readTextFile` is "regular file"; everything else is an
    // operator-supplied path mistake or an adversarial-prompt
    // attempt and should fail loud.
    const READ_FILE_SIZE_CAP = 100 * 1024 * 1024;
    const stats = await fs.stat(params.path);
    if (!stats.isFile()) {
      throw new Error(
        `readTextFile: ${params.path} is not a regular file ` +
          `(reported as ${describeStatKind(stats)}). ` +
          `Pipe / device / proc-like inputs can produce unbounded data ` +
          `and aren't supported by the bridge fs proxy.`,
      );
    }
    if (stats.size > READ_FILE_SIZE_CAP) {
      throw new Error(
        `readTextFile: ${params.path} is ${stats.size} bytes, ` +
          `exceeds the ${READ_FILE_SIZE_CAP}-byte daemon cap. ` +
          `Tail/grep externally and feed the relevant slice instead.`,
      );
    }
    const content = await fs.readFile(params.path, 'utf8');
    if (typeof params.line === 'number' || typeof params.limit === 'number') {
      // ACP `ReadTextFileRequest.line` is 1-based per spec — clients passing
      // `{ line: 1, limit: 2 }` mean "the first two lines", not "skip the
      // first then take two". Convert to a 0-based slice index, clamping
      // values < 1 to 0 to be tolerant of unusual inputs.
      const startLine = params.line ?? 1;
      const start = startLine > 0 ? startLine - 1 : 0;
      const end = params.limit != null ? start + params.limit : undefined;
      // Avoid `content.split('\n')` — allocating a per-line String[] for
      // a 100 MB file roughly doubles the memory footprint just to
      // extract a few lines. Manual scan walks `indexOf('\n', …)` only
      // until the end-of-range boundary is found, then slices a single
      // range of the original string. Stage 2 in-process replaces this
      // proxy entirely (the bridge stops reading user fs).
      return { content: sliceLineRange(content, start, end) };
    }
    return { content };
  }
}

// ---------------------------------------------------------------------------
// A2UI-over-MCP extraction.
// Detection has to key off the server/tool identity rather than mime type:
// core's transformResourceBlock flattens EmbeddedResource blocks to `{text}`
// and drops the application/a2ui+json mimeType, so by the time the result
// reaches the bridge it is plain text of the form
// `<A2UI command JSON array>\n<fallback text>`.
// ---------------------------------------------------------------------------

/**
 * A2UI tool detection: prefer `_meta.serverId` (a server whose name contains
 * "a2ui" is treated as a UI server, so new tools added to that server need no
 * change here); tool-name matching is the fallback for legacy frames/replays
 * where serverId is absent.
 *
 * Exported for unit testing.
 */
const A2UI_TOOL_RE = /(^|__)(present_ui|present_choices|a2ui_action)$/;
export function isA2uiToolMeta(meta?: {
  toolName?: string;
  serverId?: string;
}): boolean {
  if (!meta) return false;
  if (
    typeof meta.serverId === 'string' &&
    meta.serverId.toLowerCase().includes('a2ui')
  )
    return true;
  return typeof meta.toolName === 'string' && A2UI_TOOL_RE.test(meta.toolName);
}

/**
 * Extract the balanced JSON array at the start of the text; returns
 * [command array, remaining fallback text], or null when no array parses.
 *
 * Exported for unit testing.
 */
export function splitA2uiText(raw: string): [unknown[], string] | null {
  const s = raw.replace(/^\s+/, '');
  if (s[0] !== '[') return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  let end = -1;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '[') depth++;
    else if (c === ']') {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end < 0) return null;
  try {
    const arr = JSON.parse(s.slice(0, end));
    if (!Array.isArray(arr) || arr.length === 0) return null;
    return [arr, s.slice(end).trim()];
  } catch {
    return null;
  }
}

/** Read the surfaceId off any of the four A2UI command kinds. */
function surfaceIdOf(c: unknown): string | undefined {
  const cmd = c as {
    createSurface?: { surfaceId?: string };
    updateComponents?: { surfaceId?: string };
    updateDataModel?: { surfaceId?: string };
    deleteSurface?: { surfaceId?: string };
  };
  return (
    cmd?.createSurface?.surfaceId ??
    cmd?.updateComponents?.surfaceId ??
    cmd?.updateDataModel?.surfaceId ??
    cmd?.deleteSurface?.surfaceId
  );
}

export interface A2uiExtraction {
  /** Commands grouped per surface, in first-appearance order. */
  surfaces: Array<{ surfaceId: string; commands: unknown[] }>;
  callId: string | undefined;
  /** Sanitized copy of the notification: the A2UI JSON in the tool-result text is replaced with the fallback text. */
  sanitizedParams: SessionNotification;
}

/**
 * If the notification is a `tool_call_update` from an A2UI tool whose result
 * carries an A2UI command array, extract the commands (grouped per surface)
 * and produce a sanitized notification; otherwise return null (the
 * notification is forwarded as-is).
 *
 * Exported for unit testing.
 */
export function extractA2uiToolUpdate(
  params: SessionNotification,
): A2uiExtraction | null {
  const update = (params as { update?: Record<string, unknown> }).update;
  if (!update || update['sessionUpdate'] !== 'tool_call_update') return null;
  const meta = update['_meta'] as
    | { toolName?: string; serverId?: string }
    | undefined;
  if (!isA2uiToolMeta(meta)) return null;

  // The result text lives at content[].content.text (ACP ToolCallContent
  // wraps one level); rawOutput mirrors the same text.
  const content = update['content'];
  if (!Array.isArray(content)) return null;
  let split: [unknown[], string] | null = null;
  let hitIndex = -1;
  for (let i = 0; i < content.length; i++) {
    const inner = (content[i] as { content?: { text?: unknown } })?.content;
    if (typeof inner?.text === 'string') {
      split = splitA2uiText(inner.text);
      if (split) {
        hitIndex = i;
        break;
      }
    }
  }
  if (!split) return null;
  const [commands, fallback] = split;

  // Group commands per surface (updateDataModel-only / deleteSurface-only
  // tool results are legal too). Commands without a surfaceId are dropped —
  // every A2UI server->client command carries one per the spec.
  const order: string[] = [];
  const grouped = new Map<string, unknown[]>();
  for (const c of commands) {
    const sid = surfaceIdOf(c);
    if (!sid) {
      const shape =
        c && typeof c === 'object'
          ? Object.keys(c).join(',') || 'empty object'
          : typeof c;
      writeStderrLine(
        `a2ui: dropping command with unrecognized shape (${shape})`,
      );
      continue;
    }
    if (!grouped.has(sid)) {
      grouped.set(sid, []);
      order.push(sid);
    }
    grouped.get(sid)!.push(c);
  }
  const surfaces = order.map((sid) => ({
    surfaceId: sid,
    commands: grouped.get(sid)!,
  }));

  // Sanitize: JSON -> fallback text. The model already received the raw text
  // inside the ACP child; what is being cleaned here is the SSE/transcript copy.
  const sanitizedText = fallback || '[A2UI surface rendered]';
  const sanitizedContent = content.map((block, i) =>
    i === hitIndex
      ? {
          ...(block as Record<string, unknown>),
          content: {
            ...((block as { content?: Record<string, unknown> }).content ?? {}),
            text: sanitizedText,
          },
        }
      : block,
  );
  const sanitizedUpdate: Record<string, unknown> = {
    ...update,
    content: sanitizedContent,
  };
  if (typeof update['rawOutput'] === 'string') {
    sanitizedUpdate['rawOutput'] = sanitizedText;
  }
  return {
    surfaces,
    callId:
      typeof update['toolCallId'] === 'string'
        ? update['toolCallId']
        : undefined,
    sanitizedParams: {
      ...(params as Record<string, unknown>),
      update: sanitizedUpdate,
    } as SessionNotification,
  };
}
