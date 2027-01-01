/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { MONITOR_HINT, shellContract } from '../codemode/contracts.js';
import type { Config } from '../config/config.js';
import { parse as parseShell } from 'shell-quote';
import type { Node } from 'web-tree-sitter';
import { escapeXml } from '../constants/xmlTags.js';
import { stripSafeWrappers } from './shell-permissions/shellPermissions.js';
import type {
  PrepareShellEnvironment,
  ShellEnvironmentInvocation,
} from './shell-environment.js';
import type {
  ShellEnvironmentPreparation,
  ShellSpawnPreparationConfig,
} from '../services/shellSpawnPreparation.js';
import {
  normalizeFileStateContent,
  trackFileStateResult,
  type FileStateCache,
} from '../utils/fileStateCache.js';
import fs from 'node:fs';
import path from 'node:path';
import { runLogger } from '../utils/runLogger.js';
import { truncateString } from '../utils/textUtils.js';
import { ToolErrorType } from './tool-error.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolInvocation,
  type ToolResult,
  type ToolLiveOutput,
  type ExecuteOptions,
  isShellLiveOutput,
} from './tools.js';

import { getErrorMessage } from '../utils/errors.js';
import { summarizeToolOutput } from '../utils/summarizer.js';
import {
  ShellExecutionService,
  type ShellExecutionConfig,
  type ShellOutputEvent,
} from '../services/shellExecutionService.js';
import {
  getCwd,
  runWithShellSession,
  getOriginalCwd,
  resolveShellCwd,
  setCwdAndNotify,
} from '../utils/Shell.js';
import {
  resetCwdIfOutsideWorkspace,
  stdErrAppendShellResetMessage,
} from '../utils/cwd-reset.js';
import type { BackgroundReason } from '../services/executionLifecycleService.js';
import {
  getCommandRoots,
  getBashClampCommandSegments,
  initializeShellParsers,
  withBashSyntaxTree,
  stripShellWrapper,
} from '../utils/shell-utils.js';
import {
  MONITOR_TOOL_NAME,
  SHELL_TOOL_NAME,
  TASK_STOP_TOOL_NAME,
} from './tool-names.js';
import type { InterruptBehavior, ToolUseContext } from './tool-types.js';
import {
  getShellDeclaration,
  defaultTimeoutMs,
  maxTimeoutMs,
  maxBackgroundTimeoutMs,
  longBashSleepSeconds,
  resolveDefaultBackgroundTimeoutMs,
} from './definitions/dynamic-declaration-helpers.js';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import { checkReadOnlyShellCommand } from './shell-permissions/shellReadOnlyValidation.js';
import { executeBashPtyCommand } from './bash-pty.js';
import {
  isBashPtyToolsEnabled,
  ENV_ENABLE_BASH_PTY_TOOLS,
} from './bash-pty-feature-gate.js';
import {
  formatCompletedShellModelContent,
  formatShellExecutionOutput,
  formatShellTerminationReason,
  persistShellOutput,
  prependCompletedShellFailureStatus,
  SHELL_INLINE_OUTPUT_MAX_BYTES,
  SHELL_PROGRESS_THRESHOLD_MS,
  shellOutputBody,
  type PersistedShellOutput,
  type ShellToolExecutionData,
} from './shell-result.js';
import { interpretShellExitStatus } from './shell-exit-status.js';
import {
  getCustomContextFromContext,
  getSessionIdFromContext,
  snapshotCustomContext,
} from '../utils/sessionIdContext.js';
import { createLocalBashTaskId } from '../tasks/task-id.js';
import { getToolCallContext } from '../utils/toolCallContext.js';
import { resolvePromptBundleForModel } from '../prompts/bundle-resolver.js';
import {
  shellChangedFilesHint,
  snapshotShellFileState,
} from './shell-file-state.js';

export const OUTPUT_UPDATE_INTERVAL_MS = 1000;

/**
 * Initial wait before showing progress UI for foreground commands.
 * Commands completing within this window skip progress display entirely,
 * avoiding UI flicker for short commands.
 */
export { SHELL_PROGRESS_THRESHOLD_MS } from './shell-result.js';
const DIRECTORY_CHANGE_COMMANDS = new Set(['cd', 'chdir', 'pushd', 'popd']);

