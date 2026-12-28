/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import type { ReasoningEffort } from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import {
  isWorktreePathInManagedRoots,
  readRuntimeWorktreeRoot,
} from '../server/worktree-root.js';
import {
  GitWorktreeService,
  readWorktreeSessionMarkerStrict,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { readWorktreeSessionStrict } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import {
  prWatchKey,
  type collectActivePrWatches,
} from '../routes/session-pr-watches.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import type { InboxActionExecutor } from './executor.js';
import { isRestrictedNotDeliveredError } from './restricted-delivery.js';
import { isRestrictedTurnSideEffectFreeFailureError } from './restricted-turn.js';
import { inspectInboxPrRuntime } from './runtime-adapter.js';

export interface InboxLifecycleRequest {
  workspaceId: string;
  workspaceIds: readonly string[];
  caseId: string;
  decisionId: string;
  pr: { url: string; number: number };
  session: {
    strategy: 'prefer_existing' | 'existing_only' | 'new_per_case';
    allowCreate: boolean;
    useWorktree: boolean;
    archive: 'never' | 'on_completion';
    archiveDelayMinutes: number;
  };
  executionModelServiceId?: string;
  executionReasoningEffort?: ReasoningEffort;
  binding?: { sessionId: string; createdByAgent: boolean };
}

type Intent = {
  workspaceId: string;
  caseId: string;
  decisionId: string;
  sessionId: string;
};

type Operation = Intent & {
  runtime: WorkspaceRuntime;
  assertCurrent: () => void;
} & (
    | {
        action: 'create_session';
        cwd: string;
        sessionScope: 'thread';
        worktree?: { slug: string };
        modelServiceId?: string;
      }
    | { action: 'resume_session' }
  );

export interface InboxLifecycleDeps {
  registry: WorkspaceRegistry;
  collectPrWatches?: typeof collectActivePrWatches;
  createSessionId?: () => string;
  creationStore?: {
    reserve(intent: Intent): Promise<'fresh' | 'pending' | 'bound'>;
    bind(intent: Intent, receiptId: string): Promise<boolean>;
  };
  admitRestricted?: (
    operation: Operation,
  ) => Promise<{ sessionId: string; receiptId: string }>;
}

export interface InboxArchiveOwnership {
  developer: string;
  head?: string;
  requireHead?: boolean;
}

type Action =
  | { action: 'select' }
  | { action: 'create_session'; targetSessionId?: never }
  | { action: 'resume_session'; targetSessionId: string }
  | {
      action: 'archive_session';
      targetSessionId: string;
      verifiedAt: number;
      eventRefs: ReadonlyArray<{ id: string; version: string }>;
      executor: Pick<InboxActionExecutor, 'isAutopilotSuppressed'>;
      allowTargetOffline?: boolean;
      ownership?: InboxArchiveOwnership;
    };

type Outcome =
  | { kind: 'blocked' | 'reconcile' | 'create_candidate' }
  | {
      kind: 'reuse' | 'resume_candidate' | 'created' | 'resumed';
      sessionId: string;
    }
  | {
      kind: 'archive_eligible';
      sessionId: string;
      ownership: InboxArchiveOwnership;
    };

export async function matchesInboxIsolation(
  runtime: WorkspaceRuntime,
  sessionId: string,
  expectedSlug?: string,
) {
  const path = runWithWorkspaceRuntimeStorage(runtime, () =>
    createWorkspaceRuntimeSessionService(
      runtime,
    ).getWorktreeSessionPathForArchiveState(sessionId, 'active'),
  );
  const disk = await readWorktreeSessionStrict(path);
  const rows = runtime.bridge
    .listWorkspaceSessions(runtime.workspaceCwd)
    .filter((row) => row.sessionId === sessionId);
  if (rows.length !== 1) return false;
  const wt = rows[0]!.worktree;
  if (!expectedSlug) return !wt && disk.state === 'missing';
  if (
    !wt ||
    wt.slug !== expectedSlug ||
    disk.state !== 'valid' ||
    disk.session.slug !== wt.slug ||
    disk.session.worktreeRemoved ||
    disk.session.worktreePath !== wt.path ||
    disk.session.originalCwd !== runtime.workspaceCwd ||
    disk.session.workspaceCwd !== runtime.workspaceCwd ||
    disk.session.supersededBy !== undefined ||
    disk.session.worktreeBranch !== wt.branch ||
    !isWorktreePathInManagedRoots(
      await realpath(wt.path),
      [await realpath(runtime.workspaceCwd)],
      readRuntimeWorktreeRoot(runtime),
    ) ||
    !(await new GitWorktreeService(
      runtime.workspaceCwd,
    ).isRegisteredLinkedWorktree(wt.path))
  )
    return false;
  const marker = await readWorktreeSessionMarkerStrict(wt.path);
  return marker.state === 'valid' && marker.sessionId === sessionId;
}

const MAX_RESTRICTED_TRANSCRIPT_BYTES = 4 * 1024 * 1024;

async function hasConsistentRestrictedTranscriptSource(
  service: ReturnType<typeof createWorkspaceRuntimeSessionService>,
  sessionId: string,
  expectedCwd: string,
  expectedSourceId: string,
): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(service.getSessionTranscriptPath(sessionId), 'r');
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.size <= 0 ||
      stat.size > MAX_RESTRICTED_TRANSCRIPT_BYTES
    ) {
      return false;
    }
    const raw = await handle.readFile('utf8');
    if (Buffer.byteLength(raw, 'utf8') > MAX_RESTRICTED_TRANSCRIPT_BYTES) {
      return false;
    }
    // Keep this cold-reconcile transcript contract aligned with the worker's
    // restore validator in packages/cli/src/acp-integration/restricted-worker.ts.
    const lines = raw.split('\n');
    if (lines.pop() !== '') return false;
    let sawSource = false;
    for (const line of lines) {
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch {
        return false;
      }
      if (
        typeof record !== 'object' ||
        record === null ||
        Array.isArray(record)
      ) {
        return false;
      }
      const row = record as {
        sessionId?: unknown;
        cwd?: unknown;
        type?: unknown;
        subtype?: unknown;
        systemPayload?: unknown;
      };
      if (
        row.sessionId !== sessionId ||
        row.cwd !== expectedCwd ||
        row.subtype === 'parent_session'
      ) {
        return false;
      }
      if (row.type !== 'system' || row.subtype !== 'session_source') {
        continue;
      }
      const payload = row.systemPayload;
      if (
        typeof payload !== 'object' ||
        payload === null ||
        Array.isArray(payload)
      ) {
        return false;
      }
      const fields = payload as Record<string, unknown>;
      if (
        Object.keys(fields).length !== 2 ||
        fields['sourceType'] !== 'inbox-agent' ||
        fields['sourceId'] !== expectedSourceId
      ) {
        return false;
      }
      sawSource = true;
    }
    return sawSource;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export async function matchesColdRestrictedCreate(
  runtime: WorkspaceRuntime,
  sessionId: string,
  expectedSourceId: string,
): Promise<boolean> {
  if (
    !/^(?!\.\.?$)[\w.-]{1,160}$/.test(sessionId) ||
    !expectedSourceId.trim() ||
    !runtime.sessionRuntimeBaseDir ||
    runtime.bridge.hasSessionOrPendingRegistration(sessionId) ||
    runtime.bridge
      .listWorkspaceSessions(runtime.workspaceCwd)
      .some((row) => row.sessionId === sessionId)
  ) {
    return false;
  }
  const service = runWithWorkspaceRuntimeStorage(runtime, () =>
    createWorkspaceRuntimeSessionService(runtime),
  );
  const [activeWorktree, archivedWorktree] = await Promise.all([
    readWorktreeSessionStrict(
      service.getWorktreeSessionPathForArchiveState(sessionId, 'active'),
    ),
    readWorktreeSessionStrict(
      service.getWorktreeSessionPathForArchiveState(sessionId, 'archived'),
    ),
  ]);
  if (
    activeWorktree.state !== 'missing' ||
    archivedWorktree.state !== 'missing'
  )
    return false;
  try {
    const transcript = await lstat(service.getSessionTranscriptPath(sessionId));
    if (
      transcript.isSymbolicLink() ||
      !transcript.isFile() ||
      transcript.size <= 0
    ) {
      return false;
    }
    if (!(await service.sessionExists(sessionId))) {
      return false;
    }
    if (
      (await service.getMaintainableSessionLocation(sessionId)) !== 'active'
    ) {
      return false;
    }
  } catch {
    return false;
  }
  if ((await service.readSessionHeadOwnership(sessionId, 'active')) !== true) {
    return false;
  }
  const meta = await service.readCreationMetadataIfReadable(
    sessionId,
    'active',
  );
  if (
    meta?.sourceType !== 'inbox-agent' ||
    meta.sourceId !== expectedSourceId ||
    meta.parentSessionId ||
    !(await hasConsistentRestrictedTranscriptSource(
      service,
      sessionId,
      runtime.workspaceCwd,
      expectedSourceId,
    ))
  ) {
    return false;
  }
  return true;
}

