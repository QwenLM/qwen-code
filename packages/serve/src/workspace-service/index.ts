/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * DaemonWorkspaceService facade factory.
 *
 * Public entry point exposing workspace-scoped methods: status queries,
 * tool toggle, init, and MCP server restart. Status/mutation work is
 * delegated to the ACP child through injected callbacks so the facade
 * takes no direct reference to the bridge.
 */

import { randomUUID } from 'node:crypto';
import { promises as fs, constants as fsConstants } from 'node:fs';
import * as path from 'node:path';

import {
  SERVE_STATUS_EXT_METHODS,
  SERVE_CONTROL_EXT_METHODS,
  BridgeChannelClosedError,
  STATUS_SCHEMA_VERSION,
  createIdleWorkspaceMcpStatus,
  createIdleWorkspaceSkillsStatus,
  createIdleWorkspaceProvidersStatus,
  createIdleWorkspaceExtensionsStatus,
  createIdleWorkspaceHooksStatus,
  createIdleEnvStatus,
  createIdleAcpPreflightCells,
  mapDomainErrorToErrorKind,
  type ServeWorkspacePreflightStatus,
  type ServeWorkspaceSkillsRefreshResult,
  type ServeWorkspaceSkillsStatus,
  type ServeWorkspaceProvidersStatus,
} from '@qwen-code/acp-bridge/status';
import type { WorkspaceReloadResult } from '@qwen-code/acp-protocol/child/families/lifecycle.js';
import { PERMISSIONS_SET_RULES_METHOD } from '@qwen-code/acp-protocol/child/methods.js';

import {
  WorkspaceInitPathEscapeError,
  WorkspaceInitSymlinkError,
  WorkspaceInitConflictError,
  WorkspaceInitRaceError,
  McpServerNotFoundError,
  McpServerRestartFailedError,
  SessionNotFoundError,
  WorkspaceChangePartiallyAppliedError,
} from '@qwen-code/acp-bridge/bridgeErrors';

import { MCP_RESTART_SERVER_DEADLINE_MS } from '@qwen-code/acp-bridge/mcpTimeouts';
import {
  WORKSPACE_SKILLS_REVALIDATE_INTERVAL_MS,
  WORKSPACE_SKILLS_REVALIDATE_TIMEOUT_MS,
} from '../workspace-skills-refresh-policy.js';

import { QwenSubscriptionSession } from '@qwen-code/qwen-code-core/qwen/subscription-session.js';
import {
  SUBSCRIPTION_MODELS_CACHED,
  SUBSCRIPTION_MODELS_UNAVAILABLE,
} from '@qwen-code/qwen-code-core/qwen/subscription-models.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import {
  loadSettings,
  readSettingsSnapshot,
  type LoadedSettings,
} from '@qwen-code/settings/config/settings.js';
import {
  getProjectHooksApprovalState,
  getProjectHooksForApprovalFromRawWorkspace,
  hashProjectHooks,
  loadHookApprovals,
  summarizeProjectHooks,
} from '../support/config/hook-approvals.js';
import {
  evaluateDaemonWorkspaceTrust,
  readDaemonTrustPolicySnapshot,
} from '../support/config/daemon-trust-policy.js';
import {
  getWorkspaceTrustStatus,
  loadTrustedFolders,
  TrustLevel,
} from '@qwen-code/settings/config/trustedFolders.js';
import { buildPermissionSettings } from '../support/config/permission-settings.js';
import {
  buildWorkspaceVoiceSettingsWrites,
  buildWorkspaceVoiceStatus,
  validateWorkspaceVoiceState,
  voiceSettingsScopeToWire,
  WorkspaceVoiceError,
  type WorkspaceVoiceSettingsWrite,
} from '../support/services/voice-service.js';
import { WorkspaceVoiceStatusCache } from '../voice/voice-status-cache.js';
import {
  writeStderrLine,
  writeStderrLineSafe,
} from '../support/utils/stdioHelpers.js';
import {
  enrichWorkspaceHooksStatus,
  sanitizeChildHooksStatus,
} from '../workspace-hooks-status.js';
import {
  acpMethodNotFoundPayload,
  errorMessage,
  fallbackOnAcpMethodNotFound,
  isAcpMethodNotFoundError,
} from '../server/acp-method-not-found.js';

import {
  WorkspacePermissionRulesSessionRequiredError,
  WorkspaceSkillNotFoundError,
  WorkspaceSettingsPartialPersistError,
  WorkspaceTrustGrantIneffectiveError,
  WorkspaceProjectHooksNotPendingError,
  WorkspaceProjectHooksChangedError,
} from './types.js';
import type {
  DaemonWorkspaceService,
  DaemonWorkspaceServiceDeps,
  WorkspaceRequestContext,
  RestartMcpServerResult,
  WorkspaceTrustChangeRequest,
  WorkspacePermissionRulesUpdate,
  WorkspaceVoiceSettingsUpdate,
  WorkspaceAcpPreheatResult,
  WorkspaceAcpStatusResult,
  WorkspaceSkillBatchToggleResult,
  WorkspaceSkillToggleResult,
  WorkspaceSkillToggleActivation,
  PersistDisabledSkillsBatchResult,
  WorkspaceSkillInstallOptions,
  WorkspaceSkillInstallRequest,
  WorkspaceSkillMutationResult,
  WorkspaceSkillScope,
} from './types.js';

// Re-export types for consumers.
export type {
  DaemonWorkspaceService,
  DaemonWorkspaceServiceDeps,
  WorkspaceRequestContext,
  RestartMcpServerResult,
  WorkspaceTrustChangeRequest,
  WorkspaceTrustChangeResult,
  WorkspaceTrustDesiredState,
  WorkspacePermissionRulesUpdate,
  WorkspaceVoiceSettingsUpdate,
  WorkspaceAcpPreheatResult,
  WorkspaceAcpStatusResult,
  WorkspaceSkillBatchToggleResult,
  WorkspaceSkillBatchToggleItem,
  WorkspaceSkillToggleError,
  WorkspaceSkillToggleErrorCode,
  WorkspaceSkillToggleResult,
  WorkspaceSkillToggleActivation,
  EnvReloadResult,
  ReloadResponse,
} from './types.js';

export {
  WorkspacePermissionRulesSessionRequiredError,
  WorkspaceSkillNotFoundError,
  mapWorkspaceSkillToggleError,
} from './types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Wire-visible age at which snapshot.stale becomes true.
const WORKSPACE_SKILLS_STALE_AFTER_MS = 1_000;

function createSkillToggleMutation(input: {
  skills: ReadonlyArray<{ name: string; enabled: boolean }>;
  activation: WorkspaceSkillToggleActivation;
  sessionsRefreshed: number;
  sessionsFailed: number;
}) {
  return {
    id: randomUUID(),
    kind: 'skill_toggle' as const,
    skills: input.skills.map((skill) => ({
      name: skill.name,
      enabled: skill.enabled,
    })),
    activation: input.activation,
    sessionsRefreshed: input.sessionsRefreshed,
    sessionsFailed: input.sessionsFailed,
  };
}

/**
 * Walk up from `inputPath` until we find an ancestor that exists on disk,
 * then `realpath` it. Used by `initWorkspace` to canonicalize the parent
 * chain before writing, so a symlinked intermediate directory can't
 * redirect the write outside the workspace.
 */
async function canonicalizeExistingAncestor(
  inputPath: string,
): Promise<string> {
  let current = inputPath;
  while (true) {
    try {
      return await fs.realpath(current);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP') {
        throw err;
      }
      const parent = path.dirname(current);
      if (parent === current) throw err;
      current = parent;
    }
  }
}

/**
 * Post-open parent re-verification. After a successful `fs.open(..., 'wx')`
 * or `O_NOFOLLOW` open, re-canonicalize the parent directory and verify it
 * still resolves within the workspace. Closes the TOCTOU window between
 * the pre-open canonicalize and the open. On failure, closes the fd
 * (for creates) and throws `WorkspaceInitSymlinkError`.
 */
async function verifyParentPostOpen(
  target: string,
  wsCanonical: string,
  _fh: import('node:fs/promises').FileHandle,
): Promise<void> {
  const parentCanonical = await canonicalizeExistingAncestor(
    path.dirname(target),
  );
  const within =
    parentCanonical === wsCanonical ||
    parentCanonical.startsWith(wsCanonical + path.sep);
  if (within) return;
  // Do NOT close fh here — the caller's `finally` block handles it.
  // Closing here would cause a double-close on Node 22+ (ERR_INVALID_STATE).
  throw new WorkspaceInitSymlinkError(
    target,
    'parent',
    `Workspace context file ${JSON.stringify(target)}'s parent moved ` +
      `outside the workspace between the pre-open canonicalize and ` +
      `the post-open verify (parent canonicalizes to ${JSON.stringify(parentCanonical)}, ` +
      `workspace canonicalizes to ${JSON.stringify(wsCanonical)}). ` +
      `Refusing to write — investigate the concurrent writer or the ` +
      `parent-directory permissions.`,
  );
}

