/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BoundPromptLanguage } from '@qwen-code/channel-base';
import {
  fetchGitHubPullRequestCommentActivity,
  fetchGitHubPullRequestWatchFingerprintsBatch,
  fetchGitHubWorkflowRunSupplements,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  changeLink,
  lifecyclePrKey,
  linkedTasks,
} from '../routes/pr-link-lifecycle.js';
import { resolvePrRecipients } from './pr-watch-drain.js';
import {
  createActiveAutofixWatchChecker,
  createAutofixWatchLookupCache,
  createSelfCommentContextResolver,
} from './pr-watch-autofix-mutex.js';
import {
  observeAutofixWatch,
  listAutofixWatchIntents,
  readAutofixWatch,
} from './autofix-watch-ownership.js';
import { strictWatchCheckout } from './strict-watch-owner.js';
import { runStrictVerifier } from './strict-verification-runner.js';
import { resolveGithubWebOrigin } from '@qwen-code/channel-github/web-origin';
import {
  defaultPrWatchDir,
  defaultPrWatchUiDir,
  prWatchFilePath,
  updatePrWatchAuditState,
  type PrTransitionType,
  type PrWatchUiDirOptions,
} from './pr-watch-store.js';
import { readGhConfiguredHosts } from './pr-watch-gh-hosts.js';
import {
  normalizeWatchHost,
  prWatchIdentityFromUrl,
  type PrWatchObservationTickDeps,
} from './pr-watch-observation.js';
import type {
  PrWatchDrainDeps,
  PrWatchRecipient,
  PrWatchWakeOutcome,
} from './pr-watch-drain.js';
import {
  DEFAULT_AUTOFIX_PR_REPAIR_CONFIG,
  type AutofixPrConfig,
  type HostedGithubChannel,
  type PrWatchSubscription,
} from './pr-watch-config.js';
import {
  applySessionModelTransient,
  PrRepairModelRouter,
} from './pr-repair-model-router.js';
import type { AutofixConcurrencyGate } from './autofix-concurrency-gate.js';
import { createCentralDriverPrecompressHook } from './autofix-round-precompress.js';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import {
  AutofixCentralDriver,
  type CentralDriverPromptDeliveryResult,
  resolveStrictWorkspaceRuntime,
} from './autofix-central-driver.js';
import {
  formatPostMergeCloseoutDetails,
  resolvePersistedSessionWorktreePath,
} from './autofix-post-merge-closeout.js';
import {
  listRuntimeAuditModels,
  runBridgeReadOnlyAuditSession,
  type AuditSessionRunner,
  type AutofixAuditEvent,
} from './autofix-post-fix-audit.js';
import {
  scanWorkspaceBindings,
  type SessionPrBindingSummary,
} from '../routes/session-pr-bindings.js';
import {
  admitSessionPrompt,
  type SessionPromptAdmissionDeps,
} from '../routes/session-prompt-admission.js';
import {
  prefetchBridgeTranscriptTailUuid,
  withPrimedTranscriptTailUuid,
} from '../prompt-terminal-ledger.js';
import { cloneWorktreesOf } from '../routes/autofix-pr-watches.js';
import {
  autofixPrPaths,
  readState,
  sameRepository,
  vouchedScanRoots,
} from '@qwen-code/serve/support/commands/autofix-pr/state.js';
import {
  SessionArchivedError,
  SessionNotFoundError,
} from '../acp-session-bridge.js';
import {
  WorktreeMarkerMissingError,
  WorktreeResetInterruptedError,
  WorktreeSessionSupersededError,
} from './worktree-reset-errors.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import type { SessionArchiveCoordinator } from './session-archive.js';
import type { SessionRestoreResult } from './session-restore.js';
import type { ConversationRuntimeActivityGate } from '../conversations/conversation-runtime-activity.js';
import type { DaemonLogger } from '../daemon-logger.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';

/**
 * The restore the serve root supplies, with the app-level options the core
 * needs (admission, replay modes, telemetry). Injected rather than rebuilt
 * here so this module never has to know how the route parses a request.
 */
type PrWatchRestore = (input: {
  runtime: WorkspaceRuntime;
  workspaceCwd: string;
  sessionId: string;
  archiveCoordinator: SessionArchiveCoordinator;
}) => Promise<SessionRestoreResult>;

