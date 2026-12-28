/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  startMonitorSocket,
  type MonitorSocketSource,
} from '../services/monitorWebSocket.js';
import { getMonitorDescription } from './definitions/tool-prompts/monitor.js';
import { tryParseJsonString } from '../utils/coerceArgs.js';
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
import { MONITOR_TOOL_NAME } from './tool-names.js';
import {
  getCustomContextFromContext,
  snapshotCustomContext,
} from '../utils/sessionIdContext.js';
import {
  ShellExecutionService,
  type ShellExecutionHandle,
} from '../services/shellExecutionService.js';
import { ExecutionLifecycleService } from '../services/executionLifecycleService.js';
import { MonitorEventPipeline } from '../services/monitorEventPipeline.js';
import { buildMonitorEventNotificationXml } from '../services/taskNotification.js';
import { enqueuePendingNotification } from '../services/messageQueueManager.js';
import {
  createLocalBashTaskId,
  createMonitorSocketTaskId,
} from '../tasks/task-id.js';
import { getCwd } from '../utils/Shell.js';
import { runLogger } from '../utils/runLogger.js';
import { isRemoteWorkerMode, isSDKMode } from '../utils/headless.js';
import { OutputFormat } from '../output/types.js';
import { getTaskOutputPath } from '../utils/task/diskOutput.js';
import {
  formatMonitorDuration,
  MONITOR_DEFAULT_TIMEOUT_MS,
  MONITOR_MAX_TIMEOUT_MS,
  MONITOR_PRINT_MAX_TIMEOUT_MS,
  MONITOR_SCHEMA_MAX_TIMEOUT_MS,
  monitorDeadlineLimitMs,
} from '../services/monitor-timeout.js';

export {
  formatMonitorDuration,
  MONITOR_DEFAULT_TIMEOUT_MS,
  MONITOR_MAX_TIMEOUT_MS,
  MONITOR_PRINT_MAX_TIMEOUT_MS,
  MONITOR_SCHEMA_MAX_TIMEOUT_MS,
};

export interface MonitorToolParams {
  command?: string;
  ws?: MonitorSocketSource;
  description: string;
  timeout_ms?: number;
}

export interface MonitorStartResult {
  taskId: string;
  timeoutMs: number;
  /**
   * 保留布尔字段以兼容 Agent SDK 的 daemon-background-work-tracker
   * 对 Monitor 启动结果的识别（避免将 Monitor 当成阻塞单轮收尾的任务），勿删。
   */
  persistent: false;
}

function monitorParameterSchema(deadlineLimitMs: number, runtime = false) {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: {
      description: {
        description:
          'Short human-readable description of what you are monitoring (shown in notifications).',
        type: 'string',
      },
      timeout_ms: {
        description: `Kill the monitor after this deadline. Default ${MONITOR_DEFAULT_TIMEOUT_MS}ms. Deadlines above ${deadlineLimitMs}ms are capped to ${deadlineLimitMs}ms. You are notified at expiry and can re-arm.`,
        default: MONITOR_DEFAULT_TIMEOUT_MS,
        type: 'number',
        minimum: 1_000,
        maximum: MONITOR_SCHEMA_MAX_TIMEOUT_MS,
      },
      command: {
        description:
          'Shell command or script. Each stdout line is an event; exit ends the watch.',
        type: 'string',
      },
      ws: {
        description:
          'WebSocket to open. Each text frame is an event; binary frames are reported as a placeholder line. Socket close ends the watch. Cannot be combined with command.',
        type: 'object',
        properties: {
          url: { type: 'string' },
          protocols: {
            type: 'array',
            items: {
              type: 'string',
              pattern: "^[!#$%&'*+.^_`|~0-9A-Za-z-]+$",
            },
            ...(runtime && { uniqueItems: true }),
          },
        },
        required: ['url'],
        additionalProperties: runtime,
      },
    },
    required: runtime ? ['description'] : ['description', 'timeout_ms'],
    additionalProperties: runtime,
  } as const;
}

// Execution supplies the default deadline, ignores extra keys and checks for duplicate protocols.
const monitorInputSchema = monitorParameterSchema(
  MONITOR_SCHEMA_MAX_TIMEOUT_MS,
  true,
);

