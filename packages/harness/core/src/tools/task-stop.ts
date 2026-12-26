/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { MODEL_ONLY_HINTS } from '../codemode/types.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolInvocation,
  type ToolResult,
} from './tools.js';
import type { Config } from '../config/config.js';
import type { ToolUseContext } from './tool-types.js';
import { TASK_STOP_TOOL_NAME } from './tool-names.js';
import { stopTask, TaskControlError } from '../tasks/task-control.js';
import {
  loadAgentTaskRecords,
  readAgentTaskRecord,
  reconcileAgentTaskRecord,
  type AgentTaskRecord,
} from '../agents/agent-task-runtime.js';
import { getSubagentArtifactContext } from '../services/subagent-transcript.js';
import { escapeXml } from '../constants/xmlTags.js';
import { ToolErrorType } from './tool-error.js';
import { createToolParameterDiagnosticData } from './tool-parameter-diagnostics.js';

export interface TaskStopToolParams {
  task_id: string;
}

export interface TaskStopResult {
  message: string;
  task_id: string;
  task_type: string;
  command?: string;
}

const TASK_STOP_DESCRIPTION = `- Stops a running background task by its ID
- Takes a task_id parameter identifying the task to stop
- To stop an agent-team teammate, pass its agent ID ("name@team") or bare teammate name as task_id
- To stop a background agent spawned with a name, pass that name as task_id
- Returns a success or failure status
- Use this tool when you need to terminate a long-running task`;

const TASK_STOP_PARAMETER_SCHEMA = {
  type: 'object' as const,
  additionalProperties: false,
  properties: {
    task_id: {
      type: 'string' as const,
      description:
        'The ID of the background task to stop. Agent-team teammates and named background agents are also accepted by agent ID or name.',
    },
  },
  required: ['task_id'] as const,
};

class TaskStopInvocation extends BaseToolInvocation<TaskStopToolParams, ToolResult> {
  constructor(
    private readonly config: Config,
    params: TaskStopToolParams,
    toolName?: string,
    toolDisplayName?: string,
  ) {
    super(params, toolName, toolDisplayName);
  }

  getDescription(): string {
    return '';
  }

  override executeWithContext(ctx: ToolUseContext): Promise<ToolResult> {
    return this.stop(ctx);
  }

  execute(signal: AbortSignal): Promise<ToolResult> {
    return this.stop({
      signal,
      config: this.config,
      sessionId: this.config.getSessionId(),
    });
  }

  private async stop(ctx: ToolUseContext): Promise<ToolResult> {
    const taskId = this.params.task_id;
    const registry = this.config.taskRegistry;
    const sessionId = ctx.sessionId ?? this.config.getSessionId();

    if (!registry) {
      return taskReferenceNotFoundError(`No task found with ID: ${taskId}`);
    }
    let stopped;
    try {
      stopped = await stopTask({
        registry,
        sessionId,
        taskId,
        callerAgentId: ctx.agentId,
        toolUseId: ctx.callId,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof TaskControlError && error.code === 'not_found') {
        const persistedResult = await this.resolvePersistedNonRunningTask(
          sessionId,
          taskId,
        );
        if (persistedResult) {
          return persistedResult;
        }
        return taskReferenceNotFoundError(message);
      }
      return taskStopError(message);
    }
    const { command } = stopped;
    const result: TaskStopResult = {
      message: `Successfully stopped task: ${stopped.taskId} (${command})`,
      task_id: stopped.taskId,
      task_type: stopped.taskType,
      command,
    };
    return {
      llmContent: JSON.stringify(result),
      returnDisplay: `${command} · stopped`,
      toolUseResult: result,
      data: { ...result },
    };
  }

  /**
   * 内存注册表查不到任务时，检查会话落盘的后台子 Agent 记录：
   * 若为上次进程退出遗留的 running，先按归属校验收敛为 interrupted，
   * 再返回准确的非运行态说明，避免模型收到误导性的 No task found。
   */
  private async resolvePersistedNonRunningTask(
    sessionId: string,
    taskId: string,
  ): Promise<ToolResult | null> {
    if (
      typeof this.config.getSessionPersistence !== 'function' ||
      !this.config.getSessionPersistence() ||
      typeof this.config.getActiveSessionTranscriptPath !== 'function'
    ) {
      return null;
    }

    try {
      const artifactContext = getSubagentArtifactContext(this.config);
      const isSafeTaskFileId =
        taskId.length > 0 &&
        !taskId.includes('/') &&
        !taskId.includes('\\') &&
        !taskId.includes('..');
      let record: AgentTaskRecord | null = isSafeTaskFileId
        ? await readAgentTaskRecord(artifactContext, sessionId, taskId)
        : null;
      if (!record) {
        const records = await loadAgentTaskRecords(artifactContext, sessionId);
        // 仅在唯一匹配 agentId 或 invocationName 时回退，避免同名多任务误匹配。
        const matches = records.filter(
          (candidate) =>
            candidate.taskId === taskId ||
            candidate.agentId === taskId ||
            (candidate.invocationName !== undefined &&
              candidate.invocationName === taskId),
        );
        if (matches.length === 1) {
          record = matches[0]!;
        }
      }
      if (!record) {
        return null;
      }

      const reconciled = await reconcileAgentTaskRecord(
        artifactContext,
        sessionId,
        record,
      );
      if (reconciled.status === 'running') {
        return null;
      }

      const detail =
        reconciled.status === 'interrupted'
          ? `Task ${reconciled.taskId} is not running (status: interrupted). The process that owned this subagent task is no longer running.`
          : `Task ${reconciled.taskId} is not running (status: ${reconciled.status}).`;
      return taskStopError(detail);
    } catch {
      return null;
    }
  }
}

function taskReferenceNotFoundError(message: string): ToolResult {
  return {
    ...taskStopError(message),
    data: createToolParameterDiagnosticData('missing_reference', {
      validation_source: 'tool_execution',
      parameter_path: 'params.task_id',
      constraint_category: 'reference_not_found',
      quality: 'precise',
      validation_phase: 'execution',
    }),
  };
}

function taskStopError(message: string): ToolResult {
  return {
    llmContent: message,
    returnDisplay: message,
    error: {
      message,
      type: ToolErrorType.INVALID_TOOL_PARAMS,
      modelContent: `<tool_use_error>${escapeXml(message)}</tool_use_error>`,
    },
  };
}

export class TaskStopTool extends BaseDeclarativeTool<
  TaskStopToolParams,
  ToolResult
> {
  override get exposureHints() {
    return MODEL_ONLY_HINTS;
  }
  static readonly Name = TASK_STOP_TOOL_NAME;

  constructor(private readonly config: Config) {
    super(
      TaskStopTool.Name,
      'Stop Task',
      TASK_STOP_DESCRIPTION,
      Kind.Other,
      TASK_STOP_PARAMETER_SCHEMA,
    );
  }

  override isConcurrencySafe(): boolean {
    return true;
  }

  override toClassifierInput(input: TaskStopToolParams): unknown {
    return input.task_id;
  }

  protected createInvocation(
    params: TaskStopToolParams,
    toolName?: string,
    toolDisplayName?: string,
  ): ToolInvocation<TaskStopToolParams, ToolResult> {
    return new TaskStopInvocation(
      this.config,
      params,
      toolName,
      toolDisplayName,
    );
  }
}
