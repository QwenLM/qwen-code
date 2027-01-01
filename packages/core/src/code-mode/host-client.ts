/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { executionLaunch } from '../utils/execution-launcher.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  describeCodeModeBinding,
  type CodeModeBindingPlan,
} from '../tools/code-mode.js';
import type { CodeModeSession } from './session.js';
import { resolveBundleDir } from '../utils/bundlePaths.js';
import { getJsInterpreterCommand } from '../utils/runtime-info.js';
import {
  CodeModeTurnTerminated,
  type CodeModeToolResult,
  type ToolCallRuntimeContext,
} from './tool-call-runtime.js';
import {
  CODE_MODE_MAX_OUTPUT_CHARS,
  CODE_MODE_MAX_SOURCE_CHARS,
  CODE_MODE_TIMEOUT_MS,
  encodeFrame,
  FrameDecoder,
  type CompleteMessage,
  type CodeModeContentItem,
  type HostMessage,
  type ParentMessage,
  type ToolCallMessage,
} from './protocol.js';

// Startup grace must cover host spawn + QuickJS WASM init, which takes
// several seconds on slow or heavily loaded machines.
const CODE_MODE_HOST_STARTUP_GRACE_MS = 30_000;

export interface CodeModeExecutionResult {
  output: string;
  value?: unknown;
  content?: CodeModeContentItem[];
}

export class CodeModeExecutionError extends Error {
  constructor(
    message: string,
    readonly result: CodeModeExecutionResult,
  ) {
    super(message);
    this.name = 'CodeModeExecutionError';
  }
}

function hostCommand(): { command: string; args: string[] } {
  const currentFile = fileURLToPath(import.meta.url);
  const { command } = getJsInterpreterCommand(import.meta.url);
  if (currentFile.endsWith('.ts')) {
    const require = createRequire(import.meta.url);
    return {
      command,
      args: [
        '--import',
        pathToFileURL(require.resolve('tsx')).href,
        path.join(path.dirname(currentFile), 'host.ts'),
      ],
    };
  }
  const sibling = path.join(path.dirname(currentFile), 'host.js');
  if (existsSync(sibling)) {
    return { command, args: [sibling] };
  }
  return {
    command,
    args: [path.join(resolveBundleDir(import.meta.url), 'codeModeHost.js')],
  };
}

function childEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of [
    'PATH',
    'SystemRoot',
    'WINDIR',
    'TMPDIR',
    'TEMP',
    'TMP',
  ]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

function spawnHost(): ChildProcessWithoutNullStreams {
  const command = hostCommand();
  const launch = executionLaunch(command.command, command.args);
  return spawn(launch.command, launch.args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: childEnvironment(),
  });
}

function terminate(child: ChildProcessWithoutNullStreams): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGKILL');
}

function boundedToolResult(
  id: string,
  result: CodeModeToolResult,
): CodeModeToolResult {
  let noticesTruncated = false;
  let noticeBudget = CODE_MODE_MAX_OUTPUT_CHARS / 2;
  const notices = result.notices?.map((notice) => {
    const bounded = notice.slice(0, noticeBudget);
    noticesTruncated ||= bounded.length !== notice.length;
    noticeBudget -= bounded.length;
    return bounded;
  });
  const outputBudget = CODE_MODE_MAX_OUTPUT_CHARS / 2 + noticeBudget;
  const bounded: CodeModeToolResult = {
    ...result,
    output: result.output.slice(0, outputBudget),
    ...((result.output.length > outputBudget || noticesTruncated) && {
      truncated: true,
    }),
    ...(notices && { notices }),
  };
  const remaining = Math.max(0, outputBudget - bounded.output.length);
  function fitEntries<T>(entries: T[]): T[] {
    // Keep whole rows and paths so remaining entries can be used directly.
    let size = 2;
    for (const [index, entry] of entries.entries()) {
      size += JSON.stringify(entry).length + (index > 0 ? 1 : 0);
      if (size > remaining) {
        bounded.truncated = true;
        return entries.slice(0, index);
      }
    }
    return entries;
  }
  if (result.paths) bounded.paths = fitEntries(result.paths);
  if (result.matches) bounded.matches = fitEntries(result.matches);
  if (result.entries) bounded.entries = fitEntries(result.entries);
  if (
    result.structuredContent !== undefined &&
    JSON.stringify(result.structuredContent).length > remaining
  ) {
    delete bounded.structuredContent;
    bounded.truncated = true;
  }
  try {
    encodeFrame({ type: 'tool_result', id, ok: true, result: bounded });
    return bounded;
  } catch {
    // Fall through to the text-only representation.
  }
  return { ...bounded, content: undefined, truncated: true };
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error('Code mode execution was cancelled.');
}