class TimeoutError extends Error {}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  return await new Promise<T>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new TimeoutError(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timeout);
        reject(err);
      },
    );
  });
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createDaemonWorkspaceService(
  deps: DaemonWorkspaceServiceDeps,
): DaemonWorkspaceService {
  const {
    boundWorkspace,
    isWorkspaceTrusted,
    assertGenerationOpen,
    contextFilename,
    statusProvider,
    workspaceProvidersStatusProvider,
    workspaceModelPreferences = false,
    workspaceSkillsStatusProvider,
    isChannelLive,
    persistDisabledTools,
    persistDisabledSkills,
    persistDisabledSkillsBatch,
    persistSetting,
    persistSettings,
    getVoiceCacheVersion,
    skillInstallEnv,
    voiceEnv,
    voiceSettingsScope,
    preheatAcpChild: preheatAcpChildOnBridge,
    queryWorkspaceStatus,
    invokeWorkspaceCommand,
    refreshExtensionsForAllSessions: refreshExtensionsForAllSessionsOnBridge,
    publishWorkspaceEvent,
  } = deps;

  const loadBoundSettings = (skipLoadEnvironment = false) => {
    const workspaceTrusted = isWorkspaceTrusted();
    return loadSettings(boundWorkspace, {
      skipLoadEnvironment: skipLoadEnvironment || !workspaceTrusted,
      skipWorkspaceSettings: !workspaceTrusted,
      workspaceTrusted,
      preserveInvalidWorkspaceSettings: true,
    });
  };
  const assertActiveGeneration = () => assertGenerationOpen?.();
  const voiceStatusCache = new WorkspaceVoiceStatusCache();
  let subscriptionModelCatalog:
    | { identity: string; available: boolean }
    | undefined;
  const loggedPreheatFailures = new WeakSet<object>();
  const logPreheatFailure = (err: unknown) => {
    if (typeof err === 'object' && err !== null) {
      if (loggedPreheatFailures.has(err)) return;
      loggedPreheatFailures.add(err);
    }
    writeStderrLineSafe(
      `qwen serve: ACP preheat failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  };

  // Last skills status answered by a live ACP child, retained so
  // skill-backed slash commands (e.g. `/review`) keep autocompleting after
  // the child channel has been reaped. See `getWorkspaceSkillsStatus`.
  let lastWorkspaceSkillsStatus: ServeWorkspaceSkillsStatus | undefined;
  let lastWorkspaceSkillsStatusAt = 0;
  let lastWorkspaceSkillsReadStartedAt: number | undefined;
  let workspaceSkillsGeneration = 0;
  let workspaceSkillsReadSequence = 0;
  let publishedWorkspaceSkillsReadSequence = 0;
  let inFlightWorkspaceSkillsStatus:
    | {
        generation: number;
        promise: Promise<ServeWorkspaceSkillsStatus>;
      }
    | undefined;

  const invalidateWorkspaceSkillsSnapshot = () => {
    workspaceSkillsGeneration += 1;
    lastWorkspaceSkillsStatus = undefined;
    lastWorkspaceSkillsStatusAt = 0;
    lastWorkspaceSkillsReadStartedAt = undefined;
    inFlightWorkspaceSkillsStatus = undefined;
  };

  // Dropping the daemon-local enumerator's cached managers is only required
  // when the underlying inventory may have changed; a preheat leaves it valid.
  const invalidateWorkspaceSkillsInventory = () => {
    invalidateWorkspaceSkillsSnapshot();
    workspaceSkillsStatusProvider?.invalidate?.(boundWorkspace);
  };

  const getWorkspaceSkillsConfigStatus = async () => {
    if (workspaceSkillsStatusProvider) {
      try {
        return await workspaceSkillsStatusProvider(boundWorkspace);
      } catch (err) {
        writeStderrLine(
          `qwen serve: getWorkspaceSkillsConfigStatus local provider failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return createIdleWorkspaceSkillsStatus(boundWorkspace);
  };

  const unavailableWorkspaceSkillsStatus = (): ServeWorkspaceSkillsStatus => ({
    ...createIdleWorkspaceSkillsStatus(boundWorkspace),
    errors: [
      {
        kind: 'skills',
        status: 'error',
        error: 'Skills catalog is unavailable; retry the request',
      },
    ],
  });

  const skillsSnapshot = (): ServeWorkspaceSkillsStatus | undefined => {
    if (!lastWorkspaceSkillsStatus) return undefined;
    const ageMs = Math.max(0, Date.now() - lastWorkspaceSkillsStatusAt);
    return {
      ...lastWorkspaceSkillsStatus,
      snapshot: {
        observedAt: lastWorkspaceSkillsStatusAt,
        ageMs,
        stale: ageMs >= WORKSPACE_SKILLS_STALE_AFTER_MS,
        refreshing: inFlightWorkspaceSkillsStatus !== undefined,
      },
    };
  };

  const readWorkspaceSkillsStatus = async (
    allowRetainedSnapshot = true,
    requireEnumerated = false,
  ): Promise<ServeWorkspaceSkillsStatus> => {
    let status: ServeWorkspaceSkillsStatus;
    try {
      status = await queryWorkspaceStatus(
        SERVE_STATUS_EXT_METHODS.workspaceSkills,
        () => createIdleWorkspaceSkillsStatus(boundWorkspace),
      );
    } catch (err) {
      // The channel can die mid-RPC (`liveChannelInfo()` was valid at the
      // check but the child exited before the call completed). Treat that
      // like "no live child" and fall back to the cache / daemon-local
      // enumeration below instead of failing the request — matching
      // getWorkspaceEnvStatus / getWorkspacePreflightStatus.
      if (!isAcpMethodNotFoundError(err)) {
        writeStderrLine(
          `qwen serve: getWorkspaceSkillsStatus query failed: ${errorMessage(err)}`,
        );
      }
      status = createIdleWorkspaceSkillsStatus(boundWorkspace);
    }
    if (
      (status.initialized && !status.errors?.length) ||
      (allowRetainedSnapshot && lastWorkspaceSkillsStatus)
    ) {
      if (status.errors?.length) {
        writeStderrLine(
          `qwen serve: workspace skills observation reported errors, keeping the retained catalog: ${status.errors
            .map((cell) => cell.error)
            .join('; ')}`,
        );
      }
      return status;
    }
    // Fall back to daemon-local enumeration, so a child that has not
    // answered even once (e.g. a preheat that times out under `npm run dev`)
    // still yields the on-disk skills — `/review` included. The provider
    // handles its own errors, but it is injected, so guard the call too and
    // report unavailability rather than failing the request —
    // matching getWorkspaceEnvStatus / getWorkspacePreflightStatus.
    if (status.errors?.length) {
      writeStderrLine(
        `qwen serve: workspace skills observation reported errors, falling back to daemon-local enumeration: ${status.errors
          .map((cell) => cell.error)
          .join('; ')}`,
      );
    }
    if (workspaceSkillsStatusProvider) {
      try {
        if (!allowRetainedSnapshot) {
          workspaceSkillsStatusProvider.invalidate?.(boundWorkspace);
        }
        status = await workspaceSkillsStatusProvider(boundWorkspace);
      } catch (err) {
        writeStderrLine(
          `qwen serve: getWorkspaceSkillsStatus local provider failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (!status.initialized || status.errors?.length) {
      const unavailable = status.errors?.length
        ? { ...status, initialized: false }
        : unavailableWorkspaceSkillsStatus();
      // Fresh sources failed. A valid retained observation still answers an
      // ordinary read, but a mutation must decide from an enumerated catalog.
      return requireEnumerated
        ? unavailable
        : (skillsSnapshot() ?? unavailable);
    }
    return status;
  };

  const revalidateWorkspaceSkillsStatus =
    (): Promise<ServeWorkspaceSkillsStatus> => {
      const generation = workspaceSkillsGeneration;
      if (inFlightWorkspaceSkillsStatus?.generation === generation) {
        return inFlightWorkspaceSkillsStatus.promise;
      }
      const startedAt = Date.now();
      const sequence = ++workspaceSkillsReadSequence;
      lastWorkspaceSkillsReadStartedAt = startedAt;
      // A foreground read needs an observation. Let ACP's configured timeout
      // run before local enumeration, even when either takes more than 5s.
      const background = lastWorkspaceSkillsStatus !== undefined;
      const observation = Promise.resolve()
        .then(() => readWorkspaceSkillsStatus())
        .then((status) => {
          assertActiveGeneration();
          // Releasing a slow task's slot must not prevent eventual updates.
          // Order publication by start sequence, independently of the clock.
          if (
            generation === workspaceSkillsGeneration &&
            sequence > publishedWorkspaceSkillsReadSequence &&
            status.initialized &&
            !status.errors?.length
          ) {
            lastWorkspaceSkillsStatus = status;
            lastWorkspaceSkillsStatusAt = startedAt;
            publishedWorkspaceSkillsReadSequence = sequence;
          }
          return status;
        });
      const read: NonNullable<typeof inFlightWorkspaceSkillsStatus> = {
        generation,
        promise: (background
          ? withTimeout(
              observation,
              WORKSPACE_SKILLS_REVALIDATE_TIMEOUT_MS,
              'workspace skills revalidation',
            )
          : observation
        )
          .catch((error: unknown) => {
            assertActiveGeneration();
            writeStderrLineSafe(
              `qwen serve: workspace skills revalidation failed: ${error instanceof Error ? error.message : String(error)}`,
            );
            return unavailableWorkspaceSkillsStatus();
          })
          .finally(() => {
            if (inFlightWorkspaceSkillsStatus === read) {
              inFlightWorkspaceSkillsStatus = undefined;
            }
          }),
      };
      inFlightWorkspaceSkillsStatus = read;
      return read.promise;
    };

  const getWorkspaceSkillsStatus = (): Promise<ServeWorkspaceSkillsStatus> => {
    assertActiveGeneration();
    const elapsed =
      lastWorkspaceSkillsReadStartedAt === undefined
        ? Infinity
        : Date.now() - lastWorkspaceSkillsReadStartedAt;
    const canStart =
      elapsed < 0 || elapsed >= WORKSPACE_SKILLS_REVALIDATE_INTERVAL_MS;
    if (!lastWorkspaceSkillsStatus) {
      if (!inFlightWorkspaceSkillsStatus && !canStart) {
        return Promise.resolve(unavailableWorkspaceSkillsStatus());
      }
      return revalidateWorkspaceSkillsStatus().then(
        (status) => skillsSnapshot() ?? status,
      );
    }
    if (!inFlightWorkspaceSkillsStatus && canStart) {
      void revalidateWorkspaceSkillsStatus().catch((error: unknown) => {
        writeStderrLineSafe(
          `qwen serve: workspace skills revalidation failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }
    return Promise.resolve(skillsSnapshot()!);
  };

  const refreshWorkspaceSkillsAfterMutation = async (): Promise<void> => {
    invalidateWorkspaceSkillsInventory();
    if (!(isChannelLive?.() ?? false)) return;
    try {
      const refreshed = (await invokeWorkspaceCommand(
        SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
        { cwd: boundWorkspace, reason: 'content' },
      )) as ServeWorkspaceSkillsRefreshResult;
      // `content` is the only reason that refreshes skill caches, so this is
      // the one path where a non-zero count is meaningful. The mutation itself
      // still succeeded; surface the partial refresh rather than dropping it.
      if ((refreshed.configsFailed ?? 0) > 0) {
        writeStderrLine(
          `qwen serve: ${refreshed.configsFailed} skill cache refresh(es) failed after mutation`,
        );
      }
    } catch (err) {
      if (
        !(err instanceof SessionNotFoundError) &&
        !(err instanceof BridgeChannelClosedError)
      ) {
        writeStderrLine(
          `qwen serve: workspace skill refresh after mutation failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } finally {
      invalidateWorkspaceSkillsInventory();
    }
  };

  // -- Facade --
  return {
    // -- Status queries (delegate to ACP child via queryWorkspaceStatus) --

    async getWorkspaceMcpStatus(_ctx: WorkspaceRequestContext) {
      return queryWorkspaceStatus(SERVE_STATUS_EXT_METHODS.workspaceMcp, () =>
        createIdleWorkspaceMcpStatus(boundWorkspace),
      );
    },

    async getWorkspaceSkillsStatus(
      _ctx: WorkspaceRequestContext,
      opts?: { requireFresh?: boolean },
    ) {
      if (opts?.requireFresh) {
        assertActiveGeneration();
        const status = await readWorkspaceSkillsStatus(false);
        assertActiveGeneration();
        return status;
      }
      // Skills are enumerated by the ACP child, which owns the live
      // SkillManager (including extension-provided skills). `queryWorkspaceStatus`
      // returns the idle placeholder (`initialized: false`, empty `skills`)
      // whenever no child channel is live — before the first session, after
      // the default immediate reap or a configured idle timeout stops it, and
      // when a cold-start preheat times out before the child ever answers. In
      // those windows the Web Shell's
      // pre-first-prompt slash-command list would otherwise drop every skill,
      // so `/rev` stops autocompleting `/review`. `initialized` cleanly
      // separates a real child answer (always `true`) from the placeholder.
      return getWorkspaceSkillsStatus();
    },

    async getWorkspaceSkillsRuntimeStatus(_ctx: WorkspaceRequestContext) {
      return queryWorkspaceStatus(
        SERVE_STATUS_EXT_METHODS.workspaceSkills,
        () => createIdleWorkspaceSkillsStatus(boundWorkspace),
      );
    },

    async getWorkspaceSkillsConfigStatus(_ctx: WorkspaceRequestContext) {
      return getWorkspaceSkillsConfigStatus();
    },

    async getWorkspaceProvidersStatus(_ctx: WorkspaceRequestContext) {
      if (workspaceProvidersStatusProvider) {
        const local = await workspaceProvidersStatusProvider(
          boundWorkspace,
          isChannelLive?.() ?? false,
        );
        const identity = new QwenSubscriptionSession().getIdentity();
        if (!identity || subscriptionModelCatalog?.identity !== identity)
          return local;
        const providers = local.providers.filter(
          ({ authType }) => authType !== AuthType.QWEN_SUBSCRIPTION,
        );
        if (!subscriptionModelCatalog.available) return { ...local, providers };
        try {
          const child =
            await queryWorkspaceStatus<ServeWorkspaceProvidersStatus>(
              SERVE_STATUS_EXT_METHODS.workspaceProviders,
              () => createIdleWorkspaceProvidersStatus(boundWorkspace),
              {
                workspaceModelPreferences:
                  workspaceModelPreferences && isWorkspaceTrusted(),
              },
            );
          assertActiveGeneration();
          if (new QwenSubscriptionSession().getIdentity() !== identity)
            return local;
          providers.push(
            ...child.providers
              .filter(({ authType }) => authType === AuthType.QWEN_SUBSCRIPTION)
              .map((provider) => ({
                ...provider,
                current: local.current?.authType === provider.authType,
                models: provider.models.map((model) => ({
                  ...model,
                  isCurrent:
                    local.current?.authType === provider.authType &&
                    local.current.modelId === model.modelId,
                })),
              })),
          );
        } catch {
          assertActiveGeneration();
        }
        return { ...local, providers };
      }
      return fallbackOnAcpMethodNotFound(
        () =>
          queryWorkspaceStatus(
            SERVE_STATUS_EXT_METHODS.workspaceProviders,
            () => createIdleWorkspaceProvidersStatus(boundWorkspace),
          ),
        () => createIdleWorkspaceProvidersStatus(boundWorkspace),
      );
    },

    async preheatAcpChild(
      _ctx: WorkspaceRequestContext,
      opts?: { timeoutMs?: number },
    ): Promise<WorkspaceAcpPreheatResult> {
      assertActiveGeneration();
      const startedAt = performance.now();
      const channelLive = () => isChannelLive?.() ?? false;
      const finish = (
        result: Omit<WorkspaceAcpPreheatResult, 'durationMs'>,
        invalidateInventory = true,
      ): WorkspaceAcpPreheatResult => {
        if (result.ready && invalidateInventory) {
          assertActiveGeneration();
          invalidateWorkspaceSkillsSnapshot();
        }
        return {
          ...result,
          durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        };
      };

      if (!preheatAcpChildOnBridge) {
        if (channelLive()) {
          return finish({ ready: true, channelLive: true });
        }
        return finish({
          ready: false,
          channelLive: false,
          reason: 'error',
          error: 'ACP preheat is unavailable',
        });
      }

      const preheat = Promise.resolve().then(() => preheatAcpChildOnBridge());
      void preheat.catch(logPreheatFailure);
      try {
        await withTimeout(preheat, opts?.timeoutMs ?? 5_000, 'ACP preheat');
      } catch (err) {
        if (err instanceof TimeoutError) {
          writeStderrLineSafe(
            `qwen serve: ACP preheat timed out after ${opts?.timeoutMs ?? 5_000}ms`,
          );
        }
        const live = channelLive();
        if (live) {
          // The channel came up after the timeout, so startup may still be
          // incomplete; keep the retained inventory until a read revalidates.
          return finish({ ready: true, channelLive: true }, false);
        }
        return finish({
          ready: false,
          channelLive: false,
          reason: err instanceof TimeoutError ? 'timeout' : 'error',
          error:
            err instanceof TimeoutError
              ? 'ACP preheat did not complete before the timeout'
              : 'ACP preheat failed',
        });
      }

      const live = channelLive();
      if (!live) {
        writeStderrLineSafe(
          'qwen serve: ACP preheat resolved without a live channel',
        );
      }
      return live
        ? finish({ ready: true, channelLive: true })
        : finish({
            ready: false,
            channelLive: false,
            reason: 'error',
            error: 'ACP preheat did not produce a live channel',
          });
    },

    async getWorkspaceAcpStatus(
      _ctx: WorkspaceRequestContext,
    ): Promise<WorkspaceAcpStatusResult> {
      return { channelLive: isChannelLive?.() ?? false };
    },

    async getWorkspaceEnvStatus(_ctx: WorkspaceRequestContext) {
      // Env status is answered daemon-locally from process state — no ACP
      // query needed. The old bridge used statusProvider.getEnvStatus()
      // directly; replicate that behavior here.
      const acpChannelLive = isChannelLive?.() ?? false;
      if (!statusProvider) {
        return createIdleEnvStatus(boundWorkspace, acpChannelLive);
      }
      try {
        return await statusProvider.getEnvStatus(
          boundWorkspace,
          acpChannelLive,
        );
      } catch (err) {
        writeStderrLine(
          `qwen serve: getEnvStatus failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        return createIdleEnvStatus(boundWorkspace, acpChannelLive);
      }
    },

    async getWorkspacePreflightStatus(_ctx: WorkspaceRequestContext) {
      // Preflight stitches two halves:
      // 1. Daemon cells from statusProvider.getDaemonPreflightCells() — always local
      // 2. ACP cells from queryWorkspaceStatus (live ACP child) or idle placeholders
      const acpChannelLive = isChannelLive?.() ?? false;
      const idleCells = createIdleAcpPreflightCells();

      // Get daemon cells (local, no ACP query).
      let daemonCells: ServeWorkspacePreflightStatus['cells'] = [];
      if (statusProvider) {
        try {
          daemonCells =
            await statusProvider.getDaemonPreflightCells(boundWorkspace);
        } catch (err) {
          // Daemon cells failing is non-fatal; proceed with empty.
          writeStderrLine(
            `qwen serve: getDaemonPreflightCells failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      // Get ACP cells — either from live child or idle placeholders.
      let acpCells: ServeWorkspacePreflightStatus['cells'] = idleCells;
      let errors: ServeWorkspacePreflightStatus['errors'] | undefined;

      if (acpChannelLive) {
        try {
          const acpResult = await queryWorkspaceStatus(
            SERVE_STATUS_EXT_METHODS.workspacePreflight,
            () => ({ cells: idleCells }),
          );
          // The ACP response may contain only ACP-locality cells.
          if (acpResult && 'cells' in acpResult) {
            const result = acpResult as {
              cells: ServeWorkspacePreflightStatus['cells'];
              errors?: ServeWorkspacePreflightStatus['errors'];
            };
            // Filter to only ACP cells from the ACP response (daemon cells come from our provider).
            acpCells = result.cells.filter((c) => c.locality !== 'daemon');
            errors = result.errors;
          }
        } catch (err) {
          if (isAcpMethodNotFoundError(err)) {
            acpCells = idleCells.map((cell) => ({
              ...cell,
              hint: 'not supported by this ACP engine',
            }));
          } else {
            // ACP query failed — fall back to idle placeholders and report error.
            acpCells = idleCells;
            const errorKind = mapDomainErrorToErrorKind(err);
            errors = [
              {
                kind: 'preflight',
                status: 'error',
                error: errorMessage(err),
                ...(errorKind ? { errorKind } : {}),
              },
            ];
          }
        }
      }

      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd: boundWorkspace,
        initialized: true,
        acpChannelLive,
        cells: [...daemonCells, ...acpCells],
        ...(errors && errors.length > 0 ? { errors } : {}),
      } as ServeWorkspacePreflightStatus;
    },

    async getWorkspaceHooksStatus(_ctx: WorkspaceRequestContext, options) {
      const { includeHealth, environment } = options ?? {};
      let status = await fallbackOnAcpMethodNotFound(
        () =>
          queryWorkspaceStatus(
            SERVE_STATUS_EXT_METHODS.workspaceHooks,
            () => createIdleWorkspaceHooksStatus(boundWorkspace),
            includeHealth !== undefined ? { includeHealth } : undefined,
          ),
        () => createIdleWorkspaceHooksStatus(boundWorkspace),
      );
      // Project child data before any fallback that could return it directly.
      status = sanitizeChildHooksStatus(status);
      // Management enrichment (hookKey, health, persisted disable state) is
      // best-effort: a settings read failure still answers the base status.
      try {
        const settings = environment
          ? readSettingsSnapshot(boundWorkspace, {
              environment,
              workspaceTrusted: isWorkspaceTrusted(),
            })
          : (() => {
              const workspaceTrusted = isWorkspaceTrusted();
              // A read-only poll must never let the loader reset a malformed
              // workspace file; the throw falls into the catch below.
              return loadSettings(boundWorkspace, {
                skipLoadEnvironment: true,
                skipWorkspaceSettings: !workspaceTrusted,
                workspaceTrusted,
                preserveInvalidWorkspaceSettings: true,
              });
            })();
        status = enrichWorkspaceHooksStatus(status, settings, environment);
      } catch {
        // keep the unenriched status
      }
      // The approval prompt must appear on a cold daemon too: no live ACP
      // child means the idle placeholder, which knows nothing about the
      // workspace file. Read the same pending-decision truth locally.
      if (status.pendingApproval) return status;
      try {
        // Same rule as the live child: explicit folder trust authorizes the
        // block, so no card for hooks that would run.
        if (isWorkspaceTrusted()) return status;
        const settings = loadSettings(boundWorkspace, {
          skipLoadEnvironment: true,
          skipWorkspaceSettings: false,
          workspaceTrusted: true,
          preserveInvalidWorkspaceSettings: true,
        });
        if (settings.merged.disableAllHooks) return status;
        const approval = getProjectHooksForApprovalFromRawWorkspace(settings);
        if (!approval || getProjectHooksApprovalState(approval) !== 'pending') {
          return status;
        }
        return {
          ...status,
          pendingApproval: true,
          pendingApprovalHooks: summarizeProjectHooks(
            approval.resolved,
            approval.hooks,
          ),
          pendingApprovalHash: hashProjectHooks(approval),
        };
      } catch {
        return status;
      }
    },

    async getWorkspaceExtensionsStatus(_ctx: WorkspaceRequestContext) {
      return fallbackOnAcpMethodNotFound(
        () =>
          queryWorkspaceStatus(
            SERVE_STATUS_EXT_METHODS.workspaceExtensions,
            () => createIdleWorkspaceExtensionsStatus(boundWorkspace),
          ),
        () => createIdleWorkspaceExtensionsStatus(boundWorkspace),
      );
    },

    async approveProjectHooks(
      _ctx: WorkspaceRequestContext,
      decision: 'approve' | 'reject',
      expectedHash?: string,
    ) {
      assertActiveGeneration();
      // Load the workspace file for review only; this never trusts the
      // folder or feeds the execution accessors.
      const settings = loadSettings(boundWorkspace, {
        skipLoadEnvironment: true,
        skipWorkspaceSettings: false,
        workspaceTrusted: true,
        preserveInvalidWorkspaceSettings: true,
      });
      const approval = getProjectHooksForApprovalFromRawWorkspace(settings);
      if (!approval) {
        throw new WorkspaceProjectHooksNotPendingError();
      }
      const approvalHash = hashProjectHooks(approval);
      // The client echoes the hash it rendered; a block that changed since
      // then must not be persisted as approved unseen — the user reviews the
      // new block and decides again.
      if (expectedHash !== undefined && expectedHash !== approvalHash) {
        throw new WorkspaceProjectHooksChangedError();
      }
      await loadHookApprovals().setState(
        approval,
        decision === 'approve' ? 'approved' : 'rejected',
      );
      assertActiveGeneration();
      // Best-effort live propagation: the persisted decision is
      // authoritative, and every config re-reads the store on reload. A
      // cold daemon (no ACP child) simply applies it on next start.
      let reloaded = false;
      try {
        await invokeWorkspaceCommand(
          SERVE_CONTROL_EXT_METHODS.projectHooksApprove,
          { decision, hash: approvalHash },
        );
        reloaded = true;
      } catch {
        // No live channel, or the child predates the control method.
      }
      return { decision, reloaded };
    },

    async getWorkspaceTrustStatus(_ctx: WorkspaceRequestContext) {
      return getWorkspaceTrustStatus(
        loadBoundSettings(true).merged,
        boundWorkspace,
      );
    },

    async getWorkspacePermissionsStatus(_ctx: WorkspaceRequestContext) {
      return buildPermissionSettings(loadBoundSettings());
    },

    async getWorkspaceVoiceStatus(
      _ctx: WorkspaceRequestContext,
      opts?: { includeModels?: boolean },
    ) {
      assertActiveGeneration();
      const includeModels = opts?.includeModels !== false;
      const workspaceTrusted = isWorkspaceTrusted();
      return voiceStatusCache.read({
        workspaceCwd: boundWorkspace,
        workspaceTrusted,
        includeModels,
        externalVersion: getVoiceCacheVersion?.(),
        compute: () =>
          buildWorkspaceVoiceStatus(
            boundWorkspace,
            loadBoundSettings(Boolean(voiceEnv)),
            undefined,
            { includeModels },
          ),
      });
    },

    // -- Mutations --

    async requestWorkspaceTrustChange(
      ctx: WorkspaceRequestContext,
      request: WorkspaceTrustChangeRequest,
    ) {
      assertActiveGeneration();
      publishWorkspaceEvent({
        type: 'trust_change_requested',
        data: {
          workspaceCwd: boundWorkspace,
          desiredState: request.desiredState,
          ...(request.reason !== undefined ? { reason: request.reason } : {}),
        },
        originatorClientId: ctx.originatorClientId,
      });
      return {
        accepted: false,
        desiredState: request.desiredState,
        requiresOperatorAction: true,
      };
    },

    async grantWorkspaceTrust(_ctx: WorkspaceRequestContext) {
      assertActiveGeneration();
      loadTrustedFolders().setValue(
        boundWorkspace,
        TrustLevel.TRUST_FOLDER,
        true,
      );
      voiceStatusCache.invalidate();
      // Workspace settings cannot establish bootstrap trust. Check the
      // reconciler's host policy before checking the status we report.
      const snapshot = await readDaemonTrustPolicySnapshot();
      const decision = evaluateDaemonWorkspaceTrust(snapshot, boundWorkspace);
      if (!decision.targetTrusted) {
        throw new WorkspaceTrustGrantIneffectiveError(
          decision.state,
          decision.source,
        );
      }
      const status = getWorkspaceTrustStatus(
        loadBoundSettings(true).merged,
        boundWorkspace,
      );
      if (status.effective.state !== 'trusted') {
        throw new WorkspaceTrustGrantIneffectiveError(
          status.effective.state,
          status.effective.source,
        );
      }
      return status;
    },

    async setWorkspacePermissionRules(
      ctx: WorkspaceRequestContext,
      request: WorkspacePermissionRulesUpdate,
    ) {
      assertActiveGeneration();
      const key = `permissions.${request.ruleType}`;
      try {
        const result = await invokeWorkspaceCommand(
          PERMISSIONS_SET_RULES_METHOD,
          {
            cwd: boundWorkspace,
            scope: request.scope,
            ruleType: request.ruleType,
            rules: request.rules,
          },
        );
        assertActiveGeneration();
        publishWorkspaceEvent({
          type: 'settings_changed',
          data: { key, value: request.rules, scope: request.scope },
          originatorClientId: ctx.originatorClientId,
        });
        return result as ReturnType<typeof buildPermissionSettings>;
      } catch (err) {
        if (
          err instanceof WorkspaceChangePartiallyAppliedError &&
          err.result !== undefined
        ) {
          // Saved but not applied everywhere: observers still need the change.
          assertActiveGeneration();
          publishWorkspaceEvent({
            type: 'settings_changed',
            data: { key, value: request.rules, scope: request.scope },
            originatorClientId: ctx.originatorClientId,
          });
          throw err;
        }
        if (!(err instanceof SessionNotFoundError)) {
          throw err;
        }
        throw new WorkspacePermissionRulesSessionRequiredError();
      }
    },

    async setWorkspaceVoiceSettings(
      ctx: WorkspaceRequestContext,
      request: WorkspaceVoiceSettingsUpdate,
    ) {
      assertActiveGeneration();
      if (!persistSettings && !persistSetting) {
        throw new WorkspaceVoiceError(
          501,
          'not_implemented',
          'Workspace voice settings persistence is not available',
        );
      }

      const settings = loadBoundSettings(Boolean(voiceEnv));
      validateWorkspaceVoiceState(settings, request, { env: voiceEnv });

      const publishWrite = (write: WorkspaceVoiceSettingsWrite) => {
        publishWorkspaceEvent({
          type: 'settings_changed',
          data: {
            key: write.key,
            value: write.value,
            scope: voiceSettingsScopeToWire(write.scope),
          },
          originatorClientId: ctx.originatorClientId,
        });
      };

      let plannedWrites: WorkspaceVoiceSettingsWrite[] = [];
      let persistedSettings: LoadedSettings | undefined;
      if (persistSettings) {
        try {
          await persistSettings(
            boundWorkspace,
            (fresh) => {
              persistedSettings = fresh;
              validateWorkspaceVoiceState(fresh, request, { env: voiceEnv });
              plannedWrites = buildWorkspaceVoiceSettingsWrites(
                fresh,
                request,
                {
                  workspaceTrusted: isWorkspaceTrusted(),
                  ...(voiceSettingsScope
                    ? { scopeOverride: voiceSettingsScope }
                    : {}),
                  skipUnchanged: true,
                },
              );
              return plannedWrites;
            },
            assertGenerationOpen,
          );
        } catch (err) {
          if (err instanceof WorkspaceSettingsPartialPersistError) {
            assertActiveGeneration();
            if (err.committedWrites.length > 0) {
              voiceStatusCache.invalidate();
            }
            for (const write of err.committedWrites) {
              publishWrite(write);
            }
          }
          throw err;
        }
        assertActiveGeneration();
        if (plannedWrites.length > 0) {
          voiceStatusCache.invalidate();
          for (const write of plannedWrites) {
            publishWrite(write);
          }
        }
      } else {
        plannedWrites = buildWorkspaceVoiceSettingsWrites(settings, request, {
          workspaceTrusted: isWorkspaceTrusted(),
          ...(voiceSettingsScope ? { scopeOverride: voiceSettingsScope } : {}),
        });
        const committed: WorkspaceVoiceSettingsWrite[] = [];
        for (const write of plannedWrites) {
          try {
            await persistSetting!(
              boundWorkspace,
              write.scope,
              write.key,
              write.value,
              assertGenerationOpen,
            );
          } catch (err) {
            assertActiveGeneration();
            writeStderrLine(
              `qwen serve: workspace voice partial persist error (workspace=${boundWorkspace}, committed=${committed.length}/${plannedWrites.length}, failedKey=${write.key}, failedScope=${voiceSettingsScopeToWire(write.scope)}): ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
            if (committed.length > 0) {
              voiceStatusCache.invalidate();
            }
            for (const committedWrite of committed) {
              publishWrite(committedWrite);
            }
            throw new WorkspaceSettingsPartialPersistError(
              `Voice settings partial persist failed: committed=${committed.length}/${plannedWrites.length}`,
              committed,
              err,
            );
          }
          assertActiveGeneration();
          committed.push(write);
        }
        assertActiveGeneration();
        if (committed.length > 0) {
          voiceStatusCache.invalidate();
          for (const write of committed) {
            publishWrite(write);
          }
        }
      }

      if (plannedWrites.length === 0) {
        return buildWorkspaceVoiceStatus(
          boundWorkspace,
          persistedSettings ?? settings,
        );
      }

      return buildWorkspaceVoiceStatus(
        boundWorkspace,
        loadBoundSettings(Boolean(voiceEnv)),
      );
    },

    async setWorkspaceToolEnabled(
      ctx: WorkspaceRequestContext,
      toolName: string,
      enabled: boolean,
    ) {
      assertActiveGeneration();
      await persistDisabledTools(
        boundWorkspace,
        toolName,
        enabled,
        assertGenerationOpen,
      );
      assertActiveGeneration();
      publishWorkspaceEvent({
        type: 'tool_toggled',
        data: { toolName, enabled },
        originatorClientId: ctx.originatorClientId,
      });
      return { toolName, enabled };
    },

    async setWorkspaceSkillEnabled(
      ctx: WorkspaceRequestContext,
      requestedSkillName: string,
      enabled: boolean,
      opts?: { refreshRuntime?: boolean },
    ): Promise<WorkspaceSkillToggleResult> {
      assertActiveGeneration();
      const skillName = requestedSkillName.trim();
      const persisted = await persistDisabledSkills(
        boundWorkspace,
        skillName,
        enabled,
        assertGenerationOpen,
      );
      assertActiveGeneration();
      const channelLive = isChannelLive?.() ?? false;
      const refreshRuntime = opts?.refreshRuntime !== false;
      let activation: WorkspaceSkillToggleResult['activation'] = channelLive
        ? persisted.changed && !refreshRuntime
          ? 'reconciling'
          : 'applied'
        : 'deferred';
      let sessionsRefreshed = 0;
      let sessionsFailed = 0;

      if (persisted.changed) {
        invalidateWorkspaceSkillsInventory();
        if (channelLive && refreshRuntime) {
          try {
            const refreshed = (await invokeWorkspaceCommand(
              SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
              { cwd: boundWorkspace, reason: 'settings' },
            )) as ServeWorkspaceSkillsRefreshResult;
            assertActiveGeneration();
            sessionsRefreshed = refreshed.sessionsRefreshed;
            // `reason: 'settings'` never touches skill caches, so
            // `configsFailed` is structurally 0 here — folding it in would only
            // conflate two different failures behind one count.
            sessionsFailed = refreshed.sessionsFailed;
            if (sessionsFailed > 0) activation = 'partial';
          } catch (err) {
            if (
              err instanceof SessionNotFoundError ||
              err instanceof BridgeChannelClosedError
            ) {
              activation = 'deferred';
            } else {
              activation = 'partial';
              sessionsFailed = 1;
              writeStderrLine(
                `qwen serve: workspace skill refresh failed: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
          invalidateWorkspaceSkillsInventory();
        }

        assertActiveGeneration();
        const settingsChanges = persisted.settingsChanges ?? [
          {
            key: 'skills.disabled' as const,
            value:
              persisted.disabled.length > 0 ? persisted.disabled : undefined,
          },
        ];
        const mutation = createSkillToggleMutation({
          skills: [{ name: skillName, enabled }],
          activation,
          sessionsRefreshed,
          sessionsFailed,
        });
        for (const change of settingsChanges) {
          publishWorkspaceEvent({
            type: 'settings_changed',
            data: {
              key: change.key,
              value: change.value,
              scope: 'workspace',
              mutation,
            },
            originatorClientId: ctx.originatorClientId,
          });
        }
      }

      return {
        skillName,
        enabled,
        changed: persisted.changed,
        ...(persisted.block ? { block: persisted.block } : {}),
        activation,
        sessionsRefreshed,
        sessionsFailed,
      };
    },

    async setWorkspaceSkillsEnabled(
      ctx: WorkspaceRequestContext,
      requestedSkillNames: readonly string[],
      enabled: boolean,
    ): Promise<WorkspaceSkillBatchToggleResult> {
      assertActiveGeneration();
      const skillNames = requestedSkillNames.map((name) => name.trim());
      const persisted: PersistDisabledSkillsBatchResult =
        skillNames.length > 0
          ? await persistDisabledSkillsBatch(
              boundWorkspace,
              skillNames,
              enabled,
              assertGenerationOpen,
            )
          : { outcomes: [], settingsChanges: [] };
      assertActiveGeneration();
      const persistedByName = new Map(
        persisted.outcomes.map((outcome) => [
          outcome.skillName.trim().toLowerCase(),
          outcome,
        ]),
      );
      const results: WorkspaceSkillBatchToggleResult['results'] = [];
      for (const skillName of skillNames) {
        const outcome = persistedByName.get(skillName.toLowerCase());
        if (!outcome) {
          throw new Error(
            `Missing persisted Skill batch outcome: ${skillName}`,
          );
        }
        results.push({
          skillName: outcome.skillName,
          enabled,
          changed: outcome.changed,
        });
      }

      const changed = results.some((result) => result.changed);
      const channelLive = isChannelLive?.() ?? false;
      let activation: WorkspaceSkillBatchToggleResult['activation'] =
        channelLive ? 'applied' : 'deferred';
      let sessionsRefreshed = 0;
      let sessionsFailed = 0;
      if (changed) {
        invalidateWorkspaceSkillsInventory();
        if (channelLive) {
          try {
            const refreshed = (await invokeWorkspaceCommand(
              SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
              { cwd: boundWorkspace, reason: 'settings' },
            )) as ServeWorkspaceSkillsRefreshResult;
            assertActiveGeneration();
            sessionsRefreshed = refreshed.sessionsRefreshed;
            // `reason: 'settings'` never touches skill caches, so
            // `configsFailed` is structurally 0 here — folding it in would only
            // conflate two different failures behind one count.
            sessionsFailed = refreshed.sessionsFailed;
            if (sessionsFailed > 0) activation = 'partial';
          } catch (err) {
            if (
              err instanceof SessionNotFoundError ||
              err instanceof BridgeChannelClosedError
            ) {
              activation = 'deferred';
            } else {
              activation = 'partial';
              sessionsFailed = 1;
              writeStderrLine(
                `qwen serve: workspace skill refresh failed: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
          invalidateWorkspaceSkillsInventory();
        }
        assertActiveGeneration();
        const mutation = createSkillToggleMutation({
          skills: results
            .filter((result) => result.changed)
            .map((result) => ({
              name: result.skillName,
              enabled: result.enabled,
            })),
          activation,
          sessionsRefreshed,
          sessionsFailed,
        });
        for (const change of persisted.settingsChanges) {
          publishWorkspaceEvent({
            type: 'settings_changed',
            data: { ...change, scope: 'workspace', mutation },
            originatorClientId: ctx.originatorClientId,
          });
        }
      }

      return {
        enabled,
        activation,
        sessionsRefreshed,
        sessionsFailed,
        results,
        errors: [],
      };
    },

    async installWorkspaceSkill(
      _ctx: WorkspaceRequestContext,
      request: WorkspaceSkillInstallRequest,
      opts?: WorkspaceSkillInstallOptions & { refreshRuntime?: boolean },
    ): Promise<WorkspaceSkillMutationResult> {
      assertActiveGeneration();
      const { installWorkspaceSkill } = await import(
        '../workspace-skill-management.js'
      );
      const result = await installWorkspaceSkill(
        boundWorkspace,
        request,
        skillInstallEnv?.['GH_TOKEN'] ?? skillInstallEnv?.['GITHUB_TOKEN'],
        assertGenerationOpen,
        opts,
      );
      assertActiveGeneration();
      if (opts?.refreshRuntime === false) invalidateWorkspaceSkillsInventory();
      else await refreshWorkspaceSkillsAfterMutation();
      assertActiveGeneration();
      return result;
    },

    async deleteWorkspaceSkill(
      _ctx: WorkspaceRequestContext,
      requestedSkillName: string,
      scope: WorkspaceSkillScope,
      opts?: { refreshRuntime?: boolean },
    ): Promise<WorkspaceSkillMutationResult> {
      assertActiveGeneration();
      const { deleteWorkspaceSkill, WorkspaceSkillManagementError } =
        await import('../workspace-skill-management.js');
      const normalizedName = requestedSkillName.trim().toLowerCase();
      const exactName = requestedSkillName.trim();
      if (opts?.refreshRuntime === false) invalidateWorkspaceSkillsInventory();
      // Deletion must not decide from retained data: a skill installed
      // out-of-band after the observation would be reported missing.
      const status =
        opts?.refreshRuntime === false
          ? await getWorkspaceSkillsConfigStatus()
          : await readWorkspaceSkillsStatus(false, true);
      assertActiveGeneration();
      if (!status.initialized || status.errors?.length) {
        throw new WorkspaceSkillManagementError(
          'skills_config_unavailable',
          'Skills configuration could not be enumerated',
          503,
        );
      }
      const expectedLevel = scope === 'workspace' ? 'project' : 'user';
      const matches = status.skills.filter(
        (candidate) => candidate.name.trim().toLowerCase() === normalizedName,
      );
      const scopedMatches = matches.filter(
        (candidate) => candidate.level === expectedLevel,
      );
      const skill =
        scopedMatches.find((candidate) => candidate.name === exactName) ??
        (scopedMatches.length === 1 ? scopedMatches[0] : undefined);
      if (!skill && matches.length === 0) {
        throw new WorkspaceSkillNotFoundError(requestedSkillName);
      }
      if (!skill?.installedPath) {
        throw new WorkspaceSkillManagementError(
          'skill_not_managed',
          'Skill is not managed in the requested scope',
          409,
        );
      }
      let result: WorkspaceSkillMutationResult;
      try {
        result = await deleteWorkspaceSkill(
          boundWorkspace,
          scope,
          skill.name,
          skill.installedPath,
          assertGenerationOpen,
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new WorkspaceSkillNotFoundError(requestedSkillName);
        }
        throw error;
      }
      assertActiveGeneration();
      if (opts?.refreshRuntime === false) invalidateWorkspaceSkillsInventory();
      else await refreshWorkspaceSkillsAfterMutation();
      assertActiveGeneration();
      return result;
    },

    async initWorkspace(
      ctx: WorkspaceRequestContext,
      opts: { force?: boolean },
    ) {
      assertActiveGeneration();
      // Resolve the context filename against the workspace root.
      const filename = contextFilename;
      const target = path.resolve(boundWorkspace, filename);

      // Textual boundary check: reject paths that escape the workspace.
      const withinWorkspace =
        target === boundWorkspace ||
        target.startsWith(boundWorkspace + path.sep);
      if (!withinWorkspace) {
        throw new WorkspaceInitPathEscapeError(filename, boundWorkspace);
      }

      // Symlink check on parent path: canonicalize and verify.
      const wsCanonical = await fs.realpath(boundWorkspace);
      const parentCanonical = await canonicalizeExistingAncestor(
        path.dirname(target),
      );
      const parentWithinWorkspace =
        parentCanonical === wsCanonical ||
        parentCanonical.startsWith(wsCanonical + path.sep);
      if (!parentWithinWorkspace) {
        throw new WorkspaceInitSymlinkError(
          target,
          'parent',
          `Configured workspace context filename ${JSON.stringify(filename)} ` +
            `has a parent path that resolves outside the bound workspace ` +
            `(parent canonicalizes to ${JSON.stringify(parentCanonical)}, ` +
            `workspace canonicalizes to ${JSON.stringify(wsCanonical)}). ` +
            `Refusing to write — replace any symlinked parent directory ` +
            `with a real directory before re-running init.`,
        );
      }

      // Symlink check on the target itself.
      try {
        const lst = await fs.lstat(target);
        if (lst.isSymbolicLink()) {
          throw new WorkspaceInitSymlinkError(
            target,
            'target',
            `Workspace context file ${JSON.stringify(target)} is a symlink. ` +
              `Refusing to follow it for write — replace the symlink with a ` +
              `regular file (or remove it) before re-running init.`,
          );
        }
        if (!lst.isFile()) {
          throw new WorkspaceInitSymlinkError(
            target,
            'target',
            `Workspace context file ${JSON.stringify(target)} is not a regular file ` +
              `(mode=${lst.mode.toString(8)}). Refusing to proceed — ` +
              `FIFOs, sockets, and device nodes can block or misbehave on read/write.`,
          );
        }
      } catch (err) {
        if (err instanceof WorkspaceInitSymlinkError) throw err;
        const code = (err as { code?: unknown } | null | undefined)?.code;
        if (code !== 'ENOENT') throw err;
        // ENOENT — target doesn't exist; fresh create is fine.
      }

      // Determine action based on existing file state.
      let action: 'created' | 'overwrote' | 'noop' = 'created';
      try {
        const existing = await fs.readFile(target, 'utf8');
        if (existing.trim().length > 0) {
          const existingSize = Buffer.byteLength(existing, 'utf8');
          if (opts.force !== true) {
            throw new WorkspaceInitConflictError(target, existingSize);
          }
          action = 'overwrote';
        } else {
          // Whitespace-only file: treat as noop.
          action = 'noop';
        }
      } catch (err) {
        if (err instanceof WorkspaceInitConflictError) throw err;
        const code = (err as { code?: unknown } | null | undefined)?.code;
        if (code !== 'ENOENT') throw err;
        // ENOENT — fall through to create.
      }

      // Write the file.
      if (action === 'created') {
        // Atomic exclusive create to close TOCTOU window.
        let fh: import('node:fs/promises').FileHandle;
        try {
          assertActiveGeneration();
          fh = await fs.open(target, 'wx');
        } catch (err) {
          const code = (err as { code?: unknown } | null | undefined)?.code;
          if (code === 'EEXIST') {
            throw new WorkspaceInitRaceError(
              target,
              'eexist',
              `Workspace context file ${JSON.stringify(target)} appeared ` +
                `between our absence check and the create — refusing to ` +
                `proceed (a regular file or symlink was just placed at the ` +
                `target path, and following it could escape the workspace).`,
            );
          }
          throw err;
        }
        try {
          // Post-open parent re-verification narrows the parent-symlink
          // TOCTOU window between `canonicalizeExistingAncestor` and
          // `fs.open`. Must verify before writing content.
          await verifyParentPostOpen(target, wsCanonical, fh);
          assertActiveGeneration();
          await fh.writeFile('', 'utf8');
        } finally {
          await fh.close();
        }
      } else if (action === 'overwrote') {
        // Use O_WRONLY | O_NOFOLLOW to avoid following symlinks that
        // may have been swapped in between our lstat check and this open.
        let overwriteFh: import('node:fs/promises').FileHandle;
        try {
          assertActiveGeneration();
          overwriteFh = await fs.open(
            target,
            fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0),
          );
        } catch (err) {
          const code = (err as { code?: unknown } | null | undefined)?.code;
          if (code === 'ELOOP') {
            throw new WorkspaceInitSymlinkError(
              target,
              'target',
              `Workspace context file ${JSON.stringify(target)} could not ` +
                `be opened with O_NOFOLLOW (ELOOP); the path may have been ` +
                `swapped to a symlink between the content check and the ` +
                `overwrite. Refusing to follow it.`,
            );
          }
          if (code === 'ENOENT') {
            throw new WorkspaceInitRaceError(
              target,
              'enoent',
              `Workspace context file ${JSON.stringify(target)} was deleted ` +
                `between the content check and the overwrite (likely a ` +
                `concurrent writer). Refusing to recreate blindly; rerun init.`,
            );
          }
          throw err;
        }
        try {
          // Post-open parent re-verification (same as create path).
          await verifyParentPostOpen(target, wsCanonical, overwriteFh);
          // Truncate AFTER verify, using the fd we already hold.
          assertActiveGeneration();
          await overwriteFh.truncate(0);
        } finally {
          await overwriteFh.close();
        }
      }
      // action === 'noop' — no write needed.

      assertActiveGeneration();
      publishWorkspaceEvent({
        type: 'workspace_initialized',
        data: { path: target, action },
        originatorClientId: ctx.originatorClientId,
      });

      return { path: target, action };
    },

    async restartMcpServer(
      ctx: WorkspaceRequestContext,
      serverName: string,
      opts?: { entryIndex?: number },
    ) {
      assertActiveGeneration();
      const params: Record<string, unknown> = { serverName };
      if (opts?.entryIndex !== undefined) {
        params['entryIndex'] = opts.entryIndex;
      }

      let result: RestartMcpServerResult;
      try {
        result = (await invokeWorkspaceCommand(
          SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart,
          params,
          { timeoutMs: MCP_RESTART_SERVER_DEADLINE_MS },
        )) as RestartMcpServerResult;
      } catch (err) {
        const data = (err as { data?: unknown })?.data;
        if (data && typeof data === 'object') {
          const kind = (data as { errorKind?: unknown }).errorKind;
          const sn = (data as { serverName?: unknown }).serverName;
          if (kind === 'mcp_server_not_found' && typeof sn === 'string') {
            throw new McpServerNotFoundError(sn);
          }
          if (kind === 'mcp_restart_failed' && typeof sn === 'string') {
            const status = (data as { mcpStatus?: unknown }).mcpStatus;
            throw new McpServerRestartFailedError(
              sn,
              typeof status === 'string' ? status : 'unknown',
            );
          }
        }
        throw err;
      }

      assertActiveGeneration();
      // Pool-mode: fan out per-entry events.
      if ('entries' in result) {
        const entries = Array.isArray(result.entries) ? result.entries : [];
        if (!Array.isArray(result.entries)) {
          writeStderrLine(
            `qwen serve: pool restart response carried 'entries' field ` +
              `but it is not an array (server=${serverName}); ` +
              `treating as empty.`,
          );
        }
        for (const entry of entries) {
          if (
            typeof entry !== 'object' ||
            entry === null ||
            typeof (entry as { entryIndex?: unknown }).entryIndex !== 'number'
          ) {
            writeStderrLine(
              `qwen serve: skipping malformed pool restart entry ` +
                `(server=${serverName}): ${JSON.stringify(entry)}`,
            );
            continue;
          }
          if (entry.restarted) {
            publishWorkspaceEvent({
              type: 'mcp_server_restarted',
              data: {
                serverName: result.serverName,
                durationMs: entry.durationMs ?? 0,
                entryIndex: entry.entryIndex,
              },
              originatorClientId: ctx.originatorClientId,
            });
          } else {
            publishWorkspaceEvent({
              type: 'mcp_server_restart_refused',
              data: {
                serverName: result.serverName,
                reason: 'restart_failed',
                entryIndex: entry.entryIndex,
                ...(entry.reason ? { details: entry.reason } : {}),
              },
              originatorClientId: ctx.originatorClientId,
            });
          }
        }
      } else if (result.restarted === true) {
        publishWorkspaceEvent({
          type: 'mcp_server_restarted',
          data: {
            serverName: result.serverName,
            durationMs: result.durationMs,
          },
          originatorClientId: ctx.originatorClientId,
        });
      } else {
        publishWorkspaceEvent({
          type: 'mcp_server_restart_refused',
          data: {
            serverName: result.serverName,
            reason: (result as { reason?: string }).reason,
          },
          originatorClientId: ctx.originatorClientId,
        });
      }

      return result;
    },

    async reload(ctx: WorkspaceRequestContext) {
      assertActiveGeneration();
      let runtimeEnvironmentApplied: boolean | undefined;
      if (deps.reloadDaemonEnv) {
        try {
          const result = await deps.reloadDaemonEnv(
            boundWorkspace,
            assertGenerationOpen,
          );
          runtimeEnvironmentApplied = result.runtimeEnvironmentApplied;
        } catch (err) {
          runtimeEnvironmentApplied = false;
          writeStderrLine(
            `qwen serve: daemon reload failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        voiceStatusCache.invalidate();
      }
      assertActiveGeneration();

      let childReloaded = false;
      let env: { updatedKeys: string[]; removedKeys: string[] } = {
        updatedKeys: [],
        removedKeys: [],
      };
      let changedKeys: string[] = [];
      let sessionsRefreshed: string[] | undefined;
      let sessionsSkipped: string[] | undefined;
      let childError: string | undefined;
      const applyChildResult = (childResult: WorkspaceReloadResult) => {
        childReloaded = true;
        env = childResult.env;
        changedKeys = childResult.changedKeys;
        sessionsRefreshed = childResult.sessionsRefreshed;
        sessionsSkipped = childResult.sessionsSkipped;
      };
      try {
        applyChildResult(
          (await invokeWorkspaceCommand(
            SERVE_CONTROL_EXT_METHODS.workspaceReload,
            { cwd: boundWorkspace },
            { timeoutMs: 30_000 },
          )) as WorkspaceReloadResult,
        );
      } catch (err) {
        if (
          err instanceof WorkspaceChangePartiallyAppliedError &&
          err.result !== undefined
        ) {
          applyChildResult(err.result as WorkspaceReloadResult);
        }
        if (err instanceof SessionNotFoundError) {
          childError = 'ACP child not running';
        } else if (isAcpMethodNotFoundError(err)) {
          childError = acpMethodNotFoundPayload(err).error;
        } else {
          childError = errorMessage(err);
          writeStderrLine(`qwen serve: reload failed: ${childError}`);
        }
      }

      assertActiveGeneration();
      publishWorkspaceEvent({
        type: 'settings_reloaded',
        data: {
          env,
          changedKeys,
          childReloaded,
          sessionsRefreshed,
          sessionsSkipped,
          childError,
          ...(runtimeEnvironmentApplied === undefined
            ? {}
            : { runtimeEnvironmentApplied }),
        },
        originatorClientId: ctx.originatorClientId,
      });

      return {
        env,
        changedKeys,
        childReloaded,
        sessionsRefreshed,
        sessionsSkipped,
        childError,
        ...(runtimeEnvironmentApplied === undefined
          ? {}
          : { runtimeEnvironmentApplied }),
      };
    },

    async reloadModelProviders(_ctx: WorkspaceRequestContext, options) {
      assertActiveGeneration();
      const refreshIdentity = options?.refreshModels
        ? new QwenSubscriptionSession().getIdentity()
        : undefined;
      let preheatWarning: string | undefined;
      if (options?.subscriptionSignedOut || refreshIdentity) {
        subscriptionModelCatalog = refreshIdentity
          ? { identity: refreshIdentity, available: false }
          : undefined;
        try {
          await deps.preheatAcpChild?.();
        } catch (error) {
          assertActiveGeneration();
          if (options?.subscriptionSignedOut) throw error;
          preheatWarning = SUBSCRIPTION_MODELS_UNAVAILABLE;
        }
        assertActiveGeneration();
      }
      let failed = false;
      const reloadModelProvidersDaemonEnv =
        deps.reloadModelProvidersDaemonEnv ?? deps.reloadDaemonEnv;
      if (reloadModelProvidersDaemonEnv && !options?.subscriptionSignedOut) {
        try {
          const result = await reloadModelProvidersDaemonEnv(
            boundWorkspace,
            assertGenerationOpen,
          );
          failed = result.runtimeEnvironmentApplied === false;
        } catch {
          assertActiveGeneration();
          failed = true;
          writeStderrLine(
            'qwen serve: model-provider parent environment sync failed',
          );
        }
        voiceStatusCache.invalidate();
      }
      assertActiveGeneration();

      try {
        const child = (await invokeWorkspaceCommand(
          SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
          {
            cwd: boundWorkspace,
            ...(options?.refreshModels ? { refreshModels: true } : {}),
            ...(options?.subscriptionSignedOut
              ? { subscriptionSignedOut: true }
              : {}),
          },
          { timeoutMs: 30_000 },
        )) as { configsFailed?: number; modelCatalogWarning?: string };
        if ((child.configsFailed ?? 0) > 0) failed = true;
        if (
          refreshIdentity &&
          !failed &&
          new QwenSubscriptionSession().getIdentity() === refreshIdentity
        )
          subscriptionModelCatalog = {
            identity: refreshIdentity,
            available:
              !child.modelCatalogWarning ||
              child.modelCatalogWarning === SUBSCRIPTION_MODELS_CACHED,
          };
        if (options?.subscriptionSignedOut) {
          assertActiveGeneration();
        }
        return {
          status: failed ? 'failed' : 'applied',
          ...(child.modelCatalogWarning
            ? { modelCatalogWarning: child.modelCatalogWarning }
            : {}),
        };
      } catch (err) {
        assertActiveGeneration();
        if (
          err instanceof SessionNotFoundError ||
          err instanceof BridgeChannelClosedError
        ) {
          return {
            status: failed ? 'failed' : 'deferred',
            ...(preheatWarning ? { modelCatalogWarning: preheatWarning } : {}),
          };
        }
        writeStderrLine('qwen serve: model-provider ACP child sync failed');
        return { status: 'failed' };
      }
    },

    invalidateWorkspaceSkillsStatus() {
      invalidateWorkspaceSkillsInventory();
    },

    async refreshWorkspaceSkills(_ctx, sessionIds) {
      assertActiveGeneration();
      try {
        const result = (await invokeWorkspaceCommand(
          SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
          {
            cwd: boundWorkspace,
            reason: 'all',
            ...(sessionIds !== undefined ? { sessionIds } : {}),
          },
        )) as ServeWorkspaceSkillsRefreshResult;
        assertActiveGeneration();
        return result;
      } finally {
        invalidateWorkspaceSkillsInventory();
      }
    },

    async refreshExtensionsForAllSessions(sessionIds) {
      assertActiveGeneration();
      try {
        if (!refreshExtensionsForAllSessionsOnBridge) {
          throw new Error('refreshExtensionsForAllSessions is not wired');
        }
        return await refreshExtensionsForAllSessionsOnBridge(sessionIds);
      } catch (err) {
        if (err instanceof SessionNotFoundError) throw err;
        writeStderrLine(
          `qwen serve: refreshExtensionsForAllSessions failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        return { refreshed: 0, failed: 1 };
      } finally {
        invalidateWorkspaceSkillsInventory();
      }
    },
  };
}
