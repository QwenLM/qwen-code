/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, RequestHandler } from 'express';
import { fetchGitHubPrAutomationReports } from '@qwen-code/qwen-code-core/utils/github-pr-automation-reports.js';
import { findGitRoot } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import type { SendBridgeError } from '../server/error-response.js';
import type { PrWatchUiDirOptions } from '../server/pr-watch-store.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerWorkspaceGitHubPrActionsRoutes } from './workspace-github-pr-actions.js';
import { registerWorkspaceGitHubPrRetargetRoutes } from './workspace-github-pr-retarget.js';
import {
  createWorkspacePrDecisionCache,
  registerWorkspaceGitHubPrDecisionRoutes,
} from './workspace-github-pr-decision.js';
import {
  createWorkspacePrDiscussionCache,
  registerWorkspaceGitHubPrDiscussionRoutes,
} from './workspace-github-pr-discussion.js';
import { registerWorkspaceGitHubPrDiscussionActionsRoutes } from './workspace-github-pr-discussion-actions.js';
import {
  createWorkspacePrFileDiffCache,
  registerWorkspaceGitHubPrFileDiffRoutes,
} from './workspace-github-pr-file-diff.js';
import { registerWorkspaceGitHubPrReviewGuideRoutes } from './workspace-github-pr-review-guide.js';
import {
  createPrNodeIdCache,
  registerWorkspaceGitHubPrViewedRoutes,
} from './workspace-github-pr-viewed.js';
import {
  automationReportsMatchDecisionHead,
  isRuntimeCommitAllowed,
  registerWorkspaceQualifiedGitHubPrsRoutes,
  runtimeScopeKey,
} from './workspace-github-prs.js';

const REPORT_CACHE_TTL_MS = 30_000;
const REPORT_CACHE_MAX_ENTRIES = 64;

interface ReportFetchResult {
  reports: unknown[];
  warnings: string[];
}

interface ReportInflightEntry {
  rootKey: string;
  number: number;
  runtime: WorkspaceRuntime;
  controller: AbortController;
  subscribers: number;
  promise: Promise<ReportFetchResult>;
}

interface ReportCacheEntry {
  rootKey: string;
  number: number;
  runtime: WorkspaceRuntime;
  storedAt: number;
  reports: unknown[];
  warnings: string[];
}

export interface WorkspacePrCacheLocals {
  invalidateWorkspacePr?: (workspaceCwd: string, prNumber: number) => void;
}

