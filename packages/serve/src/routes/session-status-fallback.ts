/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createIdleWorkspaceMcpStatus,
  createIdleWorkspaceSkillsStatus,
  type BridgeModRowAnswer,
  type ServeSessionAgentTrace,
  type ServeSessionAgentsStatus,
  type ServeSessionContextStatus,
  type ServeSessionContextUsageStatus,
  type ServeSessionHooksStatus,
  type ServeSessionLspStatus,
  type ServeSessionResourcesStatus,
  type ServeSessionSavedWorkflowStatus,
  type ServeSessionStatsStatus,
  type ServeSessionSupportedCommandsStatus,
  type ServeSessionTasksStatus,
} from '@qwen-code/acp-bridge/status';
import type {
  BridgeSessionGoal,
  MessageGroupsSnapshot,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { SessionConflictError } from '@qwen-code/acp-bridge/bridgeErrors';
import { fallbackOnAcpMethodNotFound } from '../server/acp-method-not-found.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';

export function sessionStatus(runtime: WorkspaceRuntime) {
  return {
    context(sessionId: string): Promise<ServeSessionContextStatus> {
      return fallbackOnAcpMethodNotFound(
        () => runtime.bridge.getSessionContextStatus(sessionId),
        () => ({
          v: 1,
          sessionId,
          workspaceCwd: runtime.workspaceCwd,
          state: { configOptions: [] },
          unavailable: true,
        }),
      );
    },
    contextUsage(
      sessionId: string,
      opts: { detail?: boolean },
    ): Promise<ServeSessionContextUsageStatus & { unavailable?: true }> {
      return fallbackOnAcpMethodNotFound(
        () => runtime.bridge.getSessionContextUsageStatus(sessionId, opts),
        () => ({
          v: 1,
          sessionId,
          workspaceCwd: runtime.workspaceCwd,
          unavailable: true,
          usage: {
            modelName: '',
            totalTokens: 0,
            contextWindowSize: 0,
            breakdown: {
              systemPrompt: 0,
              builtinTools: 0,
              mcpTools: 0,
              memoryFiles: 0,
              skills: 0,
              messages: 0,
              freeSpace: 0,
              autocompactBuffer: 0,
            },
            builtinTools: [],
            mcpTools: [],
            memoryFiles: [],
            skills: [],
          },
          formattedText: '',
        }),
      );
    },
    stats(
      sessionId: string,
    ): Promise<ServeSessionStatsStatus & { unavailable?: true }> {
      return fallbackOnAcpMethodNotFound(
        () => runtime.bridge.getSessionStatsStatus(sessionId),
        () => ({
          v: 1,
          sessionId,
          workspaceCwd: runtime.workspaceCwd,
          unavailable: true,
          sessionStartTimeMs: 0,
          durationMs: 0,
          promptCount: 0,
          models: {},
          sources: [],
          tools: {
            totalCalls: 0,
            totalSuccess: 0,
            totalFail: 0,
            totalDurationMs: 0,
            byName: {},
          },
          files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
          skills: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
        }),
      );
    },
    supportedCommands(
      sessionId: string,
    ): Promise<ServeSessionSupportedCommandsStatus> {
      return fallbackOnAcpMethodNotFound(
        () => runtime.bridge.getSessionSupportedCommandsStatus(sessionId),
        () => ({
          v: 1,
          sessionId,
          availableCommands: [],
          availableSkills: [],
          unavailable: true,
        }),
      );
    },
    tasks(
      sessionId: string,
      opts: { includeWorkflows?: boolean; includeMonitorEvents?: boolean },
    ): Promise<ServeSessionTasksStatus> {
      return fallbackOnAcpMethodNotFound(
        () => runtime.bridge.getSessionTasksStatus(sessionId, opts),
        () => ({
          v: 1,
          sessionId,
          now: Date.now(),
          tasks: [],
          scheduledTasks: [],
          videoTasks: [],
        }),
      );
    },
    agents(sessionId: string): Promise<ServeSessionAgentsStatus> {
      return fallbackOnAcpMethodNotFound(
        () => runtime.bridge.getSessionAgentsStatus(sessionId),
        () => ({ v: 1, sessionId, now: Date.now(), tasks: [] }),
      );
    },
    agentTrace(
      sessionId: string,
      rootAgentId: string | undefined,
    ): Promise<ServeSessionAgentTrace> {
      return fallbackOnAcpMethodNotFound(
        () => runtime.bridge.getSessionAgentTrace(sessionId, rootAgentId),
        () => ({ v: 1, sessionId, nodes: [], rootAgentIds: [], warnings: [] }),
      );
    },
    savedWorkflow(
      sessionId: string,
      name: string,
    ): Promise<ServeSessionSavedWorkflowStatus> {
      return fallbackOnAcpMethodNotFound(
        () => runtime.bridge.getSessionSavedWorkflow(sessionId, name),
        () => ({ v: 1, sessionId, name, workflow: null }),
      );
    },
    lsp(sessionId: string): Promise<ServeSessionLspStatus> {
      return fallbackOnAcpMethodNotFound(
        () => runtime.bridge.getSessionLspStatus(sessionId),
        () => ({
          v: 1,
          sessionId,
          workspaceCwd: runtime.workspaceCwd,
          enabled: false,
          configuredServers: 0,
          readyServers: 0,
          failedServers: 0,
          inProgressServers: 0,
          notStartedServers: 0,
          statusUnavailable: true,
          servers: [],
        }),
      );
    },
    resources(sessionId: string): Promise<ServeSessionResourcesStatus> {
      return fallbackOnAcpMethodNotFound(
        () => runtime.bridge.getSessionResourcesStatus(sessionId),
        () => ({
          v: 1,
          sessionId,
          workspaceCwd: runtime.workspaceCwd,
          skills: createIdleWorkspaceSkillsStatus(runtime.workspaceCwd),
          mcp: createIdleWorkspaceMcpStatus(runtime.workspaceCwd),
        }),
      );
    },
    hooks(
      sessionId: string,
      opts: { includeHealth?: boolean },
    ): Promise<ServeSessionHooksStatus> {
      return fallbackOnAcpMethodNotFound(
        () => runtime.bridge.getSessionHooksStatus(sessionId, opts),
        () => ({
          v: 1,
          sessionId,
          workspaceCwd: runtime.workspaceCwd,
          disabled: false,
          hooks: [],
        }),
      );
    },
    sources(
      sessionId: string,
      opts: { clientId: string } | undefined,
    ): ReturnType<WorkspaceRuntime['bridge']['getSessionSources']> {
      return fallbackOnAcpMethodNotFound(
        () => runtime.bridge.getSessionSources(sessionId, opts),
        () => ({ revision: 0, sources: [] }),
      );
    },
    goal(sessionId: string): Promise<BridgeSessionGoal> {
      return fallbackOnAcpMethodNotFound(
        () => runtime.bridge.getSessionGoal(sessionId),
        async () => {
          const service = createWorkspaceRuntimeSessionService(runtime);
          const persisted = await service.readPersistedSessionGoal(sessionId);
          if (persisted === 'conflict') {
            throw new SessionConflictError(sessionId);
          }
          if (persisted) {
            const record = persisted.goal;
            return {
              active:
                record && record.status !== 'complete'
                  ? {
                      condition: record.objective,
                      iterations: record.turnCount,
                      setAt: record.createdAt,
                      ...(record.lastReason !== undefined
                        ? { lastReason: record.lastReason }
                        : {}),
                    }
                  : null,
              snapshot: persisted,
              readOnly: true,
            };
          }
          return {
            active: null,
            snapshot: { v: 2, goal: null, activity: 'idle' },
            readOnly: true,
          };
        },
      );
    },
    messageGroups(sessionId: string): Promise<MessageGroupsSnapshot> {
      return fallbackOnAcpMethodNotFound(
        () => runtime.bridge.getMessageGroups(sessionId),
        () => ({ snapshot: '', groups: [] }),
      );
    },
    rewindSnapshots(
      sessionId: string,
    ): ReturnType<WorkspaceRuntime['bridge']['getRewindSnapshots']> {
      return fallbackOnAcpMethodNotFound(
        () => runtime.bridge.getRewindSnapshots(sessionId),
        () => ({ snapshots: [] }),
      );
    },
  };
}

export function resolveSessionModRow(
  answer: Promise<BridgeModRowAnswer>,
): Promise<BridgeModRowAnswer> {
  return fallbackOnAcpMethodNotFound(
    () => answer,
    () => ({ status: 'unhooked' as const }),
  );
}