export async function executeCodeMode(
  source: string,
  plan: CodeModeBindingPlan,
  runtime: ToolCallRuntimeContext,
  signal: AbortSignal,
  options: {
    timeoutMs?: number;
    maxOutputChars?: number;
    session?: CodeModeSession;
  } = {},
): Promise<CodeModeExecutionResult> {
  if (source.length > CODE_MODE_MAX_SOURCE_CHARS) {
    throw new Error('JavaScript source exceeds the size limit.');
  }
  if (signal.aborted) throw abortReason(signal);

  if (options.session && source.trim() === '.reset') {
    await options.session.reset(signal);
    return { output: 'Code Mode runtime reset.' };
  }
  const run = (child: ChildProcessWithoutNullStreams) =>
    executeInHost(child, source, plan, runtime, signal, options);
  return options.session
    ? options.session.run(signal, spawnHost, run)
    : run(spawnHost());
}

async function executeInHost(
  child: ChildProcessWithoutNullStreams,
  source: string,
  plan: CodeModeBindingPlan,
  runtime: ToolCallRuntimeContext,
  signal: AbortSignal,
  options: {
    timeoutMs?: number;
    maxOutputChars?: number;
    session?: CodeModeSession;
  },
): Promise<CodeModeExecutionResult> {
  const timeoutMs = Math.min(
    Math.max(1, options.timeoutMs ?? CODE_MODE_TIMEOUT_MS),
    CODE_MODE_TIMEOUT_MS,
  );
  const maxOutputChars = Math.min(
    Math.max(1, options.maxOutputChars ?? CODE_MODE_MAX_OUTPUT_CHARS),
    CODE_MODE_MAX_OUTPUT_CHARS,
  );
  let active = true;
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const byJsName = new Map(
    plan.bindings.map((item) => [item.jsName, item.name]),
  );
  const decoder = new FrameDecoder<HostMessage>();
  const nestedControllers = new Map<string, AbortController>();
  let stderr = '';
  let completed: CompleteMessage | undefined;
  let terminating = false;
  let protocolError: Error | undefined;
  let wallTimer: ReturnType<typeof setTimeout> | undefined;
  let wallRemainingMs = timeoutMs + CODE_MODE_HOST_STARTUP_GRACE_MS;
  let wallDeadline = Date.now() + wallRemainingMs;
  let wallPaused = false;

  const send = (message: ParentMessage): void => {
    if (active && !child.stdin.destroyed && !child.stdin.writableEnded) {
      child.stdin.write(encodeFrame(message));
    }
  };
  const cancelNested = (reason: unknown): void => {
    for (const controller of nestedControllers.values())
      controller.abort(reason);
    nestedControllers.clear();
  };
  const onAbort = () => {
    cancelNested(abortReason(signal));
    terminate(child);
  };
  const onWallTimeout = () => {
    protocolError = new Error(
      `JavaScript execution timed out after ${
        timeoutMs + CODE_MODE_HOST_STARTUP_GRACE_MS
      }ms (guest budget ${timeoutMs}ms; the code-mode host may not have finished starting).`,
    );
    cancelNested(protocolError);
    terminate(child);
  };
  const startWallTimer = (): void => {
    wallDeadline = Date.now() + wallRemainingMs;
    wallTimer = setTimeout(onWallTimeout, wallRemainingMs);
  };
  const pauseWallTimer = (): void => {
    if (wallPaused) return;
    wallRemainingMs = Math.max(1, wallDeadline - Date.now());
    if (wallTimer) clearTimeout(wallTimer);
    wallTimer = undefined;
    wallPaused = true;
  };
  const resumeWallTimer = (): void => {
    if (!active || !wallPaused || completed || protocolError) return;
    wallPaused = false;
    startWallTimer();
  };
  signal.addEventListener('abort', onAbort, { once: true });

  const onStderr = (chunk: Buffer) => {
    if (stderr.length < 8192)
      stderr += chunk.toString('utf8').slice(0, 8192 - stderr.length);
  };
  const onError = (error: Error) => {
    protocolError ??= error;
    terminate(child);
    finish();
  };
  const endCell = () => {
    active = false;
    if (options.session) finish();
    else child.stdin.end();
  };
  const dispatchToolCall = (message: ToolCallMessage): void => {
    if (!active || terminating) return;
    const actualName = byJsName.get(message.name);
    if (!actualName) {
      send({
        type: 'tool_result',
        id: message.id,
        ok: false,
        error: `Tool "${message.name}" is not available in code mode.`,
      });
      return;
    }
    const controller = new AbortController();
    if (nestedControllers.size === 0) pauseWallTimer();
    nestedControllers.set(message.id, controller);
    void runtime
      .dispatch(actualName, message.args, controller.signal)
      .then((result) =>
        send({
          type: 'tool_result',
          id: message.id,
          ok: true,
          result: boundedToolResult(message.id, result),
        }),
      )
      .catch((error) => {
        if (error instanceof CodeModeTurnTerminated) {
          if (!terminating) {
            terminating = true;
            send({ type: 'terminate' });
          }
          return;
        }
        send({
          type: 'tool_result',
          id: message.id,
          ok: false,
          error: (error instanceof Error ? error.message : String(error)).slice(
            0,
            CODE_MODE_MAX_OUTPUT_CHARS,
          ),
        });
      })
      .finally(() => {
        nestedControllers.delete(message.id);
        if (nestedControllers.size === 0) resumeWallTimer();
      });
  };
  const onStdout = (chunk: Buffer) => {
    try {
      for (const message of decoder.push(chunk)) {
        if (
          options.session &&
          message.type !== 'tool_call' &&
          message.type !== 'tool_call_batch'
        ) {
          options.session.bindingNames = message.bindingNames ?? '';
        }
        if (message.type === 'complete') {
          completed = message;
          cancelNested(
            new Error(
              'The exec program finished before this call was awaited.',
            ),
          );
          endCell();
          continue;
        }
        if (message.type === 'error') {
          protocolError = new CodeModeExecutionError(message.error, {
            output: message.output ?? '',
            ...(message.content ? { content: message.content } : {}),
          });
          cancelNested(protocolError);
          if (message.reset) terminate(child);
          endCell();
          continue;
        }
        if (message.type === 'tool_call_batch') {
          for (const call of message.calls) {
            dispatchToolCall({ type: 'tool_call', ...call });
          }
          continue;
        }
        dispatchToolCall(message);
      }
    } catch (error) {
      protocolError = error instanceof Error ? error : new Error(String(error));
      terminate(child);
    }
  };

  child.stderr.on('data', onStderr);
  child.stdin.on('error', onError);
  child.stdout.on('data', onStdout);
  child.once('error', onError);
  child.once('close', finish);
  startWallTimer();

  try {
    send({
      type: 'execute',
      persistent: !!options.session,
      source,
      tools: plan.bindings.map((binding) => ({
        name: binding.name,
        jsName: binding.jsName,
        description: binding.description,
        deferred: binding.deferred,
        signature: describeCodeModeBinding(binding),
        parametersJsonSchema: binding.parametersJsonSchema,
      })),
      timeoutMs,
      maxOutputChars,
    });
    await finished;
  } catch (error) {
    terminate(child);
    throw error;
  } finally {
    active = false;
    child.stderr.off('data', onStderr);
    child.stdout.off('data', onStdout);
    child.stdin.off('error', onError);
    child.off('error', onError);
    child.off('close', finish);
    if (wallTimer) clearTimeout(wallTimer);
    signal.removeEventListener('abort', onAbort);
    cancelNested(new Error('Code mode runtime stopped.'));
    if (
      !options.session ||
      terminating ||
      (!completed && !(protocolError instanceof CodeModeExecutionError))
    ) {
      terminate(child);
    }
  }

  if (signal.aborted) throw abortReason(signal);
  if (protocolError) throw protocolError;
  if (!completed) {
    throw new Error(
      `Code mode host exited without a result${stderr ? `: ${stderr}` : '.'}`,
    );
  }
  return {
    output: completed.output,
    ...(completed.value === undefined ? {} : { value: completed.value }),
    ...(completed.content === undefined ? {} : { content: completed.content }),
  };
}
