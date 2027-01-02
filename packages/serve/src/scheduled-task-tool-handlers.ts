/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ScheduledTaskHandlers } from '@qwen-code/acp-bridge/bridgeOptions';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import type { ChannelDeliveryAuthorizationStore } from './channel-delivery-authorization.js';
import type { ConversationRuntimeActivityGate } from './conversations/conversation-runtime-activity.js';
import type * as ScheduledTaskRoutes from './routes/scheduled-tasks.js';
import type { WorkspaceRegistry } from './workspace-registry.js';

export type ScheduledTaskToolRoutes = Pick<
  typeof ScheduledTaskRoutes,
  | 'createUnboundScheduledTaskFromTool'
  | 'listScheduledTasksForTool'
  | 'deleteScheduledTaskFromTool'
>;

function scheduledTaskRpcError(
  status: number,
  code: string,
  message: string,
): Error {
  const err = new Error(message) as Error & { status: number; code: string };
  err.name = 'ExistingSessionScheduledTaskCreateError';
  err.status = status;
  err.code = code;
  return err;
}

export type ConversationRuntimeActivitySource =
  | ConversationRuntimeActivityGate
  | { locals?: Record<string, unknown> };

function resolveConversationRuntimeActivity(
  source: ConversationRuntimeActivitySource | undefined,
): ConversationRuntimeActivityGate | undefined {
  if (!source) return undefined;
  if ('run' in source && typeof source.run === 'function') {
    return source;
  }
  const locals = (source as { locals?: Record<string, unknown> }).locals;
  return locals?.['conversationRuntimeActivity'] as
    | ConversationRuntimeActivityGate
    | undefined;
}

export function createScheduledTaskToolHandlersFactory(
  scheduledTaskRoutes: ScheduledTaskToolRoutes,
  getWorkspaceRegistry: () => WorkspaceRegistry | undefined,
  channelDeliveryAuthorizations: ChannelDeliveryAuthorizationStore,
  getConversationRuntimeActivity?: () =>
    | ConversationRuntimeActivitySource
    | undefined,
) {
  return (
    workspaceCwd: string,
    runtimeBaseDir: string,
    getBridge: () => AcpSessionBridge | undefined,
    assertGenerationOpen: () => void,
  ): ScheduledTaskHandlers => {
    const assertWorkspaceAccess = (
      operation: 'create' | 'list' | 'delete',
    ): ConversationRuntimeActivityGate | undefined => {
      const registry = getWorkspaceRegistry();
      if (!registry) return undefined;
      const entry = registry.getManagedEntryByWorkspaceCwd(workspaceCwd);
      const runtime =
        entry?.state === 'active' ? entry.current?.runtime : undefined;
      if (!runtime) {
        throw scheduledTaskRpcError(
          503,
          'workspace_runtime_unavailable',
          'The workspace runtime is unavailable',
        );
      }
      if (!runtime.trusted) {
        throw scheduledTaskRpcError(
          403,
          'untrusted_workspace',
          'Scheduled tasks require a trusted workspace',
        );
      }
      if (runtime.provenance === 'live-conversation') {
        const activity = resolveConversationRuntimeActivity(
          getConversationRuntimeActivity?.(),
        );
        if (!activity) {
          throw scheduledTaskRpcError(
            503,
            'workspace_runtime_unavailable',
            'The Conversations workspace runtime is unavailable',
          );
        }
        if (operation === 'create') {
          throw scheduledTaskRpcError(
            400,
            'live_session_creation_reserved',
            'Generic scheduled tasks cannot create sessions in the Conversations workspace.',
          );
        }
        return activity;
      }
      return undefined;
    };
    const buildTarget = (activity?: ConversationRuntimeActivityGate) => ({
      workspaceCwd,
      runtimeBaseDir,
      bridge: getBridge(),
      assertGenerationOpen,
      ...(activity ? { activity } : {}),
      resolveLiveSessionOwner: (sessionId: string) => {
        const registry = getWorkspaceRegistry();
        return registry === undefined
          ? { kind: 'unavailable' as const }
          : registry.resolveLiveSessionOwner(sessionId);
      },
    });
    const runWithActivity = <T>(
      activity: ConversationRuntimeActivityGate | undefined,
      fn: () => Promise<T>,
    ): Promise<T> => (activity ? activity.run(fn) : fn());
    return {
      create: async ({ cron, prompt, recurring, assertCallerPromptActive }) => {
        const activity = assertWorkspaceAccess('create');
        const task = await runWithActivity(activity, () =>
          scheduledTaskRoutes.createUnboundScheduledTaskFromTool(
            buildTarget(activity),
            { cron, prompt, recurring },
            { assertCallerPromptActive },
          ),
        );
        return { id: task.id, cron: task.cron, recurring: task.recurring };
      },
      list: async () => {
        const activity = assertWorkspaceAccess('list');
        return runWithActivity(activity, async () => ({
          tasks: await scheduledTaskRoutes.listScheduledTasksForTool(
            buildTarget(activity),
          ),
        }));
      },
      delete: async ({ id }) => {
        const activity = assertWorkspaceAccess('delete');
        return runWithActivity(activity, () =>
          scheduledTaskRoutes.deleteScheduledTaskFromTool(
            buildTarget(activity),
            id,
            channelDeliveryAuthorizations,
          ),
        );
      },
    };
  };
}
