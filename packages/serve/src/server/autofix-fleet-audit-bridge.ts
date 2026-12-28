/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AutofixFleetAuditEntry,
  PrWatchAuditPhase as SdkPrWatchAuditPhase,
} from '@qwen-code/sdk/daemon';
import { realpathNearestExisting } from '@qwen-code/qwen-code-core/utils/paths.js';
import type {
  AutofixPrFleetAuditSnapshot,
  AutofixPrFleetAuditTriggerInput,
  AutofixPrFleetAuditTriggerOutcome,
  AutofixPrFleetRouteDeps,
  AutofixPrFleetWorkspaceResolution,
  AutofixPrFleetWorkspaceSelector,
} from '../routes/autofix-pr-fleet.js';
import type {
  WorkspaceEntry,
  WorkspaceRegistry,
} from '../workspace-registry.js';
import {
  canonicalPrKey,
  type AutofixCentralDriver,
} from './autofix-central-driver.js';
import type {
  PrWatchAuditState,
  PrWatchIdentity,
  PrWatchState,
} from './pr-watch-store.js';

export interface AutofixFleetAuditBridgeDeps {
  workspaceRegistry: WorkspaceRegistry;
  getCentralDriver: () => AutofixCentralDriver | undefined;
}

const HOST_REPO_PR_RE = /^([^/#\s]+)\/([^/#\s]+\/[^#\s]+)#([1-9]\d*)$/;
const SHORT_REPO_PR_RE = /^([^/#\s]+\/[^#\s]+)#([1-9]\d*)$/;

function parseCanonicalPrIdentity(rawPrKey: string): {
  prKey: string;
  identity: PrWatchIdentity;
  prUrl: string;
} | null {
  const trimmed = rawPrKey.trim();
  const hostMatch = HOST_REPO_PR_RE.exec(trimmed);
  if (hostMatch) {
    const host = hostMatch[1]!.toLowerCase();
    const repo = hostMatch[2]!.toLowerCase();
    const number = Number(hostMatch[3]);
    const identity = { host, repo, number };
    return {
      prKey: canonicalPrKey(identity),
      identity,
      prUrl: `https://${host}/${repo}/pull/${number}`,
    };
  }
  const shortMatch = SHORT_REPO_PR_RE.exec(trimmed);
  if (shortMatch) {
    const host = 'github.com';
    const repo = shortMatch[1]!.toLowerCase();
    const number = Number(shortMatch[2]);
    const identity = { host, repo, number };
    return {
      prKey: canonicalPrKey(identity),
      identity,
      prUrl: `https://${host}/${repo}/pull/${number}`,
    };
  }
  return null;
}

function isSameWorkspaceCwd(left: string, right: string): boolean {
  const leftPath = realpathNearestExisting(left);
  const rightPath = realpathNearestExisting(right);
  if (leftPath === rightPath) return true;
  return (
    process.platform === 'darwin' &&
    leftPath.toLowerCase() === rightPath.toLowerCase()
  );
}

function mapEffortToSdk(
  effort: string | undefined,
): AutofixFleetAuditEntry['reasoningEffort'] {
  if (!effort) return undefined;
  const lower = effort.trim().toLowerCase();
  if (
    lower === 'low' ||
    lower === 'medium' ||
    lower === 'high' ||
    lower === 'max'
  ) {
    return lower;
  }
  if (lower === 'xhigh') return 'max';
  return undefined;
}

function mapPhaseToSdk(
  state: PrWatchAuditState,
  queued: boolean,
): SdkPrWatchAuditPhase {
  if (queued) return 'queued';
  if (state.phase === 'findings_queued') return 'findings_dispatched';
  return state.phase;
}

function resolveWorkspaceEntry(
  entry: WorkspaceEntry | undefined,
  label: string,
): AutofixPrFleetWorkspaceResolution {
  if (!entry) {
    return {
      ok: false,
      code: 'workspace_not_found',
      error: `Workspace is not registered: ${label}`,
    };
  }
  if (entry.state === 'removed') {
    return {
      ok: false,
      code: 'workspace_not_found',
      error: `Workspace has been removed: ${label}`,
    };
  }
  if (entry.state !== 'active' || !entry.current) {
    return {
      ok: false,
      code: 'workspace_draining',
      error: `Workspace is not active (state=${entry.state})`,
    };
  }
  const runtime = entry.current.runtime;
  if (entry.current.guard.closed || runtime.generationGuard?.closed) {
    return {
      ok: false,
      code: 'workspace_draining',
      error: 'Workspace runtime generation is closed',
    };
  }
  if (!runtime.trusted) {
    return {
      ok: false,
      code: 'workspace_untrusted',
      error: 'Target workspace is not trusted',
    };
  }
  return {
    ok: true,
    workspace: {
      workspaceId: runtime.workspaceId,
      workspaceCwd: runtime.workspaceCwd,
      trusted: runtime.trusted,
      assertOpen: () => {
        entry.current?.guard.assertOpen();
        runtime.generationGuard?.assertOpen();
      },
    },
  };
}

/**
 * Strictly resolves a workspace from explicit `workspaceId` / `workspaceCwd`
 * selectors without ever falling back to `workspaceRegistry.primary`.
 */
export function resolveAutofixFleetWorkspace(
  workspaceRegistry: WorkspaceRegistry,
  selector: AutofixPrFleetWorkspaceSelector,
): AutofixPrFleetWorkspaceResolution {
  const byId = selector.workspaceId
    ? workspaceRegistry.getEntryByWorkspaceId(selector.workspaceId)
    : undefined;
  const byCwd = selector.workspaceCwd
    ? workspaceRegistry.getEntryByWorkspaceCwd(selector.workspaceCwd)
    : undefined;

  if (selector.workspaceId && selector.workspaceCwd) {
    if (!byId || !byCwd) {
      return {
        ok: false,
        code: 'workspace_not_found',
        error: 'Target workspace selector did not match a registered workspace',
      };
    }
    if (byId.workspaceId !== byCwd.workspaceId) {
      return {
        ok: false,
        code: 'workspace_ambiguous',
        error: 'workspaceId and workspaceCwd resolve to different workspaces',
      };
    }
    return resolveWorkspaceEntry(byId, selector.workspaceId);
  }

  if (selector.workspaceId) {
    return resolveWorkspaceEntry(byId, selector.workspaceId);
  }
  if (selector.workspaceCwd) {
    return resolveWorkspaceEntry(byCwd, selector.workspaceCwd);
  }
  return {
    ok: false,
    code: 'workspace_not_found',
    error: 'Workspace selector is required',
  };
}

/**
 * Maps `AutofixCentralDriver`'s post-fix audit pipeline snapshot into the
 * optional Slice 7 `GET /autofix-pr/fleet` wire fields (`auditing` and
 * `auditStates`). Returns `undefined` when post-fix audit is disabled so
 * legacy/disabled daemons keep the exact minimal `v: 1` payload.
 */
export function buildFleetAuditSnapshotFromDriver(
  driver: AutofixCentralDriver | undefined,
): AutofixPrFleetAuditSnapshot | undefined {
  if (!driver) return undefined;
  const snap = driver.getAuditSnapshot();
  if (!snap.enabled) return undefined;

  const activeSet = new Set(snap.activePrKeys);
  const queuedSet = new Set(snap.queuedPrKeys);
  const auditing: AutofixFleetAuditEntry[] = [];
  const auditStates: Record<string, AutofixFleetAuditEntry> =
    Object.create(null);

  const allKeys = new Set<string>([
    ...Object.keys(snap.states),
    ...snap.activePrKeys,
    ...snap.queuedPrKeys,
  ]);

  for (const prKey of allKeys) {
    const rawState = snap.states[prKey];
    const meta = snap.metadata[prKey];
    const parsed = parseCanonicalPrIdentity(prKey);
    const canonicalKey = parsed?.prKey ?? prKey;
    const isQueued = queuedSet.has(prKey) && !activeSet.has(prKey);
    const state: PrWatchAuditState = rawState ?? {
      phase: 'open_ended',
      openEndedCleanRounds: 0,
      totalRounds: 0,
    };
    const phase = mapPhaseToSdk(state, isQueued);
    const reasoningEffort = mapEffortToSdk(state.lastReasoningEffort);
    const prNumber = meta?.prNumber ?? parsed?.identity.number;
    const prUrl = meta?.prUrl ?? parsed?.prUrl;

    const entry: AutofixFleetAuditEntry = {
      prKey: canonicalKey,
      ...(prNumber !== undefined ? { prNumber } : {}),
      ...(prUrl ? { prUrl } : {}),
      sessionId: meta?.sessionId ?? '',
      workspaceCwd: meta?.workspaceCwd ?? '',
      phase,
      ...(state.targetHeadSha ? { targetHeadSha: state.targetHeadSha } : {}),
      ...(state.auditedHeadSha ? { auditedHeadSha: state.auditedHeadSha } : {}),
      openEndedCleanRounds: state.openEndedCleanRounds,
      ...(state.strict ? { strict: true } : {}),
      ...(state.realEnv ? { realEnv: { ...state.realEnv } } : {}),
      requiredCleanRounds: state.strict
        ? Math.max(2, snap.requiredCleanRounds)
        : snap.requiredCleanRounds,
      totalRounds: state.totalRounds,
      maxAuditRounds: snap.maxAuditRounds,
      adversarialPassed:
        state.phase === 'clean' || state.phase === 'real_verification',
      ...(meta?.auditSessionId ? { auditSessionId: meta.auditSessionId } : {}),
      ...(state.lastModelServiceId
        ? { modelServiceId: state.lastModelServiceId }
        : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(state.lastVerdict ? { lastVerdict: state.lastVerdict } : {}),
      ...(state.lastSummary ? { lastFindingsSummary: state.lastSummary } : {}),
      updatedAt: state.updatedAt ?? '',
    };

    auditStates[canonicalKey] = entry;
    if (activeSet.has(prKey) || queuedSet.has(prKey)) {
      auditing.push(entry);
    }
  }

  return {
    auditing,
    auditStates,
    ...(driver.isEnabled() ? { strictSupported: true } : {}),
  };
}

function loadWatchStateForManualAudit(
  driver: AutofixCentralDriver,
  prKey: string,
): {
  state: PrWatchState;
  workspaceCwd?: string;
  worktreePath?: string;
  strict?: boolean;
} | null {
  const cached = driver.getObservedPrWatch(prKey);
  if (!cached) return null;
  return {
    state: cached.state,
    workspaceCwd: cached.recipient.workspaceCwd,
    ...(cached.recipient.worktreePath
      ? { worktreePath: cached.recipient.worktreePath }
      : {}),
    ...(cached.strict ? { strict: true } : {}),
  };
}

/**
 * Builds the `AutofixPrFleetRouteDeps` audit callbacks connecting live daemon
 * `WorkspaceRegistry` + `AutofixCentralDriver` (Slices 5–6) to Slice 7 routes.
 */
export function createAutofixFleetAuditRouteDeps(
  deps: AutofixFleetAuditBridgeDeps,
): Omit<AutofixPrFleetRouteDeps, 'fleet'> {
  return {
    getAuditSnapshot: () =>
      buildFleetAuditSnapshotFromDriver(deps.getCentralDriver()),

    resolveWorkspace: (selector) =>
      resolveAutofixFleetWorkspace(deps.workspaceRegistry, selector),

    triggerAudit: async (
      input: AutofixPrFleetAuditTriggerInput,
    ): Promise<AutofixPrFleetAuditTriggerOutcome> => {
      const driver = deps.getCentralDriver();
      if (!driver || !driver.getAuditSnapshot().enabled) {
        return {
          ok: false,
          code: 'audit_disabled',
          error: 'Post-fix audit is not enabled on this daemon',
        };
      }

      const parsed = parseCanonicalPrIdentity(input.prKey);
      if (!parsed) {
        return {
          ok: false,
          code: 'invalid_request',
          error: 'prKey must match <host>/<owner>/<repo>#<number>',
        };
      }

      const observed = driver.getObservedPrWatch(parsed.prKey);
      if (
        observed &&
        observed.recipient.sessionId !== input.sessionId &&
        isSameWorkspaceCwd(observed.recipient.workspaceCwd, input.workspaceCwd)
      ) {
        const snapshot = driver.getAuditSnapshot();
        const metadata = snapshot.metadata[parsed.prKey];
        if (
          metadata?.sessionId === observed.recipient.sessionId &&
          (snapshot.activePrKeys.includes(parsed.prKey) ||
            snapshot.queuedPrKeys.includes(parsed.prKey))
        ) {
          return {
            ok: true,
            response: {
              ok: true,
              status: 'already_running',
              ...(metadata.auditSessionId
                ? { auditSessionId: metadata.auditSessionId }
                : {}),
              prKey: parsed.prKey,
            },
          };
        }
        return {
          ok: false,
          code: 'watch_not_found',
          error: `No active PR watch found for ${parsed.prKey}`,
        };
      }

      const loaded = loadWatchStateForManualAudit(driver, parsed.prKey);
      if (!loaded) {
        return {
          ok: false,
          code: 'watch_not_found',
          error: `No active PR watch found for ${parsed.prKey}`,
        };
      }

      const watchOwnedByTarget = loaded.workspaceCwd
        ? isSameWorkspaceCwd(loaded.workspaceCwd, input.workspaceCwd)
        : !loaded.worktreePath;
      if (!watchOwnedByTarget) {
        return {
          ok: false,
          code: 'watch_not_found',
          error: `No active PR watch found for ${parsed.prKey} in the selected workspace`,
        };
      }

      if (loaded.state.state === 'merged' || loaded.state.state === 'closed') {
        return {
          ok: false,
          code: 'conflict',
          error: `Cannot audit ${loaded.state.state} PR ${parsed.prKey}`,
        };
      }

      const headSha = loaded.state.headSha?.trim();
      if (!headSha) {
        return {
          ok: false,
          code: 'conflict',
          error: `PR ${parsed.prKey} does not yet have an observed head commit SHA`,
        };
      }

      const outcome = driver.triggerManualAudit({
        prKey: parsed.prKey,
        identity: loaded.state.pr,
        headSha,
        ...(loaded.state.audit?.strict === true || loaded.strict === true
          ? { strict: true }
          : {}),
        recipient: {
          sessionId: input.sessionId,
          workspaceCwd: input.workspaceCwd,
          url: parsed.prUrl,
          ...(loaded.worktreePath ? { worktreePath: loaded.worktreePath } : {}),
        },
        ...(loaded.state.title ? { title: loaded.state.title } : {}),
        ...(loaded.state.headRefName
          ? { headRefName: loaded.state.headRefName }
          : {}),
        ...(loaded.state.baseRefName
          ? { baseRefName: loaded.state.baseRefName }
          : {}),
        force: input.force,
      });

      const auditSessionId =
        driver.getAuditSnapshot().metadata[parsed.prKey]?.auditSessionId;

      switch (outcome.status) {
        case 'started':
          return {
            ok: true,
            response: {
              ok: true,
              status: 'started',
              ...(auditSessionId ? { auditSessionId } : {}),
              prKey: parsed.prKey,
            },
          };
        case 'queued':
          return {
            ok: true,
            response: {
              ok: true,
              status: 'queued',
              ...(auditSessionId ? { auditSessionId } : {}),
              prKey: parsed.prKey,
            },
          };
        case 'already_running':
          return {
            ok: true,
            response: {
              ok: true,
              status: 'already_running',
              ...(auditSessionId ? { auditSessionId } : {}),
              prKey: parsed.prKey,
            },
          };
        case 'already_audited':
          return {
            ok: true,
            response: {
              ok: true,
              status: 'already_clean',
              ...(auditSessionId ? { auditSessionId } : {}),
              prKey: parsed.prKey,
            },
          };
        case 'disabled':
          return {
            ok: false,
            code: 'audit_disabled',
            error: 'Post-fix audit is not enabled on this daemon',
          };
        case 'refused': {
          const code =
            outcome.code === 'workspace_untrusted'
              ? 'workspace_untrusted'
              : outcome.code === 'workspace_draining' ||
                  outcome.code === 'workspace_runtime_unavailable'
                ? 'workspace_draining'
                : 'workspace_not_found';
          return { ok: false, code, error: outcome.message };
        }
        default:
          return {
            ok: false,
            code: 'conflict',
            error: `Cannot start audit in current state (${outcome.status})`,
          };
      }
    },
  };
}