export interface PrWatchDepsSources {
  workspaceRegistry: WorkspaceRegistry;
  /**
   * The effective subscription (master §6): the operator's explicit setting,
   * or the deprecated per-host channel alias when none was set. `anyEvents`
   * gates prompt drain only; UI observation also runs with an empty set.
   */
  subscription: PrWatchSubscription;
  /** Applies to both the setting and the alias. */
  wakeDormant: boolean;
  /**
   * The prompt language for both seams, resolved once at boot. One value for
   * both so the observation and the drain cannot disagree about the locale
   * within one boot. Absent means English.
   */
  language?: BoundPromptLanguage;
  /** Late-bound: the serve app is built after the refresh timer starts. */
  archiveCoordinator: () => SessionArchiveCoordinator | undefined;
  /**
   * Late-bound for the same reason. Only an internal (live-conversation)
   * runtime needs it, and an admission there without it is refused rather
   * than run ungated — the route does the same.
   */
  conversationRuntimeActivity?: () =>
    | ConversationRuntimeActivityGate
    | undefined;
  restore: PrWatchRestore;
  /**
   * The GitHub channels this daemon hosts, already filtered to trusted
   * workspaces by the caller. Their hosts join the allowed set — an untrusted
   * workspace's settings must never widen it — and the alias reads their
   * events and actions from the same list.
   */
  hostedGithubChannels: () => readonly HostedGithubChannel[];
  daemonLog?: DaemonLogger;
  log?: (message: string) => void;
  /**
   * The operator's server-wide prompt deadline. A relayed prompt is raced
   * against it exactly like a route-admitted one; omitting it would let the
   * watch bypass the cap every other admission honours.
   */
  promptDeadlineMs?: number;
  /**
   * Reuse an existing registry when rebuilding after the hosted channels
   * change. A fresh one would give the observation and the drain different
   * in-process locks for the same files if a rebuild lands between their two
   * reads (master §2).
   */
  locks?: PathMutexRegistry;
  /** Operator-only `serve.autofixPr` policy (concurrency gate, central driver, post-merge closeout). */
  autofixPr?: AutofixPrConfig;
  /** Shared daemon process-global concurrency gate exposed by `/autofix-pr/fleet`. */
  autofixGate?: AutofixConcurrencyGate;
  /** Optional prebuilt central driver instance preserved across channel rebuilds. */
  autofixCentralDriver?: AutofixCentralDriver;
  /** Optional prebuilt PR repair model router preserved across channel rebuilds. */
  repairModelRouter?: PrRepairModelRouter;
  /** Optional custom read-only audit session runner (defaults to bridge Plan-mode session). */
  strictVerifier?: string;
  strictVerifierEnv?: Readonly<NodeJS.ProcessEnv>;
  runReadOnlyAuditSession?: AuditSessionRunner;
  /** Optional audit telemetry hook. */
  onAuditEvent?: (event: AutofixAuditEvent) => void;
  /**
   * Optional root directory and namespace for the observation-only
   * `pr-watch-ui/` directory. Used by `qwen serve --managed` so its front door
   * does not collide on `owner.pid` with a regular `qwen serve` daemon sharing
   * the same primary workspace. Ignored when drain is enabled.
   */
  uiWatchDirOptions?: PrWatchUiDirOptions;
}

export interface PrWatchDeps {
  watch: PrWatchObservationTickDeps;
  drain: PrWatchDrainDeps;
  /** UI observation is always on; prompt drain still requires a subscription. */
  drainEnabled: boolean;
  /** Daemon central PR watch driver (when `autofixPr` config was supplied). */
  autofixCentralDriver?: AutofixCentralDriver;
  /** Stateful PR repair model router (when `autofixPr` config was supplied). */
  repairModelRouter?: PrRepairModelRouter;
}

/**
 * A recipient is permanently gone when the session cannot come back: it is
 * absent, archived, or its worktree ownership was superseded, lost or left
 * mid-reset. `session_writer_conflict` is deliberately NOT here — another
 * process holds the writer now and may release it, so the drain retries.
 */
function isGone(error: unknown): boolean {
  return (
    error instanceof SessionNotFoundError ||
    error instanceof SessionArchivedError ||
    error instanceof WorktreeSessionSupersededError ||
    error instanceof WorktreeMarkerMissingError ||
    error instanceof WorktreeResetInterruptedError
  );
}