/**
 * 判断当前是否处于单次 print / headless 模式（硬上限 10 分钟）。
 *
 * 交互 TUI、ACP、Desktop/SDK 与 Remote Worker 均归入 30 分钟上限。
 */
export function isMonitorPrintMode(
  config?: Partial<Pick<Config, 'isInteractive' | 'getOutputFormat' | 'singleShotPrint'>>,
): boolean {
  if (config?.singleShotPrint !== undefined) {
    return config.singleShotPrint;
  }
  if (isSDKMode() || isRemoteWorkerMode()) {
    return false;
  }
  if (config?.getOutputFormat?.() === OutputFormat.STREAM_JSON) {
    return false;
  }
  return config?.isInteractive?.() === false;
}

export function getMonitorMaxTimeoutMs(
  config?: Partial<Pick<Config, 'isInteractive' | 'getOutputFormat' | 'singleShotPrint'>>,
): number {
  return monitorDeadlineLimitMs(isMonitorPrintMode(config));
}

/**
 * 全环境统一的 Monitor 超时封顶逻辑：禁止无限常驻，按绝对存活时长硬封顶。
 */
export function resolveMonitorTimeoutMs(
  timeoutMs: number | undefined,
  config?: Partial<Pick<Config, 'isInteractive' | 'getOutputFormat' | 'singleShotPrint'>>,
): number {
  const maxTimeoutMs = getMonitorMaxTimeoutMs(config);
  const requested = timeoutMs ?? MONITOR_DEFAULT_TIMEOUT_MS;
  const normalized = Number.isFinite(requested)
    ? requested
    : MONITOR_DEFAULT_TIMEOUT_MS;
  return Math.min(Math.max(normalized, 1_000), maxTimeoutMs);
}

export function formatMonitorTimeoutEvent(params: {
  timeoutMs: number;
  deliveredEvents: number;
  sawStderr: boolean;
  outputPath?: string;
}): string {
  const duration = formatMonitorDuration(params.timeoutMs);
  if (params.deliveredEvents === 0) {
    const stderrHint =
      params.sawStderr && params.outputPath
        ? ` Its command wrote to stderr, which isn't delivered as events and may mean it failed: see ${params.outputPath}.`
        : '';
    return `[Monitor expired after ${duration} with no events delivered.${stderrHint} Re-arm it only if you still need the watch, and widen the filter if silence was unexpected.]`;
  }
  const eventLabel = params.deliveredEvents === 1 ? 'event' : 'events';
  return `[Monitor expired after ${duration}, ${params.deliveredEvents} ${eventLabel} delivered. Re-arm it only if you still need the watch.]`;
}

