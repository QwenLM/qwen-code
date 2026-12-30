/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import type { BridgeSessionSummary } from '@qwen-code/acp-bridge/bridgeTypes';
import { isReservedStandaloneSessionSourceType } from '@qwen-code/acp-bridge/sessionSource';
import { readSessionGoalSidecar } from '@qwen-code/qwen-code-core/services/session-goal-sidecar.js';
import {
  readSessionPrsDetailed,
  toSessionPrInfo,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { readWorktreeSessionStrict } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { parseCallerSuppliedSessionId } from '../support/config/session-id.js';
import { isHiddenCatalogSource } from '../support/runtime/agent-session-source.js';
import { readSettingsSnapshot } from '@qwen-code/settings/config/settings.js';
import { inboxRoutes } from '../inbox/conversation-model.js';
import { isBridgeSessionRetirementFenced } from '../server/session-list.js';
import { RECONCILE_LEDGER_MAX_BYTES } from '../prompt-terminal-ledger.js';
import { CONTINUATION_TEARDOWN_CODES } from '../prompt-interruption.js';
import {
  openNoFollowWithParentIdentity,
  readRangeAsync,
} from '@qwen-code/qwen-code-core/utils/no-follow-open.js';
import { z } from 'zod';
import { readRuntimeWorktreeRoot } from '../server/worktree-root.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  readSelectedSnapshot,
  type SnapshotCache,
  type SupervisorSnapshot,
} from './snapshot.js';
import {
  createSupervisorTriage,
  type SupervisorTriageOptions,
} from './triage.js';

interface Selection {
  workspaceId: string;
  sessionIds: string[];
  modelServiceId: string;
}

interface Scope {
  runtime: WorkspaceRuntime;
  modelServiceId: string;
  modelRevision: string;
  registryRouteKey: string;
  sessions: SupervisorSnapshot[];
}

function resolveModel(runtime: WorkspaceRuntime, modelServiceId: string) {
  const env = runtime.env.effectiveEnv;
  if (!env || runtime.env.envFileReadFailed) return;
  const { modelProviders, providerProtocol } = readSettingsSnapshot(
    runtime.workspaceCwd,
    {
      environment: env,
      workspaceTrusted: runtime.trusted,
    },
  ).merged;
  const config = { modelProviders, providerProtocol, env };
  const matches = inboxRoutes(config).filter((r) => r.id === modelServiceId);
  if (matches.length !== 1) return;
  return {
    config,
    registryRouteKey: matches[0].registryRouteKey,
    modelRevision: createHash('sha256')
      .update(JSON.stringify(matches[0]))
      .digest('hex'),
  };
}

async function regularFile(path: string) {
  const stat = await lstat(path, { bigint: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    },
  );
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1n)
    throw new Error('Unsafe supervisor evidence');
  return stat;
}

// The catalog reader intentionally skips corrupt lines. Admission must not
// mistake a torn admission after a good terminal for an idle session.
const ledgerBase = z
  .object({ v: z.literal(1), at: z.number().finite() })
  .strict();
const prompt = ledgerBase.extend({ promptId: z.string().regex(/\S/) });
const ledgerEntry = z.union([
  prompt.extend({
    terminal: z.enum(['completed', 'cancelled', 'error', 'interrupted']),
    code: z.string().optional(),
    stopReason: z.string().optional(),
  }),
  prompt.extend({
    state: z.literal('in_flight'),
    tailUuid: z.string().optional(),
  }),
  ledgerBase.extend({ kind: z.literal('recovery_dismissed') }),
]);

async function needsContinuation(path: string, signal: AbortSignal) {
  try {
    if (!(await regularFile(path))) return false;
    const handle = await openNoFollowWithParentIdentity(path, {
      nonBlocking: true,
    });
    try {
      const stat = await handle.stat();
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        !stat.size ||
        stat.size > RECONCILE_LEDGER_MAX_BYTES
      )
        return;
      const buffer = Buffer.alloc(stat.size + 1);
      if (
        (await readRangeAsync(handle, buffer, buffer.length, 0, signal)) !==
          stat.size ||
        buffer[stat.size - 1] !== 10
      )
        return;
      const text = new TextDecoder('utf-8', { fatal: true }).decode(
        buffer.subarray(0, stat.size - 1),
      );
      const pending = new Set<string>();
      let interrupted: boolean | undefined;
      for (const line of text.split('\n')) {
        const entry = ledgerEntry.parse(JSON.parse(line));
        if ('kind' in entry) continue;
        if ('state' in entry) pending.add(entry.promptId);
        else {
          pending.delete(entry.promptId);
          interrupted =
            entry.terminal === 'interrupted' ||
            (entry.terminal === 'error' &&
              CONTINUATION_TEARDOWN_CODES.has(entry.code ?? ''));
        }
      }
      return pending.size > 0 || interrupted;
    } finally {
      await handle.close();
    }
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}

