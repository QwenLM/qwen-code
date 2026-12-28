/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application } from 'express';
import type { DaemonLogger } from './daemon-logger.js';
import type { RateLimiterInstance } from './rate-limit.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from './workspace-registry.js';
import type { ConversationRuntimeActivityGate } from './conversations/conversation-runtime-activity.js';
import type { ScheduledTasksSessionBridge } from './routes/scheduled-tasks.js';
import {
  registerScheduledTaskWebhookTriggerRoutes,
  registerWorkspaceQualifiedScheduledTaskWebhookTriggerRoutes,
} from './routes/scheduled-task-webhooks.js';
import { ScheduledTaskWebhookGuard } from './scheduled-task-webhooks.js';

export interface MountScheduledTaskWebhookTriggerRoutesDeps {
  sandboxed: boolean;
  profile?: string;
  primaryBoundWorkspace: string;
  primaryBridge?: ScheduledTasksSessionBridge;
  manageScheduledTaskSessions?: boolean;
  workspaceRegistry: WorkspaceRegistry;
  cleanupSession?: (
    runtime: WorkspaceRuntime,
    sessionId: string,
  ) => Promise<unknown>;
  conversationRuntimeActivity?: ConversationRuntimeActivityGate;
  rateLimiter?: Pick<RateLimiterInstance, 'checkRate'>;
  daemonLog?: Pick<DaemonLogger, 'info' | 'warn'>;
}

/**
 * Mounts the pre-bearerAuth external scheduled-task webhook trigger surfaces
 * (primary and workspace-qualified). Callers authenticate with each task's own
 * high-entropy Bearer or HMAC-SHA256 secret rather than the daemon operator
 * token, and both surfaces share one per-task guard so a caller cannot bypass
 * rate/concurrency caps by alternating between aliases.
 */
export function mountScheduledTaskWebhookTriggerRoutes(
  app: Application,
  deps: MountScheduledTaskWebhookTriggerRoutesDeps,
): void {
  if (deps.sandboxed || deps.profile === 'hosted-harness') return;
  const guard = new ScheduledTaskWebhookGuard();
  registerScheduledTaskWebhookTriggerRoutes(app, {
    boundWorkspace: deps.primaryBoundWorkspace,
    bridge: deps.manageScheduledTaskSessions ? deps.primaryBridge : undefined,
    getRuntime: () =>
      deps.workspaceRegistry.primaryEntry.state === 'active'
        ? deps.workspaceRegistry.primaryEntry.current?.runtime
        : undefined,
    cleanupSession: deps.cleanupSession,
    workspaceRegistry: deps.workspaceRegistry,
    rateLimiter: deps.rateLimiter,
    guard,
    daemonLog: deps.daemonLog,
  });
  registerWorkspaceQualifiedScheduledTaskWebhookTriggerRoutes(app, {
    workspaceRegistry: deps.workspaceRegistry,
    manageScheduledTaskSessions: deps.manageScheduledTaskSessions === true,
    cleanupSession: deps.cleanupSession,
    conversationRuntimeActivity: deps.conversationRuntimeActivity,
    rateLimiter: deps.rateLimiter,
    guard,
    daemonLog: deps.daemonLog,
  });
}