class MonitorInvocation extends BaseToolInvocation<
  MonitorToolParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: MonitorToolParams,
    toolName?: string,
    toolDisplayName?: string,
  ) {
    super(params, toolName, toolDisplayName);
  }

  getDescription(): string {
    return this.params.description;
  }

  override executeWithContext(ctx: ToolUseContext): Promise<ToolResult> {
    return this.start(ctx);
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    return this.start({
      signal,
      config: this.config,
      sessionId: this.config.getSessionId(),
    });
  }

  private async start(ctx: ToolUseContext): Promise<ToolResult> {
    const timeoutMs = resolveMonitorTimeoutMs(
      this.params.timeout_ms,
      this.config,
    );
    const sessionId = ctx.sessionId ?? this.config.getSessionId();
    const customContext = snapshotCustomContext(
      ctx.customContext ?? getCustomContextFromContext(),
    );
    const taskId = this.params.ws
      ? createMonitorSocketTaskId()
      : createLocalBashTaskId();
    const executionIdRef: { current?: number } = {};
    let handle: ShellExecutionHandle;
    let deliveredEvents = 0;
    let sawStderr = false;
    let finished = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    const clearTimeoutTimer = (): void => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
    };

    const emitMonitorEvent = (event: string): void => {
      enqueuePendingNotification({
        prompt: buildMonitorEventNotificationXml({
          description: this.params.description,
          event,
          taskId,
        }),
        commandMode: 'task-notification',
        origin: {
          kind: 'task-notification',
          taskType: this.params.ws ? 'monitor_ws' : 'monitor',
        },
        priority: 'next',
        targetAgentId: ctx.agentId,
        sessionId,
        ...(customContext !== undefined ? { customContext } : {}),
      });
    };

    const pipeline = new MonitorEventPipeline({
      emitEvent: (event) => {
        deliveredEvents++;
        emitMonitorEvent(event);
      },
      emitHousekeeping: emitMonitorEvent,
      stopForOverload: () => {
        clearTimeoutTimer();
        if (executionIdRef.current !== undefined) {
          ExecutionLifecycleService.stopBackgroundExecution(
            executionIdRef.current,
            'monitor_overload',
          );
        }
      },
    });

    const finishMonitor = (attachToStatus: boolean): string | undefined => {
      finished = true;
      clearTimeoutTimer();
      if (
        !attachToStatus ||
        (executionIdRef.current !== undefined &&
          ExecutionLifecycleService.shouldSuppressMonitorFlush(
            executionIdRef.current,
          ))
      ) {
        pipeline.dispose();
        return undefined;
      }
      let tail: string | undefined;
      pipeline.close((event) => {
        tail = event;
      });
      return tail;
    };

    const metadata = {
      taskId,
      sessionId,
      ownerAgentId: ctx.agentId,
      taskKind: 'monitor' as const,
      toolUseId: ctx.callId,
      customContext,
      finishMonitor,
    };
    const { command, ws } = this.params;
    try {
      if (ws) {
        handle = await startMonitorSocket(
          ws,
          this.params.description,
          metadata,
          {
            onData: (chunk) => pipeline.onData(chunk),
            onNotice: emitMonitorEvent,
            flush: () => pipeline.flush(false),
          },
          ctx.signal,
        );
      } else {
        if (command === undefined) throw new Error('Missing Monitor command');
        handle = await ShellExecutionService.execute(
          command,
          getCwd(),
          () => {},
          ctx.signal,
          {
            ...this.config.getShellExecutionConfig(),
            ...metadata,
            startInBackground: { reason: 'model', disableStallWatchdog: true },
            absoluteTimeout: 0,
            autoBackgroundOnTimeout: false,
            pager: 'cat',
            sanitizationConfig: this.config.sanitizationConfig,
            sessionContext: this.config,
            originalCommand: command,
            preventCwdChanges: true,
            completionBehavior: 'notify',
            taskDescription: this.params.description,
            stdoutToFile: false,
            persistOutputToFile: true,
            onStdout: (chunk) => pipeline.onData(chunk),
            onStderr: (chunk) => {
              if (chunk.length > 0) {
                sawStderr = true;
              }
            },
          },
        );
      }
    } catch (error) {
      pipeline.dispose();
      throw error;
    }

    const id = handle.pid;
    executionIdRef.current = id;
    if (id === undefined) {
      pipeline.close();
      const message = 'Monitor failed to start: watch has no execution ID.';
      return {
        llmContent: message,
        returnDisplay: message,
        error: { message },
      };
    }

    const registry = this.config.taskRegistry;
    const task = registry?.getByPublicId(taskId);
    if (task) registry?.update(task.id, { timeoutMs });

    if (!finished) {
      timeoutTimer = setTimeout(() => {
        timeoutTimer = undefined;
        if (
          pipeline.isClosed() ||
          ExecutionLifecycleService.isStoppingOrExited(id)
        ) {
          return;
        }
        // 先刷出 200ms 批窗口内已完成的完整行（不含未换行尾行），避免丢事件或误报 0 events；
        // 若刷出过程触发过载停止，pipeline 会被置为 closed 并已发出过载通知，直接返回。
        pipeline.flush(false);
        if (pipeline.isClosed()) {
          return;
        }
        pipeline.dispose();
        const stderrPath = ws
          ? undefined
          : (ShellExecutionService.getMonitorStderrPath(id) ??
            (sawStderr
              ? (ShellExecutionService.getOutputFilePath(id) ??
                getTaskOutputPath(taskId, sessionId))
              : undefined));
        emitMonitorEvent(
          formatMonitorTimeoutEvent({
            timeoutMs,
            deliveredEvents,
            sawStderr: Boolean(stderrPath),
            outputPath: stderrPath,
          }),
        );
        ExecutionLifecycleService.stopBackgroundExecution(
          id,
          'monitor_timeout',
        );
      }, timeoutMs);
    }

    // A shell can exit before its deadline timer is installed.
    void handle.result.then(
      (result) => {
        if (!result.backgrounded) {
          clearTimeoutTimer();
          if (ExecutionLifecycleService.shouldSuppressMonitorFlush(id)) {
            pipeline.dispose();
          } else {
            pipeline.close();
          }
        }
      },
      () => {
        clearTimeoutTimer();
        pipeline.dispose();
      },
    );

    const result: MonitorStartResult = {
      taskId,
      timeoutMs,
      persistent: false,
    };
    runLogger.debug(
      `[Monitor] started taskId=${taskId}, executionId=${id}, timeoutMs=${result.timeoutMs}`,
    );
    return {
      llmContent: `Monitor started (task ${result.taskId}, expires in ${formatMonitorDuration(timeoutMs)} unless the source ends first; you get one notice at expiry — re-arm if you still need the watch). You will be notified on each event. Keep working — do not poll or sleep. Events may arrive while you are waiting for the user — an event is not their reply.`,
      returnDisplay: `Monitor started · task ${result.taskId} · timeout ${formatMonitorDuration(timeoutMs)}`,
      toolUseResult: result,
      data: { ...result },
    };
  }
}