/**
 * The watch identity of a hosted channel's base URL: bare hostname, no port,
 * no `www.`. The channel's REST root and the PR's web host differ (an API
 * root for one host, a data-residency tenant for another), so this is the one
 * mapping both the allowed set and the alias key on.
 */
export function resolveGithubChannelWatchHost(
  baseUrl: unknown,
): string | undefined {
  try {
    // resolveGithubWebOrigin returns a web ORIGIN ("https://host"), not a bare
    // host, and normalizeWatchHost does not strip the scheme. The watch
    // identity carries a bare hostname with no port, so take hostname.
    return normalizeWatchHost(
      new URL(resolveGithubWebOrigin(baseUrl)).hostname,
    );
  } catch {
    return undefined;
  }
}

/**
 * Computes isolated observation-only `pr-watch-ui/` options for a Managed Local
 * front door so it does not contend on `owner.pid` with a standalone `qwen serve`
 * daemon sharing the same primary workspace.
 */
export function resolveManagedLocalPrWatchUiDirOptions(managedLocalWeb: {
  dataDirectory?: string;
  productScope?: string;
}): PrWatchUiDirOptions {
  const baseDir = managedLocalWeb.dataDirectory?.trim();
  if (baseDir) {
    return { baseDir, scopeKey: 'managed-local' };
  }
  const productScope = managedLocalWeb.productScope?.trim();
  return {
    scopeKey: productScope ? `managed-local:${productScope}` : 'managed-local',
  };
}

let warnedSharedAutofixWatchDir = false;

function warnSharedAutofixWatchDirOnce(log: (message: string) => void): void {
  if (warnedSharedAutofixWatchDir) return;
  warnedSharedAutofixWatchDir = true;
  log(
    'PR watch: central autofix driver or safe closeout is enabled; observation/drain uses the shared global pr-watch directory, so only one owning daemon per $HOME can observe and drain PR state transitions.',
  );
}

/**
 * Builds both seams over one watch directory and one lock registry, so the
 * owner's in-process locks are authoritative for every file (master §2).
 *
 * The allowed set degrades to `github.com` plus the hosted channels when the
 * `gh` configuration cannot be read — never to an empty set, which would
 * silently disable every view.
 */
