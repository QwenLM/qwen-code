/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ScheduledTaskHandlers } from '@qwen-code/acp-bridge/bridgeOptions';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import type { ChannelDeliveryAuthorizationStore } from './channel-delivery-authorization.js';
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

export function createScheduledTaskToolHandlersFactory(
  scheduledTaskRoutes: ScheduledTaskToolRoutes,
  getWorkspaceRegistry: () => WorkspaceRegistry | undefined,
  channelDeliveryAuthorizations: ChannelDeliveryAuthorizationStore,
) {
  return (
    workspaceCwd: string,
    runtimeBaseDir: string,
    getBridge: () => AcpSessionBridge | undefined,
    assertGenerationOpen: () => void,
  ): ScheduledTaskHandlers => {
    const assertWorkspaceAccess = (
      operation: 'create' | 'list' | 'delete',
    ): void => {
      const registry = getWorkspaceRegistry();
      if (!registry) return;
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
      if (
        operation === 'create' &&
        runtime.provenance === 'live-conversation'
      ) {
        throw scheduledTaskRpcError(
          400,
          'live_session_creation_reserved',
          'Generic scheduled tasks cannot create sessions in the Conversations workspace.',
        );
      }
    };
    const buildTarget = () => ({
      workspaceCwd,
      runtimeBaseDir,
      bridge: getBridge(),
      assertGenerationOpen,
      resolveLiveSessionOwner: (sessionId: string) => {
        const registry = getWorkspaceRegistry();
        return registry === undefined
          ? { kind: 'unavailable' as const }
          : registry.resolveLiveSessionOwner(sessionId);
      },
    });
    return {
      create: async ({ cron, prompt, recurring, assertCallerPromptActive }) => {
        assertWorkspaceAccess('create');
        const task =
          await scheduledTaskRoutes.createUnboundScheduledTaskFromTool(
            buildTarget(),
            { cron, prompt, recurring },
            { assertCallerPromptActive },
          );
        return { id: task.id, cron: task.cron, recurring: task.recurring };
      },
      list: async () => {
        assertWorkspaceAccess('list');
        return {
          tasks:
            await scheduledTaskRoutes.listScheduledTasksForTool(buildTarget()),
        };
      },
      delete: async ({ id }) => {
        assertWorkspaceAccess('delete');
        return scheduledTaskRoutes.deleteScheduledTaskFromTool(
          buildTarget(),
          id,
          channelDeliveryAuthorizations,
        );
      },
    };
  };
}
