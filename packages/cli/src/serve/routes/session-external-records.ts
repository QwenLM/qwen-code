/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import type {
  AgentMentionRecordPayload,
  AgentMentionRemoteTarget,
  AgentMessageRecordPayload,
  AgentMessageTokenUsage,
  SessionAgentAuthor,
  SessionAgentProgram,
  SessionAgentStep,
  SessionAgentTerminalStatus,
  SessionMessageTarget,
} from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import {
  formatAgentMentionModelText,
  formatAgentMessageModelText,
} from '@qwen-code/qwen-code-core/agents/session-agents/envelope.js';
import { parseSessionExternalRecordParams } from '@qwen-code/serve/support/acp-integration/session-external-record-params.js';
import type { BridgeSessionExternalRecordRequest } from '@qwen-code/acp-bridge/bridgeTypes';
import { SessionNotFoundError } from '../acp-session-bridge.js';
import { readLoadableConversationSession } from '@qwen-code/serve/support/runtime/live-session-source.js';
import type { ConversationRuntimeActivityGate } from '../conversations/conversation-runtime-activity.js';
import type { StandaloneSessionService } from '../conversations/standalone-session-service.js';
import type { DaemonLogger } from '../daemon-logger.js';
import {
  assertSessionLoadable,
  type SessionArchiveCoordinator,
} from '../server/session-archive.js';
import type { SendBridgeError } from '../server/error-response.js';
import { requireSessionId, safeBody } from '../server/request-helpers.js';
import { setDaemonTelemetryWorkspace } from '../server/telemetry.js';
import { resolveRuntimeWorktreeRootSetting } from '../server/worktree-root.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  sendUntrustedWorkspaceResponse,
  sendWorkspaceRuntimeUnavailable,
} from '../workspace-route-runtime.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import { sendAmbiguousSessionOwnerResponse } from './session-routing-errors.js';

const ROUTE = 'POST /session/:id/external-records';

export interface RegisterSessionExternalRecordsRouteDeps {
  workspaceRegistry: WorkspaceRegistry;
  archiveCoordinator: SessionArchiveCoordinator;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  sendBridgeError: SendBridgeError;
  daemonLog?: DaemonLogger;
  conversationRuntimeActivity?: ConversationRuntimeActivityGate;
  standaloneSessionService?: Partial<Pick<StandaloneSessionService, 'resume'>>;
}