async function readScope(
  cache: SnapshotCache,
  runtime: WorkspaceRuntime,
  { workspaceId, sessionIds, modelServiceId }: Selection,
  signal: AbortSignal,
): Promise<Scope | undefined> {
  const available = () =>
    !signal.aborted &&
    runtime.trusted &&
    !runtime.routeFileSystemFactory.sshWorkspace &&
    runtime.provenance !== 'live-conversation' &&
    runtime.provenance !== 'managed-scratch' &&
    !runtime.generationGuard?.closed &&
    runtime.workspaceId === workspaceId;
  const {
    workspaceCwd,
    sessionRuntimeBaseDir: runtimeBaseDir,
    bridge,
  } = runtime;
  if (
    !available() ||
    !workspaceId ||
    !isAbsolute(workspaceCwd) ||
    !isAbsolute(runtimeBaseDir) ||
    !sessionIds.length ||
    sessionIds.length > 24 ||
    new Set(sessionIds).size !== sessionIds.length ||
    sessionIds.some((id) => {
      const parsed = parseCallerSuppliedSessionId(id);
      return parsed.kind !== 'valid' || parsed.sessionId !== id;
    })
  )
    return;
  const model = resolveModel(runtime, modelServiceId);
  if (!model) return;
  const worktreeRoot = readRuntimeWorktreeRoot(runtime).normalized;
  const service = new SessionService(workspaceCwd, {
    runtimeBaseDir,
    worktreeRoot,
  });
  const chats = dirname(service.getSessionTranscriptPath(sessionIds[0]));
  const project = dirname(chats);
  for (const dir of [dirname(project), project, chats]) {
    const entry = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!entry) break;
    if (!entry.isDirectory()) return;
  }
  if (!available()) return;
  const live = bridge.listWorkspaceSessions(workspaceCwd);
  const sessions: SupervisorSnapshot[] = [];
  for (const sessionId of sessionIds) {
    if (!available() || isBridgeSessionRetirementFenced(bridge, sessionId))
      return;
    const matches = live.filter((r) => r.sessionId.toLowerCase() === sessionId);
    const current = matches[0];
    if (
      matches.length > 1 ||
      (current &&
        (current.sessionId !== sessionId ||
          current.workspaceCwd !== workspaceCwd ||
          current.isArchived ||
          current.worktree?.worktreeRemoved ||
          isReservedStandaloneSessionSourceType(current.sourceType) ||
          isHiddenCatalogSource(current.sourceType)))
    )
      return;
    const path = service.getSessionTranscriptPath(sessionId);
    const persisted = await regularFile(path);
    const source = persisted
      ? await service.readSessionReferenceSource(sessionId, signal)
      : undefined;
    if (
      (!source && (persisted || !current)) ||
      isReservedStandaloneSessionSourceType(source?.sourceType) ||
      isHiddenCatalogSource(source?.sourceType)
    )
      return;
    const row: BridgeSessionSummary = current
      ? { ...current }
      : {
          workspaceCwd,
          sessionId,
          parentSessionId: source?.parentSessionId,
          hasActivePrompt: false,
          clientCount: 0,
          createdAt: '',
        };
    const worktree = await readWorktreeSessionStrict(
      service.getWorktreeSessionPathForArchiveState(sessionId, 'active'),
    );
    if (worktree.state === 'invalid') return;
    if (worktree.state === 'valid') {
      const wt = worktree.session;
      if (
        wt.worktreeRemoved ||
        (wt.workspaceCwd && wt.workspaceCwd !== workspaceCwd) ||
        (row.worktree && row.worktree.path !== wt.worktreePath)
      )
        return;
      row.worktree = {
        slug: wt.slug,
        path: wt.worktreePath,
        branch: wt.worktreeBranch,
      };
    }
    const goalPath = service.getGoalSessionPathForArchiveState(
      sessionId,
      'active',
    );
    if (await regularFile(goalPath)) {
      const goal = await readSessionGoalSidecar(goalPath, { signal });
      if (!goal) return;
      row.goal = {
        status: goal.status,
        objective: goal.objective,
        updatedAt: new Date(goal.updatedAt).toISOString(),
      };
    }
    const prPath = service.getPrSessionPathForArchiveState(sessionId, 'active');
    if (await regularFile(prPath)) {
      const prs = await readSessionPrsDetailed(prPath, { signal });
      if (prs.status !== 'ok' || prs.droppedSnapshots?.length) return;
      row.prs = prs.prs.map(toSessionPrInfo);
    }
    const continuation = await needsContinuation(
      service.getPromptLedgerPath(sessionId),
      signal,
    );
    if (continuation === undefined || !available()) return;
    if (continuation) row.needsContinuation = true;
    sessions.push(
      await readSelectedSnapshot(
        workspaceId,
        chats,
        row,
        cache,
        signal,
        worktreeRoot,
      ),
    );
    const latest = await regularFile(path);
    if (
      latest?.dev !== persisted?.dev ||
      latest?.ino !== persisted?.ino ||
      latest?.size !== persisted?.size ||
      latest?.ctimeNs !== persisted?.ctimeNs ||
      latest?.mtimeNs !== persisted?.mtimeNs
    )
      return;
  }
  if (!available()) return;
  return {
    runtime,
    modelServiceId,
    registryRouteKey: model.registryRouteKey,
    modelRevision: model.modelRevision,
    sessions,
  };
}

export function createSupervisorScope(options: SupervisorTriageOptions = {}) {
  const classify = createSupervisorTriage(options);
  const caches = new WeakMap<WorkspaceRuntime, SnapshotCache>();
  return {
    async readAuthorizedScope(
      runtime: WorkspaceRuntime,
      selection: Selection,
      signal: AbortSignal,
    ) {
      const cache = caches.get(runtime) ?? new Map();
      caches.set(runtime, cache);
      let scope: Scope | undefined;
      try {
        scope = await readScope(cache, runtime, selection, signal);
        return scope;
      } finally {
        if (!scope) caches.delete(runtime);
      }
    },
    async triage(
      { runtime, modelServiceId, modelRevision, sessions }: Scope,
      signal: AbortSignal,
    ) {
      const available = () =>
        runtime.trusted && !runtime.generationGuard?.closed;
      if (signal.aborted || !available())
        throw new Error('Supervisor unavailable');
      const model = resolveModel(runtime, modelServiceId);
      if (!model || model.modelRevision !== modelRevision)
        throw new Error('Supervisor model changed');
      const items = await classify({
        sessions,
        trustedWorkspaceId: runtime.workspaceId,
        config: model.config,
        modelServiceId,
        signal,
        available,
      });
      return { items };
    },
  };
}
