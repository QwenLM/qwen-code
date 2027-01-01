/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ScheduledTaskHandlers } from '@qwen-code/acp-bridge/bridgeOptions';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import type { ChannelDeliveryAuthorizationStore } from './channel-delivery-authorization.js';
import {
  createUnboundScheduledTaskFromTool,
  deleteScheduledTaskFromTool,
  listScheduledTasksForTool,
} from './routes/scheduled-tasks.js';
import type { WorkspaceRegistry } from './workspace-registry.js';

export function createScheduledTaskToolHandlersFactory(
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
        const task = await createUnboundScheduledTaskFromTool(
          buildTarget(),
          { cron, prompt, recurring },
          { assertCallerPromptActive },
        );
        return { id: task.id, cron: task.cron, recurring: task.recurring };
      },
      list: async () => ({
        tasks: await listScheduledTasksForTool(buildTarget()),
      }),
      delete: async ({ id }) =>
        deleteScheduledTaskFromTool(
          buildTarget(),
          id,
          channelDeliveryAuthorizations,
        ),
    };
  };
}