export function registerWorkspaceGitHubPrRoutesBundle(
  app: Application,
  deps: {
    workspaceRegistry: WorkspaceRegistry;
    sendBridgeError: SendBridgeError;
    mutate: (opts?: { strict?: boolean }) => RequestHandler;
    prWatchUiDirOptions?: PrWatchUiDirOptions;
  },
): void {
  const prNodeIdCache = createPrNodeIdCache();
  const fileDiffCache = createWorkspacePrFileDiffCache();
  const {
    invalidatePrsCache,
    invalidatePrFiles,
    latestFilesRepoScope,
    filesReadScopesFor,
  } = registerWorkspaceQualifiedGitHubPrsRoutes(app, {
    ...deps,
    onViewedFilesResolved: (entry) => {
      prNodeIdCache.set(
        entry.rootKey,
        entry.envFingerprint,
        entry.repo,
        entry.prNumber,
        {
          url: entry.url,
          host: entry.host,
          prNodeId: entry.prNodeId,
        },
      );
    },
    onInvalidatePrsCache: (cwd, prNumber) => {
      fileDiffCache.invalidate(cwd, prNumber);
    },
  });
  const isRuntimeActive = (runtime: WorkspaceRuntime): boolean =>
    isRuntimeCommitAllowed(deps.workspaceRegistry, runtime);
  const decisionCache = createWorkspacePrDecisionCache({ isRuntimeActive });
  const discussionCache = createWorkspacePrDiscussionCache({ isRuntimeActive });
  const reportCache = new Map<string, ReportCacheEntry>();
  const reportInflight = new Map<string, ReportInflightEntry>();

  const subscribeReport = (
    cacheKey: string,
    entry: ReportInflightEntry,
    signal: AbortSignal | undefined,
  ): Promise<ReportFetchResult> =>
    new Promise<ReportFetchResult>((resolve, reject) => {
      entry.subscribers += 1;
      let settled = false;
      function cleanup(): void {
        signal?.removeEventListener('abort', onAbort);
      }
      function leave(): void {
        entry.subscribers = Math.max(0, entry.subscribers - 1);
        if (entry.subscribers === 0 && reportInflight.get(cacheKey) === entry) {
          reportInflight.delete(cacheKey);
          entry.controller.abort();
        }
      }
      function finishOk(result: ReportFetchResult): void {
        if (settled) return;
        settled = true;
        cleanup();
        leave();
        resolve(result);
      }
      function finishErr(error: unknown): void {
        if (settled) return;
        settled = true;
        cleanup();
        leave();
        reject(error);
      }
      function onAbort(): void {
        finishErr(new Error('The GitHub request was aborted.'));
      }
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(finishOk, finishErr);
    });

  const invalidateReportCache = (
    workspaceCwd: string,
    prNumber?: number,
  ): void => {
    const rootKey = findGitRoot(workspaceCwd) ?? workspaceCwd;
    for (const [key, entry] of Array.from(reportCache.entries())) {
      if (
        entry.rootKey === rootKey &&
        (prNumber === undefined || entry.number === prNumber)
      ) {
        reportCache.delete(key);
      }
    }
    for (const [key, entry] of Array.from(reportInflight.entries())) {
      if (
        entry.rootKey === rootKey &&
        (prNumber === undefined || entry.number === prNumber)
      ) {
        reportInflight.delete(key);
      }
    }
  };

  registerWorkspaceGitHubPrDecisionRoutes(app, {
    workspaceRegistry: deps.workspaceRegistry,
    sendBridgeError: deps.sendBridgeError,
    cache: decisionCache,
    onRefresh: (cwd, prNumber) => {
      fileDiffCache.invalidate(cwd, prNumber);
    },
    fetchAutomationReports: async (decision, runtime, signal, opts) => {
      if (signal?.aborted) {
        throw new Error('The GitHub request was aborted.');
      }
      const rootKey = findGitRoot(runtime.workspaceCwd) ?? runtime.workspaceCwd;
      const runtimeScope = runtimeScopeKey(runtime);
      const cacheKey = `${runtimeScope}\u0000${rootKey}\u0000${runtime.workspaceCwd}\u0000${decision.url}\u0000${decision.headSha ?? ''}`;
      const now = Date.now();
      if (opts?.refresh) {
        reportCache.delete(cacheKey);
        const existingInflight = reportInflight.get(cacheKey);
        if (existingInflight) {
          reportInflight.delete(cacheKey);
        }
      } else {
        const cached = reportCache.get(cacheKey);
        if (
          cached &&
          cached.runtime === runtime &&
          isRuntimeActive(cached.runtime) &&
          now - cached.storedAt < REPORT_CACHE_TTL_MS &&
          automationReportsMatchDecisionHead(decision.headSha, {
            reports: cached.reports,
          })
        ) {
          return { reports: cached.reports, warnings: cached.warnings };
        }
        if (cached) reportCache.delete(cacheKey);
        const existingInflight = reportInflight.get(cacheKey);
        if (existingInflight) {
          if (
            existingInflight.runtime === runtime &&
            isRuntimeActive(existingInflight.runtime)
          ) {
            return subscribeReport(cacheKey, existingInflight, signal);
          }
          reportInflight.delete(cacheKey);
        }
      }
      const controller = new AbortController();
      const entry: ReportInflightEntry = {
        rootKey,
        number: decision.number,
        runtime,
        controller,
        subscribers: 0,
        promise: Promise.resolve({
          reports: [] as unknown[],
          warnings: [] as string[],
        }),
      };
      reportInflight.set(cacheKey, entry);
      entry.promise = fetchGitHubPrAutomationReports(
        decision.url,
        runtime.workspaceCwd,
        {
          loadWorkspaceRules: true,
          env: runtime.env.effectiveEnv,
          signal: controller.signal,
        },
      )
        .then((outcome) => {
          if (outcome.kind === 'error') {
            throw new Error(outcome.message);
          }
          if (!automationReportsMatchDecisionHead(decision.headSha, outcome)) {
            return { reports: [], warnings: [] };
          }
          if (
            reportInflight.get(cacheKey) === entry &&
            isRuntimeActive(runtime)
          ) {
            if (reportCache.size >= REPORT_CACHE_MAX_ENTRIES) {
              const oldestKey = reportCache.keys().next().value;
              if (oldestKey !== undefined) reportCache.delete(oldestKey);
            }
            reportCache.set(cacheKey, {
              rootKey,
              number: decision.number,
              runtime,
              storedAt: Date.now(),
              reports: outcome.reports,
              warnings: outcome.warnings,
            });
          }
          return { reports: outcome.reports, warnings: outcome.warnings };
        })
        .finally(() => {
          if (reportInflight.get(cacheKey) === entry) {
            reportInflight.delete(cacheKey);
          }
        });
      return subscribeReport(cacheKey, entry, signal);
    },
  });

  const onPrMutated = (workspaceCwd: string, prNumber: number): void => {
    discussionCache.invalidate(workspaceCwd, prNumber);
    decisionCache.invalidate(workspaceCwd, prNumber);
    invalidateReportCache(workspaceCwd, prNumber);
    invalidatePrsCache(workspaceCwd, prNumber);
    prNodeIdCache.invalidateRoot(
      findGitRoot(workspaceCwd) ?? workspaceCwd,
      prNumber,
    );
  };
  // The lazy router shares the parent app's locals with the session routes.
  (app.locals as WorkspacePrCacheLocals).invalidateWorkspacePr = onPrMutated;

  registerWorkspaceGitHubPrDiscussionRoutes(app, {
    workspaceRegistry: deps.workspaceRegistry,
    sendBridgeError: deps.sendBridgeError,
    mutate: deps.mutate,
    cache: discussionCache,
    onPrMutated,
  });

  registerWorkspaceGitHubPrDiscussionActionsRoutes(app, {
    workspaceRegistry: deps.workspaceRegistry,
    sendBridgeError: deps.sendBridgeError,
    mutate: deps.mutate,
    cache: discussionCache,
    onPrMutated,
  });

  registerWorkspaceGitHubPrFileDiffRoutes(app, {
    workspaceRegistry: deps.workspaceRegistry,
    sendBridgeError: deps.sendBridgeError,
    cache: fileDiffCache,
  });

  registerWorkspaceGitHubPrActionsRoutes(app, {
    workspaceRegistry: deps.workspaceRegistry,
    sendBridgeError: deps.sendBridgeError,
    mutate: deps.mutate,
    onPrMutated,
  });

  registerWorkspaceGitHubPrRetargetRoutes(app, {
    workspaceRegistry: deps.workspaceRegistry,
    sendBridgeError: deps.sendBridgeError,
    mutate: deps.mutate,
    onPrMutated,
  });

  registerWorkspaceGitHubPrViewedRoutes(app, {
    workspaceRegistry: deps.workspaceRegistry,
    sendBridgeError: deps.sendBridgeError,
    mutate: deps.mutate,
    prNodeIdCache,
    latestFilesRepoScope,
    filesReadScopesFor,
    onPrViewedMutated: (workspaceCwd, prNumber) => {
      invalidatePrFiles(workspaceCwd, prNumber);
    },
  });

  registerWorkspaceGitHubPrReviewGuideRoutes(app, {
    workspaceRegistry: deps.workspaceRegistry,
    sendBridgeError: deps.sendBridgeError,
    mutate: deps.mutate,
  });
}