export async function resolveInboxSession(
  deps: InboxLifecycleDeps,
  request: InboxLifecycleRequest,
  action: Action,
): Promise<Outcome> {
  const {
    workspaceId,
    workspaceIds,
    caseId,
    decisionId,
    session,
    binding,
    pr,
  } = request;
  const blocked = { kind: 'blocked' } as const;
  const reconcile = { kind: 'reconcile' } as const;
  if (!caseId || !decisionId || (binding && !binding.sessionId)) return blocked;
  const inspect = (id = binding?.sessionId) =>
    inspectInboxPrRuntime(
      deps.registry,
      workspaceIds,
      workspaceId,
      pr,
      id,
      deps.collectPrWatches,
    );
  let attempted = false;
  try {
    const view = await inspect();
    if (!view) return blocked;
    const { runtime, developer, assertCurrent } = view;
    assertCurrent();
    if (binding && !binding.createdByAgent && binding.sessionId !== developer)
      return blocked;
    const existing =
      binding?.sessionId ??
      (session.strategy === 'new_per_case' ? undefined : developer);
    const state = existing && view.status(existing);
    if (existing && !state) return blocked;
    if (action.action === 'archive_session') {
      const { verifiedAt, eventRefs, executor, ownership } = action;
      const delay = session.archiveDelayMinutes;
      const bindings = existing ? view.bindings.get(existing) : undefined;
      const key = prWatchKey(pr.url, pr.number);
      const ownerBindings =
        key && developer
          ? (view.bindings.get(developer) ?? []).filter(
              (p) => prWatchKey(p.url, p.number) === key,
            )
          : [];
      const heads = [
        ...new Set(
          ownerBindings
            .map((p) => p.activity?.headSha)
            .filter((h): h is string => !!h),
        ),
      ];
      if (
        !existing ||
        existing !== action.targetSessionId ||
        !binding?.createdByAgent ||
        !key ||
        !developer ||
        !ownerBindings.length ||
        heads.length > 1 ||
        (ownership !== undefined &&
          (developer !== ownership.developer ||
            (ownership.head !== undefined &&
              ((ownership.requireHead !== false && heads.length === 0) ||
                heads.some((h) => h !== ownership.head))))) ||
        session.archive !== 'on_completion' ||
        (state !== 'idle' &&
          !(action.allowTargetOffline === true && state === 'cold')) ||
        !Number.isSafeInteger(verifiedAt) ||
        verifiedAt <= 0 ||
        !Number.isSafeInteger(delay) ||
        delay < 0 ||
        Date.now() - verifiedAt < delay * 60_000 ||
        !eventRefs.length ||
        !bindings?.length ||
        bindings.some((p) => p.state !== 'merged' && p.state !== 'closed')
      )
        return blocked;
      for (const { id, version } of eventRefs) {
        if (
          !id ||
          !version ||
          executor.isAutopilotSuppressed({
            workspaceId,
            sessionId: existing,
            eventId: id,
            eventVersion: version,
          }) !== false
        )
          return blocked;
      }
      return {
        kind: 'archive_eligible',
        sessionId: existing,
        ownership: { developer, ...(heads[0] ? { head: heads[0] } : {}) },
      };
    }
    const canCreate =
      !existing &&
      session.allowCreate === true &&
      (session.strategy === 'new_per_case' ||
        session.strategy === 'prefer_existing') &&
      typeof session.useWorktree === 'boolean';
    if (action.action === 'select') {
      if (existing)
        return {
          kind: state === 'idle' ? 'reuse' : 'resume_candidate',
          sessionId: existing,
        };
      return canCreate ? { kind: 'create_candidate' } : blocked;
    }
    const { admitRestricted, creationStore } = deps;
    if (!admitRestricted) return blocked;
    const sessionId =
      action.action === 'create_session'
        ? (deps.createSessionId?.() ?? randomUUID())
        : action.targetSessionId;
    const intent = { workspaceId, caseId, decisionId, sessionId };
    let operation: Operation;
    if (action.action === 'create_session') {
      if (!canCreate || action.targetSessionId !== undefined || !creationStore)
        return blocked;
      attempted = true;
      if ((await creationStore.reserve(intent)) !== 'fresh') return reconcile;
      const current = await inspect();
      if (
        current?.runtime !== runtime ||
        current.developer !== developer ||
        deps.registry.resolveLiveSessionOwner(sessionId).kind !== 'not_found'
      )
        return reconcile;
      operation = {
        ...intent,
        runtime,
        assertCurrent,
        action: action.action,
        cwd: runtime.workspaceCwd,
        sessionScope: 'thread',
        ...(session.useWorktree
          ? { worktree: { slug: `inbox-${sessionId}` } }
          : {}),
        modelServiceId: request.executionModelServiceId,
      };
    } else {
      if (!existing || existing !== sessionId || state !== 'cold')
        return blocked;
      operation = { ...intent, runtime, assertCurrent, action: action.action };
    }
    assertCurrent();
    attempted = true;
    const receipt = await admitRestricted(operation);
    assertCurrent();
    if (receipt.sessionId !== sessionId || !receipt.receiptId?.trim())
      return reconcile;
    if (
      operation.action === 'create_session' &&
      !(await matchesInboxIsolation(
        runtime,
        sessionId,
        operation.worktree?.slug,
      ))
    )
      return reconcile;
    const after = await inspect(sessionId);
    assertCurrent();
    if (
      after?.runtime !== runtime ||
      after.status(sessionId) !== 'idle' ||
      (operation.action === 'resume_session' && after.developer !== developer)
    )
      return reconcile;
    if (operation.action === 'resume_session')
      return { kind: 'resumed', sessionId };
    if ((await creationStore!.bind(intent, receipt.receiptId)) !== true)
      return reconcile;
    return { kind: 'created', sessionId };
  } catch (error) {
    if (
      isRestrictedNotDeliveredError(error) ||
      isRestrictedTurnSideEffectFreeFailureError(error)
    )
      throw error;
    return attempted ? reconcile : blocked;
  }
}
