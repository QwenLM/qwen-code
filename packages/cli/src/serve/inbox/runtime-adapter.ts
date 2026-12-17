/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type {
  BridgeSessionSummary,
  SessionPrInfo,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { readSessionPrsDetailed } from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import type { DaemonLogger } from '../daemon-logger.js';
import {
  prefetchBridgeTranscriptTailUuid,
  withPrimedTranscriptTailUuid,
} from '../prompt-terminal-ledger.js';
import { captureRuntimeGenerationAssertion } from '../routes/runtime-generation-assertion.js';
import { runWithSessionListInvalidation } from '../routes/session-catalog.js';
import {
  collectActivePrWatches,
  type ActivePrWatches,
} from '../routes/session-pr-watches.js';
import { admitSessionPrompt } from '../routes/session-prompt-admission.js';
import {
  archiveDaemonSessions,
  logSessionArchiveWarning,
  unarchiveDaemonSessions,
  type SessionArchiveCoordinator,
} from '../server/session-archive.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import type { InboxPrEvidence, InboxSessionEvidence } from './cluster.js';
import {
  resolveDefaultInboxModelId,
  type InboxModelProtocol,
  type InboxModelRoute,
} from './conversation-model.js';
import type { InboxEvent } from './events.js';
import type { InboxExecutorDeps } from './executor.js';
import type { PlanInboxOptions } from './plan.js';

const MAX_PR_EVIDENCE = 24;
const MAX_TITLE_CHARS = 200;
const MAX_EXCERPT_CHARS = 600;
const MAX_FAILING_CHECKS = 10;

type RuntimeRegistry = Pick<WorkspaceRegistry, 'getByWorkspaceId'>;

export interface InboxRuntimeInspectorOptions {
  collectPrWatches?: (
    workspaceCwd: string,
  ) => Promise<ActivePrWatches | undefined>;
  readSidecarPrs?: (
    runtime: WorkspaceRuntime,
    sessionId: string,
  ) => Promise<readonly SessionPrInfo[] | undefined>;
  onPrEvidence?: (evidence: InboxPrEvidence) => void;
}

export interface InboxRuntimeExecutorFactoryDeps {
  workspaceRegistry: WorkspaceRegistry;
  archiveCoordinator: SessionArchiveCoordinator;
  events: () => readonly InboxEvent[];
  daemonLog?: DaemonLogger;
  promptDeadlineMs?: number;
  auditFilePath?: string;
  collectPrWatches?: (
    workspaceCwd: string,
  ) => Promise<ActivePrWatches | undefined>;
}

export function resolveInboxAuditFilePath(
  registry: Pick<WorkspaceRegistry, 'primary'>,
  port: number,
  runtimeBaseDir: string = Storage.getRuntimeBaseDir(),
): string {
  const scope = createHash('sha256')
    .update(JSON.stringify([registry.primary.workspaceCwd, port]))
    .digest('hex');
  return join(runtimeBaseDir, 'serve', 'inbox', `${scope}.audit.json`);
}

export function computePrEventId(
  workspaceId: string,
  sessionId: string,
  url: string,
): string {
  return createHash('sha256')
    .update(JSON.stringify([workspaceId, sessionId, 'pr', url]))
    .digest('hex');
}

function buildExpectedEndpoint(
  baseUrl: string,
  protocol: InboxModelProtocol,
  modelId: string,
): string {
  const url = new URL(baseUrl);
  const base = url.pathname.replace(/\/+$/, '');
  switch (protocol) {
    case 'openai':
      url.pathname = `${base}/chat/completions`;
      return url.href;
    case 'anthropic':
      url.pathname = base.endsWith('/v1')
        ? `${base}/messages`
        : `${base}/v1/messages`;
      return url.href;
    case 'gemini': {
      const suffix = `/models/${encodeURIComponent(modelId)}:generateContent`;
      url.pathname = base.endsWith('/v1beta')
        ? `${base}${suffix}`
        : `${base}/v1beta${suffix}`;
      return url.href;
    }
    default: {
      const exhaustive: never = protocol;
      return exhaustive;
    }
  }
}

function isAllowedAnchoredBaseUrl(raw: string): boolean {
  if (!raw || /[\p{Cc}\s]/u.test(raw) || !URL.canParse(raw)) {
    return false;
  }
  const url = new URL(raw);
  if (url.username || url.password || url.search || url.hash) {
    return false;
  }
  return (
    url.protocol === 'https:' ||
    (url.protocol === 'http:' &&
      (url.hostname === '127.0.0.1' || url.hostname === '[::1]'))
  );
}

/**
 * Resolves `settings.fastModel` against the available inbox routes.
 * Preserves `\0<baseUrl>` endpoint anchoring so a deleted anchored provider
 * never silently redirects to another provider serving the same model name.
 */
export function resolveInboxFastModelId(
  routes: readonly InboxModelRoute[],
  fastModel?: string,
): string | undefined {
  if (typeof fastModel !== 'string') return undefined;
  const nul = fastModel.indexOf('\0');
  if (nul < 0) {
    return resolveDefaultInboxModelId(routes, fastModel);
  }
  const selector = fastModel.slice(0, nul).trim();
  const anchoredBaseUrl = fastModel.slice(nul + 1);
  if (!selector || !isAllowedAnchoredBaseUrl(anchoredBaseUrl)) {
    return undefined;
  }
  const matchingRoutes = routes.filter(
    (route) =>
      buildExpectedEndpoint(anchoredBaseUrl, route.protocol, route.model) ===
      route.endpoint,
  );
  if (matchingRoutes.length === 0) return undefined;
  return resolveDefaultInboxModelId(matchingRoutes, selector);
}

function deriveSessionState(
  row: BridgeSessionSummary,
): InboxSessionEvidence['state'] | undefined {
  if (
    row.pendingInteractionCount ||
    row.isWaitingForPermission ||
    row.isWaitingForUserQuestion ||
    row.hasTurnError
  ) {
    return 'human';
  }
  if (
    row.hasActivePrompt ||
    row.pendingPromptCount ||
    row.hasRunningBackgroundTasks ||
    row.activeWorkState === 'active'
  ) {
    return 'busy';
  }
  if (
    row.activeWorkState === 'idle' ||
    (row.activeWorkState === undefined &&
      row.hasActivePrompt === false &&
      row.hasTurnError === false)
  ) {
    return 'idle';
  }
  return undefined;
}

function isSessionSummaryIdle(row: BridgeSessionSummary): boolean {
  if (row.isArchived) return false;
  return deriveSessionState(row) === 'idle';
}

function mapPrRole(pr: SessionPrInfo): InboxPrEvidence['role'] {
  if (pr.role === 'verify') return 'verify';
  if (pr.role === 'review' || pr.source === 'review') return 'review';
  if (pr.source === 'create' || pr.source === 'worktree') return 'create';
  return 'other';
}

function classifyPrEvidence(
  pr: SessionPrInfo,
): Pick<InboxPrEvidence, 'status' | 'signal' | 'failingChecks'> {
  if (pr.state === 'merged') {
    return { signal: 'merged', status: 'clear' };
  }
  if (pr.state === 'open' && pr.activity) {
    const a = pr.activity;
    if (a.mergeable === 'conflicting') {
      return { signal: 'conflict', status: 'human' };
    }
    if (a.checks === 'failing') {
      return {
        signal: 'failingCi',
        status: 'human',
        ...(a.failingChecks?.length
          ? { failingChecks: a.failingChecks.slice(0, MAX_FAILING_CHECKS) }
          : {}),
      };
    }
    if (a.reviewDecision === 'changes_requested') {
      return { signal: 'changesRequested', status: 'human' };
    }
    if ((a.unresolvedReviewThreads ?? 0) > 0) {
      return { signal: 'unresolvedThreads', status: 'human' };
    }
    if (a.mergeStateStatus === 'behind') {
      return { signal: 'behind', status: 'human' };
    }
    const fresh = Boolean(
      a.commentsObservedAt &&
        Date.parse(a.commentsObservedAt) >= Date.parse(a.observedAt),
    );
    if (
      fresh &&
      !a.isDraft &&
      a.checks !== 'pending' &&
      a.reviewDecision !== 'review_required' &&
      (a.mergeStateStatus === 'clean' || a.mergeStateStatus === 'has_hooks')
    ) {
      return { signal: 'mergeReady', status: 'human' };
    }
    if (a.checks === 'pending') {
      return { status: 'pending' };
    }
    return { status: 'clear' };
  }
  if (pr.state === 'closed') {
    return { status: 'clear' };
  }
  return { status: 'pending' };
}

function mergeSessionPrLists(
  livePrs: readonly SessionPrInfo[] | undefined,
  sidecarPrs: readonly SessionPrInfo[] | undefined,
): SessionPrInfo[] {
  if (!sidecarPrs?.length) return livePrs ? [...livePrs] : [];
  const byUrl = new Map<string, SessionPrInfo>();
  for (const pr of livePrs ?? []) {
    byUrl.set(pr.url, pr);
  }
  for (const pr of sidecarPrs) {
    const live = byUrl.get(pr.url);
    byUrl.set(
      pr.url,
      live
        ? {
            ...live,
            ...pr,
            ...(pr.activity === undefined && live.activity !== undefined
              ? { activity: live.activity }
              : {}),
            ...(pr.source === undefined && live.source !== undefined
              ? { source: live.source }
              : {}),
            ...(pr.role === undefined && live.role !== undefined
              ? { role: live.role }
              : {}),
          }
        : pr,
    );
  }
  return [...byUrl.values()];
}

async function readActiveSidecarPrs(
  runtime: WorkspaceRuntime,
  sessionId: string,
): Promise<readonly SessionPrInfo[] | undefined> {
  if (!runtime.sessionRuntimeBaseDir) return undefined;
  try {
    return await runWithWorkspaceRuntimeStorage(runtime, async () => {
      const service = createWorkspaceRuntimeSessionService(runtime);
      if (
        !(await service.sessionPrSidecarBelongsToCurrentProject(
          sessionId,
          'active',
        ))
      ) {
        return undefined;
      }
      const prPath = service.getPrSessionPathForArchiveState(
        sessionId,
        'active',
      );
      const sidecar = await readSessionPrsDetailed(prPath);
      return sidecar.status === 'ok' ? sidecar.prs : undefined;
    });
  } catch {
    return undefined;
  }
}

function getStrictTrustedRuntime(
  registry: RuntimeRegistry,
  workspaceId: string,
): WorkspaceRuntime | undefined {
  const runtime = registry.getByWorkspaceId(workspaceId);
  if (!runtime || !runtime.trusted || runtime.workspaceId !== workspaceId) {
    return undefined;
  }
  return runtime;
}

function findLiveWorkspaceSession(
  runtime: WorkspaceRuntime,
  sessionId: string,
): BridgeSessionSummary | undefined {
  try {
    const rows = runtime.bridge.listWorkspaceSessions(runtime.workspaceCwd);
    return rows.find(
      (row) =>
        row.sessionId === sessionId &&
        row.workspaceCwd === runtime.workspaceCwd &&
        !row.isArchived,
    );
  } catch {
    return undefined;
  }
}

export function createInboxRuntimeInspector(
  registry: RuntimeRegistry,
  getEvents: () => readonly InboxEvent[],
  options: InboxRuntimeInspectorOptions = {},
): NonNullable<PlanInboxOptions['inspect']> {
  const collectPrWatches = options.collectPrWatches ?? collectActivePrWatches;
  const readSidecarPrs = options.readSidecarPrs ?? readActiveSidecarPrs;
  const sessionsByWorkspace = new Map<
    string,
    readonly BridgeSessionSummary[] | undefined
  >();
  const watchesByWorkspace = new Map<
    string,
    Promise<ActivePrWatches | undefined>
  >();
  let eventById: Map<string, InboxEvent> | undefined;

  function resolveEventMap(): Map<string, InboxEvent> {
    if (!eventById) {
      eventById = new Map();
      for (const event of getEvents()) {
        eventById.set(event.id, event);
      }
    }
    return eventById;
  }

  function getCachedRows(
    runtime: WorkspaceRuntime,
  ): readonly BridgeSessionSummary[] | undefined {
    if (!sessionsByWorkspace.has(runtime.workspaceId)) {
      let rows: readonly BridgeSessionSummary[] | undefined;
      try {
        rows = runtime.bridge.listWorkspaceSessions(runtime.workspaceCwd);
      } catch {
        rows = undefined;
      }
      sessionsByWorkspace.set(runtime.workspaceId, rows);
    }
    return sessionsByWorkspace.get(runtime.workspaceId);
  }

  function getCachedWatches(
    runtime: WorkspaceRuntime,
  ): Promise<ActivePrWatches | undefined> {
    let pending = watchesByWorkspace.get(runtime.workspaceId);
    if (!pending) {
      pending = Promise.resolve()
        .then(() => collectPrWatches(runtime.workspaceCwd))
        .catch(() => undefined);
      watchesByWorkspace.set(runtime.workspaceId, pending);
    }
    return pending;
  }

  return async ({ workspaceId, sessionId, signal }) => {
    signal.throwIfAborted();
    const runtime = getStrictTrustedRuntime(registry, workspaceId);
    if (!runtime) return undefined;

    const rows = getCachedRows(runtime);
    const row = rows?.find(
      (s) =>
        s.sessionId === sessionId &&
        s.workspaceCwd === runtime.workspaceCwd &&
        !s.isArchived,
    );
    if (!row) return undefined;

    const state = deriveSessionState(row);
    if (!state) return undefined;

    const [watches, sidecarPrs] = await Promise.all([
      getCachedWatches(runtime),
      readSidecarPrs(runtime, sessionId),
    ]);
    signal.throwIfAborted();

    const mergedPrs = mergeSessionPrLists(row.prs, sidecarPrs);
    const eventsMap = resolveEventMap();
    const prs: InboxPrEvidence[] = [];
    for (const pr of mergedPrs) {
      if (prs.length >= MAX_PR_EVIDENCE) break;
      const eventId = computePrEventId(workspaceId, sessionId, pr.url);
      const matchedEvent = eventsMap.get(eventId);
      if (!matchedEvent) continue;
      const evidence: InboxPrEvidence = {
        eventId,
        version: matchedEvent.version,
        ...(Number.isSafeInteger(pr.number) && pr.number > 0
          ? { number: pr.number }
          : {}),
        url: pr.url,
        role: mapPrRole(pr),
        ...classifyPrEvidence(pr),
      };
      prs.push(evidence);
      options.onPrEvidence?.(evidence);
    }

    const tailExcerpt = row.turnError?.message
      ? row.turnError.message.slice(0, MAX_EXCERPT_CHARS)
      : undefined;

    return {
      workspaceId,
      sessionId,
      state,
      hasWorktree: Boolean(row.worktree),
      ...(row.worktree
        ? { worktreeRemoved: Boolean(row.worktree.worktreeRemoved) }
        : {}),
      ...(watches !== undefined
        ? { watching: (watches.get(sessionId)?.size ?? 0) > 0 }
        : {}),
      ...(row.displayName
        ? { title: row.displayName.slice(0, MAX_TITLE_CHARS) }
        : {}),
      ...(tailExcerpt ? { tailExcerpt } : {}),
      ...(prs.length > 0 ? { prs } : {}),
    };
  };
}

function errorReason(error: unknown, fallback: string): string {
  if (error instanceof Error) {
    const cleaned = error.message.replace(/\s+/g, ' ').trim();
    if (cleaned.length > 0) return cleaned.slice(0, 240);
  }
  return fallback;
}

export function createInboxRuntimeExecutorDeps(
  deps: InboxRuntimeExecutorFactoryDeps,
): InboxExecutorDeps<WorkspaceRuntime> {
  const {
    workspaceRegistry,
    archiveCoordinator,
    events,
    daemonLog,
    promptDeadlineMs,
    auditFilePath,
  } = deps;
  const collectPrWatches = deps.collectPrWatches ?? collectActivePrWatches;

  return {
    ...(auditFilePath !== undefined ? { auditFilePath } : {}),
    getTrustedRuntime(workspaceId: string): WorkspaceRuntime | undefined {
      return getStrictTrustedRuntime(workspaceRegistry, workspaceId);
    },
    isEventVersionCurrent(eventId: string, eventVersion: string): boolean {
      return events().some(
        (event) => event.id === eventId && event.version === eventVersion,
      );
    },
    isSessionIdle(runtime: WorkspaceRuntime, sessionId: string): boolean {
      const row = findLiveWorkspaceSession(runtime, sessionId);
      if (!row) return false;
      return isSessionSummaryIdle(row);
    },
    async hasActivePrWatch(
      runtime: WorkspaceRuntime,
      sessionId: string,
    ): Promise<boolean | undefined> {
      const watches = await collectPrWatches(runtime.workspaceCwd);
      if (watches === undefined) return undefined;
      return (watches.get(sessionId)?.size ?? 0) > 0;
    },
    async archiveSession(
      runtime: WorkspaceRuntime,
      sessionId: string,
    ): Promise<{ ok: true } | { ok: false; reason: string }> {
      try {
        const assertCanMutate = captureRuntimeGenerationAssertion(
          workspaceRegistry,
          runtime,
        );
        assertCanMutate?.();
        const service = createWorkspaceRuntimeSessionService(runtime, {
          onWarning: logSessionArchiveWarning,
        });
        const result = await runWithSessionListInvalidation(
          runtime,
          ['active', 'archived'],
          () =>
            runWithWorkspaceRuntimeStorage(runtime, () =>
              archiveDaemonSessions({
                sessionIds: [sessionId],
                service,
                bridge: runtime.bridge,
                coordinator: archiveCoordinator,
                requireIdle: true,
                assertCanMutate,
              }),
            ),
        );
        assertCanMutate?.();
        if (result.errors.length > 0) {
          return {
            ok: false,
            reason: errorReason(
              result.errors[0]!.error,
              'Failed to archive session',
            ),
          };
        }
        if (result.archived.length > 0) {
          return { ok: true };
        }
        if (result.alreadyArchived.length > 0) {
          return { ok: false, reason: 'Session is already archived' };
        }
        if (result.notFound.length > 0) {
          return { ok: false, reason: 'Session not found' };
        }
        return { ok: false, reason: 'Failed to archive session' };
      } catch (error) {
        return {
          ok: false,
          reason: errorReason(error, 'Failed to archive session'),
        };
      }
    },
    async unarchiveSession(
      runtime: WorkspaceRuntime,
      sessionId: string,
    ): Promise<{ ok: true } | { ok: false; reason: string }> {
      try {
        const assertCanMutate = captureRuntimeGenerationAssertion(
          workspaceRegistry,
          runtime,
        );
        assertCanMutate?.();
        const service = createWorkspaceRuntimeSessionService(runtime, {
          onWarning: logSessionArchiveWarning,
        });
        const result = await runWithSessionListInvalidation(
          runtime,
          ['active', 'archived'],
          () =>
            runWithWorkspaceRuntimeStorage(runtime, () =>
              unarchiveDaemonSessions({
                sessionIds: [sessionId],
                service,
                coordinator: archiveCoordinator,
                assertCanMutate,
              }),
            ),
        );
        assertCanMutate?.();
        if (result.errors.length > 0) {
          return {
            ok: false,
            reason: errorReason(
              result.errors[0]!.error,
              'Failed to unarchive session',
            ),
          };
        }
        if (result.unarchived.length > 0 || result.alreadyActive.length > 0) {
          return { ok: true };
        }
        if (result.notFound.length > 0) {
          return { ok: false, reason: 'Session not found' };
        }
        return { ok: false, reason: 'Failed to unarchive session' };
      } catch (error) {
        return {
          ok: false,
          reason: errorReason(error, 'Failed to unarchive session'),
        };
      }
    },
    async dispatchPrompt(
      runtime: WorkspaceRuntime,
      sessionId: string,
      promptText: string,
      idempotencyKey: string,
    ): Promise<{ ok: true } | { ok: false; reason: string }> {
      if (isInternalWorkspaceRuntime(runtime)) {
        return {
          ok: false,
          reason: 'This action is not supported in a standalone session',
        };
      }
      const assertCurrent = captureRuntimeGenerationAssertion(
        workspaceRegistry,
        runtime,
      );
      const checkLiveOwner = (): string | undefined => {
        const owner = workspaceRegistry.resolveLiveSessionOwner(sessionId);
        if (owner.kind === 'unavailable') {
          return 'Workspace runtime unavailable';
        }
        if (owner.kind === 'ambiguous') {
          return 'Ambiguous session workspace owner';
        }
        if (owner.kind === 'not_found') {
          return 'Session is not currently live';
        }
        if (
          owner.runtime.workspaceId !== runtime.workspaceId ||
          owner.runtime !== runtime
        ) {
          return 'Session belongs to a different workspace runtime';
        }
        return undefined;
      };
      const preflightOwnerError = checkLiveOwner();
      if (preflightOwnerError) {
        return { ok: false, reason: preflightOwnerError };
      }
      try {
        return await archiveCoordinator.runSharedMany([sessionId], async () => {
          const primedTailUuid = await prefetchBridgeTranscriptTailUuid(
            runtime.bridge,
            sessionId,
          );
          assertCurrent?.();
          runtime.generationGuard?.assertOpen();
          const lockedOwnerError = checkLiveOwner();
          if (lockedOwnerError) {
            return { ok: false, reason: lockedOwnerError };
          }
          const liveRow = findLiveWorkspaceSession(runtime, sessionId);
          if (!liveRow || !isSessionSummaryIdle(liveRow)) {
            return { ok: false, reason: 'Session is no longer idle' };
          }
          withPrimedTranscriptTailUuid(
            runtime.bridge,
            sessionId,
            primedTailUuid,
            () =>
              admitSessionPrompt(
                {
                  archiveCoordinator,
                  daemonLog,
                  promptDeadlineMs,
                },
                {
                  runtime,
                  sessionId,
                  prompt: [{ type: 'text', text: promptText }],
                  request: {},
                  classification: {
                    channelPrompt: false,
                    submittedPrompt: promptText,
                    requestedChannelPrompt: false,
                  },
                  idempotencyKey,
                },
              ),
          );
          return { ok: true };
        });
      } catch (error) {
        return {
          ok: false,
          reason: errorReason(error, 'Failed to dispatch playbook prompt'),
        };
      }
    },
  };
}
