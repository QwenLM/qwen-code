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
        const task =
          await scheduledTaskRoutes.createUnboundScheduledTaskFromTool(
            buildTarget(),
            { cron, prompt, recurring },
            { assertCallerPromptActive },
          );
        return { id: task.id, cron: task.cron, recurring: task.recurring };
      },
      list: async () => ({
        tasks:
          await scheduledTaskRoutes.listScheduledTasksForTool(buildTarget()),
      }),
      delete: async ({ id }) =>
        scheduledTaskRoutes.deleteScheduledTaskFromTool(
          buildTarget(),
          id,
          channelDeliveryAuthorizations,
        ),
    };
  };
}