function hasBackgroundDirectoryChange(command: string): boolean {
  const check = (node: Node): boolean => {
    if (
      ['program', 'list', 'pipeline', 'redirected_statement'].includes(
        node.type,
      )
    ) {
      return node.namedChildren.some(
        (child) => child && !child.type.endsWith('_redirect') && check(child),
      );
    }
    // Within a compound statement, only its first executable command supplies the name.
    const cmd =
      node.type === 'command' || node.type === 'declaration_command'
        ? node
        : node.descendantsOfType(['command', 'declaration_command'])[0];
    const name = cmd?.childForFieldName('name');
    if (!cmd || !name) return false;
    let invocation = stripSafeWrappers(
      cmd.text.slice(name.startIndex - cmd.startIndex),
    );
    invocation = invocation.replace(
      /^(?:(?:command(?:[ \t]+-p+)*|builtin)(?:[ \t]+--)?[ \t]+|noglob[ \t]+)+/,
      '',
    );
    const token = invocation.match(/^\S+/)?.[0];
    if (!token || !/^[\w'"\\]+$/.test(token)) return false;
    const [word] = parseShell(token);
    return typeof word === 'string' && DIRECTORY_CHANGE_COMMANDS.has(word);
  };
  return (
    command.length <= 10_000 && withBashSyntaxTree(command, check) === true
  );
}

const DISALLOWED_AUTO_BACKGROUND_COMMANDS = new Set(['sleep']);
const SLEEP_UNIT_SECONDS: Readonly<Record<string, number>> = {
  s: 1,
  m: 60,
  h: 3600,
  d: 86400,
};

function formatDuration(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.floor(ms / 1000))}s`;
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

interface BackgroundReceipt {
  reason: BackgroundReason | undefined;
  outputFile?: string;
  endsWithFinalResponse: boolean;
  isInteractive: boolean;
  foregroundTimeoutMs: number;
  backgroundTimeoutMs: number;
  hasOutput: boolean;
  sessionCwd?: string;
}

const BACKGROUNDED_TIMEOUT_PREVIEW_MAX_BYTES = 2_000;
const BACKGROUNDED_PREVIEW_MAX_CHARS = 12_000;

async function readTimeoutBackgroundedOutput(
  pid: number,
  outputFile: string | undefined,
): Promise<string> {
  if (!outputFile) return '';
  try {
    await ShellExecutionService.flushOutput?.(pid);
    const stat = await fs.promises.stat(outputFile);
    if (stat.size <= 0) return '';
    const size = stat.size;
    const offset = Math.max(0, size - BACKGROUNDED_TIMEOUT_PREVIEW_MAX_BYTES);
    const length = size - offset;
    const buffer = Buffer.allocUnsafe(length);
    const handle = await fs.promises.open(outputFile, 'r');
    let bytesRead = 0;
    try {
      while (bytesRead < length) {
        const chunk = await handle.read(
          buffer,
          bytesRead,
          length - bytesRead,
          offset + bytesRead,
        );
        if (chunk.bytesRead === 0) break;
        bytesRead += chunk.bytesRead;
      }
    } finally {
      await handle.close();
    }
    let start = 0;
    while (
      offset > 0 &&
      start < bytesRead &&
      (buffer[start]! & 0xc0) === 0x80
    ) {
      start++;
    }
    const omittedBytes = offset + start;
    const rawContent = buffer.toString('utf8', start, bytesRead);
    const lineAligned =
      omittedBytes > 0
        ? rawContent.slice(rawContent.indexOf('\n') + 1) || rawContent
        : rawContent;
    let tail = lineAligned;
    if (tail.length > BACKGROUNDED_PREVIEW_MAX_CHARS) {
      tail = tail.slice(-BACKGROUNDED_PREVIEW_MAX_CHARS);
      const firstCode = tail.charCodeAt(0);
      if (firstCode >= 0xdc00 && firstCode <= 0xdfff) {
        tail = tail.slice(1);
      }
    }
    const omitted = omittedBytes > 0 || tail.length < lineAligned.length;
    const trimmed = tail.replace(/^\n+/, '').trimEnd();
    if (!omitted) {
      return trimmed.replace(/^(?:\s*\n)+/, '');
    }
    return trimmed
      ? `[… earlier output omitted; full output: ${outputFile}]\n${trimmed}`
      : `[… earlier output omitted; full output: ${outputFile}]`;
  } catch (err) {
    runLogger.warn(
      `[ShellTool] output so far unreadable for pid=${pid}: ${getErrorMessage(err)}`,
    );
    return '';
  }
}

function formatBackgroundReceipt(taskId: string, receipt: BackgroundReceipt) {
  const { reason, outputFile, endsWithFinalResponse, isInteractive } = receipt;
  let launch = `Command running in background with ID: ${taskId}.`;
  if (reason === 'timeout') {
    const seconds = Math.max(1, Math.round(receipt.foregroundTimeoutMs / 1000));
    launch = `Command did not complete within its ${seconds}s timeout and was moved to the background (ID: ${taskId}).`;
  } else if (reason === 'user') {
    launch = `Command was manually backgrounded by user with ID: ${taskId}.`;
  } else if (reason === 'auto') {
    launch = `Command was automatically moved to background (ID: ${taskId}).`;
  }
  const passiveTransition =
    reason === 'timeout' || reason === 'user' || reason === 'auto';
  const interactiveExplicitBackground =
    !passiveTransition && !endsWithFinalResponse && isInteractive;
  const parts = [launch];
  if (outputFile) parts.push(`Output is being written to: ${outputFile}.`);
  if (endsWithFinalResponse) {
    parts.push(
      'If it exits while you are still working you will be notified, but it is terminated when you give your final response and no notification can follow that — so do not end your turn to wait for it; if you need its result, wait for it before giving your final response.',
    );
  } else if (reason !== 'user') {
    parts.push(
      interactiveExplicitBackground
        ? 'You will be notified when it completes — do not poll that file or sleep while waiting.'
        : 'You will be notified when it completes.',
    );
  }
  if (passiveTransition && !endsWithFinalResponse) {
    parts.push(
      `If it is still running after ${formatDuration(receipt.backgroundTimeoutMs)} in the background, it will be stopped and you will be notified.`,
    );
  }
  if (passiveTransition && reason !== 'user') {
    parts.push(
      `It is running now: do not start a second copy while it runs. If it is no longer needed, stop it with ${TASK_STOP_TOOL_NAME}.`,
    );
  }
  if (reason === 'timeout' && !receipt.hasOutput) {
    parts.push(
      'No output had been read from it when it was moved. A program that buffers its output, or a pipe into one such as tail, can keep the output file empty until the command finishes.',
    );
  }
  if (reason !== 'user' && outputFile) {
    parts.push(
      interactiveExplicitBackground
        ? "Read the file only if the user asks for progress, or if you need a line it prints before you can go on, such as a server's ready line or port."
        : 'To check interim output, use Read on that file path.',
    );
  }
  const message = parts.join(' ');
  const llmContent = receipt.sessionCwd
    ? `${message}\nSession cwd remains ${receipt.sessionCwd}; directory changes made by the backgrounded command do not apply to subsequent commands.`
    : message;
  return { launch, llmContent };
}

function extractLiveOutputMetrics(
  output: ToolLiveOutput,
): { totalLines?: number; totalBytes: number } | Record<string, never> {
  return isShellLiveOutput(output)
    ? { totalLines: output.totalLines, totalBytes: output.totalBytes }
    : {};
}

function shouldAutoBackgroundOnTimeout(command: string): boolean {
  const rootCommand = getCommandRoots(command, 'bash')[0];
  if (!rootCommand) {
    return true;
  }
  return !DISALLOWED_AUTO_BACKGROUND_COMMANDS.has(rootCommand);
}

function matchLongLeadingSleep(command: string): string | null {
  const uncommented = command
    .replace(/^(?:[ \t]*#[^\r\n]*(?:\r?\n|$))+/, '')
    .trimStart();
  // Only recognize a simple leading sleep with a literal duration.
  const match =
    /^sleep[ \t]+(?:--[ \t]+)?(?<quote>['"]?)(?<duration>\d+(?:\.\d*)?|\.\d+)(?<unit>[smhd]?)\k<quote>(?=[ \t]*(?:&&|\|\||[;\r\n]|$)|[ \t]+#)/u.exec(
      uncommented,
    );
  if (!match?.groups) return null;
  const { duration, unit } = match.groups;
  const seconds = Number(duration) * (SLEEP_UNIT_SECONDS[unit] ?? 1);
  if (!Number.isFinite(seconds) || seconds < longBashSleepSeconds) {
    return null;
  }
  const rest = uncommented
    .slice(match[0].length)
    .replace(/^[ \t]*(?:&&|\|\||[;\r\n]+)[ \t]*/u, '')
    .trim();
  return rest && !rest.startsWith('#')
    ? `sleep ${seconds} followed by: ${rest}`
    : `standalone sleep ${seconds}`;
}

function workingDirectoryError(requestedPath: string): ToolResult {
  const message = `Working directory does not exist or is not a directory: ${requestedPath}`;
  return {
    llmContent: message,
    returnDisplay: message,
    error: {
      message,
      type: ToolErrorType.EXECUTION_FAILED,
    },
  };
}

// ============================================================================

export interface ShellToolParams {
  command: string;
  risk?: boolean;
  description?: string;
  run_in_background?: boolean;
  timeout?: number;
  pty?: boolean;
  cols?: number;
  rows?: number;
  wait_ms?: number;
  idle_ms?: number;
}

export class ShellToolInvocation extends BaseToolInvocation<
  ShellToolParams,
  ToolResult
> {
  constructor(
    private readonly context: AgentLoopContext,
    params: ShellToolParams,
    _toolName?: string,
    _toolDisplayName?: string,
    private readonly prepareEnvironment?: PrepareShellEnvironment,
  ) {
    super(params, _toolName, _toolDisplayName);
  }

  private getContextualDetails(): string {
    let details = `[current working directory ${runWithShellSession(this.context.config, getCwd)}]`;
    // append optional (description), replacing any line breaks with spaces
    if (this.params.description) {
      details += ` (${this.params.description.replace(/\n/g, ' ')})`;
    }
    if (this.params.run_in_background) {
      details += ' [background]';
    }
    if (this.params.pty) {
      details += ' [pty]';
    }
    return details;
  }

  getDescription(): string {
    return this.params.description?.trim()
      ? this.params.description
      : this.params.command;
  }

  override getDisplayTitle(): string {
    return this.params.command;
  }

  override getExplanation(): string {
    return this.getContextualDetails().trim();
  }

  async execute(
    signal: AbortSignal,
    updateOutput?: (output: ToolLiveOutput) => void,
    options?: ExecuteOptions,
  ): Promise<ToolResult> {
    return runWithShellSession(this.context.config, () =>
      this._executeInternal(signal, updateOutput, options),
    );
  }

  override executeWithContext(ctx: ToolUseContext): Promise<ToolResult> {
    if (ctx.resultConsumption === 'programmatic' && this.params.pty) {
      const monitor = ctx.agentLoopContext?.toolRegistry
        .getModelFunctionDeclarations(ctx.modelKey)
        .some(({ name }) => name === MONITOR_TOOL_NAME);
      const message =
        'CodeMode Bash does not support pty. Run the command without pty, or with run_in_background: true and Read its outputFile later.' +
        (monitor ? MONITOR_HINT : '');
      return Promise.resolve({
        llmContent: message,
        returnDisplay: message,
        error: { type: ToolErrorType.EXECUTION_FAILED, message },
      });
    }
    return runWithShellSession(this.context.config, () =>
      this._executeInternal(
        ctx.signal,
        ctx.updateOutput,
        ctx.options,
        ctx.internalExecutionOwner,
        ctx,
      ),
    );
  }

  private async _executeInternal(
    signal: AbortSignal,
    updateOutput?: (output: ToolLiveOutput) => void,
    options?: ExecuteOptions,
    internalExecutionOwner?: ToolUseContext['internalExecutionOwner'],
    toolUseContext?: ToolUseContext,
  ): Promise<ToolResult> {
    if (signal.aborted) {
      return this._executeInDirectory(
        getCwd(),
        signal,
        updateOutput,
        options,
        internalExecutionOwner,
        toolUseContext,
      );
    }
    const requestedCwd = getCwd();
    let resolved: ReturnType<typeof resolveShellCwd>;
    try {
      resolved = resolveShellCwd(
        requestedCwd,
        !options?.shellExecutionConfig?.preventCwdChanges
          ? getOriginalCwd()
          : undefined,
      );
    } catch {
      return workingDirectoryError(requestedCwd);
    }
    if (resolved.recoveredFrom) setCwdAndNotify(resolved.cwd);
    const result = await this._executeInDirectory(
      resolved.cwd,
      signal,
      updateOutput,
      options,
      internalExecutionOwner,
      toolUseContext,
    );
    if (!resolved.recoveredFrom) return result;
    const notice = `Shell cwd was recovered from ${resolved.recoveredFrom} to ${resolved.cwd}.`;
    return {
      ...result,
      llmContent:
        typeof result.llmContent === 'string'
          ? `${notice}\n${result.llmContent}`
          : [
              { text: notice },
              ...(Array.isArray(result.llmContent)
                ? result.llmContent
                : [result.llmContent]),
            ],
      returnDisplay:
        typeof result.returnDisplay === 'string'
          ? `${notice}\n${result.returnDisplay}`
          : result.returnDisplay,
    };
  }

  private async _executeInDirectory(
    cwd: string,
    signal: AbortSignal,
    updateOutput?: (output: ToolLiveOutput) => void,
    options?: ExecuteOptions,
    internalExecutionOwner?: ToolUseContext['internalExecutionOwner'],
    toolUseContext?: ToolUseContext,
  ): Promise<ToolResult> {
    const { shellExecutionConfig, setExecutionIdCallback } = options ?? {};
    const strippedCommand = stripShellWrapper(this.params.command);
    // A script may background a command; the owners below still may not.
    const suppressBackground =
      shellExecutionConfig?.foregroundOnly === true ||
      (internalExecutionOwner?.kind === 'workflow-agent' &&
        internalExecutionOwner.disableShellAutoBackground);
    const requestedBackground =
      this.params.run_in_background === true && !suppressBackground;
    const taskId = createLocalBashTaskId();
    const callContext = getToolCallContext();
    const ownerAgentId = toolUseContext?.agentId ?? this.context.agentId;

    runLogger.debug(
      `[ShellTool] _executeInternal: command=${truncateString(strippedCommand, 120, '...')}, ` +
        `run_in_background=${requestedBackground}`,
    );

    if (signal.aborted) {
      const data: ShellToolExecutionData = {
        kind: 'cancelled',
        processStarted: false,
        stdout: '',
        stderr: '',
        timedOut: false,
      };
      return {
        llmContent: 'Command was cancelled by user before it could start.',
        returnDisplay: 'Command cancelled by user.',
        data,
        toolUseResult: data,
      };
    }

    const sessionId =
      getSessionIdFromContext() ??
      toolUseContext?.sessionId ??
      this.context.config?.getSessionId?.() ??
      'default';
    const contextualShellExecutionConfig: ShellExecutionConfig = {
      ...shellExecutionConfig,
      pager: shellExecutionConfig?.pager ?? 'cat',
      sanitizationConfig:
        shellExecutionConfig?.sanitizationConfig ??
        this.context.config.sanitizationConfig,
      // 调度器之外的调用路径不会带 shellExecutionConfig，兜底用本工具自己的
      // Config，保证插件 bin 目录始终按当前会话解析。
      sessionContext:
        shellExecutionConfig?.sessionContext ?? this.context.config,
    };
    const effectiveShellExecutionConfig: ShellExecutionConfig = {
      ...contextualShellExecutionConfig,
      // Tool preparation replaces the session default; do not run both.
      environmentPreparation: await this.prepareEnvironment?.(
        { ...contextualShellExecutionConfig, sessionId },
        { command: strippedCommand, pty: this.params.pty, context: toolUseContext },
      ) ?? contextualShellExecutionConfig.environmentPreparation,
    };

    if (this.params.pty) {
      if (!isBashPtyToolsEnabled()) {
        const message = `Bash PTY tools are disabled. Set ${ENV_ENABLE_BASH_PTY_TOOLS}=1 to enable pty=true, BashInput, BashOutput, and BashResize.`;
        return {
          llmContent: message,
          returnDisplay: message,
          error: {
            message,
            type: ToolErrorType.EXECUTION_FAILED,
          },
        };
      }

      return executeBashPtyCommand(
        this.context,
        {
          command: strippedCommand,
          cwd,
          cols: this.params.cols,
          rows: this.params.rows,
          wait_ms: this.params.wait_ms,
          idle_ms: this.params.idle_ms,
        },
        signal,
        {
          ...options,
          shellExecutionConfig: {
            ...effectiveShellExecutionConfig,
            sessionId,
            ownerAgentId,
          },
        },
        internalExecutionOwner,
      );
    }

    const requestedTimeout = this.params.timeout;
    const absoluteTimeoutMs = Math.min(
      Math.max(requestedTimeout ?? defaultTimeoutMs, 0),
      maxTimeoutMs,
    );
    let startInBackground: ShellExecutionConfig['startInBackground'];
    if (requestedBackground) {
      startInBackground = { reason: 'model' };
    } else if (
      !suppressBackground &&
      // A script backgrounds a command only on request or on timeout.
      toolUseContext?.resultConsumption !== 'programmatic' &&
      toolUseContext?.invocationOrigin !== 'user-shell' &&
      (absoluteTimeoutMs === 0 ||
        absoluteTimeoutMs >= longBashSleepSeconds * 1000)
    ) {
      const blockedSleep = matchLongLeadingSleep(strippedCommand);
      if (blockedSleep !== null) {
        // 前台长 sleep 直接拒绝而非静默转后台，避免工具立即返回把模型留在同一轮次中触发高频轮询。
        const registry = (toolUseContext?.agentLoopContext ?? this.context)
          .toolRegistry;
        const hasMonitor =
          typeof registry?.hasToolEnabled === 'function'
            ? registry.hasToolEnabled(MONITOR_TOOL_NAME)
            : true;
        const message = hasMonitor
          ? `Blocked: ${blockedSleep}. To wait for a condition, use Monitor with an until-loop (e.g. \`until <check>; do sleep 2; done\`). To wait for a command you started, use run_in_background: true. Do not chain shorter sleeps to work around this block.`
          : `Blocked: ${blockedSleep}. To wait for a command you started, use run_in_background: true. Do not chain shorter sleeps to work around this block.`;
        return {
          llmContent: message,
          returnDisplay: message,
          isError: true,
          error: {
            message,
            type: ToolErrorType.INVALID_TOOL_PARAMS,
            modelContent: `<tool_use_error>${escapeXml(message)}</tool_use_error>`,
          },
        };
      }
    }
    const backgroundTimeoutMs =
      startInBackground &&
      requestedTimeout !== undefined &&
      requestedTimeout > 0
        ? Math.min(requestedTimeout, maxBackgroundTimeoutMs)
        : resolveDefaultBackgroundTimeoutMs(
            Boolean(this.context.config.singleShotPrint),
          );

    const commandToExecute = strippedCommand;

    let cumulativeOutput = '';
    let progressEnabled = false;
    let latestLiveOutput: ToolLiveOutput = '';

    // A `!command` user-shell run is not a model tool call: no read tracking.
    const fileStateCache =
      toolUseContext?.invocationOrigin === 'user-shell'
        ? undefined
        : (toolUseContext?.fileReadState ?? this.context.fileReadState);
    const watchedFiles =
      fileStateCache &&
      !startInBackground &&
      this.context.config.isInteractive() &&
      !this.context.config.getAcpMode()
        ? await snapshotShellFileState(strippedCommand, fileStateCache, {
            cwd,
            signal,
          })
        : [];
    const { result: resultPromise, pid, processId } = await ShellExecutionService.execute(
      commandToExecute,
      cwd,
      (event: ShellOutputEvent) => {
        switch (event.type) {
          case 'data':
            cumulativeOutput = event.chunk;
            latestLiveOutput =
              event.totalLines != null || event.totalBytes != null
                ? {
                    isShellLiveOutput: true,
                    output: cumulativeOutput,
                    totalLines: event.totalLines,
                    totalBytes: event.totalBytes ?? 0,
                  }
                : cumulativeOutput;
            if (updateOutput && !startInBackground && progressEnabled) {
              updateOutput(latestLiveOutput);
            }
            break;
          case 'exit':
            break;
          default: {
            throw new Error('An unhandled ShellOutputEvent was found.');
          }
        }
      },
      signal,
      {
        ...effectiveShellExecutionConfig,
        // Background and subagent commands never advance the main session CWD.
        preventCwdChanges:
          shellExecutionConfig?.preventCwdChanges === true ||
          startInBackground !== undefined,
        absoluteTimeout: startInBackground ? 0 : absoluteTimeoutMs,
        backgroundTimeout: suppressBackground ? undefined : backgroundTimeoutMs,
        foregroundOnly: suppressBackground,
        autoBackgroundOnTimeout:
          !startInBackground &&
          !suppressBackground &&
          shouldAutoBackgroundOnTimeout(strippedCommand),
        startInBackground,
        sessionId,
        pager: 'cat',
        sanitizationConfig: effectiveShellExecutionConfig.sanitizationConfig,
        originalCommand: strippedCommand,
        completionBehavior: suppressBackground
          ? 'silent'
          : shellExecutionConfig?.completionBehavior,
        taskId,
        taskKind: 'bash',
        taskDescription: this.params.description,
        ownerAgentId,
        toolUseId: toolUseContext?.callId ?? callContext?.callId,
        customContext: snapshotCustomContext(
          toolUseContext?.customContext ?? getCustomContextFromContext(),
        ),
      },
    );
    const activeTelemetryExecutionId =
      pid === undefined
        ? undefined
        : ShellExecutionService.getTelemetryExecutionId(pid);

    const backgroundReceipt = async (
      reason: BackgroundReason | undefined,
      outputFile: string | undefined,
      hasOutput: boolean,
    ) => {
      const registry =
        this.context.taskRegistry ?? this.context.config.taskRegistry;
      const owner = ownerAgentId
        ? registry?.get(`a-${ownerAgentId}`)
        : undefined;
      await initializeShellParsers();
      const changesDirectory = hasBackgroundDirectoryChange(this.params.command);
      return formatBackgroundReceipt(taskId, {
        reason,
        outputFile,
        hasOutput,
        endsWithFinalResponse:
          owner?.type === 'local_agent' && !owner.isBackgrounded,
        isInteractive: Boolean(this.context.config?.isInteractive?.()),
        foregroundTimeoutMs: absoluteTimeoutMs,
        backgroundTimeoutMs,
        sessionCwd: changesDirectory ? getCwd() : undefined,
      });
    };

    if (pid) {
      if (setExecutionIdCallback) {
        setExecutionIdCallback(pid);
      }

      if (startInBackground) {
        const outputFile = ShellExecutionService.getOutputFilePath(pid);
        const { llmContent } = await backgroundReceipt(
          startInBackground.reason,
          outputFile,
          Boolean(cumulativeOutput),
        );
        const toolUseResult: ShellToolExecutionData = {
          kind: 'backgrounded',
          telemetryExecutionId: activeTelemetryExecutionId,
          taskId,
          outputFile,
          command: this.params.command,
          stdout: `Background process started with ID ${taskId}.`,
          initialOutput: cumulativeOutput,
          pid,
          ...(processId !== undefined && processId !== pid && { processId }),
          backgroundReason: startInBackground.reason,
          ...extractLiveOutputMetrics(latestLiveOutput),
        };
        return {
          llmContent: `${llmContent}${cumulativeOutput ? ` Initial output:\n${cumulativeOutput}` : ''}`,
          returnDisplay: `Background process started with ID ${taskId}.`,
          data: toolUseResult,
          toolUseResult,
        };
      }
    }

    if (!startInBackground) {
      let thresholdTimer: ReturnType<typeof setTimeout> | undefined;
      const earlyResult = await Promise.race([
        resultPromise,
        new Promise<null>((resolve) => {
          thresholdTimer = setTimeout(
            () => resolve(null),
            SHELL_PROGRESS_THRESHOLD_MS,
          );
          thresholdTimer.unref();
        }),
      ]);
      if (earlyResult !== null) {
        clearTimeout(thresholdTimer);
      } else {
        progressEnabled = true;
        if (updateOutput && cumulativeOutput) {
          updateOutput(latestLiveOutput);
        }
      }
    }

    const result = await resultPromise;
    const telemetryExecutionId =
      result.telemetryExecutionId ?? activeTelemetryExecutionId;
    // Lifecycle-generated background results carry the execution ID in
    // result.pid. Fall back to the ID returned by the execution handle so a
    // structurally valid but partially populated result cannot leak an
    // undefined PID into ShellToolExecutionData.
    const backgroundPid = result.pid ?? pid;

    runLogger.debug(
      `[ShellTool] result: exitCode=${result.exitCode}, signal=${result.signal ?? 'none'}, ` +
        `aborted=${result.aborted}, backgrounded=${result.backgrounded ?? false}, ` +
        `outputLen=${result.output?.length ?? 0}`,
    );

    // Promote large foreground output into the session-managed tool-output
    // directory. A persistence failure must not turn a completed command
    // into a failed command.
    let persistedOutput: PersistedShellOutput | undefined;
    if (
      !result.backgrounded &&
      result.outputFilePath &&
      result.outputFileSize
    ) {
      try {
        const projectTempDir = this.context.config?.storage.getProjectTempDir();
        if (projectTempDir) {
          persistedOutput = await persistShellOutput({
            sourcePath: result.outputFilePath,
            output: result.output,
            originalSizeBytes: result.outputFileSize,
            projectTempDir,
            sessionId,
          });
          runLogger.debug(
            `[ShellTool] persisted large output (${result.outputFileSize} bytes) to ${persistedOutput.path}`,
          );
        }
      } catch (err) {
        runLogger.warn(
          `[ShellTool] failed to persist large output file: ${getErrorMessage(err)}`,
        );
      }
    }

    // A timeout may terminate via a signal without setting the explicit-abort
    // flag. Keep that outcome distinct from a command that exited normally.
    const terminatedByLimit =
      result.timedOut === true || result.outputLimitExceeded === true;
    const cancelled = result.aborted || terminatedByLimit;
    let data: ShellToolExecutionData;

    let llmContent = '';
    let terminationReason = '';
    // Set when a foreground command escaped the workspace and we reset the
    // shell CWD back to the project. Surfaced in stderr and returnDisplay so
    // the model and the user both know the next command will start from the
    // project root again.
    let cwdResetMessage = '';
    if (cancelled) {
      terminationReason = formatShellTerminationReason({
        timedOut: result.timedOut,
        timeoutMs: absoluteTimeoutMs,
        outputLimitExceeded: result.outputLimitExceeded,
      });
      if (result.timedOut) {
        runLogger.warn(
          `[ShellTool] command timed out after ${absoluteTimeoutMs}ms`,
        );
      }
      llmContent =
        terminationReason ||
        'Command was cancelled by user before it could complete.';
      data = {
        kind: 'cancelled',
        telemetryExecutionId,
        stdout: result.output ?? '',
        stderr: result.error?.message ?? '',
        timedOut: result.timedOut ?? false,
        ...(result.timedOut ? { timeoutMs: absoluteTimeoutMs } : {}),
        outputLimitExceeded: result.outputLimitExceeded,
        ...(terminatedByLimit ? { isError: true as const } : {}),
        persistedOutput,
        ...extractLiveOutputMetrics(latestLiveOutput),
      };
      const cancelledBody = shellOutputBody(data).trim();
      llmContent += cancelledBody
        ? ` Below is the output before it was cancelled:\n${cancelledBody}`
        : ' There was no output before it was cancelled.';
    } else if (result.backgrounded && backgroundPid !== undefined) {
      const outputFile = ShellExecutionService.getOutputFilePath(backgroundPid);
      const rawCapturedOutput =
        result.backgroundReason === 'timeout'
          ? (await readTimeoutBackgroundedOutput(backgroundPid, outputFile)) ||
            (result.output || cumulativeOutput)
              .replace(/^(?:\s*\n)+/, '')
              .trimEnd()
          : (result.output || cumulativeOutput)
              .replace(/^(?:\s*\n)+/, '')
              .trimEnd();
      const receipt = await backgroundReceipt(
        result.backgroundReason,
        outputFile,
        Boolean(rawCapturedOutput),
      );
      llmContent = rawCapturedOutput
        ? `${rawCapturedOutput}\n${receipt.llmContent}`
        : receipt.llmContent;
      data = {
        kind: 'backgrounded',
        telemetryExecutionId,
        pid: backgroundPid,
        ...(processId !== undefined && processId !== backgroundPid && { processId }),
        taskId,
        outputFile,
        command: this.params.command,
        stdout: receipt.launch,
        initialOutput: result.output || rawCapturedOutput,
        backgroundReason: result.backgroundReason,
        ...extractLiveOutputMetrics(latestLiveOutput),
      };
    } else {
      const finalError = result.error
        ? result.error.message.replaceAll(commandToExecute, this.params.command)
        : '';

      const exitStatus = interpretShellExitStatus(
        this.params.command,
        result.exitCode,
        result.signal,
      );

      data = {
        kind: 'completed',
        telemetryExecutionId,
        stdout: result.output ?? '',
        stderr: finalError,
        exitCode: result.exitCode,
        signal: result.signal,
        interrupted: false,
        isImage: false,
        noOutputExpected: false,
        ...exitStatus,
        ...(finalError ? { errorMessage: finalError } : {}),
        persistedOutput,
        ...extractLiveOutputMetrics(latestLiveOutput),
      };
    }

    data['processStarted'] = pid !== undefined;

    // Reset CWD if a foreground (non-subagent) command escaped the
    // workspace, so subsequent commands don't keep operating outside it.
    // Subagents pass `preventCwdChanges: true` and have their own ALS
    // overlay — skip the reset for them. Backgrounded commands are still
    // running so we leave their CWD alone.
    if (
      !shellExecutionConfig?.preventCwdChanges &&
      !startInBackground &&
      !result.backgrounded &&
      resetCwdIfOutsideWorkspace(this.context.config.getWorkspaceContext())
    ) {
      cwdResetMessage = stdErrAppendShellResetMessage('');
      // Fold reset notice into the model-facing stderr when data was built
      if (data.kind !== 'backgrounded') {
        data.stderr = `${data.stderr}${cwdResetMessage}`;
      }
    }

    // Narrow once: the completed payload is the only kind that carries a
    // process status, and three later steps need it.
    const completed = data.kind === 'completed' ? data : undefined;
    if (completed) {
      llmContent = formatCompletedShellModelContent(completed);
    }

    let returnDisplay = '';
    if (this.context.config.getDebugMode()) {
      returnDisplay = llmContent;
    } else {
      if (data.kind === 'backgrounded') {
        returnDisplay = data.stdout ?? llmContent;
      } else if (cancelled) {
        const cancelMsg = terminationReason || 'Command cancelled by user.';
        if (persistedOutput || result.output.trim()) {
          returnDisplay = `${cancelMsg}\n\nOutput before cancellation:\n${formatShellExecutionOutput(data)}`;
        } else {
          returnDisplay = cancelMsg;
        }
      } else if (persistedOutput) {
        returnDisplay = formatShellExecutionOutput(data);
      } else if (result.output.trim()) {
        returnDisplay = result.output;
      } else {
        if (result.signal) {
          returnDisplay = `Command terminated by signal: ${result.signal}`;
        } else if (result.error) {
          returnDisplay = `Command failed: ${getErrorMessage(result.error)}`;
        } else if (result.exitCode !== null && result.exitCode !== 0) {
          returnDisplay = `Command exited with code: ${result.exitCode}`;
        }
        // If output is empty and command succeeded (code 0, no error/signal/abort),
        // returnDisplay will remain empty, which is fine.
      }
    }

    // Append the CWD-reset notice so the user/model sees it in tool output
    if (cwdResetMessage) {
      returnDisplay = returnDisplay
        ? `${returnDisplay}${cwdResetMessage}`
        : cwdResetMessage.trimStart();
    }

    let recordedFiles: string[] = [];
    if (
      completed &&
      completed.exitCode !== null &&
      !completed.signal &&
      !signal.aborted &&
      fileStateCache
    ) {
      recordedFiles = await recordShellFileReads(
        this.params.command,
        cwd,
        fileStateCache,
        completed.exitCode,
        signal,
        Boolean(
          completed.persistedOutput ||
            (toolUseContext?.resultConsumption !== 'programmatic' &&
              this.context.config.getSummarizeToolOutputConfig()?.[
                SHELL_TOOL_NAME
              ]),
        ),
        completed.stdout,
      );
    }

    const summarizeConfig = this.context.config.getSummarizeToolOutputConfig();
    const executionError = result.error
      ? {
          error: {
            message: result.error.message,
            type: ToolErrorType.SHELL_EXECUTE_ERROR,
          },
        }
      : {};
    if (
      !result.backgrounded &&
      toolUseContext?.invocationOrigin !== 'user-shell' &&
      toolUseContext?.resultConsumption !== 'programmatic' &&
      summarizeConfig &&
      summarizeConfig[SHELL_TOOL_NAME]
    ) {
      const summary = await summarizeToolOutput(
        this.context.config,
        llmContent,
        signal,
      );
      // Summarization is lossy, so restore the deterministic process status.
      llmContent = completed
        ? prependCompletedShellFailureStatus(summary, completed)
        : summary;
      if (terminationReason && !llmContent.startsWith(terminationReason)) {
        llmContent = `${terminationReason}\n${llmContent}`;
      }
    }

    if (completed && fileStateCache && !signal.aborted) {
      const hint = await shellChangedFilesHint(
        watchedFiles,
        fileStateCache,
        this.context.config,
        {
          ...toolUseContext,
          signal,
          agentLoopContext: toolUseContext?.agentLoopContext ?? this.context,
        },
      );
      if (hint) {
        // Append after summarization so a lossy summary cannot hide the notice.
        completed.staleReadFileStateHint = hint;
        llmContent = `${llmContent}\n${hint}`;
      }
    }

    const toolResult = {
      llmContent,
      returnDisplay,
      data,
      toolUseResult: data,
      ...(data.isError === true ? { isError: true as const } : {}),
      ...executionError,
    };
    return recordedFiles.length && fileStateCache
      ? trackFileStateResult(toolResult, fileStateCache, recordedFiles)
      : toolResult;
  }
}