type ParseHttpResult =
  | { ok: true; request: BridgeSessionExternalRecordRequest }
  | { ok: false; code: string; error: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeAuthor(value: unknown): SessionAgentAuthor | undefined {
  if (!isPlainObject(value)) return undefined;
  if (
    typeof value['agentId'] !== 'string' ||
    typeof value['name'] !== 'string'
  ) {
    return undefined;
  }
  const author: SessionAgentAuthor = {
    agentId: value['agentId'],
    name: value['name'],
  };
  if (value['color'] !== undefined) {
    if (typeof value['color'] !== 'string') return undefined;
    author.color = value['color'];
  }
  if (value['program'] !== undefined) {
    if (
      value['program'] !== 'qwen' &&
      value['program'] !== 'claude' &&
      value['program'] !== 'codex'
    ) {
      return undefined;
    }
    author.program = value['program'] as SessionAgentProgram;
  }
  if (value['runtimeId'] !== undefined) {
    if (typeof value['runtimeId'] !== 'string') return undefined;
    author.runtimeId = value['runtimeId'];
  }
  if (value['squadName'] !== undefined) {
    if (typeof value['squadName'] !== 'string') return undefined;
    author.squadName = value['squadName'];
  }
  if (value['memberSquadName'] !== undefined) {
    if (typeof value['memberSquadName'] !== 'string') return undefined;
    author.memberSquadName = value['memberSquadName'];
  }
  return author;
}

function sanitizeRemoteTarget(
  value: unknown,
): AgentMentionRemoteTarget | undefined {
  if (!isPlainObject(value)) return undefined;
  if (
    typeof value['targetKey'] !== 'string' ||
    typeof value['displayName'] !== 'string'
  ) {
    return undefined;
  }
  const out: AgentMentionRemoteTarget = {
    targetKey: value['targetKey'],
    displayName: value['displayName'],
  };
  for (const key of [
    'remoteSessionId',
    'remotePromptId',
    'workspaceCwd',
    'instanceLabel',
  ] as const) {
    if (value[key] !== undefined) {
      if (typeof value[key] !== 'string') return undefined;
      out[key] = value[key];
    }
  }
  return out;
}

function sanitizeSentTo(value: unknown): SessionMessageTarget | undefined {
  if (!isPlainObject(value)) return undefined;
  if (
    typeof value['sessionId'] !== 'string' ||
    typeof value['workspaceCwd'] !== 'string'
  ) {
    return undefined;
  }
  const out: SessionMessageTarget = {
    sessionId: value['sessionId'],
    workspaceCwd: value['workspaceCwd'],
  };
  if (value['title'] !== undefined) {
    if (typeof value['title'] !== 'string') return undefined;
    out.title = value['title'];
  }
  return out;
}

function sanitizeSteps(value: unknown): SessionAgentStep[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: SessionAgentStep[] = [];
  for (const item of value) {
    if (
      !isPlainObject(item) ||
      typeof item['id'] !== 'string' ||
      typeof item['title'] !== 'string' ||
      (item['status'] !== 'running' &&
        item['status'] !== 'completed' &&
        item['status'] !== 'failed')
    ) {
      return undefined;
    }
    out.push({
      id: item['id'],
      title: item['title'],
      status: item['status'],
    });
  }
  return out;
}

function sanitizeUsage(value: unknown): AgentMessageTokenUsage | undefined {
  if (!isPlainObject(value)) return undefined;
  const out: AgentMessageTokenUsage = {};
  for (const key of [
    'inputTokens',
    'outputTokens',
    'totalTokens',
    'thoughtTokens',
    'cachedReadTokens',
  ] as const) {
    if (value[key] !== undefined) {
      if (typeof value[key] !== 'number') return undefined;
      out[key] = value[key];
    }
  }
  return out;
}

function resolveIncludeInModelContext(
  topLevel: unknown,
  nested: unknown,
): { ok: true; value: boolean | undefined } | { ok: false; error: string } {
  if (topLevel !== undefined && typeof topLevel !== 'boolean') {
    return {
      ok: false,
      error: '`includeInModelContext` must be a boolean when provided',
    };
  }
  if (nested !== undefined && typeof nested !== 'boolean') {
    return {
      ok: false,
      error: '`payload.includeInModelContext` must be a boolean when provided',
    };
  }
  if (topLevel !== undefined && nested !== undefined && topLevel !== nested) {
    return {
      ok: false,
      error:
        '`includeInModelContext` and `payload.includeInModelContext` must match when both are provided',
    };
  }
  return { ok: true, value: topLevel ?? nested };
}

function parseHttpExternalRecordBody(
  body: Record<string, unknown>,
): ParseHttpResult {
  if (body['modelText'] !== undefined) {
    return {
      ok: false,
      code: 'raw_model_text_not_allowed',
      error:
        '`modelText` is formatted server-side and must not be provided in the request body',
    };
  }
  const kind = body['kind'];
  const recordKey = body['recordKey'];
  const rawPayload = body['payload'];
  if (kind !== 'agent_mention' && kind !== 'agent_message') {
    return {
      ok: false,
      code: 'invalid_external_record',
      error: '`kind` must be "agent_mention" or "agent_message"',
    };
  }
  if (!isPlainObject(rawPayload)) {
    return {
      ok: false,
      code: 'invalid_external_record',
      error: '`payload` must be an object',
    };
  }
  const includeResolution = resolveIncludeInModelContext(
    body['includeInModelContext'],
    rawPayload['includeInModelContext'],
  );
  if (!includeResolution.ok) {
    return {
      ok: false,
      code: 'invalid_external_record',
      error: includeResolution.error,
    };
  }

  if (kind === 'agent_mention') {
    if (
      typeof rawPayload['displayText'] !== 'string' ||
      rawPayload['displayText'].trim().length === 0
    ) {
      return {
        ok: false,
        code: 'invalid_external_record',
        error: 'agent_mention `payload.displayText` must be a non-empty string',
      };
    }
    let remoteTarget: AgentMentionRemoteTarget | undefined;
    if (rawPayload['remoteTarget'] !== undefined) {
      remoteTarget = sanitizeRemoteTarget(rawPayload['remoteTarget']);
      if (!remoteTarget) {
        return {
          ok: false,
          code: 'invalid_external_record',
          error: 'Invalid agent_mention payload.remoteTarget',
        };
      }
    }
    let sentTo: SessionMessageTarget | undefined;
    if (rawPayload['sentTo'] !== undefined) {
      sentTo = sanitizeSentTo(rawPayload['sentTo']);
      if (!sentTo) {
        return {
          ok: false,
          code: 'invalid_external_record',
          error: 'Invalid agent_mention payload.sentTo',
        };
      }
    }
    let author: SessionAgentAuthor | undefined;
    if (rawPayload['author'] !== undefined) {
      author = sanitizeAuthor(rawPayload['author']);
      if (!author) {
        return {
          ok: false,
          code: 'invalid_external_record',
          error: 'Invalid agent_mention payload.author',
        };
      }
    }
    const rawMentionedAgentIds = rawPayload['mentionedAgentIds'];
    if (
      rawMentionedAgentIds !== undefined &&
      (!Array.isArray(rawMentionedAgentIds) ||
        !rawMentionedAgentIds.every((id) => typeof id === 'string'))
    ) {
      return {
        ok: false,
        code: 'invalid_external_record',
        error: 'Invalid agent_mention payload.mentionedAgentIds',
      };
    }
    const mentionedAgentIds: string[] =
      rawMentionedAgentIds !== undefined
        ? [...rawMentionedAgentIds]
        : remoteTarget
          ? [remoteTarget.targetKey]
          : [];
    const rawMentionedSquadIds = rawPayload['mentionedSquadIds'];
    if (
      rawMentionedSquadIds !== undefined &&
      (!Array.isArray(rawMentionedSquadIds) ||
        !rawMentionedSquadIds.every((id) => typeof id === 'string'))
    ) {
      return {
        ok: false,
        code: 'invalid_external_record',
        error: 'Invalid agent_mention payload.mentionedSquadIds',
      };
    }
    if (
      rawPayload['error'] !== undefined &&
      typeof rawPayload['error'] !== 'string'
    ) {
      return {
        ok: false,
        code: 'invalid_external_record',
        error: 'Invalid agent_mention payload.error',
      };
    }
    const payload: AgentMentionRecordPayload = {
      displayText: rawPayload['displayText'],
      mentionedAgentIds,
      ...(rawMentionedSquadIds !== undefined
        ? { mentionedSquadIds: [...rawMentionedSquadIds] }
        : {}),
      ...(author ? { author } : {}),
      ...(typeof rawPayload['error'] === 'string'
        ? { error: rawPayload['error'] }
        : {}),
      ...(sentTo ? { sentTo } : {}),
      ...(remoteTarget ? { remoteTarget } : {}),
      ...(includeResolution.value === false
        ? { includeInModelContext: false }
        : {}),
    };
    const mentionedNames = remoteTarget
      ? [
          remoteTarget.displayName,
          ...mentionedAgentIds.filter((id) => id !== remoteTarget.targetKey),
        ]
      : mentionedAgentIds;
    const modelText = formatAgentMentionModelText(
      payload.displayText,
      mentionedNames,
      { ...(author ? { authorName: author.name } : {}) },
    );
    const validated = parseSessionExternalRecordParams({
      kind,
      recordKey,
      modelText,
      payload,
    });
    if (typeof validated === 'string') {
      return { ok: false, code: 'invalid_external_record', error: validated };
    }
    return { ok: true, request: validated };
  }

  const author = sanitizeAuthor(rawPayload['author']);
  if (!author) {
    return {
      ok: false,
      code: 'invalid_external_record',
      error: 'Invalid agent_message payload.author',
    };
  }
  if (typeof rawPayload['displayText'] !== 'string') {
    return {
      ok: false,
      code: 'invalid_external_record',
      error: 'Invalid or missing external record payload.displayText',
    };
  }
  if (typeof rawPayload['runId'] !== 'string') {
    return {
      ok: false,
      code: 'invalid_external_record',
      error: 'Invalid agent_message payload.runId',
    };
  }
  if (typeof rawPayload['status'] !== 'string') {
    return {
      ok: false,
      code: 'invalid_external_record',
      error: 'Invalid agent_message payload.status',
    };
  }
  let steps: SessionAgentStep[] | undefined;
  if (rawPayload['steps'] !== undefined) {
    steps = sanitizeSteps(rawPayload['steps']);
    if (!steps) {
      return {
        ok: false,
        code: 'invalid_external_record',
        error: 'Invalid or oversized agent_message payload.steps',
      };
    }
  }
  let usage: AgentMessageTokenUsage | undefined;
  if (rawPayload['usage'] !== undefined) {
    usage = sanitizeUsage(rawPayload['usage']);
    if (!usage) {
      return {
        ok: false,
        code: 'invalid_external_record',
        error: 'Invalid agent_message payload.usage',
      };
    }
  }
  if (
    rawPayload['error'] !== undefined &&
    typeof rawPayload['error'] !== 'string'
  ) {
    return {
      ok: false,
      code: 'invalid_external_record',
      error: 'Invalid agent_message payload.error',
    };
  }
  if (
    rawPayload['nativeSessionId'] !== undefined &&
    typeof rawPayload['nativeSessionId'] !== 'string'
  ) {
    return {
      ok: false,
      code: 'invalid_external_record',
      error: 'Invalid agent_message payload.nativeSessionId',
    };
  }
  if (
    rawPayload['triggerRecordId'] !== undefined &&
    typeof rawPayload['triggerRecordId'] !== 'string'
  ) {
    return {
      ok: false,
      code: 'invalid_external_record',
      error: 'Invalid agent_message payload.triggerRecordId',
    };
  }
  if (
    rawPayload['totalTokens'] !== undefined &&
    typeof rawPayload['totalTokens'] !== 'number'
  ) {
    return {
      ok: false,
      code: 'invalid_external_record',
      error: 'Invalid agent_message payload.totalTokens',
    };
  }
  if (
    rawPayload['startedAt'] !== undefined &&
    typeof rawPayload['startedAt'] !== 'string' &&
    typeof rawPayload['startedAt'] !== 'number'
  ) {
    return {
      ok: false,
      code: 'invalid_external_record',
      error: 'Invalid agent_message payload.startedAt',
    };
  }
  if (
    rawPayload['endedAt'] !== undefined &&
    typeof rawPayload['endedAt'] !== 'string' &&
    typeof rawPayload['endedAt'] !== 'number'
  ) {
    return {
      ok: false,
      code: 'invalid_external_record',
      error: 'Invalid agent_message payload.endedAt',
    };
  }
  if (
    rawPayload['durationMs'] !== undefined &&
    typeof rawPayload['durationMs'] !== 'number'
  ) {
    return {
      ok: false,
      code: 'invalid_external_record',
      error: 'Invalid agent_message payload.durationMs',
    };
  }
  if (
    rawPayload['squadOutcome'] !== undefined &&
    rawPayload['squadOutcome'] !== 'no_action'
  ) {
    return {
      ok: false,
      code: 'invalid_external_record',
      error: 'Invalid agent_message payload.squadOutcome',
    };
  }
  const squadOutcome =
    rawPayload['squadOutcome'] === 'no_action' ? 'no_action' : undefined;
  if (
    rawPayload['displayText'].length === 0 &&
    rawPayload['status'] === 'completed' &&
    squadOutcome === undefined
  ) {
    return {
      ok: false,
      code: 'invalid_external_record',
      error:
        'agent_message `payload.displayText` must be non-empty for a completed message',
    };
  }
  const payload: AgentMessageRecordPayload = {
    displayText: rawPayload['displayText'],
    author,
    runId: rawPayload['runId'],
    status: rawPayload['status'] as SessionAgentTerminalStatus,
    ...(typeof rawPayload['error'] === 'string'
      ? { error: rawPayload['error'] }
      : {}),
    ...(steps ? { steps } : {}),
    ...(typeof rawPayload['nativeSessionId'] === 'string'
      ? { nativeSessionId: rawPayload['nativeSessionId'] }
      : {}),
    ...(typeof rawPayload['triggerRecordId'] === 'string'
      ? { triggerRecordId: rawPayload['triggerRecordId'] }
      : {}),
    ...(typeof rawPayload['totalTokens'] === 'number'
      ? { totalTokens: rawPayload['totalTokens'] }
      : {}),
    ...(rawPayload['startedAt'] !== undefined
      ? { startedAt: rawPayload['startedAt'] }
      : {}),
    ...(rawPayload['endedAt'] !== undefined
      ? { endedAt: rawPayload['endedAt'] }
      : {}),
    ...(typeof rawPayload['durationMs'] === 'number'
      ? { durationMs: rawPayload['durationMs'] }
      : {}),
    ...(usage ? { usage } : {}),
    ...(squadOutcome ? { squadOutcome } : {}),
    ...(includeResolution.value === false
      ? { includeInModelContext: false }
      : {}),
  };
  const modelText = formatAgentMessageModelText(payload);
  const validated = parseSessionExternalRecordParams({
    kind,
    recordKey,
    modelText,
    payload,
  });
  if (typeof validated === 'string') {
    return { ok: false, code: 'invalid_external_record', error: validated };
  }
  return { ok: true, request: validated };
}

function isManagedSessionUnsupportedError(error: unknown): boolean {
  const errObj = error as
    | { code?: unknown; data?: { errorKind?: unknown }; message?: unknown }
    | undefined;
  if (errObj?.code === 'managed_session_record_refused') return true;
  if (errObj?.data?.errorKind === 'managed_session_unsupported') return true;
  const message =
    error instanceof Error
      ? error.message
      : typeof errObj?.message === 'string'
        ? errObj.message
        : String(error ?? '');
  return (
    message.includes('managed_session_unsupported') ||
    message.includes('managed_session_record_refused') ||
    message.includes('not supported in managed sessions')
  );
}

async function isActivePersistedSessionInRuntime(
  runtime: WorkspaceRuntime,
  sessionId: string,
): Promise<boolean> {
  const location = await assertSessionLoadable(
    runtime.workspaceCwd,
    sessionId,
    runtime.sessionRuntimeBaseDir,
    { worktreeRoot: resolveRuntimeWorktreeRootSetting(runtime) },
  );
  if (location !== 'active') return false;
  if (!isInternalWorkspaceRuntime(runtime)) return true;
  const service = createWorkspaceRuntimeSessionService(runtime);
  const session = await readLoadableConversationSession(sessionId, service);
  if (session === undefined) return false;
  if (session.metadata.parentSessionId === undefined) return true;
  return (
    session.kind === 'live' ||
    (session.kind === 'standalone' &&
      session.persistence === 'legacy' &&
      session.parentSource?.persistence === 'legacy')
  );
}

type ResolvedExternalRecordOwner =
  | { kind: 'resolved'; runtime: WorkspaceRuntime; isLive: boolean }
  | { kind: 'responded' };

async function resolveExternalRecordOwner(
  deps: RegisterSessionExternalRecordsRouteDeps,
  sessionId: string,
  res: Response,
): Promise<ResolvedExternalRecordOwner> {
  const liveOwner = deps.workspaceRegistry.resolveLiveSessionOwner(sessionId);
  if (liveOwner.kind === 'unavailable') {
    sendWorkspaceRuntimeUnavailable(res);
    return { kind: 'responded' };
  }
  if (liveOwner.kind === 'ambiguous') {
    sendAmbiguousSessionOwnerResponse(
      res,
      ROUTE,
      sessionId,
      liveOwner.runtimes,
      deps.daemonLog,
    );
    return { kind: 'responded' };
  }
  if (liveOwner.kind === 'found') {
    return { kind: 'resolved', runtime: liveOwner.runtime, isLive: true };
  }

  const matches: WorkspaceRuntime[] = [];
  let loadError: unknown;
  let hasUnavailableEntry = false;
  for (const entry of deps.workspaceRegistry.listAllEntries()) {
    if (
      entry.state === 'draining' ||
      entry.state === 'transitioning' ||
      entry.state === 'blocked'
    ) {
      hasUnavailableEntry = true;
      continue;
    }
    if (entry.state !== 'active' || !entry.current) continue;
    const runtime = entry.current.runtime;
    try {
      if (await isActivePersistedSessionInRuntime(runtime, sessionId)) {
        matches.push(runtime);
      }
    } catch (error) {
      if (loadError === undefined) loadError = error;
    }
  }
  if (matches.length > 1) {
    sendAmbiguousSessionOwnerResponse(
      res,
      ROUTE,
      sessionId,
      matches,
      deps.daemonLog,
    );
    return { kind: 'responded' };
  }
  if (matches.length === 1) {
    return { kind: 'resolved', runtime: matches[0]!, isLive: false };
  }
  if (loadError !== undefined) {
    throw loadError;
  }
  if (hasUnavailableEntry) {
    sendWorkspaceRuntimeUnavailable(res);
    return { kind: 'responded' };
  }
  res.status(404).json({
    error: `No session with id "${sessionId}"`,
    code: 'session_not_found',
    sessionId,
  });
  return { kind: 'responded' };
}

export function registerSessionExternalRecordsRoute(
  app: Application,
  deps: RegisterSessionExternalRecordsRouteDeps,
): void {
  const runOwnerActivity = <T>(
    runtime: WorkspaceRuntime,
    operation: () => Promise<T>,
  ): Promise<T> => {
    if (!isInternalWorkspaceRuntime(runtime)) return operation();
    if (!deps.conversationRuntimeActivity) {
      return Promise.reject(
        new Error('Conversations runtime activity gate is unavailable.'),
      );
    }
    return deps.conversationRuntimeActivity.run(operation);
  };

  const restoreColdSession = async (
    runtime: WorkspaceRuntime,
    sessionId: string,
  ): Promise<string | undefined> => {
    if (isInternalWorkspaceRuntime(runtime)) {
      if (!deps.standaloneSessionService?.resume) {
        throw new Error('Standalone session service is unavailable.');
      }
      await deps.standaloneSessionService.resume(sessionId, {
        backgroundClient: true,
      });
      runtime.generationGuard?.assertOpen();
      return undefined;
    }
    const restored = await runtime.bridge.resumeSession({
      backgroundClient: true,
      sessionId,
      workspaceCwd: runtime.workspaceCwd,
    });
    runtime.generationGuard?.assertOpen();
    return restored?.clientId;
  };

  const appendInRuntime = (
    runtime: WorkspaceRuntime,
    sessionId: string,
    request: BridgeSessionExternalRecordRequest,
  ) =>
    runOwnerActivity(runtime, () =>
      deps.archiveCoordinator.runSharedMany([sessionId], async () => {
        runtime.generationGuard?.assertOpen();
        return runtime.bridge.appendExternalRecord(sessionId, request);
      }),
    );

  const restoreAndAppend = async (
    runtime: WorkspaceRuntime,
    sessionId: string,
    request: BridgeSessionExternalRecordRequest,
  ) => {
    // Standalone restore acquires its own runtime activity and archive lock,
    // so run it outside `appendInRuntime` to avoid nested lock acquisition.
    if (isInternalWorkspaceRuntime(runtime)) {
      await restoreColdSession(runtime, sessionId);
      return appendInRuntime(runtime, sessionId, request);
    }
    return deps.archiveCoordinator.runSharedMany([sessionId], async () => {
      runtime.generationGuard?.assertOpen();
      const restoredClientId = await restoreColdSession(runtime, sessionId);
      try {
        return await runtime.bridge.appendExternalRecord(sessionId, request);
      } catch (error) {
        if (restoredClientId) {
          await runtime.bridge
            .detachClient?.(sessionId, restoredClientId)
            .catch(() => {});
        }
        throw error;
      }
    });
  };

  app.post(
    '/session/:id/external-records',
    deps.mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const sessionId = requireSessionId(req, res);
      if (sessionId === null) return;
      const body = safeBody(req);
      const parsed = parseHttpExternalRecordBody(body);
      if (!parsed.ok) {
        res.status(400).json({
          code: parsed.code,
          error: parsed.error,
        });
        return;
      }

      try {
        const owner = await resolveExternalRecordOwner(deps, sessionId, res);
        if (owner.kind === 'responded') return;
        const { runtime, isLive } = owner;
        if (!runtime.trusted) {
          sendUntrustedWorkspaceResponse(res, {
            sessionId,
            workspaceCwd: runtime.workspaceCwd,
            workspaceId: runtime.workspaceId,
          });
          return;
        }
        setDaemonTelemetryWorkspace(res, runtime.workspaceCwd);

        let result: Awaited<
          ReturnType<WorkspaceRuntime['bridge']['appendExternalRecord']>
        >;
        if (!isLive) {
          result = await restoreAndAppend(runtime, sessionId, parsed.request);
        } else {
          try {
            result = await appendInRuntime(runtime, sessionId, parsed.request);
          } catch (error) {
            if (!(error instanceof SessionNotFoundError)) throw error;
            // Idle-reaper race between live lookup and append: restore once
            // only if the session is still an active persisted transcript in
            // this same runtime.
            const active = await isActivePersistedSessionInRuntime(
              runtime,
              sessionId,
            );
            if (!active) throw error;
            result = await restoreAndAppend(runtime, sessionId, parsed.request);
          }
        }

        // Catalog invalidation for a created record is owned by the bridge
        // control plane, which covers every `appendExternalRecord` caller.
        const status = result.deferred ? 202 : result.created ? 201 : 200;
        res.status(status).json({
          sessionId: result.sessionId,
          recordKey: parsed.request.recordKey,
          recordId: result.recordId,
          created: result.created,
          ...(result.deferred ? { deferred: true } : {}),
        });
      } catch (err) {
        if (res.headersSent) return;
        if (isManagedSessionUnsupportedError(err)) {
          res.status(400).json({
            code: 'managed_session_unsupported',
            error: 'External records are not supported in managed sessions.',
          });
          return;
        }
        deps.sendBridgeError(res, err, { route: ROUTE, sessionId });
      }
    },
  );
}
