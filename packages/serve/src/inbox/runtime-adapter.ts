/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { META_KEYS } from '@qwen-code/acp-protocol/child/meta-keys.js';
import type {
  BridgeSessionSummary,
  SessionPrInfo,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import type { ExecutionSandboxSettings } from '@qwen-code/settings/config/execution-sandbox-settings.js';
import type {
  InboxAgentModelPool,
  InboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  fetchRemoteWebUrl,
  parsePullRequestViewUrlParts,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { readSessionPrsDetailed } from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import {
  readSessionTitleSidecarAsync,
  sessionTitleSidecarPath,
} from '@qwen-code/qwen-code-core/services/session-title-sidecar.js';
import { readWorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import type { DaemonLogger } from '../daemon-logger.js';
import {
  prefetchBridgeTranscriptTailUuid,
  withPrimedTranscriptTailUuid,
} from '../prompt-terminal-ledger.js';
import { captureRuntimeGenerationAssertion } from '../routes/runtime-generation-assertion.js';
import { runWithSessionListInvalidation } from '../routes/session-catalog.js';
import {
  collectActivePrWatches,
  prWatchKey,
  type ActivePrWatches,
} from '../routes/session-pr-watches.js';
import { admitSessionPrompt } from '../routes/session-prompt-admission.js';
import {
  applySessionModelTransient,
  listRuntimeRepairModels,
  PrRepairModelRouter,
} from '../server/pr-repair-model-router.js';
import { DEFAULT_AUTOFIX_PR_REPAIR_CONFIG } from '../server/pr-watch-config.js';
import {
  archiveDaemonSessions,
  logSessionArchiveWarning,
  unarchiveDaemonSessions,
  type DaemonArchiveSessionOutcome,
  type SessionArchiveCoordinator,
} from '../server/session-archive.js';
import { restoreSessionCore } from '../server/session-restore.js';
import type { RequestedSessionIdAdmission } from '../session-id-admission.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import type { ModelRouteHealthTracker } from '../model-route-health.js';
import type { InboxPrEvidence, InboxSessionEvidence } from './cluster.js';
import {
  resolveDefaultInboxModelId,
  type InboxModelProtocol,
  type InboxModelRoute,
} from './conversation-model.js';
import type { InboxEvent } from './events.js';
import type {
  InboxArchiveAdmissionAssertion,
  InboxArchiveSessionResult,
  InboxExecutorDeps,
} from './executor.js';
import {
  executeWithInboxModelPool,
  selectAuthorizedInboxModelPool,
  type InboxKnowledgePreferenceList,
  type InboxModelPoolAttemptOutcome,
  type InboxModelPoolCandidateAttempt,
  type InboxModelRoutingAudit,
} from './model-pool-runtime.js';
import type { PlanInboxOptions } from './plan.js';

const MAX_PR_EVIDENCE = 24;
const MAX_TITLE_CHARS = 200;
const MAX_EXCERPT_CHARS = 600;
const MAX_FAILING_CHECKS = 10;
const SAFE_SESSION_ID = /^(?!\.\.?$)[\w.-]{1,160}$/;

type RuntimeRegistry = Pick<WorkspaceRegistry, 'getByWorkspaceId'>;

export interface ColdSessionInspection {
  hasWorktree: boolean;
  worktreeRemoved?: boolean;
  title?: string;
}

export interface InboxRuntimeInspectorOptions {
  collectPrWatches?: (
    workspaceCwd: string,
  ) => Promise<ActivePrWatches | undefined>;
  readSidecarPrs?: (
    runtime: WorkspaceRuntime,
    sessionId: string,
  ) => Promise<readonly SessionPrInfo[] | undefined>;
  inspectColdSession?: (
    runtime: WorkspaceRuntime,
    sessionId: string,
    signal: AbortSignal,
  ) => Promise<ColdSessionInspection | undefined>;
  onPrEvidence?: (evidence: InboxPrEvidence) => void;
}

export interface InboxRuntimeExecutorFactoryDeps {
  workspaceRegistry: WorkspaceRegistry;
  archiveCoordinator: SessionArchiveCoordinator;
  requestedSessionIdAdmission?: RequestedSessionIdAdmission;
  executionSandbox?: ExecutionSandboxSettings;
  isClosing?: () => boolean;
  events: () => readonly InboxEvent[];
  daemonLog?: DaemonLogger;
  promptDeadlineMs?: number;
  auditFilePath?: string;
  collectPrWatches?: (
    workspaceCwd: string,
  ) => Promise<ActivePrWatches | undefined>;
  isColdSessionActive?: (
    runtime: WorkspaceRuntime,
    sessionId: string,
  ) => Promise<boolean>;
  restoreSession?: (
    runtime: WorkspaceRuntime,
    sessionId: string,
  ) => Promise<void>;
  repairModelRouter?: PrRepairModelRouter;
  getRepairModelRouter?: () => PrRepairModelRouter | undefined;
  modelRouteHealthTracker?: Pick<ModelRouteHealthTracker, 'snapshot'>;
  readInboxAgentSettings?: () => InboxAgentSettings | undefined;
  readConfirmedPreferences?: (
    workspaceId: string,
  ) => InboxKnowledgePreferenceList;
  listModelRoutes?: () => readonly InboxModelRoute[];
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

function isSessionSummaryIdle(
  row: BridgeSessionSummary,
  allowUnknownActiveWork = false,
  allowFallbackTurnError = false,
): boolean {
  if (row.isArchived) return false;
  if (row.activeWorkState === 'unknown') {
    if (!allowUnknownActiveWork) return false;
  } else if (row.activeWorkState === 'unsupported') {
    return false;
  }
  return !(
    row.isWaitingForPermission ||
    row.isWaitingForUserQuestion ||
    (row.pendingInteractionCount ?? 0) > 0 ||
    (row.hasTurnError && !allowFallbackTurnError) ||
    row.hasActivePrompt ||
    (row.pendingPromptCount ?? 0) > 0 ||
    row.hasRunningBackgroundTasks ||
    row.activeWorkState === 'active'
  );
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

interface SidecarPrReadResult {
  prs?: readonly SessionPrInfo[];
  unreadable?: boolean;
}

async function readActiveSidecarPrsDetailed(
  runtime: WorkspaceRuntime,
  sessionId: string,
): Promise<SidecarPrReadResult> {
  if (!runtime.sessionRuntimeBaseDir) return {};
  try {
    return await runWithWorkspaceRuntimeStorage(runtime, async () => {
      const service = createWorkspaceRuntimeSessionService(runtime);
      if (
        !(await service.sessionPrSidecarBelongsToCurrentProject(
          sessionId,
          'active',
        ))
      ) {
        return {};
      }
      const prPath = service.getPrSessionPathForArchiveState(
        sessionId,
        'active',
      );
      const sidecar = await readSessionPrsDetailed(prPath);
      if (sidecar.status === 'ok') return { prs: sidecar.prs };
      if (sidecar.status === 'absent') return {};
      return { unreadable: true };
    });
  } catch {
    return { unreadable: true };
  }
}

async function isActiveRegularDiskSession(
  runtime: WorkspaceRuntime,
  sessionId: string,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  if (!runtime.sessionRuntimeBaseDir || !SAFE_SESSION_ID.test(sessionId)) {
    return false;
  }
  try {
    return await runWithWorkspaceRuntimeStorage(runtime, async () => {
      const service = createWorkspaceRuntimeSessionService(runtime);
      const transcriptPath = service.getSessionTranscriptPath(sessionId);
      const st = await lstat(transcriptPath);
      if (st.isSymbolicLink() || !st.isFile() || st.size === 0) {
        return false;
      }
      return service.sessionExists(sessionId, signal ? { signal } : {});
    });
  } catch (error) {
    signal?.throwIfAborted();
    void error;
    return false;
  }
}

async function readColdActiveSession(
  runtime: WorkspaceRuntime,
  sessionId: string,
  signal: AbortSignal,
): Promise<ColdSessionInspection | undefined> {
  signal.throwIfAborted();
  if (!runtime.sessionRuntimeBaseDir || !SAFE_SESSION_ID.test(sessionId)) {
    return undefined;
  }
  try {
    return await runWithWorkspaceRuntimeStorage(runtime, async () => {
      const service = createWorkspaceRuntimeSessionService(runtime);
      const transcriptPath = service.getSessionTranscriptPath(sessionId);
      let st;
      try {
        st = await lstat(transcriptPath);
      } catch {
        signal.throwIfAborted();
        return undefined;
      }
      if (st.isSymbolicLink() || !st.isFile() || st.size === 0) {
        return undefined;
      }
      if (!(await service.sessionExists(sessionId, { signal }))) {
        return undefined;
      }
      const wtPath = service.getWorktreeSessionPathForArchiveState(
        sessionId,
        'active',
      );
      let hasWorktree = false;
      let worktreeRemoved: boolean | undefined;
      let wtInvalid = false;
      try {
        const wt = await readWorktreeSession(wtPath, {
          signal,
          onInvalid: () => {
            wtInvalid = true;
          },
        });
        if (wtInvalid) {
          hasWorktree = true;
          worktreeRemoved = false;
        } else if (wt) {
          hasWorktree = true;
          worktreeRemoved = Boolean(wt.worktreeRemoved);
        }
      } catch {
        signal.throwIfAborted();
        hasWorktree = true;
        worktreeRemoved = false;
      }
      let title: string | undefined;
      try {
        const sidecar = await readSessionTitleSidecarAsync(
          sessionTitleSidecarPath(dirname(transcriptPath), sessionId),
          { signal },
        );
        const trimmed = sidecar?.displayName?.trim();
        if (trimmed) title = trimmed.slice(0, MAX_TITLE_CHARS);
      } catch {
        signal.throwIfAborted();
        title = undefined;
      }
      return {
        hasWorktree,
        ...(worktreeRemoved !== undefined ? { worktreeRemoved } : {}),
        ...(title ? { title } : {}),
      };
    });
  } catch {
    signal.throwIfAborted();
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

export async function inspectInboxPrRuntime(
  registry: WorkspaceRegistry,
  workspaceIds: readonly string[],
  workspaceId: string,
  pr: Pick<SessionPrInfo, 'url' | 'number'>,
  boundId?: string,
  collect = collectActivePrWatches,
) {
  const parsed = parsePullRequestViewUrlParts(pr.url);
  if (
    !workspaceId ||
    !workspaceIds.includes(workspaceId) ||
    parsed?.number !== pr.number ||
    !parsed
  )
    return;
  const runtime = getStrictTrustedRuntime(registry, workspaceId);
  if (
    !runtime ||
    isInternalWorkspaceRuntime(runtime) ||
    !runtime.sessionRuntimeBaseDir ||
    runtime.routeFileSystemFactory.sshWorkspace ||
    runtime.env.envFileReadFailed ||
    (runtime.env.mode === 'runtime-overlay' && !runtime.env.effectiveEnv)
  )
    return;
  const generation = captureRuntimeGenerationAssertion(registry, runtime);
  const assertCurrent = () => {
    generation?.();
    runtime.generationGuard?.assertOpen();
    if (
      !workspaceIds.includes(workspaceId) ||
      getStrictTrustedRuntime(registry, workspaceId) !== runtime
    )
      throw new Error('Stale Inbox workspace');
  };
  assertCurrent();
  const remote = await fetchRemoteWebUrl(
    runtime.workspaceCwd,
    runtime.env.effectiveEnv,
  );
  const key = prWatchKey(parsed.canonicalUrl, pr.number);
  if (
    !key ||
    !remote ||
    prWatchKey(remote, pr.number) !== key ||
    new URL(remote).port !== new URL(pr.url).port
  )
    return;
  assertCurrent();
  const watches = await runWithWorkspaceRuntimeStorage(runtime, () =>
    collect(runtime.workspaceCwd),
  );
  if (!watches) return;
  for (const keys of watches.values()) if (keys.has(key)) return;
  assertCurrent();
  const bindings = new Map<string, SessionPrInfo[]>();
  const add = (id: string, prs: readonly SessionPrInfo[]) => {
    if (!SAFE_SESSION_ID.test(id)) throw new Error('Invalid Inbox session');
    const list = bindings.get(id) ?? [];
    list.push(...prs);
    bindings.set(id, list);
  };
  await runWithWorkspaceRuntimeStorage(runtime, async () => {
    const service = createWorkspaceRuntimeSessionService(runtime);
    for (const id of service.listSessionIdsWithPrSidecar('active')) {
      assertCurrent();
      const path = service.getPrSessionPathForArchiveState(id, 'active');
      if (!(await lstat(path)).isFile()) throw new Error('Unsafe PR sidecar');
      const result = await readSessionPrsDetailed(path);
      if (result.status !== 'ok' || result.droppedSnapshots?.length)
        throw new Error('Unknown PR bindings');
      if (
        id !== boundId &&
        !result.prs.some((p) => prWatchKey(p.url, p.number) === key)
      )
        continue;
      if (
        !(await isActiveRegularDiskSession(runtime, id)) ||
        (await service.readSessionHeadOwnership(id, 'active')) !== true
      )
        throw new Error('Unknown PR owner');
      add(id, result.prs);
    }
    if (boundId && !bindings.has(boundId)) {
      if (
        !(await isActiveRegularDiskSession(runtime, boundId)) ||
        (await service.readSessionHeadOwnership(boundId, 'active')) !== true
      )
        throw new Error('Missing Inbox binding evidence');
      add(boundId, []);
    }
  });
  assertCurrent();
  const live = new Map<string, BridgeSessionSummary>();
  for (const row of runtime.bridge.listWorkspaceSessions(
    runtime.workspaceCwd,
  )) {
    if (row.workspaceCwd !== runtime.workspaceCwd || live.has(row.sessionId))
      return;
    live.set(row.sessionId, row);
    if (!row.isArchived) add(row.sessionId, row.prs ?? []);
  }
  const developers = new Set<string>();
  const reviewers = new Set<string>();
  for (const [id, prs] of bindings) {
    for (const p of prs) {
      if (prWatchKey(p.url, p.number) !== key) continue;
      if (
        parsePullRequestViewUrlParts(p.url)?.number !== p.number ||
        new URL(p.url).port !== new URL(pr.url).port
      )
        return;
      if (p.source === 'review' || p.role === 'review' || p.role === 'verify')
        reviewers.add(id);
      else if (p.source === 'create' || p.source === 'worktree')
        developers.add(id);
      else return;
    }
  }
  if (developers.size > 1) return;
  const [developer] = developers;
  const status = (id: string) => {
    if (!SAFE_SESSION_ID.test(id) || reviewers.has(id) || watches.get(id)?.size)
      return;
    const owner = registry.resolveLiveSessionOwner(id);
    const row = live.get(id);
    if (!row) {
      if (
        owner.kind === 'not_found' &&
        !runtime.bridge.hasSessionOrPendingRegistration(id) &&
        bindings.has(id)
      )
        return 'cold';
      return;
    }
    if (
      owner.kind !== 'found' ||
      owner.runtime !== runtime ||
      !isSessionSummaryIdle(row) ||
      row.activeWorkState !== 'idle' ||
      row.pendingInteractions?.length ||
      row.needsContinuation ||
      row.retryStatus ||
      row.scheduledTaskPending ||
      row.worktree?.worktreeRemoved
    )
      return;
    return 'idle';
  };
  if (developer && !status(developer)) return;
  return { runtime, assertCurrent, developer, status, bindings };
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
  const readSidecarPrs = options.readSidecarPrs
    ? async (
        runtime: WorkspaceRuntime,
        sessionId: string,
      ): Promise<SidecarPrReadResult> => ({
        prs: await options.readSidecarPrs!(runtime, sessionId),
      })
    : readActiveSidecarPrsDetailed;
  const inspectColdSession =
    options.inspectColdSession ?? readColdActiveSession;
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
    if (rows === undefined) return undefined;
    const liveRow = rows.find(
      (s) =>
        s.sessionId === sessionId && s.workspaceCwd === runtime.workspaceCwd,
    );
    if (liveRow?.isArchived) return undefined;

    let state: InboxSessionEvidence['state'];
    let hasWorktree: boolean;
    let worktreeRemoved: boolean | undefined;
    let title: string | undefined;
    let tailExcerpt: string | undefined;
    let livePrs: readonly SessionPrInfo[] | undefined;

    if (liveRow) {
      const derived = deriveSessionState(liveRow);
      if (!derived) return undefined;
      state = derived;
      hasWorktree = Boolean(liveRow.worktree);
      worktreeRemoved = liveRow.worktree
        ? Boolean(liveRow.worktree.worktreeRemoved)
        : undefined;
      title = liveRow.displayName
        ? liveRow.displayName.slice(0, MAX_TITLE_CHARS)
        : undefined;
      tailExcerpt = liveRow.turnError?.message
        ? liveRow.turnError.message.slice(0, MAX_EXCERPT_CHARS)
        : undefined;
      livePrs = liveRow.prs;
    } else {
      const cold = await inspectColdSession(runtime, sessionId, signal);
      signal.throwIfAborted();
      if (!cold) return undefined;
      state = 'idle';
      hasWorktree = cold.hasWorktree;
      worktreeRemoved = cold.worktreeRemoved;
      title = cold.title ? cold.title.slice(0, MAX_TITLE_CHARS) : undefined;
    }

    const [watches, sidecarResult] = await Promise.all([
      getCachedWatches(runtime),
      readSidecarPrs(runtime, sessionId),
    ]);
    signal.throwIfAborted();

    const mergedPrs = mergeSessionPrLists(livePrs, sidecarResult.prs);
    const hasOpenPr =
      sidecarResult.unreadable === true ||
      mergedPrs.some(
        (pr) =>
          pr.state === 'open' &&
          pr.source !== 'review' &&
          pr.role !== 'review' &&
          pr.role !== 'verify',
      );
    const sessionWatchKeys = watches?.get(sessionId);
    const eventsMap = resolveEventMap();
    const prs: InboxPrEvidence[] = [];
    for (const pr of mergedPrs) {
      if (prs.length >= MAX_PR_EVIDENCE) break;
      const eventId = computePrEventId(workspaceId, sessionId, pr.url);
      const matchedEvent = eventsMap.get(eventId);
      if (!matchedEvent) continue;
      const watchKey =
        watches !== undefined &&
        Number.isSafeInteger(pr.number) &&
        pr.number > 0
          ? prWatchKey(pr.url, pr.number)
          : undefined;
      const prWatching =
        watches === undefined
          ? undefined
          : !sessionWatchKeys || sessionWatchKeys.size === 0
            ? false
            : watchKey !== undefined
              ? sessionWatchKeys.has(watchKey)
              : true;
      const evidence: InboxPrEvidence = {
        eventId,
        version: matchedEvent.version,
        ...(Number.isSafeInteger(pr.number) && pr.number > 0
          ? { number: pr.number }
          : {}),
        url: pr.url,
        role: mapPrRole(pr),
        ...(prWatching !== undefined ? { watching: prWatching } : {}),
        ...classifyPrEvidence(pr),
      };
      prs.push(evidence);
      options.onPrEvidence?.(evidence);
    }

    return {
      workspaceId,
      sessionId,
      state,
      hasWorktree,
      ...(worktreeRemoved !== undefined ? { worktreeRemoved } : {}),
      ...(hasOpenPr ? { hasOpenPr: true } : {}),
      ...(watches !== undefined
        ? { watching: (sessionWatchKeys?.size ?? 0) > 0 }
        : {}),
      ...(title ? { title } : {}),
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
    requestedSessionIdAdmission,
    executionSandbox,
    isClosing,
    events,
    daemonLog,
    promptDeadlineMs,
    auditFilePath,
  } = deps;
  const collectPrWatches = deps.collectPrWatches ?? collectActivePrWatches;
  const checkColdActive =
    deps.isColdSessionActive ?? isActiveRegularDiskSession;
  const fallbackRepairRouter = new PrRepairModelRouter(
    DEFAULT_AUTOFIX_PR_REPAIR_CONFIG,
  );
  const getRepairRouter = (): PrRepairModelRouter =>
    deps.getRepairModelRouter?.() ??
    deps.repairModelRouter ??
    fallbackRepairRouter;
  const coldRestoredAt = new Map<string, number>();
  const COLD_RESTORE_HANDOFF_TTL_MS = 30_000;
  const MAX_COLD_RESTORE_HANDOFF_ENTRIES = 512;

  const consumeColdRestoredHandoff = (
    workspaceId: string,
    sessionId: string,
  ): boolean => {
    const key = `${workspaceId}\0${sessionId}`;
    const restoredAt = coldRestoredAt.get(key);
    coldRestoredAt.delete(key);
    return (
      restoredAt !== undefined &&
      Date.now() - restoredAt < COLD_RESTORE_HANDOFF_TTL_MS
    );
  };

  const recordColdRestoredHandoff = (
    workspaceId: string,
    sessionId: string,
  ): void => {
    const nowMs = Date.now();
    for (const [entryKey, ts] of coldRestoredAt) {
      if (nowMs - ts >= COLD_RESTORE_HANDOFF_TTL_MS) {
        coldRestoredAt.delete(entryKey);
      }
    }
    const key = `${workspaceId}\0${sessionId}`;
    coldRestoredAt.delete(key);
    coldRestoredAt.set(key, nowMs);
    while (coldRestoredAt.size > MAX_COLD_RESTORE_HANDOFF_ENTRIES) {
      const oldest = coldRestoredAt.keys().next().value;
      if (oldest === undefined) break;
      coldRestoredAt.delete(oldest);
    }
  };

  type PreparedLiveSession =
    | {
        ok: true;
        assertCurrent: (() => void) | undefined;
        checkLiveOwner: () => string | undefined;
        restoredCold: boolean;
      }
    | { ok: false; reason: string };

  const prepareLiveSession = async (
    runtime: WorkspaceRuntime,
    sessionId: string,
  ): Promise<PreparedLiveSession> => {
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
    let restoredCold = false;
    const preflightOwner = workspaceRegistry.resolveLiveSessionOwner(sessionId);
    if (preflightOwner.kind === 'not_found') {
      const restorer =
        deps.restoreSession ??
        (requestedSessionIdAdmission
          ? async (targetRuntime: WorkspaceRuntime, targetId: string) => {
              const result = await restoreSessionCore({
                action: 'resume',
                runtime: targetRuntime,
                workspaceCwd: targetRuntime.workspaceCwd,
                sessionId: targetId,
                archiveCoordinator,
                requestedSessionIdAdmission,
                assertRuntimeGenerationOpen: () => {
                  assertCurrent?.();
                  targetRuntime.generationGuard?.assertOpen();
                },
                daemonLog,
                materializeLiveConversationDirectory: undefined,
                historyPageSize: undefined,
                liveReplayMode: undefined,
                compactedReplayMode: undefined,
                clientId: undefined,
                approvalMode: undefined,
                restoreSource: {
                  sourceType: 'inbox_agent',
                  sourceId: targetId,
                },
                isCancelled: () => isClosing?.() === true,
                executionSandbox,
              });
              if (result.kind !== 'restored') {
                throw new Error('Session restore was cancelled');
              }
            }
          : undefined);
      if (!restorer) {
        return { ok: false, reason: 'Session is not currently live' };
      }
      if (
        typeof runtime.bridge.hasSessionOrPendingRegistration === 'function' &&
        runtime.bridge.hasSessionOrPendingRegistration(sessionId)
      ) {
        return { ok: false, reason: 'Session is no longer idle' };
      }
      const coldActive = await checkColdActive(runtime, sessionId);
      if (!coldActive) {
        return { ok: false, reason: 'Session not found' };
      }
      try {
        assertCurrent?.();
        runtime.generationGuard?.assertOpen();
        await restorer(runtime, sessionId);
        assertCurrent?.();
        runtime.generationGuard?.assertOpen();
        restoredCold = true;
      } catch (error) {
        return {
          ok: false,
          reason: errorReason(error, 'Failed to restore session'),
        };
      }
    }
    const preflightOwnerError = checkLiveOwner();
    if (preflightOwnerError) {
      return { ok: false, reason: preflightOwnerError };
    }
    return { ok: true, assertCurrent, checkLiveOwner, restoredCold };
  };

  const applySessionModelForDispatch = async (
    runtime: WorkspaceRuntime,
    sessionId: string,
    explicitModelServiceId?: string,
  ): Promise<{ ok: true } | { ok: false; reason: string }> => {
    const router = getRepairRouter();
    if (explicitModelServiceId === undefined && !router.hasCandidatesFor()) {
      return { ok: true };
    }
    const prep = await prepareLiveSession(runtime, sessionId);
    if (!prep.ok) return prep;
    try {
      return await archiveCoordinator.runSharedMany([sessionId], async () => {
        prep.assertCurrent?.();
        runtime.generationGuard?.assertOpen();
        const lockedOwnerError = prep.checkLiveOwner();
        if (lockedOwnerError) {
          return { ok: false, reason: lockedOwnerError };
        }
        const liveRow = findLiveWorkspaceSession(runtime, sessionId);
        if (!liveRow || !isSessionSummaryIdle(liveRow, prep.restoredCold)) {
          return { ok: false, reason: 'Session is no longer idle' };
        }
        const result = await router.selectAndApplySessionModel({
          runtime,
          sessionId,
          ...(explicitModelServiceId !== undefined
            ? { explicitModelServiceId }
            : {}),
          listAvailableModels: listRuntimeRepairModels,
          setSessionModel: applySessionModelTransient,
        });
        prep.assertCurrent?.();
        runtime.generationGuard?.assertOpen();
        if (result.applied || result.reason === 'unconfigured') {
          if (prep.restoredCold) {
            recordColdRestoredHandoff(runtime.workspaceId, sessionId);
          }
          return { ok: true };
        }
        coldRestoredAt.delete(`${runtime.workspaceId}\0${sessionId}`);
        return {
          ok: false,
          reason:
            result.message ||
            `Failed to switch session model (${result.reason})`,
        };
      });
    } catch (error) {
      coldRestoredAt.delete(`${runtime.workspaceId}\0${sessionId}`);
      return {
        ok: false,
        reason: errorReason(error, 'Failed to switch session model'),
      };
    }
  };

  const INITIAL_DELIVERY_WAIT_MS = 15_000;
  const DELIVERY_DRAIN_WAIT_MS = 100;
  const DELIVERY_UPDATES = new Set([
    'agent_message_chunk',
    'agent_thought_chunk',
    'tool_call',
    'tool_call_update',
  ]);

  function isDeliveryBridgeEvent(
    event: BridgeEvent,
    promptId: string,
  ): boolean {
    if (event.type === 'turn_complete') {
      const data = event.data as Record<string, unknown> | undefined;
      if (data?.['stopReason'] === 'cancelled') return false;
      return data?.['promptId'] === undefined || data['promptId'] === promptId;
    }
    if (event.type !== 'session_update') return false;
    const data = event.data as Record<string, unknown> | undefined;
    const update = data?.['update'] as Record<string, unknown> | undefined;
    const kind = update?.['sessionUpdate'];
    if (typeof kind !== 'string' || !DELIVERY_UPDATES.has(kind)) return false;
    const meta = update?.['_meta'] as Record<string, unknown> | undefined;
    if (
      meta &&
      ('backgroundTurn' in meta ||
        'executionLifecycle' in meta ||
        meta[META_KEYS.discreteMessage] === true ||
        meta['discreteMessage'] === true ||
        (typeof meta['source'] === 'string' &&
          (meta['source'].startsWith('background_') ||
            meta['source'] === 'chat_compression')))
    ) {
      return false;
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') return true;
    const content = update?.['content'] as Record<string, unknown> | undefined;
    if (content === undefined) {
      return meta === undefined;
    }
    if (content['type'] === 'text') {
      return typeof content['text'] === 'string' && content['text'].length > 0;
    }
    return true;
  }

  function isPreLlmOverrideError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const obj = error as Record<string, unknown>;
    const data = obj['data'];
    const kind =
      data && typeof data === 'object'
        ? (data as Record<string, unknown>)['errorKind']
        : obj['errorKind'];
    return (
      kind === 'model_config_invalid' || kind === 'model_context_incompatible'
    );
  }

  function isTurnErrorBridgeEvent(
    event: BridgeEvent,
    promptId: string,
  ): boolean {
    if (event.type !== 'turn_error') return false;
    const data = event.data as Record<string, unknown> | undefined;
    return data?.['promptId'] === undefined || data['promptId'] === promptId;
  }

  async function dispatchPromptWithModelOverride(
    runtime: WorkspaceRuntime,
    sessionId: string,
    promptText: string,
    idempotencyKey: string,
    pool: InboxAgentModelPool,
    candidate: InboxModelPoolCandidateAttempt,
    signal?: AbortSignal,
  ): Promise<InboxModelPoolAttemptOutcome<InboxModelRoutingAudit | undefined>> {
    if (signal?.aborted) {
      return {
        ok: false,
        sideEffectFree: false,
        cancelled: true,
        detail: 'Execution cancelled',
      };
    }
    const prep = await prepareLiveSession(runtime, sessionId);
    if (!prep.ok) {
      return { ok: false, sideEffectFree: false, detail: prep.reason };
    }
    const allowUnknownActiveWork =
      prep.restoredCold ||
      consumeColdRestoredHandoff(runtime.workspaceId, sessionId);
    if (prep.restoredCold) {
      recordColdRestoredHandoff(runtime.workspaceId, sessionId);
    }

    let turnError: unknown;
    let sawTurnErrorCallback = false;
    let turnCancelled = false;
    let startEventId = 0;
    let admission: ReturnType<typeof admitSessionPrompt>;
    try {
      const admitted = await archiveCoordinator.runSharedMany(
        [sessionId],
        async () => {
          const primedTailUuid = await prefetchBridgeTranscriptTailUuid(
            runtime.bridge,
            sessionId,
          );
          prep.assertCurrent?.();
          runtime.generationGuard?.assertOpen();
          const lockedOwnerError = prep.checkLiveOwner();
          if (lockedOwnerError) {
            return { ok: false as const, reason: lockedOwnerError };
          }
          const liveRow = findLiveWorkspaceSession(runtime, sessionId);
          if (
            !liveRow ||
            !isSessionSummaryIdle(
              liveRow,
              allowUnknownActiveWork,
              candidate.attemptIndex > 0,
            )
          ) {
            return { ok: false as const, reason: 'Session is no longer idle' };
          }
          let currentPool: InboxAgentModelPool | undefined;
          let routeAuthorized = false;
          try {
            currentPool = deps
              .readInboxAgentSettings?.()
              ?.modelPools?.find((p) => p.id === pool.id);
            routeAuthorized =
              deps
                .listModelRoutes?.()
                .some((route) => route.id === candidate.modelServiceId) ??
              false;
          } catch (error) {
            daemonLog?.warn('Model pool settings unreadable before dispatch', {
              workspaceId: runtime.workspaceId,
              errorType:
                error instanceof Error ? error.constructor.name : typeof error,
            });
            return {
              ok: false as const,
              reason: 'Model pool settings unreadable',
              settingsUnreadable: true as const,
            };
          }
          if (!isDeepStrictEqual(currentPool, pool) || !routeAuthorized) {
            return {
              ok: false as const,
              reason: 'Model pool authorization changed',
              revoked: true,
            };
          }
          startEventId =
            typeof runtime.bridge.getSessionLastEventId === 'function'
              ? runtime.bridge.getSessionLastEventId(sessionId)
              : 0;
          const result = withPrimedTranscriptTailUuid(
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
                  modelRouting: candidate.routing,
                  signal,
                  turnModelOverride: {
                    modelServiceId: candidate.modelServiceId,
                    ...(candidate.reasoningEffort !== undefined
                      ? { reasoningEffort: candidate.reasoningEffort }
                      : {}),
                  },
                  onTurnCancelled: () => {
                    turnCancelled = true;
                  },
                  onTurnError: (error) => {
                    turnError = error;
                    sawTurnErrorCallback = true;
                  },
                },
              ),
          );
          return { ok: true as const, admission: result };
        },
      );
      if (!admitted.ok) {
        if ('settingsUnreadable' in admitted && admitted.settingsUnreadable) {
          return {
            ok: false,
            sideEffectFree: true,
            pauseReason: 'settings-unreadable',
            detail: admitted.reason,
          };
        }
        return {
          ok: false,
          sideEffectFree: !!admitted.revoked,
          ...(admitted.revoked
            ? { failureReason: 'config-invalid' as const }
            : {}),
          detail: admitted.reason,
        };
      }
      admission = admitted.admission;
    } catch (error) {
      const isAbort =
        Boolean(signal?.aborted) ||
        (error instanceof Error && error.name === 'AbortError');
      return {
        ok: false,
        sideEffectFree: !isAbort,
        ...(isAbort ? { cancelled: true as const } : {}),
        error,
        detail: isAbort
          ? 'Execution cancelled'
          : errorReason(error, 'Failed to dispatch playbook prompt'),
      };
    }

    if (admission.deduplicated) {
      return { ok: true, value: admission.modelRouting };
    }

    const promptId = admission.promptId;
    const canSubscribe = typeof runtime.bridge.subscribeEvents === 'function';
    const watchAbort = new AbortController();
    let delivered = false;
    let sawTurnErrorEvent = false;
    let lastSeenEventId = startEventId;
    let resolveDeliverySignal: (() => void) | undefined;
    let resolveDrainSignal: (() => void) | undefined;
    let targetEndEventId: number | undefined;

    const deliveryPromise = new Promise<'delivered'>((resolve) => {
      resolveDeliverySignal = () => resolve('delivered');
    });

    const pump = (async () => {
      if (!canSubscribe) return;
      try {
        for await (const event of runtime.bridge.subscribeEvents(sessionId, {
          lastEventId: startEventId,
          signal: watchAbort.signal,
        })) {
          if (typeof event.id === 'number' && event.id > lastSeenEventId) {
            lastSeenEventId = event.id;
          }
          if (isDeliveryBridgeEvent(event, promptId)) {
            delivered = true;
            resolveDeliverySignal?.();
            resolveDrainSignal?.();
            break;
          }
          if (isTurnErrorBridgeEvent(event, promptId)) {
            sawTurnErrorEvent = true;
            resolveDrainSignal?.();
          }
          if (
            targetEndEventId !== undefined &&
            lastSeenEventId >= targetEndEventId
          ) {
            resolveDrainSignal?.();
          }
        }
      } catch {
        // Subscription aborted or session closed; handled by settle check below.
      }
    })();

    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      waitTimer = setTimeout(
        () => resolve('timeout'),
        INITIAL_DELIVERY_WAIT_MS,
      );
      waitTimer.unref?.();
    });

    const settledPromise = admission.settled.then(() => 'settled' as const);

    try {
      const winner = await Promise.race([
        deliveryPromise,
        settledPromise,
        timeoutPromise,
      ]);

      if (winner === 'delivered' || winner === 'timeout') {
        return { ok: true, value: undefined };
      }

      if (delivered) {
        return { ok: true, value: undefined };
      }
      if (turnCancelled) {
        admission.releaseIdempotencyKey?.();
        return {
          ok: false,
          sideEffectFree: false,
          cancelled: true,
          detail: 'Execution cancelled',
        };
      }
      if (!sawTurnErrorCallback) {
        return { ok: true, value: undefined };
      }

      let endEventId: number | undefined;
      try {
        endEventId = runtime.bridge.getSessionLastEventId?.(sessionId);
      } catch {
        // An unreadable cursor cannot prove that the turn produced no output.
      }
      targetEndEventId = endEventId;

      if (
        canSubscribe &&
        endEventId !== undefined &&
        endEventId > lastSeenEventId &&
        !sawTurnErrorEvent &&
        !delivered
      ) {
        await new Promise<void>((resolve) => {
          resolveDrainSignal = resolve;
          const drainTimer = setTimeout(resolve, DELIVERY_DRAIN_WAIT_MS);
          drainTimer.unref?.();
        });
      }

      if (delivered) {
        return {
          ok: false,
          sideEffectFree: false,
          error: turnError,
          detail: errorReason(
            turnError,
            'Dispatch failed after delivery; refusing retry',
          ),
        };
      }

      const isRestoreError =
        turnError instanceof Error &&
        turnError.name === 'TurnModelOverrideRestoreError';
      const isAbortError =
        Boolean(signal?.aborted) ||
        (turnError instanceof Error && turnError.name === 'AbortError');
      const verifiedNoOutput =
        !isRestoreError &&
        (isPreLlmOverrideError(turnError) ||
          (canSubscribe &&
            (sawTurnErrorEvent ||
              (endEventId !== undefined &&
                endEventId >= startEventId &&
                lastSeenEventId >= endEventId))));
      if (verifiedNoOutput) {
        admission.releaseIdempotencyKey?.();
      }
      return {
        ok: false,
        sideEffectFree: verifiedNoOutput && !isAbortError,
        ...(isAbortError ? { cancelled: true as const } : {}),
        error: turnError,
        detail: isAbortError
          ? 'Execution cancelled'
          : errorReason(turnError, 'Model dispatch failed'),
      };
    } finally {
      if (waitTimer !== undefined) clearTimeout(waitTimer);
      watchAbort.abort();
      await pump;
    }
  }

  return {
    ...(auditFilePath !== undefined ? { auditFilePath } : {}),
    ...(deps.readInboxAgentSettings
      ? {
          async dispatchPlaybookWithModelPool(input: {
            runtime: WorkspaceRuntime;
            workspaceId: string;
            sessionId: string;
            prSignals: readonly string[];
            promptText: string;
            idempotencyKey: string;
            signal?: AbortSignal;
          }): Promise<
            | { mode: 'legacy' }
            | { ok: true; modelRouting: InboxModelRoutingAudit }
            | {
                ok: false;
                reason: string;
                modelRouting?: InboxModelRoutingAudit;
              }
          > {
            let settings: InboxAgentSettings | undefined;
            try {
              settings = deps.readInboxAgentSettings?.();
            } catch (error) {
              daemonLog?.warn('Model pool settings unreadable', {
                workspaceId: input.workspaceId,
                errorType:
                  error instanceof Error
                    ? error.constructor.name
                    : typeof error,
              });
              return {
                ok: false,
                reason: 'Model pool settings unreadable',
                modelRouting: {
                  outcome: 'paused',
                  pauseReason: 'settings-unreadable',
                },
              };
            }
            if (
              !settings?.modelPools?.some(
                (pool) => pool.purpose === 'maintenance',
              )
            ) {
              return { mode: 'legacy' };
            }
            let confirmedPreferences: InboxKnowledgePreferenceList | undefined;
            try {
              confirmedPreferences = deps.readConfirmedPreferences?.(
                input.workspaceId,
              );
            } catch (error) {
              daemonLog?.warn('Model pool preferences unreadable', {
                workspaceId: input.workspaceId,
                errorType:
                  error instanceof Error
                    ? error.constructor.name
                    : typeof error,
              });
              return {
                ok: false,
                reason: 'Model pool preferences unreadable',
                modelRouting: {
                  outcome: 'paused',
                  pauseReason: 'preferences-unreadable',
                },
              };
            }
            const selection = selectAuthorizedInboxModelPool({
              settings,
              taskCategory: 'maintenance',
              workspaceId: input.workspaceId,
              prSignals: input.prSignals,
              confirmedPreferences,
            });
            if (selection.mode === 'legacy') {
              return { mode: 'legacy' };
            }
            if (selection.mode === 'pause') {
              return {
                ok: false,
                reason: selection.detail,
                modelRouting: {
                  outcome: 'paused',
                  ...(selection.poolId ? { poolId: selection.poolId } : {}),
                  pauseReason: selection.reason,
                  ...(selection.cause ? { pauseCause: selection.cause } : {}),
                },
              };
            }
            const pool = structuredClone(selection.pool);
            const getRoutes = () => deps.listModelRoutes?.() ?? [];
            const execution = await executeWithInboxModelPool({
              pool,
              taskCategory: 'maintenance',
              getRoutes,
              getHealthSnapshot: () => deps.modelRouteHealthTracker?.snapshot(),
              attempt: (candidate) =>
                dispatchPromptWithModelOverride(
                  input.runtime,
                  input.sessionId,
                  input.promptText,
                  input.idempotencyKey,
                  pool,
                  candidate,
                  input.signal,
                ),
            });
            if (execution.ok) {
              return {
                ok: true,
                modelRouting: execution.value ?? execution.routing,
              };
            }
            const cancelled =
              'cancelled' in execution && execution.cancelled === true;
            return {
              ok: false,
              reason: execution.detail,
              ...(cancelled ? {} : { modelRouting: execution.routing }),
            };
          },
        }
      : {}),
    getTrustedRuntime(workspaceId: string): WorkspaceRuntime | undefined {
      return getStrictTrustedRuntime(workspaceRegistry, workspaceId);
    },
    isEventVersionCurrent(eventId: string, eventVersion: string): boolean {
      return events().some(
        (event) => event.id === eventId && event.version === eventVersion,
      );
    },
    async isSessionIdle(
      runtime: WorkspaceRuntime,
      sessionId: string,
    ): Promise<boolean> {
      let rows: readonly BridgeSessionSummary[];
      try {
        rows = runtime.bridge.listWorkspaceSessions(runtime.workspaceCwd);
      } catch {
        return false;
      }
      const liveRow = rows.find(
        (row) =>
          row.sessionId === sessionId &&
          row.workspaceCwd === runtime.workspaceCwd,
      );
      if (liveRow) {
        return isSessionSummaryIdle(liveRow);
      }
      if (
        typeof runtime.bridge.hasSessionOrPendingRegistration === 'function' &&
        runtime.bridge.hasSessionOrPendingRegistration(sessionId)
      ) {
        return false;
      }
      return checkColdActive(runtime, sessionId);
    },
    async hasActivePrWatch(
      runtime: WorkspaceRuntime,
      sessionId: string,
      watchKey?: string,
    ): Promise<boolean | undefined> {
      const watches = await collectPrWatches(runtime.workspaceCwd);
      if (watches === undefined) return undefined;
      const keys = watches.get(sessionId);
      if (!keys || keys.size === 0) return false;
      if (watchKey !== undefined) return keys.has(watchKey);
      return true;
    },
    async archiveSession(
      runtime: WorkspaceRuntime,
      sessionId: string,
      assertAdmission?: InboxArchiveAdmissionAssertion,
    ): Promise<InboxArchiveSessionResult> {
      let outcome: DaemonArchiveSessionOutcome | undefined;
      try {
        const assertGeneration = captureRuntimeGenerationAssertion(
          workspaceRegistry,
          runtime,
        );
        const assertCanMutate = (phase: 'before_close' | 'after_close') => {
          assertGeneration?.();
          const pending = assertAdmission?.(phase);
          if (pending) throw new Error('Inbox admission unavailable');
        };
        assertCanMutate('before_close');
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
                assertCanMutate: () => assertCanMutate('before_close'),
                assertCanMutateAfterClose: () => assertCanMutate('after_close'),
                verifyAfterClose: async () => {
                  assertGeneration?.();
                  await assertAdmission?.('verify_after_close');
                },
                onSessionOutcome: (_sessionId, value) => {
                  outcome = value;
                },
              }),
            ),
        );
        let generationError: string | undefined;
        try {
          assertGeneration?.();
        } catch (error) {
          generationError = errorReason(error, 'Runtime generation changed');
        }
        if (outcome?.applied) {
          const maintenanceError =
            outcome.maintenanceError !== undefined
              ? errorReason(
                  outcome.maintenanceError,
                  'Archive maintenance failed',
                )
              : outcome.error !== undefined
                ? errorReason(outcome.error, 'Archive maintenance failed')
                : generationError;
          return maintenanceError !== undefined
            ? { ok: true, maintenanceError }
            : { ok: true };
        }
        if (generationError !== undefined) {
          return { ok: false, reason: generationError };
        }
        if (result.errors.length > 0) {
          return {
            ok: false,
            reason: errorReason(
              result.errors[0]!.error,
              'Failed to archive session',
            ),
          };
        }
        if (result.alreadyArchived.length > 0) {
          return { ok: false, reason: 'Session is already archived' };
        }
        if (result.notFound.length > 0) {
          return { ok: false, reason: 'Session not found' };
        }
        return { ok: false, reason: 'Failed to archive session' };
      } catch (error) {
        if (outcome?.applied) {
          return {
            ok: true,
            maintenanceError: errorReason(
              outcome.maintenanceError ?? outcome.error ?? error,
              'Archive maintenance failed',
            ),
          };
        }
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
    setSessionModel(
      runtime: WorkspaceRuntime,
      sessionId: string,
      modelServiceId: string,
    ): Promise<{ ok: true } | { ok: false; reason: string }> {
      return applySessionModelForDispatch(runtime, sessionId, modelServiceId);
    },
    applyDefaultRepairModel(
      runtime: WorkspaceRuntime,
      sessionId: string,
    ): Promise<{ ok: true } | { ok: false; reason: string }> {
      return applySessionModelForDispatch(runtime, sessionId);
    },
    async dispatchPrompt(
      runtime: WorkspaceRuntime,
      sessionId: string,
      promptText: string,
      idempotencyKey: string,
    ): Promise<{ ok: true } | { ok: false; reason: string }> {
      const prep = await prepareLiveSession(runtime, sessionId);
      if (!prep.ok) return prep;
      const allowUnknownActiveWork =
        prep.restoredCold ||
        consumeColdRestoredHandoff(runtime.workspaceId, sessionId);
      try {
        return await archiveCoordinator.runSharedMany([sessionId], async () => {
          const primedTailUuid = await prefetchBridgeTranscriptTailUuid(
            runtime.bridge,
            sessionId,
          );
          prep.assertCurrent?.();
          runtime.generationGuard?.assertOpen();
          const lockedOwnerError = prep.checkLiveOwner();
          if (lockedOwnerError) {
            return { ok: false, reason: lockedOwnerError };
          }
          const liveRow = findLiveWorkspaceSession(runtime, sessionId);
          if (
            !liveRow ||
            !isSessionSummaryIdle(liveRow, allowUnknownActiveWork)
          ) {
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