export class MonitorTool extends BaseDeclarativeTool<
  MonitorToolParams,
  ToolResult
> {
  override get exposureHints() {
    return MODEL_ONLY_HINTS;
  }
  static readonly Name = MONITOR_TOOL_NAME;

  constructor(private readonly config: Config) {
    const limit = getMonitorMaxTimeoutMs(config);
    super(
      MonitorTool.Name,
      MonitorTool.Name,
      getMonitorDescription(limit),
      Kind.Execute,
      monitorParameterSchema(limit),
    );
  }

  protected override get parameterValidationSchema() {
    return monitorInputSchema;
  }

  protected override get schemaValidationMode() {
    return 'strict' as const;
  }

  protected override normalizeToolParams(params: {
    timeout_ms?: unknown;
    ws?: unknown;
  }): void {
    const timeout = params?.timeout_ms;
    if (typeof timeout === 'string') {
      const value = Number(timeout);
      if (String(value) === timeout) params.timeout_ms = value;
    }
    if (typeof params?.ws === 'string') {
      params.ws = tryParseJsonString(params.ws, '{') ?? params.ws;
    }
  }

  override isConcurrencySafe(): boolean {
    return true;
  }

  override isDestructive(): boolean {
    return true;
  }

  protected override validateToolParamValues(
    params: MonitorToolParams,
  ): string | null {
    if ((params.command !== undefined) === (params.ws !== undefined))
      return 'Provide exactly one of command or ws.';
    if (params.command !== undefined && !params.command.trim())
      return 'Monitor command must not be empty.';
    if (params.ws) {
      const { url } = params.ws;
      if (!URL.canParse(url)) return 'Invalid WebSocket URL.';
      const parsed = new URL(url);
      if (
        !['ws:', 'wss:'].includes(parsed.protocol) ||
        parsed.username ||
        parsed.password ||
        url.includes('#') ||
        /[^!-~]/u.test(url)
      ) {
        return 'Expected an ASCII ws:// or wss:// URL without credentials, whitespace or fragment.';
      }
    }
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(params.command ?? '')) {
      return 'command contains control characters that would be hidden in the approval dialog';
    }
    if (
      params.timeout_ms !== undefined &&
      (!Number.isFinite(params.timeout_ms) || params.timeout_ms < 1_000)
    ) {
      return 'timeout_ms must be ≥ 1000';
    }
    return null;
  }

  protected createInvocation(
    params: MonitorToolParams,
    toolName?: string,
    toolDisplayName?: string,
  ): ToolInvocation<MonitorToolParams, ToolResult> {
    return new MonitorInvocation(
      this.config,
      params,
      toolName,
      toolDisplayName,
    );
  }

  override toClassifierInput(input: MonitorToolParams): unknown {
    if (!input.ws) return input.command;
    const { url, protocols } = input.ws;
    return { url, ...(protocols && { protocols }) };
  }
}