/** Register only literal read commands whose output has finished. */
export async function recordShellFileReads(
  command: string,
  cwd: string,
  cache: FileStateCache,
  exitCode: number | null,
  signal: AbortSignal,
  outputHidden = false,
  stdout?: string,
): Promise<string[]> {
  if (signal.aborted || /[|<>`$]/.test(command)) return [];
  await initializeShellParsers();
  const segments = getBashClampCommandSegments(command);
  if (!segments) return [];
  const reads: ShellFileRead[] = [];
  for (const segment of segments) {
    if (/^(?:echo|printf|true)(?:\s|$)/.test(segment)) continue;
    const read = parseShellFileRead(
      segment,
      segments.length === 1 && exitCode === 0,
    );
    if (!read) return [];
    reads.push(read);
  }
  const output =
    outputHidden || stdout === undefined
      ? undefined
      : normalizeFileStateContent(stdout);
  const recorded = [];
  for (const read of reads) {
    if (signal.aborted) break;
    const file = await recordShellFileRead(read, cwd, cache, signal, output);
    if (file !== undefined) recorded.push(file);
  }
  return recorded;
}

interface ShellFileRead {
  file: string;
  offset: number | undefined;
  limit: number | undefined;
  tail: boolean;
  search: boolean;
  numbered: boolean;
}

function parseShellFileRead(
  segment: string,
  allowSearch: boolean,
): ShellFileRead | undefined {
  const entries = parseShell(segment);
  if (!entries.every((entry): entry is string => typeof entry === 'string'))
    return;
  const [name, ...args] = entries;
  let file: string | undefined;
  let offset: number | undefined;
  let limit: number | undefined;
  let tail = false;
  let search = false;
  let numbered = false;
  const plainFlags: Record<string, string[]> = {
    cat: ['-n', '--number'],
    nl: [],
    bat: ['-n', '--number', '-p', '--plain'],
    batcat: ['-n', '--number', '-p', '--plain'],
  };
  if (name in plainFlags) {
    numbered = name === 'nl' || args.includes('-n') || args.includes('--number');
    for (const arg of args) {
      if (plainFlags[name].includes(arg)) continue;
      if (arg.startsWith('-') || file) return;
      file = arg;
    }
  } else if (name === 'sed') {
    const scriptIndex = args.findIndex(
      (arg) => !['-n', '--quiet', '--silent'].includes(arg),
    );
    if (scriptIndex < 1 || args.length !== scriptIndex + 2) return;
    const range = /^(\d+)(?:,(\d+))?p$/.exec(args[scriptIndex]);
    if (!range) return;
    offset = Number(range[1]);
    limit = Number(range[2] ?? range[1]) - offset + 1;
    file = args[scriptIndex + 1];
  } else if (name === 'head' || name === 'tail') {
    limit = 10;
    tail = name === 'tail';
    offset = 1;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === '-n' || arg === '--lines') {
        if (!/^\d+$/.test(args[i + 1] ?? '')) return;
        limit = Number(args[++i]);
      } else if (/^(?:-n?\d+|--lines=\d+)$/.test(arg))
        limit = Number(arg.replace(/^(?:--lines=|-n?)/, ''));
      else {
        if (arg.startsWith('-') || file) return;
        file = arg;
      }
    }
  } else if (allowSearch && ['rg', 'grep', 'egrep', 'fgrep'].includes(name)) {
    search = true;
    let pattern: string | undefined;
    const flags = name === 'rg' ? /^-[iSswxFnNHUP]+$/ : /^-[niwxEFGPHh]+$/;
    const long = new Set([
      '--line-number',
      '--no-line-number',
      '--ignore-case',
      '--smart-case',
      '--case-sensitive',
      '--word-regexp',
      '--line-regexp',
      '--fixed-strings',
      '--with-filename',
      '--no-filename',
      '--multiline',
      '--pcre2',
      '--extended-regexp',
      '--basic-regexp',
      '--perl-regexp',
      '--color=never',
      '--color=auto',
    ]);
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (
        [
          '-A',
          '-B',
          '-C',
          '--after-context',
          '--before-context',
          '--context',
        ].includes(arg)
      ) {
        if (!/^\d+$/.test(args[++i] ?? '')) return;
        continue;
      }
      if (
        /^-[ABC]\d+$/.test(arg) ||
        /^--(?:after-context|before-context|context)=\d+$/.test(arg) ||
        flags.test(arg) ||
        long.has(arg)
      )
        continue;
      if (arg.startsWith('-')) return;
      if (pattern === undefined) pattern = arg;
      else if (!file) file = arg;
      else return;
    }
  } else return;
  if (
    !file ||
    file === '-' ||
    /[*?[{]/.test(file) ||
    (limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0)) ||
    (offset !== undefined && offset < 1)
  )
    return;
  return { file, offset, limit, tail, search, numbered };
}

async function recordShellFileRead(
  read: ShellFileRead,
  cwd: string,
  cache: FileStateCache,
  signal: AbortSignal,
  output: string | undefined,
): Promise<string | undefined> {
  const filePath = path.resolve(cwd, read.file);
  if (cache.has(filePath)) return;
  let { offset, limit } = read;
  try {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile() || stat.size > 10 * 1024 * 1024 || signal.aborted)
      return;
    const fileContent = normalizeFileStateContent(
      await fs.promises.readFile(filePath, 'utf8'),
    );
    let content = fileContent;
    if (limit !== undefined) {
      const lines = content.split('\n');
      if (read.tail) {
        if (lines.at(-1) === '') lines.pop();
        if (!lines.length) return;
        limit = Math.min(limit, lines.length);
        offset = lines.length - limit + 1;
      }
      if ((offset ?? 1) > lines.length) return;
      content = lines
        .slice((offset ?? 1) - 1, (offset ?? 1) - 1 + limit)
        .join('\n');
    }
    if (!content.trim() && fileContent.trim()) return;
    if (output !== undefined && !read.search) {
      const shown = content.replace(/^(?:[ \t]*\n)+/, '').trimEnd();
      if (
        !output.includes(shown) &&
        !(
          read.numbered &&
          output.replace(/^[ \t]*(?:\d+[ \t]|$)/gm, '').includes(shown)
        )
      ) {
        return;
      }
    }
    if (signal.aborted || cache.has(filePath)) return;
    cache.set(filePath, {
      content,
      timestamp: Math.floor(stat.mtimeMs),
      offset,
      limit,
      contentNotInModelContext: read.search || output === undefined,
    });
    return filePath;
  } catch {
    /* Shell success is independent of optional baseline registration. */
  }
  return undefined;
}

export class ShellTool extends BaseDeclarativeTool<
  ShellToolParams,
  ToolResult
> {
  static readonly Name = SHELL_TOOL_NAME;
  override readonly configurationName = 'ShellTool';

  override get programmatic() {
    return shellContract;
  }

  override get maxResultSizeChars(): number {
    return SHELL_INLINE_OUTPUT_MAX_BYTES;
  }

  constructor(protected readonly context?: AgentLoopContext) {
    void initializeShellParsers().catch(() => {
      // Errors are surfaced when parsing commands.
    });
    const declaration = getShellDeclaration(
      isBashPtyToolsEnabled(),
      'full',
      Boolean(context?.config?.singleShotPrint),
      Boolean(context?.config?.isInteractive?.()),
    );
    super(
      ShellTool.Name,
      ShellTool.Name,
      declaration.description!,
      Kind.Execute,
      declaration.parametersJsonSchema,
      false, // output is not markdown
      true, // output can be updated
    );
  }

  get isBoundToConfig(): boolean {
    return this.context !== undefined;
  }

  bindToConfig(config: Config): ShellTool {
    return new ShellTool(config);
  }

  override build(
    params: ShellToolParams,
    context?: ToolUseContext,
  ): ToolInvocation<ShellToolParams, ToolResult> {
    if (context?.config && this.context?.config !== context.config) {
      return this.bindToConfig(context.config).build(params, context);
    }
    return super.build(params, context);
  }

  /** Overridden by product tools; also supplies defaults for non-tool spawns. */
  async prepareEnvironment(
    _config: ShellSpawnPreparationConfig,
    _invocation?: ShellEnvironmentInvocation,
  ): Promise<ShellEnvironmentPreparation | undefined> {
    return undefined;
  }

  override isConcurrencySafe(input?: ShellToolParams): boolean {
    try {
      if (
        !this.context?.config.isParallelReadOnlyShellEnabled() ||
        !input?.command ||
        input.pty
      ) {
        return false;
      }
      return checkReadOnlyShellCommand(input.command, undefined, {
        cwd: runWithShellSession(this.context.config, getCwd),
      }).readonly;
    } catch {
      return false;
    }
  }

  override isDestructive(_input?: ShellToolParams): boolean {
    return true;
  }

  override interruptBehavior(): InterruptBehavior {
    return 'background';
  }

  override validateToolParams(
    params: ShellToolParams,
    context?: ToolUseContext,
  ): string | null {
    // The shared validator coerces booleans; risk is a model routing signal.
    if (params.risk !== undefined && typeof params.risk !== 'boolean') {
      return 'risk must be a boolean';
    }
    return super.validateToolParams(params, context);
  }

  protected override validateToolParamValues(
    params: ShellToolParams,
  ): string | null {
    if ('dir_path' in params) {
      return 'Bash no longer accepts dir_path. Use an absolute path or run (cd "path" && command) for a one-call directory change.';
    }

    if (params.pty && (params.run_in_background === true || params.timeout !== undefined)) {
      return 'Use timeout and run_in_background with non-PTY Bash commands. Use wait_ms to control the initial snapshot wait with pty=true.';
    }

    if (!params.command.trim()) {
      return 'Command cannot be empty.';
    }

    return null;
  }

  protected createInvocation(
    params: ShellToolParams,
    _toolName?: string,
    _toolDisplayName?: string,
  ): ToolInvocation<ShellToolParams, ToolResult> {
    if (!this.context) {
      throw new Error('ShellTool requires a tool context with a session config');
    }
    return new ShellToolInvocation(
      this.context,
      params,
      _toolName,
      _toolDisplayName,
      this.prepareEnvironment.bind(this),
    );
  }

  override getSchema(modelId?: string) {
    return getShellDeclaration(
      isBashPtyToolsEnabled(),
      resolvePromptBundleForModel(modelId),
      Boolean(this.context?.config?.singleShotPrint),
      Boolean(this.context?.config?.isInteractive?.()),
    );
  }

  // === Permission Pipeline methods ===

  override toClassifierInput(input: ShellToolParams): unknown {
    return input.command;
  }
}
