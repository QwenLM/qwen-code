/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, RequestHandler } from 'express';
import { fetchGitHubPrAutomationReports } from '@qwen-code/qwen-code-core/utils/github-pr-automation-reports.js';
import { findGitRoot } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import type { SendBridgeError } from '../server/error-response.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import { registerWorkspaceGitHubPrActionsRoutes } from './workspace-github-pr-actions.js';
import {
  createWorkspacePrDecisionCache,
  registerWorkspaceGitHubPrDecisionRoutes,
} from './workspace-github-pr-decision.js';
import { registerWorkspaceQualifiedGitHubPrsRoutes } from './workspace-github-prs.js';

const REPORT_CACHE_TTL_MS = 30_000;
const REPORT_CACHE_MAX_ENTRIES = 64;

export function registerWorkspaceGitHubPrRoutesBundle(
  app: Application,
  deps: {
    workspaceRegistry: WorkspaceRegistry;
    sendBridgeError: SendBridgeError;
    mutate: (opts?: { strict?: boolean }) => RequestHandler;
  },
): void {
  const { invalidatePrsCache } = registerWorkspaceQualifiedGitHubPrsRoutes(
    app,
    deps,
  );
  const decisionCache = createWorkspacePrDecisionCache();
  const reportCache = new Map<
    string,
    { rootKey: string; number: number; storedAt: number; reports: unknown[] }
  >();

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
  };

  registerWorkspaceGitHubPrDecisionRoutes(app, {
    workspaceRegistry: deps.workspaceRegistry,
    sendBridgeError: deps.sendBridgeError,
    cache: decisionCache,
    fetchAutomationReports: async (decision, runtime, signal, opts) => {
      const rootKey = findGitRoot(runtime.workspaceCwd) ?? runtime.workspaceCwd;
      const cacheKey = `${rootKey}\u0000${decision.url}\u0000${decision.headSha ?? ''}`;
      const now = Date.now();
      if (opts?.refresh) {
        reportCache.delete(cacheKey);
      } else {
        const cached = reportCache.get(cacheKey);
        if (cached && now - cached.storedAt < REPORT_CACHE_TTL_MS) {
          return cached.reports;
        }
      }
      const outcome = await fetchGitHubPrAutomationReports(
        decision.url,
        runtime.workspaceCwd,
        {
          loadWorkspaceRules: true,
          env: runtime.env.effectiveEnv,
          signal,
        },
      );
      if (outcome.kind === 'error') {
        throw new Error(outcome.message);
      }
      if (reportCache.size >= REPORT_CACHE_MAX_ENTRIES) {
        const oldestKey = reportCache.keys().next().value;
        if (oldestKey !== undefined) reportCache.delete(oldestKey);
      }
      reportCache.set(cacheKey, {
        rootKey,
        number: decision.number,
        storedAt: Date.now(),
        reports: outcome.reports,
      });
      return outcome.reports;
    },
  });

  registerWorkspaceGitHubPrActionsRoutes(app, {
    workspaceRegistry: deps.workspaceRegistry,
    sendBridgeError: deps.sendBridgeError,
    mutate: deps.mutate,
    onPrMutated: (workspaceCwd, prNumber) => {
      decisionCache.invalidate(workspaceCwd, prNumber);
      invalidateReportCache(workspaceCwd, prNumber);
      invalidatePrsCache(workspaceCwd);
    },
  });
}