export function createPrWatchDeps(sources: PrWatchDepsSources): PrWatchDeps {
  const log = sources.log ?? (() => {});
  const allWorkspaces = sources.workspaceRegistry.listAll();
  const primaryWorkspaceKey =
    allWorkspaces.find((runtime) => runtime.primary)?.workspaceCwd ??
    allWorkspaces[0]?.workspaceCwd ??
    'default';
  const autofixPr =
    sources.autofixPr && sources.autofixPr.configured !== false
      ? sources.autofixPr
      : undefined;
  const autofixCentralEnabled = autofixPr?.centralDriver === true;
  const autofixSafeCloseoutEnabled = autofixPr?.onMerged === 'safe_closeout';
  if (autofixCentralEnabled || autofixSafeCloseoutEnabled) {
    warnSharedAutofixWatchDirOnce(log);
  }
  const effectiveDrainEnabled =
    sources.subscription.anyEvents ||
    autofixCentralEnabled ||
    autofixSafeCloseoutEnabled;
  const autofixCentralRequiredEvents: readonly PrTransitionType[] = [
    'ci_failure',
    'merge_conflict',
    'head_change',
    'state_change',
    'merge_queue_removed',
  ];

  const effectiveEventsForHost = (
    host: string,
  ): ReadonlySet<PrTransitionType> => {
    const base = sources.subscription.eventsForHost(host);
    if (!autofixCentralEnabled && !autofixSafeCloseoutEnabled) {
      return base;
    }
    const merged = new Set<PrTransitionType>(base);
    if (autofixCentralEnabled) {
      for (const type of autofixCentralRequiredEvents) {
        merged.add(type);
      }
    } else if (autofixSafeCloseoutEnabled) {
      merged.add('state_change');
    }
    return merged;
  };
  const watchDir = effectiveDrainEnabled
    ? defaultPrWatchDir()
    : defaultPrWatchUiDir(primaryWorkspaceKey, sources.uiWatchDirOptions);
  const locks = sources.locks ?? new PathMutexRegistry();
  const autofixWatchLookupCache = createAutofixWatchLookupCache();
  const daemonGhEnv = process.env;
  const allowedHosts = new Set<string>(['github.com']);
  for (const host of readGhConfiguredHosts(daemonGhEnv, log)) {
    allowedHosts.add(host);
  }
  for (const channel of sources.hostedGithubChannels()) {
    allowedHosts.add(channel.host);
  }

  // Trust can be revoked while the drain still retains the workspace's rows —
  // revocation makes the tick partial, and a partial tick keeps them — so the
  // recipient is re-gated here, not only where the tick picks its workspaces.
  // Primary stays exempt: it still serves bound sessions (bindings route).
  const resolveRuntime = (workspaceCwd: string): WorkspaceRuntime | undefined =>
    sources.workspaceRegistry
      .listAll()
      .find(
        (runtime) =>
          runtime.workspaceCwd === workspaceCwd &&
          (runtime.trusted || runtime.primary),
      );

  const liveSummary = (
    runtime: WorkspaceRuntime,
    sessionId: string,
  ): { worktree?: { path: string } } | undefined => {
    try {
      return runtime.bridge
        .listWorkspaceSessions(runtime.workspaceCwd)
        .find((summary) => summary.sessionId === sessionId);
    } catch {
      return undefined;
    }
  };

  const admissionDeps = (): SessionPromptAdmissionDeps | undefined => {
    const archiveCoordinator = sources.archiveCoordinator();
    if (!archiveCoordinator) return undefined;
    return {
      archiveCoordinator,
      ...(sources.daemonLog ? { daemonLog: sources.daemonLog } : {}),
      ...(sources.promptDeadlineMs !== undefined
        ? { promptDeadlineMs: sources.promptDeadlineMs }
        : {}),
    };
  };

  const runRuntimeActivity = <T>(
    runtime: WorkspaceRuntime,
    operation: () => Promise<T>,
  ): Promise<T> => {
    if (!isInternalWorkspaceRuntime(runtime)) return operation();
    const gate = sources.conversationRuntimeActivity?.();
    if (!gate) {
      throw new Error('PR watch: no conversations runtime activity gate');
    }
    return gate.run(operation);
  };

  const watch: PrWatchObservationTickDeps = {
    watchDir,
    locks,
    allowedHosts,
    drainEnabled: effectiveDrainEnabled,
    autofixLookupCache: autofixWatchLookupCache,
    lifecycle: async (runtime, bindings, coveragePartial) => {
      const links = await linkedTasks(runtime);
      if (!links.length) return;
      const rows = new Map(bindings.map((row) => [row.sessionId, row]));
      return {
        urls: new Set(links.map((link) => link.url)),
        keys: new Set(
          links
            .map((link) => lifecyclePrKey(link.url))
            .filter((key): key is string => key !== undefined),
        ),
        async apply(
          view,
          startedAt,
          commentsStable,
          pending,
          commentsChangedAt,
        ) {
          const identity = prWatchIdentityFromUrl(view.url);
          if (!identity) return;
          const bound = new Map(
            bindings
              .filter(
                (row) =>
                  row.workspaceCwd === runtime.workspaceCwd &&
                  row.sourceType !== 'channel',
              )
              .map((row) => [
                row.sessionId,
                row.prs.find(
                  (pr) =>
                    pr.number === identity.number &&
                    pr.url.toLowerCase() === view.url.toLowerCase(),
                ),
              ]),
          );
          const { subscription, workspaceRegistry } = sources;
          const events = subscription.eventsForHost(identity.host);
          await Storage.runWithResolvedRuntimeBaseDir(
            runtime.sessionRuntimeBaseDir,
            () =>
              changeLink(
                runtime,
                (id) => workspaceRegistry.resolveLiveSessionOwner(id),
                {
                  view,
                  startedAt,
                  commentsStable,
                  commentsChangedAt,
                  bound: (sessionId, role) => {
                    const pr = bound.get(sessionId);
                    return Boolean(
                      pr &&
                        (role === 'fix'
                          ? pr.role === undefined || pr.role === 'fix'
                          : pr.role === role),
                    );
                  },
                  covered(sessionId, role) {
                    const pr = bound.get(sessionId);
                    if (
                      !pr ||
                      (role === 'fix'
                        ? pr.role !== undefined && pr.role !== 'fix'
                        : pr.role !== role) ||
                      coveragePartial ||
                      pending ||
                      !subscription.anyEvents ||
                      !sources.archiveCoordinator() ||
                      workspaceRegistry.listAll().length !== 1
                    )
                      return false;
                    const required =
                      role === 'fix'
                        ? ([
                            'head_change',
                            'state_change',
                            'ci_failure',
                            'merge_conflict',
                          ] as const)
                        : (['head_change', 'state_change'] as const);
                    return required.every((type) => {
                      if (!events.has(type)) return false;
                      const actions = subscription.actionsForEvent(
                        type,
                        identity.host,
                      );
                      const { recipients } = resolvePrRecipients(
                        rows,
                        identity,
                        actions,
                        type,
                      );
                      const winner = recipients.find(
                        (r) => !actions || r.role === pr.role,
                      );
                      return (
                        winner?.sessionId === sessionId &&
                        winner.workspaceCwd === runtime.workspaceCwd
                      );
                    });
                  },
                },
              ),
          );
        },
      };
    },
    eventsForHost: effectiveEventsForHost,
    viewCommentActivity: fetchGitHubPullRequestCommentActivity,
    viewWatchFingerprintsBatch: fetchGitHubPullRequestWatchFingerprintsBatch,
    viewWorkflowRunSupplements: fetchGitHubWorkflowRunSupplements,
    resolveSelfComments: createSelfCommentContextResolver({
      workspaceRegistry: sources.workspaceRegistry,
      env: daemonGhEnv,
      log,
      cache: autofixWatchLookupCache,
    }),
    ...(sources.language ? { language: sources.language } : {}),
    log,
  };

  const wakeSessionForRuntime = async (
    runtime: WorkspaceRuntime,
    sessionId: string,
  ): Promise<PrWatchWakeOutcome> => {
    const archiveCoordinator = sources.archiveCoordinator();
    if (!archiveCoordinator) return { kind: 'unavailable' };
    let result: SessionRestoreResult;
    try {
      result = await sources.restore({
        runtime,
        workspaceCwd: runtime.workspaceCwd,
        sessionId,
        archiveCoordinator,
      });
    } catch (error) {
      if (isGone(error)) return { kind: 'gone' };
      log(`PR watch: wake unavailable for ${sessionId}: ${String(error)}`);
      return { kind: 'unavailable' };
    }
    if (result.kind !== 'restored') return { kind: 'unavailable' };
    const restored = result.session;
    return {
      kind: 'restored',
      release: async () => {
        // The core leaves the client it minted attached on success — its own
        // cleanup only runs on failure. The route has a real client to
        // detach it later; an in-process wake has none, so without this the
        // session keeps a phantom attachment and never idle-closes.
        // Detach only: killing would drop the turn the drain just admitted.
        await runtime.bridge
          .detachClient(restored.sessionId, restored.clientId)
          .catch(() => {});
      },
    };
  };

  const admitPromptWithSettlement = async (
    runtime: WorkspaceRuntime,
    sessionId: string,
    promptText: string,
    idempotencyKey: string,
    assertCurrent?: () => void,
    guard?: () => Promise<void>,
  ): Promise<CentralDriverPromptDeliveryResult> => {
    const deps = admissionDeps();
    if (!deps) throw new Error('PR watch: no archive coordinator');
    // The caller obligations admitSessionPrompt documents, in the route's
    // order. Without the shared hold a concurrent archive takes its
    // exclusive lane, kills the session and drops the turn this admission
    // enqueues — while the drain records the entry delivered. The seal also
    // reaches the drain only through runSharedMany.
    return runRuntimeActivity(runtime, () =>
      deps.archiveCoordinator.runSharedMany([sessionId], async () => {
        const primedTailUuid = await prefetchBridgeTranscriptTailUuid(
          runtime.bridge,
          sessionId,
        );
        if (guard) await guard();
        runtime.generationGuard?.assertOpen();
        if (assertCurrent || guard) {
          assertCurrent?.();
          const summary = runtime.bridge.getSessionSummary(sessionId);
          if (
            summary.hasActivePrompt ||
            (summary.pendingPromptCount ?? 0) > 0
          ) {
            throw new Error('Autofix deferred: session busy');
          }
        }
        // Synchronous, so no await separates the assert from the call.
        let failed = false;
        let cancelled = false;
        const admission = withPrimedTranscriptTailUuid(
          runtime.bridge,
          sessionId,
          primedTailUuid,
          () =>
            admitSessionPrompt(deps, {
              runtime,
              sessionId,
              prompt: [{ type: 'text', text: promptText }],
              request: {},
              // Both flags: relayed text is an external sender's message, so no
              // PR-binding backfill may run on it (master §4).
              classification: {
                channelPrompt: true,
                requestedChannelPrompt: true,
              },
              idempotencyKey,
              onTurnFailed:
                assertCurrent || guard
                  ? (outcome) => {
                      failed = true;
                      cancelled = outcome === 'cancelled';
                    }
                  : undefined,
            }),
        );
        return {
          deduplicated: admission.deduplicated,
          failed: () => failed,
          cancelled: () => cancelled,
          ...(!admission.deduplicated ? { settled: admission.settled } : {}),
        };
      }),
    );
  };

  if (sources.autofixCentralDriver) {
    sources.autofixCentralDriver.setWakeDormant?.(sources.wakeDormant);
  }
  const repairModelRouter =
    sources.repairModelRouter ??
    (autofixPr
      ? new PrRepairModelRouter(
          autofixPr.repair ?? DEFAULT_AUTOFIX_PR_REPAIR_CONFIG,
          { log },
        )
      : undefined);

  const centralDriver =
    sources.autofixCentralDriver ??
    (autofixPr
      ? new AutofixCentralDriver({
          config: autofixPr,
          gate: sources.autofixGate,
          resolveWorkspaceRuntime: (workspaceCwd) =>
            resolveStrictWorkspaceRuntime(
              sources.workspaceRegistry,
              workspaceCwd,
            ),
          isSessionLive: (runtime, sessionId) =>
            liveSummary(runtime, sessionId) !== undefined,
          wakeDormant: sources.wakeDormant,
          wakeSession: (runtime, sessionId) =>
            wakeSessionForRuntime(runtime, sessionId),
          deliverPrompt: ({
            runtime,
            sessionId,
            promptText,
            idempotencyKey,
            assertCurrent,
            prUrl,
          }) =>
            admitPromptWithSettlement(
              runtime,
              sessionId,
              promptText,
              idempotencyKey,
              assertCurrent,
              prUrl
                ? async () => {
                    const pr = prWatchIdentityFromUrl(prUrl);
                    if (!pr) return;
                    const native = await readAutofixWatch(pr);
                    if (native && !native.disabled) {
                      throw new Error(
                        'Autofix deferred: PR is owned by a native watch',
                      );
                    }
                  }
                : undefined,
            ),
          archiveCoordinator: sources.archiveCoordinator,
          ghCwd: watchDir,
          onCloseoutComplete: (report) => {
            log(formatPostMergeCloseoutDetails(report));
          },
          onSessionGone: (sessionId, prKey) => {
            log(
              `PR watch drain: session ${sessionId} reported gone for ${prKey}; next tick will re-resolve binder`,
            );
          },
          runReadOnlyAuditSession:
            sources.runReadOnlyAuditSession ??
            ((request) =>
              request.stage === 'real_verification' && sources.strictVerifier
                ? runStrictVerifier(
                    sources.strictVerifier,
                    request,
                    sources.strictVerifierEnv,
                  )
                : runBridgeReadOnlyAuditSession(request)),
          listAuditAvailableModels: (runtime) =>
            listRuntimeAuditModels(runtime),
          preCompressSession: createCentralDriverPrecompressHook({
            readUserAutofixPrConfig: (workspaceCwd) =>
              loadSettings(workspaceCwd).user.settings.autofixPr,
            admitCompressPrompt: async ({ runtime, sessionId, signal }) => {
              if (signal.aborted) {
                throw new Error('Autofix pre-compression aborted');
              }
              // Timeout bounds how long the driver waits here rather than
              // cancelling an already-admitted /compress turn; if compaction
              // outlives the wait, the follow-up repair prompt safely defers
              // through the existing busy-session gate until the session idles.
              const delivery = await admitPromptWithSettlement(
                runtime as WorkspaceRuntime,
                sessionId,
                '/compress',
                `autofix-precompress:${sessionId.slice(0, 48)}:${Date.now()}`,
              );
              await delivery.settled;
            },
            log,
          }),
          ...(repairModelRouter
            ? {
                applyRepairModel: async ({
                  runtime,
                  sessionId,
                  prKey,
                  prUrl,
                }) => {
                  if (!repairModelRouter.hasCandidatesFor(prKey)) {
                    return {
                      applied: false as const,
                      reason: 'unconfigured' as const,
                      attempts: [],
                    };
                  }
                  const run = async () => {
                    if (prUrl) {
                      const pr = prWatchIdentityFromUrl(prUrl);
                      const native = pr
                        ? await readAutofixWatch(pr)
                        : undefined;
                      if (native && !native.disabled) {
                        throw new Error(
                          'Autofix deferred: PR is owned by a native watch',
                        );
                      }
                    }
                    runtime.generationGuard?.assertOpen();
                    const summary =
                      typeof runtime.bridge.getSessionSummary === 'function'
                        ? runtime.bridge.getSessionSummary(sessionId)
                        : undefined;
                    if (
                      summary &&
                      (summary.hasActivePrompt ||
                        (summary.pendingPromptCount ?? 0) > 0)
                    ) {
                      throw new Error('Autofix deferred: session busy');
                    }
                    return repairModelRouter.selectAndApplySessionModel({
                      runtime,
                      sessionId,
                      prKey,
                      listAvailableModels: listRuntimeAuditModels,
                      setSessionModel: applySessionModelTransient,
                    });
                  };
                  const coordinator = sources.archiveCoordinator();
                  return runRuntimeActivity(runtime, () =>
                    coordinator
                      ? coordinator.runSharedMany([sessionId], run)
                      : run(),
                  );
                },
                recordRepairOutcome: (prKey, outcome) => {
                  repairModelRouter.recordPrOutcome(prKey, outcome);
                },
              }
            : {}),
          persistAuditState: (identity, audit) =>
            locks.runExclusive(
              prWatchFilePath(watchDir, identity),
              async () => {
                await updatePrWatchAuditState(watchDir, identity, audit);
              },
            ),
          onAuditEvent: (event) => {
            sources.onAuditEvent?.(event);
            if (event.type === 'audit_clean') {
              log(
                `Autofix post-fix audit: CLEAN ${event.prKey}@${event.headSha.slice(0, 12)} after ${event.totalRounds} round(s)`,
              );
            } else if (event.type === 'audit_needs_human') {
              log(
                `Autofix post-fix audit: escalated ${event.prKey}@${event.headSha.slice(0, 12)} to needs_human (${event.reason})`,
              );
            }
          },
          log,
        })
      : undefined);

  const gate = centralDriver?.gate ?? sources.autofixGate;
  if (gate) {
    watch.nativeIntents = listAutofixWatchIntents;
    watch.observeAutofix = (runtime, url, observation, startedAt) =>
      observeAutofixWatch(
        {
          registry: sources.workspaceRegistry,
          gate,
          wake: wakeSessionForRuntime,
          admit: (target, id, prompt, key, guard) =>
            admitPromptWithSettlement(
              target,
              id,
              prompt,
              key,
              undefined,
              guard,
            ),
        },
        runtime,
        url,
        observation,
        startedAt,
      );
  }

  const drain: PrWatchDrainDeps = {
    hasAutofixOwner: async (pr) => {
      const owner = await readAutofixWatch(pr);
      return owner !== undefined && !owner.disabled;
    },
    watchDir,
    locks,
    autofixLookupCache: autofixWatchLookupCache,
    // The explicit setting keeps the legacy single winner when it carries no
    // template; the alias returns a per-type map, possibly empty, to stay
    // role-aware. Both were declared-and-read seams with no setter until the
    // operator setting existed.
    actionsForEvent: sources.subscription.actionsForEvent,
    isEventSubscribed: (type, host) =>
      sources.subscription.eventsForHost(host).has(type),
    wakeDormant: sources.wakeDormant,
    ...(sources.language ? { language: sources.language } : {}),
    scanBindings: async (runtime) => {
      const bindings: SessionPrBindingSummary[] = [];
      const partial = await scanWorkspaceBindings(runtime, bindings);
      return { bindings, partial };
    },
    resolveRuntime,
    isSessionLive: (runtime, sessionId) =>
      liveSummary(runtime, sessionId) !== undefined,
    wakeSession: async (
      sessionId,
      workspaceCwd,
    ): Promise<PrWatchWakeOutcome> => {
      const runtime = resolveRuntime(workspaceCwd);
      if (!runtime) return { kind: 'unavailable' };
      return wakeSessionForRuntime(runtime, sessionId);
    },
    admitPrompt: async (runtime, sessionId, promptText, idempotencyKey) => {
      const result = await admitPromptWithSettlement(
        runtime,
        sessionId,
        promptText,
        idempotencyKey,
      );
      return { deduplicated: result.deduplicated };
    },
    ...(centralDriver
      ? {
          autofixCentralDriver: centralDriver,
          resolveSessionWorktreePath: async (recipient: PrWatchRecipient) => {
            const runtime = resolveRuntime(recipient.workspaceCwd);
            if (!runtime) return undefined;
            const live = liveSummary(runtime, recipient.sessionId)?.worktree
              ?.path;
            if (live) return live;
            return resolvePersistedSessionWorktreePath(
              runtime,
              recipient.sessionId,
            );
          },
        }
      : {}),
    ...(autofixCentralEnabled && autofixPr?.audit?.enabled
      ? {
          strictCheckout: async (recipient: PrWatchRecipient) => {
            const runtime = resolveRuntime(recipient.workspaceCwd);
            if (!runtime?.trusted) return undefined;
            const session = liveSummary(runtime, recipient.sessionId);
            const root = session
              ? session.worktree?.path
              : await resolvePersistedSessionWorktreePath(
                  runtime,
                  recipient.sessionId,
                );
            return strictWatchCheckout(
              runtime,
              recipient,
              root ?? runtime.workspaceCwd,
            );
          },
        }
      : {}),
    readPushedHeads: async (
      recipient: PrWatchRecipient,
    ): Promise<ReadonlySet<string> | undefined> => {
      const runtime = resolveRuntime(recipient.workspaceCwd);
      if (!runtime) return undefined;
      // No git runs in an untrusted primary's checkout: the coordinate alone
      // cannot vouch for a clone, so there is no ledger and the event delivers.
      if (runtime.primary && !runtime.trusted) return undefined;
      const identity = prWatchIdentityFromUrl(recipient.url);
      if (!identity) return undefined;
      const slash = identity.repo.indexOf('/');
      if (slash <= 0) return undefined;
      // The ledger keeps a non-default port on purpose — a GHE instance on
      // :8443 serves its pages there — and sameRepository preserves it, so the
      // coordinate must come from URL.host (port kept, default omitted) rather
      // than identity.host, which drops the port. It must also drop `www.` the
      // way pullRequestKey does: both spellings are one watch identity, and
      // normalizeGhHostForUrl folds `www.` only for github.com, so a GHE host
      // spelled with it would otherwise never match the bare-host ledger.
      // normalizeGhHostForUrl alone is therefore not enough here. A
      // non-undefined identity already proves the URL parsed.
      const coordinate = {
        host: new URL(recipient.url).host.replace(/^www\./, ''),
        owner: identity.repo.slice(0, slash),
        repo: identity.repo.slice(slash + 1),
      };
      const clone =
        liveSummary(runtime, recipient.sessionId)?.worktree?.path ??
        recipient.workspaceCwd;
      let roots: string[];
      try {
        roots = await cloneWorktreesOf(clone);
      } catch {
        return undefined;
      }
      // vouchedScanRoots orders main first, and the first matching ledger wins,
      // so a stale state file in main would shadow the live watch worktree's
      // current one. Put the session's own worktree first and keep the vouched
      // order for the rest.
      const vouched = vouchedScanRoots(roots);
      const ordered = [
        ...vouched.filter((root) => root === clone),
        ...vouched.filter((root) => root !== clone),
      ];
      for (const root of ordered) {
        let state: ReturnType<typeof readState>;
        try {
          state = readState(autofixPrPaths(root, identity.number).statePath);
        } catch {
          continue;
        }
        if (!state) continue;
        if (state.sessionId !== recipient.sessionId) continue;
        // The path is keyed by PR number, so this is a consistency check on the
        // file's own contents: a state file that describes another PR must not
        // be read as this PR's push ledger.
        if (state.prNumber !== identity.number) continue;
        if (
          !sameRepository(coordinate, {
            host: state.host,
            owner: state.owner,
            repo: state.repo,
          })
        ) {
          continue;
        }
        return new Set(state.pushedShas);
      }
      return undefined;
    },
    isAutofixWatchActive: createActiveAutofixWatchChecker({
      workspaceRegistry: sources.workspaceRegistry,
      log,
      cache: autofixWatchLookupCache,
    }),
    log,
  };

  return {
    watch,
    drain,
    drainEnabled: effectiveDrainEnabled,
    ...(centralDriver ? { autofixCentralDriver: centralDriver } : {}),
    ...(repairModelRouter ? { repairModelRouter } : {}),
  };
}
