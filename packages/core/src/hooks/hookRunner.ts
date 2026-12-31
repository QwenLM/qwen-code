/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { holdTurnResourcesFor } from '../extension/turn-resource-work.js';
import {
  isPortableHook,
  portableInvocation,
} from '../extension/agent-plugins-v1/hooks.js';
import {
  portableInput,
  portableResult,
} from '../extension/agent-plugins-v1/hook-protocol.js';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  openSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import {
  EXEC_FORM_PROJECT_DIR_PLACEHOLDER,
  HookEventName,
  HookPhase,
  HooksConfigSource,
  HookType,
} from './types.js';
import {
  getCircuitBreakerKey,
  HookCircuitBreaker,
} from './hook-circuit-breaker.js';
import { resolveCommandHookTimeoutMs } from './hook-timeout.js';
import {
  resolveSessionExecutionPolicy,
  wrapCommandWithExecutionPolicy,
  type CommandExecutionPolicy,
} from '../services/shell-execution-policy.js';
import { applyHookOutputToInput } from './hook-sequential-input.js';
import {
  canonicalizeLazyWorktreePath,
  lazyWorktreePendingPath,
} from '../services/lazy-worktree-paths.js';
import { isLazyMaterializationPathTrusted } from '../config/lazy-materialization-trust.js';
import { blockOnFailure } from './hook-on-failure.js';
import type {
  HookConfig,
  HookInput,
  HookOutput,
  HookExecutionResult,
  CommandHookConfig,
  FunctionHookContext,
  PromptHookConfig,
} from './types.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { stripAnsiAndControl } from '../utils/textUtils.js';
import {
  escapeShellArg,
  getShellConfiguration,
  type ShellType,
  type ShellConfiguration,
} from '../utils/shell-utils.js';
import { HttpHookRunner } from './httpHookRunner.js';
import { FunctionHookRunner } from './functionHookRunner.js';
import { PromptHookRunner } from './promptHookRunner.js';
import { AsyncHookRegistry, generateHookId } from './asyncHookRegistry.js';
import type { Config } from '../config/config.js';
import { getShellContextEnvVars } from '../services/shellContextEnv.js';
import { sanitizeChildEnv } from '../utils/sanitize-child-env.js';
import { getJsInterpreterCommand } from '../utils/runtime-info.js';
import {
  HookCommandCgroup,
  HookCommandIsolationUnavailableError,
} from './hook-command-cgroup.js';

const debugLogger = createDebugLogger('TRUSTED_HOOKS');

/**
 * Maximum length for stdout/stderr output (1MB)
 * Prevents memory issues from unbounded output
 */
const MAX_OUTPUT_LENGTH = 1024 * 1024;

const HOOK_TERMINATE_GRACE_MS = 2000;
const HOOK_PROCESS_GROUP_POLL_MS = 50;
const HOOK_CHILD_CLOSE_WAIT_MS = 1000;
const activeHookCgroups = new Map<ChildProcess, HookCommandCgroup>();
const WINDOWS_TASKKILL_TIMEOUT_MS = 2000;
const WINDOWS_TASKKILL = `${process.env['SystemRoot'] || 'C:\\Windows'}\\System32\\taskkill.exe`;
const SURVIVING_HOOK_TIMEOUT_EXIT_CODE = 124;
const SURVIVING_HOOK_SUPERVISOR_GRACE_MS =
  HOOK_TERMINATE_GRACE_MS + HOOK_PROCESS_GROUP_POLL_MS * 2;

function resolveWindowsHookExecutable(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): string {
  if (/[\\/:]/.test(command)) return command;

  // Node's Windows spawn searches the hook's cwd before PATH for bare names.
  // Resolve to an explicit path so workspace contents do not take precedence.
  const pathKey = Object.keys(env)
    .sort()
    .find((key) => key.toUpperCase() === 'PATH');
  const searchPath = env[pathKey ?? 'PATH'] ?? process.env['PATH'] ?? '';
  // Only a quote at the start of a PATH entry can enclose a semicolon.
  const directories = searchPath.matchAll(
    /(?:^|;)((?:"[^"]*"|'[^']*')[^;]*|[^;]+)/g,
  );
  const base = command.endsWith('.') ? command : command + '.';
  const suffixed = [base + 'com', base + 'exe'];
  const names = /\..+/.test(command) ? [command, ...suffixed] : suffixed;
  for (const [, entry] of directories) {
    const directory = entry.replace(/^(['"])(.*)\1$/, '$2');
    if (!directory) continue;
    for (const name of names) {
      const candidate = win32.resolve(cwd, directory, name);
      try {
        if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
          return candidate;
        }
      } catch {
        // Continue searching if a PATH entry is inaccessible.
      }
    }
  }
  throw new Error(`Hook executable "${command}" was not found on PATH.`);
}

// An eval source works in both TypeScript development and the single-file CLI
// bundle without shipping a second executable asset beside the entry point.
const SURVIVING_HOOK_SUPERVISOR_SOURCE = String.raw`
'use strict';

const { execFile, spawn } = require('node:child_process');
const { closeSync, openSync, readFileSync, rmSync, writeSync } = require('node:fs');

const [inputPath, invocationPath, timeoutValue, graceValue] =
  process.argv.slice(1);
const timeout = Number(timeoutValue);
const grace = Number(graceValue);
const pollInterval = ${HOOK_PROCESS_GROUP_POLL_MS};
const timeoutExitCode = ${SURVIVING_HOOK_TIMEOUT_EXIT_CODE};
const signalExitCode = 143;
const statusFd = 3;
let hook;
let rootClosed = false;
let rootExitCode = 1;
let finished = false;
let terminationPromise;
let terminationExitCode;
let timeoutHandle;
let pollHandle;

const sendStatus = (status) => {
  try {
    writeSync(statusFd, status + '\n');
  } catch {}
};

const removeInput = () => {
  try {
    rmSync(inputPath, { force: true });
  } catch {}
};

const removeInvocation = () => {
  try {
    rmSync(invocationPath, { force: true });
  } catch {}
};

const signalGroup = (signal) => {
  if (!Number.isSafeInteger(hook?.pid) || hook.pid <= 1) return false;
  try {
    process.kill(-hook.pid, signal);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    try {
      hook.kill(signal);
    } catch {}
    return true;
  }
};

const groupAlive = () => {
  if (!Number.isSafeInteger(hook?.pid) || hook.pid <= 1) return false;
  if (process.platform === 'win32') return hook.exitCode === null;
  try {
    process.kill(-hook.pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
};

const waitForGroupExit = async () => {
  const deadline = Date.now() + grace;
  while (groupAlive() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, pollInterval));
  }
  return !groupAlive();
};

const terminateWindowsTree = () =>
  new Promise((resolve) => {
    if (!hook?.pid) {
      resolve();
      return;
    }
    const taskkill = ${JSON.stringify(WINDOWS_TASKKILL)};
    execFile(
      taskkill,
      ['/f', '/t', '/pid', String(hook.pid)],
      { windowsHide: true, timeout: ${WINDOWS_TASKKILL_TIMEOUT_MS} },
      () => {
        try {
          hook.kill('SIGKILL');
        } catch {}
        resolve();
      },
    );
  });

const terminate = () => {
  if (terminationPromise) return terminationPromise;
  terminationPromise = (async () => {
    if (process.platform === 'win32') {
      await terminateWindowsTree();
      return;
    }
    if (!signalGroup('SIGTERM')) return;
    if (await waitForGroupExit()) return;
    signalGroup('SIGKILL');
  })();
  return terminationPromise;
};

const exit = (code, outcome) => {
  if (finished) return;
  finished = true;
  clearTimeout(timeoutHandle);
  clearInterval(pollHandle);
  removeInput();
  removeInvocation();
  sendStatus('outcome:' + outcome);
  process.exit(code);
};

const handleTerminationSignal = () => {
  terminationExitCode ??= signalExitCode;
  void terminate().then(() => exit(terminationExitCode, 'terminated'));
};

for (const signal of ['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGTERM']) {
  process.on(signal, handleTerminationSignal);
}

let inputFd;
try {
  const { executable, args, originalNodeOptions } = JSON.parse(
    readFileSync(invocationPath, 'utf8'),
  );
  removeInvocation();
  inputFd = openSync(inputPath, 'r');
  const hookEnv = { ...process.env };
  if (originalNodeOptions === null) {
    delete hookEnv.NODE_OPTIONS;
  } else {
    hookEnv.NODE_OPTIONS = originalNodeOptions;
  }
  hook = spawn(executable, args, {
    cwd: process.cwd(),
    env: hookEnv,
    stdio: [inputFd, 'ignore', 'ignore'],
    shell: false,
    detached: process.platform !== 'win32',
  });
  sendStatus('pid:' + hook.pid);
  closeSync(inputFd);
  inputFd = undefined;
  removeInput();
} catch {
  if (inputFd !== undefined) {
    try {
      closeSync(inputFd);
    } catch {}
  }
  removeInput();
  exit(1, 'failed');
}

process.on('exit', () => {
  if (!finished && groupAlive()) signalGroup('SIGKILL');
});

hook.on('error', () => {
  void terminate().then(() => exit(1, 'failed'));
});
hook.on('close', (code) => {
  rootClosed = true;
  rootExitCode = code ?? 1;
});

pollHandle = setInterval(() => {
  if (terminationExitCode === undefined && rootClosed && !groupAlive()) {
    exit(rootExitCode, 'completed');
  }
}, pollInterval);

timeoutHandle = setTimeout(() => {
  terminationExitCode = timeoutExitCode;
  void terminate().then(() => exit(terminationExitCode, 'timed_out'));
}, timeout);
`;

const activePosixHookProcesses = new Set<ChildProcess>();
let parentExitCleanupRegistered = false;

/**
 * Exit code constants for hook execution
 */
const EXIT_CODE_SUCCESS = 0;
const EXIT_CODE_NON_BLOCKING_ERROR = 1;
const EXIT_CODE_COMMAND_NOT_FOUND_POSIX = 127;
const EXIT_CODE_COMMAND_NOT_FOUND_WINDOWS_CMD = 9009;
const MAX_REPORTED_MISSING_COMMANDS = 256;
const MAX_MISSING_COMMAND_DETAIL_LENGTH = 300;
const MAX_MISSING_COMMAND_NAME_LENGTH = 100;
const MAX_ASYNC_FAILURE_DETAIL_LENGTH = 500;

const MISSING_COMMAND_SOURCE_LABELS: Record<HooksConfigSource, string> = {
  [HooksConfigSource.Project]: 'project settings',
  [HooksConfigSource.User]: 'user settings',
  [HooksConfigSource.System]: 'system settings',
  [HooksConfigSource.Extensions]: 'extension hooks',
  [HooksConfigSource.Session]: 'session hooks',
};

function isCommandNotFoundExitCode(
  exitCode: number | null,
  shellType: ShellType | undefined,
): exitCode is number {
  return (
    exitCode === EXIT_CODE_COMMAND_NOT_FOUND_POSIX ||
    (shellType === 'cmd' &&
      exitCode === EXIT_CODE_COMMAND_NOT_FOUND_WINDOWS_CMD)
  );
}

function cleanSingleLine(text: string): string {
  return text
    .split(/\r\n|\r|\n/)
    .map((line) => stripAnsiAndControl(line.replace(/\t+/g, ' ')).trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateDetail(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }
  return `${text.slice(0, maxLength - 3)}...`;
}

function sanitizeSingleLineDetail(text: string, maxLength: number): string {
  return truncateDetail(cleanSingleLine(text), maxLength);
}

/**
 * Events whose plain-text stdout on a successful exit is handed to the model
 * as additional context, matching the events Claude Code promotes. Other
 * events keep converting plain text to a system message, even those whose
 * JSON `additionalContext` does reach the model (PostToolUse, SubagentStart,
 * ...), so a hook that merely prints a log line does not start injecting it
 * into tool results or subagent prompts.
 */
const PLAIN_TEXT_CONTEXT_EVENTS: ReadonlySet<HookEventName> = new Set([
  HookEventName.SessionStart,
  HookEventName.UserPromptSubmit,
  HookEventName.UserPromptExpansion,
  HookEventName.PreCompact,
]);

function canOutliveParent(event: HookEventName): boolean {
  return (
    event === HookEventName.MessageDisplay ||
    event === HookEventName.StopFailure ||
    event === HookEventName.SessionDelete
  );
}

function isNoSuchProcessError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ESRCH';
}

function signalProcessGroup(
  pid: number,
  signal: NodeJS.Signals,
): 'sent' | 'gone' | 'failed' {
  // Negating PID 1 broadcasts to every permitted process on POSIX.
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    debugLogger.warn(
      `Refusing ${signal} for hook process group ${pid}: not a safe integer greater than 1`,
    );
    return 'gone';
  }
  try {
    process.kill(-pid, signal);
    return 'sent';
  } catch (error) {
    if (isNoSuchProcessError(error)) {
      return 'gone';
    }
    debugLogger.warn(
      `Failed to send ${signal} to hook process group ${pid}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 'failed';
  }
}

function isProcessGroupAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return !isNoSuchProcessError(error);
  }
}

async function waitForProcessGroupExit(
  pid: number,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isProcessGroupAlive(pid)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return false;
    }
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(HOOK_PROCESS_GROUP_POLL_MS, remaining)),
    );
  }
  return true;
}

function killDirectChild(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    child.kill(signal);
  } catch {
    // The process already exited.
  }
}

function forceKillActivePosixHookProcesses(): void {
  for (const child of activePosixHookProcesses) {
    const unit = activeHookCgroups.get(child);
    if (unit) {
      killDirectChild(child, 'SIGKILL');
      try {
        unit.kill();
      } catch {
        // A failed cgroup cleanup cannot provide a drained receipt.
      }
      continue;
    }
    const pid = child.pid;
    if (!pid) {
      killDirectChild(child, 'SIGKILL');
      continue;
    }
    if (signalProcessGroup(pid, 'SIGKILL') === 'failed') {
      killDirectChild(child, 'SIGKILL');
    }
  }
}

function handleParentSignal(signal: NodeJS.Signals): void {
  forceKillActivePosixHookProcesses();
  if (
    process
      .listeners(signal)
      .some((listener) => listener !== handleParentSignal)
  ) {
    return;
  }

  process.removeListener(signal, handleParentSignal);
  process.kill(process.pid, signal);
}

function registerActivePosixHookProcess(child: ChildProcess): void {
  if (process.platform === 'win32' || !child.pid) {
    return;
  }
  activePosixHookProcesses.add(child);
  if (!parentExitCleanupRegistered) {
    process.on('exit', forceKillActivePosixHookProcesses);
    process.prependListener('SIGHUP', handleParentSignal);
    process.prependListener('SIGINT', handleParentSignal);
    process.prependListener('SIGQUIT', handleParentSignal);
    process.prependListener('SIGTERM', handleParentSignal);
    parentExitCleanupRegistered = true;
  }
}

function unregisterActivePosixHookProcess(child: ChildProcess): void {
  activeHookCgroups.delete(child);
  activePosixHookProcesses.delete(child);
  if (activePosixHookProcesses.size === 0 && parentExitCleanupRegistered) {
    process.removeListener('exit', forceKillActivePosixHookProcesses);
    process.removeListener('SIGHUP', handleParentSignal);
    process.removeListener('SIGINT', handleParentSignal);
    process.removeListener('SIGQUIT', handleParentSignal);
    process.removeListener('SIGTERM', handleParentSignal);
    parentExitCleanupRegistered = false;
  }
}

async function terminatePosixProcessGroup(
  pid: number,
  graceMs = HOOK_TERMINATE_GRACE_MS,
  signalFallback?: (signal: NodeJS.Signals) => void,
): Promise<void> {
  const termResult = signalProcessGroup(pid, 'SIGTERM');
  if (termResult === 'gone') {
    return;
  }
  if (termResult === 'failed') {
    signalFallback?.('SIGTERM');
  }

  if (await waitForProcessGroupExit(pid, graceMs)) {
    return;
  }

  debugLogger.debug(
    `Hook process group ${pid} did not exit within ${graceMs}ms after SIGTERM; escalating to SIGKILL`,
  );
  const killResult = signalProcessGroup(pid, 'SIGKILL');
  if (killResult === 'failed') {
    signalFallback?.('SIGKILL');
  }
}

async function terminatePosixHookProcessTree(
  child: ChildProcess,
  graceMs = HOOK_TERMINATE_GRACE_MS,
): Promise<void> {
  // executeCommandHook makes child.pid the process-group leader on POSIX.
  const pid = child.pid;
  if (!pid) {
    killDirectChild(child, 'SIGKILL');
    return;
  }

  await terminatePosixProcessGroup(pid, graceMs, (signal) =>
    killDirectChild(child, signal),
  );
}

/**
 * `taskkill /f /t` a pid, resolving to false when the kill did not land so the
 * caller can fall back. Windows has no process groups to signal, so the tree
 * walk is the only way to reach a hook's descendants.
 */
async function taskkillProcessTree(pid: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    try {
      execFile(
        WINDOWS_TASKKILL,
        ['/f', '/t', '/pid', pid.toString()],
        {
          windowsHide: true,
          timeout: WINDOWS_TASKKILL_TIMEOUT_MS,
        },
        (error) => {
          if (error) {
            debugLogger.warn(
              `taskkill failed for hook process tree ${pid}: ${error.message}`,
            );
            resolve(false);
            return;
          }
          resolve(true);
        },
      );
    } catch (error) {
      debugLogger.warn(
        `taskkill threw for hook process tree ${pid}: ${error instanceof Error ? error.message : String(error)}`,
      );
      resolve(false);
    }
  });
}

async function terminateWindowsHookProcessTree(
  child: ChildProcess,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const pid = child.pid;
  if (!pid) {
    killDirectChild(child, 'SIGKILL');
    return;
  }

  if (!(await taskkillProcessTree(pid))) {
    killDirectChild(child, 'SIGKILL');
  }
}

async function terminateHookProcessTree(
  child: ChildProcess,
  graceMs = HOOK_TERMINATE_GRACE_MS,
): Promise<void> {
  if (process.platform === 'win32') {
    await terminateWindowsHookProcessTree(child);
    return;
  }
  await terminatePosixHookProcessTree(child, graceMs);
}

/**
 * Tri-state `process.kill(pid, 0)` liveness probe for the surviving-hook
 * branch: alive on success or EPERM/EACCES (the process exists but cannot be
 * opened), gone on ESRCH, and unknown on any other errno, which establishes
 * nothing about the pid and must not be silently folded into either answer.
 * File-local on purpose: the shared `isPidAlive` deliberately exposes only
 * the binary answer, and this branch is the only caller that needs the
 * unknown case told apart.
 */
function probePidLiveness(
  pid: number,
): { state: 'alive' | 'gone' } | { state: 'unknown'; detail: string } {
  try {
    process.kill(pid, 0);
    return { state: 'alive' };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ESRCH') {
      return { state: 'gone' };
    }
    if (code === 'EPERM' || code === 'EACCES') {
      return { state: 'alive' };
    }
    return {
      state: 'unknown',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

async function terminateSurvivingHookProcessGroup(
  pid: number,
  graceMs = HOOK_TERMINATE_GRACE_MS,
): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    debugLogger.warn(
      `Skipping reap of surviving hook ${pid}: not a safe integer greater than 1`,
    );
    return;
  }
  if (process.platform === 'win32') {
    // The surviving hook runs under a detached supervisor, so the parent's own
    // `terminateHookProcessTree` on the supervisor may miss it: the supervisor
    // can already have exited (leaving the shell reparented and out of its
    // tree), or its taskkill can fail. Without this branch nothing on Windows
    // ever reaps the hook's cmd.exe tree. See #11303.
    //
    // The liveness probe is the #6067 guard: taskkill has no process-group
    // equivalent, so it must not be fired at a pid that has already exited and
    // may have been recycled onto an unrelated application. The tri-state
    // classification (`probePidLiveness`) tells an unexpected errno (host
    // memory or handle pressure, libuv's UV_UNKNOWN catch-all) apart from a
    // provably gone pid: both skip the reap, but the unknown case leaves the
    // hook's cmd.exe tree running, so it warns in the debug log (requires
    // --debug) rather than vanishing without a trace. The alive/gone decision
    // is unchanged from the shared `isPidAlive` helper — alive is exactly
    // success or EPERM/EACCES, anything else still skips.
    const probe = probePidLiveness(pid);
    if (probe.state === 'unknown') {
      debugLogger.warn(
        `Skipping reap of surviving hook ${pid}: liveness probe failed: ${probe.detail}`,
      );
    }
    if (probe.state !== 'alive') {
      return;
    }
    // `taskkillProcessTree` resolves false when execFile errors or when
    // taskkill exceeds WINDOWS_TASKKILL_TIMEOUT_MS — both reachable on a deep
    // tree or a locked-down System32. Dropping that boolean leaves the hook's
    // cmd.exe tree running with nothing else able to reap it, which is exactly
    // the leak this branch exists to close. Mirrors the fallback in
    // terminateWindowsHookProcessTree above.
    //
    // But taskkill also resolves false when the pid was ALREADY dead, and a
    // pid-based kill against a recycled pid is a collateral kill (the #6067
    // failure mode). Re-probe liveness before falling back so a dead pid is
    // never signalled directly. The re-probe shares the first probe's
    // tri-state classification: an unexpected errno still skips the fallback,
    // but warns in the debug log instead of vanishing silently.
    if (await taskkillProcessTree(pid)) {
      return;
    }
    const reprobe = probePidLiveness(pid);
    if (reprobe.state === 'unknown') {
      debugLogger.warn(
        `Skipping SIGKILL fallback for surviving hook ${pid}: liveness re-probe failed: ${reprobe.detail}`,
      );
    }
    if (reprobe.state !== 'alive') {
      return;
    }
    try {
      process.kill(pid, 'SIGKILL');
    } catch (error) {
      // ESRCH means the pid is already gone; anything else (EPERM from an
      // elevated or AV-protected hook) is a refused kill that must not
      // vanish silently while the tree keeps running.
      if (!isNoSuchProcessError(error)) {
        debugLogger.warn(
          `SIGKILL fallback failed for surviving hook ${pid}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    return;
  }

  await terminatePosixProcessGroup(pid, graceMs, (signal) => {
    try {
      process.kill(pid, signal);
    } catch {
      // The process already exited.
    }
  });
}

/**
 * A function hook receives its input by reference; a PreToolUse hook gets its
 * own copy so it can change the tool input only through its returned output.
 */
function isolatedHookInput(
  eventName: HookEventName,
  input: HookInput,
): HookInput {
  return eventName === HookEventName.PreToolUse
    ? structuredClone(input)
    : input;
}

function createSurvivingHookFile(kind: 'input' | 'invocation', data: unknown) {
  const path = join(
    tmpdir(),
    `qwen-hook-${kind}-${process.pid}-${randomUUID()}.json`,
  );
  const json = JSON.stringify(data);
  const fd = openSync(path, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, json, 'utf8');
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    rmSync(path, { force: true });
    throw error;
  }
  return path;
}

interface HookExecutionOptions {
  waitForProcessTree?: true;
  cgroupRoot?: string;
  environment?: NodeJS.ProcessEnv;
  trackHttpRequest?: true;
  httpRequestSignal?: AbortSignal;
  executionPolicy?: CommandExecutionPolicy;
}

/**
 * Hook runner that executes command, HTTP, function, and prompt hooks
 */
export class HookRunner {
  private readonly httpRunner: HttpHookRunner;
  private readonly functionRunner: FunctionHookRunner;
  private readonly promptRunner: PromptHookRunner | null;
  private readonly asyncRegistry: AsyncHookRegistry;
  private readonly circuitBreaker = new HookCircuitBreaker();
  private readonly reportedMissingCommands = new Set<string>();
  private readonly config?: Config;
  private missingCommandWarningEpoch = 0;

  constructor(
    allowedHttpUrls?: string[],
    config?: Config,
    allowPrivateNetworkHooks = config?.getAllowPrivateNetworkHooks(),
  ) {
    this.config = config;
    this.httpRunner = new HttpHookRunner(
      allowedHttpUrls,
      allowPrivateNetworkHooks,
    );
    this.functionRunner = new FunctionHookRunner();
    this.promptRunner = config ? new PromptHookRunner(config) : null;
    this.asyncRegistry = new AsyncHookRegistry({
      getSessionId: config ? () => config.getSessionId() : undefined,
    });
  }

  /**
   * Clear deduplicated missing-command warnings (e.g., after hook config reload).
   */
  resetMissingCommandWarnings(): void {
    this.reportedMissingCommands.clear();
    this.missingCommandWarningEpoch += 1;
  }

  /**
   * Get the async hook registry
   */
  getAsyncRegistry(): AsyncHookRegistry {
    return this.asyncRegistry;
  }

  /** Session-scoped auto-mute state for non-blocking command/http hooks. */
  getCircuitBreaker(): HookCircuitBreaker {
    return this.circuitBreaker;
  }

  /**
   * Update allowed HTTP URLs
   */
  updateAllowedHttpUrls(allowedUrls: string[]): void {
    this.httpRunner.updateAllowedUrls(allowedUrls);
  }

  hasExecutedOnce(hookConfig: HookConfig, eventName: HookEventName): boolean {
    return (
      hookConfig.type === HookType.Http &&
      this.httpRunner.hasExecutedOnce(hookConfig, eventName)
    );
  }

  resetOnceHooks(): void {
    this.httpRunner.resetOnceHooks();
  }

  /**
   * Execute a single hook
   * @param hookConfig Hook configuration
   * @param eventName Event name
   * @param input Hook input
   * @param contextOrSignal Optional context (for function hooks) or AbortSignal
   */
  async executeHook(
    hookConfig: HookConfig,
    eventName: HookEventName,
    input: HookInput,
    contextOrSignal?: FunctionHookContext | AbortSignal,
    options?: HookExecutionOptions,
  ): Promise<HookExecutionResult> {
    const phase =
      'phase' in input && input.phase === HookPhase.PostWrite
        ? HookPhase.PostWrite
        : undefined;
    const breakerKey = getCircuitBreakerKey(hookConfig, eventName);
    if (this.circuitBreaker.isMuted(breakerKey, hookConfig, eventName)) {
      const label =
        hookConfig.type === HookType.Command
          ? this.getMissingCommandLabel(hookConfig)
          : hookConfig.name || hookConfig.type;
      debugLogger.debug(
        `Hook ${label} is auto-muted for this session; skipping execution for ${eventName}`,
      );
      return {
        hookConfig,
        eventName,
        success: true,
        outcome: 'success',
        duration: 0,
      };
    }
    const result = blockOnFailure(
      await this.runHook(
        hookConfig,
        eventName,
        input,
        contextOrSignal,
        options,
      ),
      phase,
    );
    // An async launch reports success at spawn time; its real outcome is
    // recorded when the background execution completes.
    if (!result.isAsync) {
      this.circuitBreaker.recordOutcome(breakerKey, hookConfig, result);
    }
    return result;
  }

  private async runHook(
    hookConfig: HookConfig,
    eventName: HookEventName,
    input: HookInput,
    contextOrSignal?: FunctionHookContext | AbortSignal,
    options?: HookExecutionOptions,
  ): Promise<HookExecutionResult> {
    const startTime = Date.now();

    // Extract signal from context or use directly
    const signal =
      contextOrSignal && 'aborted' in contextOrSignal
        ? contextOrSignal
        : contextOrSignal?.signal;

    // Check if already aborted before starting
    if (signal?.aborted) {
      return this.cancelledResult(hookConfig, eventName);
    }

    try {
      const checkoutExempt =
        hookConfig.type !== HookType.Command ||
        hookConfig.requiresCheckout === false;
      if (!checkoutExempt) {
        let canonicalCwd: string | undefined;
        if (canOutliveParent(eventName)) {
          // The parent may exit immediately after dispatch. Hand off a ready
          // checkout to the supervisor before yielding to the event loop.
          try {
            canonicalCwd = realpathSync.native(input.cwd);
          } catch {
            // A deferred directory may only have an existing ancestor.
          }
        }
        canonicalCwd ??= await canonicalizeLazyWorktreePath(input.cwd);
        const pending = canonicalCwd
          ? lazyWorktreePendingPath(canonicalCwd)
          : undefined;
        if (
          canonicalCwd &&
          pending &&
          existsSync(pending) &&
          (!this.config ||
            isLazyMaterializationPathTrusted(this.config, canonicalCwd))
        ) {
          const { materializeLazyWorktree } = await import(
            '../services/lazy-worktree.js'
          );
          if (signal?.aborted) {
            return this.cancelledResult(hookConfig, eventName);
          }
          try {
            await materializeLazyWorktree(canonicalCwd, signal);
          } catch (error) {
            if (signal?.aborted) {
              return this.cancelledResult(hookConfig, eventName);
            }
            throw error;
          }
        }
        // Resolving the cwd also yields for ordinary, fully checked out projects.
        if (signal?.aborted) {
          return this.cancelledResult(hookConfig, eventName);
        }
      }
      // Check if this is an async command hook
      if (this.isAsyncHook(hookConfig)) {
        // Awaited so a rejection lands in the catch below: executeHook never
        // throws, and the caller's onHookEnd always runs.
        return await this.executeAsyncHook(
          hookConfig as CommandHookConfig,
          eventName,
          input,
          signal,
          options?.executionPolicy,
        );
      }

      // Route to appropriate runner based on hook type
      switch (hookConfig.type) {
        case HookType.Command:
          return await this.executeCommandHook(
            hookConfig,
            eventName,
            input,
            startTime,
            signal,
            options,
          );
        case HookType.Http:
          return await this.httpRunner.execute(
            hookConfig,
            eventName,
            input,
            signal,
            options?.trackHttpRequest,
            options?.httpRequestSignal,
          );
        case HookType.Function: {
          // Function hooks accept context, not just signal
          const functionContext =
            contextOrSignal && !('aborted' in contextOrSignal)
              ? contextOrSignal
              : { signal };
          return await this.functionRunner.execute(
            hookConfig,
            eventName,
            input,
            functionContext,
          );
        }
        case HookType.Prompt: {
          // Prompt hooks require Config for LLM access
          if (!this.promptRunner) {
            throw new Error(
              'Prompt hook requires Config to be provided to HookRunner',
            );
          }
          return await this.promptRunner.execute(
            hookConfig as PromptHookConfig,
            eventName,
            input,
            signal,
          );
        }
        default:
          throw new Error(
            `Unknown hook type: ${(hookConfig as HookConfig).type}`,
          );
      }
    } catch (error) {
      const duration = Date.now() - startTime;
      const hookId = this.getHookId(hookConfig);
      const errorMessage = `Hook execution failed for event '${eventName}' (hook: ${hookId}): ${error}`;
      debugLogger.warn(`Hook execution error (non-fatal): ${errorMessage}`);

      return {
        hookConfig,
        eventName,
        success: false,
        outcome: 'non_blocking_error',
        error: error instanceof Error ? error : new Error(errorMessage),
        duration,
      };
    }
  }

  /**
   * Check if a hook should be executed asynchronously
   */
  private cancelledResult(
    hookConfig: HookConfig,
    eventName: HookEventName,
  ): HookExecutionResult {
    return {
      hookConfig,
      eventName,
      success: false,
      outcome: 'cancelled',
      error: new Error(
        `Hook execution cancelled (aborted): ${this.getHookId(hookConfig)}`,
      ),
      duration: 0,
    };
  }

  private isAsyncHook(hookConfig: HookConfig): boolean {
    return hookConfig.type === HookType.Command && hookConfig.async === true;
  }

  /**
   * Get a unique identifier for a hook
   */
  private getHookId(hookConfig: HookConfig): string {
    if (hookConfig.name) {
      return hookConfig.name;
    }
    switch (hookConfig.type) {
      case HookType.Command:
        return hookConfig.command || 'unknown-command';
      case HookType.Http:
        return hookConfig.url || 'unknown-url';
      case HookType.Function:
        return hookConfig.id || 'unknown-function';
      case HookType.Prompt:
        return 'prompt-hook';
      default:
        return 'unknown';
    }
  }

  /**
   * Get shell configuration for a hook, respecting hookConfig.shell override
   */
  private getShellConfigForHook(
    hookConfig: CommandHookConfig,
  ): ShellConfiguration {
    const globalConfig = getShellConfiguration();

    // If hook specifies a shell, use it
    if (hookConfig.shell) {
      const shellType: ShellType =
        hookConfig.shell === 'powershell' ? 'powershell' : 'bash';

      // Return configuration for the specified shell type
      if (shellType === 'powershell') {
        return {
          shell: 'powershell',
          executable: 'powershell',
          argsPrefix: ['-Command'],
        };
      }

      // For bash, use global config's executable path or fallback
      return {
        shell: 'bash',
        executable:
          globalConfig.shell === 'bash' ? globalConfig.executable : 'bash',
        argsPrefix: ['-c'],
      };
    }

    // Use global configuration
    return globalConfig;
  }

  private getMissingCommandDedupKey(
    hookConfig: CommandHookConfig,
    eventName: HookEventName,
    input: HookInput,
    shellType: ShellType,
    mode: 'sync' | 'async',
  ): string {
    const envEntries = hookConfig.env
      ? Object.entries(hookConfig.env)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => `${k}=${v ?? ''}`)
          .join('\0')
      : '';
    return [
      input.session_id,
      eventName,
      mode,
      hookConfig.source ?? '',
      hookConfig.onFailure ?? '',
      shellType,
      input.cwd,
      hookConfig.name ?? '',
      hookConfig.command,
      envEntries,
    ].join('\0');
  }

  private recordReportedMissingCommand(key: string): boolean {
    const alreadyReported = this.reportedMissingCommands.has(key);
    if (
      !alreadyReported &&
      this.reportedMissingCommands.size >= MAX_REPORTED_MISSING_COMMANDS
    ) {
      const oldestKey = this.reportedMissingCommands.values().next().value;
      if (oldestKey !== undefined) {
        this.reportedMissingCommands.delete(oldestKey);
      }
    }
    this.reportedMissingCommands.add(key);
    return alreadyReported;
  }

  private getMissingCommandLabel(hookConfig: CommandHookConfig): string {
    const safeName = hookConfig.name
      ? sanitizeSingleLineDetail(
          hookConfig.name,
          MAX_MISSING_COMMAND_NAME_LENGTH,
        )
      : '';
    return safeName ? `Hook "${safeName}"` : 'Command hook';
  }

  private buildMissingCommandOutput(
    eventName: HookEventName,
    hookConfig: CommandHookConfig,
    stderrText: string,
  ): HookOutput {
    const sourceText = hookConfig.source
      ? MISSING_COMMAND_SOURCE_LABELS[hookConfig.source]
      : undefined;
    const sourceLabel = sourceText ? `, ${sourceText}` : '';
    const sanitizedStderr = sanitizeSingleLineDetail(
      stderrText,
      MAX_MISSING_COMMAND_DETAIL_LENGTH,
    );
    // Avoid quoting hookConfig.command directly when stderr is empty because
    // settings may resolve inline secrets into the command string.
    const label = this.getMissingCommandLabel(hookConfig);
    const detail = sanitizedStderr || `${label} exited with command-not-found`;
    return {
      decision: 'allow',
      reason: `Non-blocking error: ${sanitizedStderr || label}`,
      systemMessage: `Warning: Hook command not found (${eventName}${sourceLabel}): ${detail} — check or remove this hook in your hooks configuration.`,
    };
  }

  /**
   * Execute a command hook asynchronously (non-blocking)
   */
  private async executeAsyncHook(
    hookConfig: CommandHookConfig,
    eventName: HookEventName,
    input: HookInput,
    signal?: AbortSignal,
    executionPolicy?: CommandExecutionPolicy,
  ): Promise<HookExecutionResult> {
    const hookId = generateHookId();
    const hookName = hookConfig.name || hookConfig.command || 'async-hook';

    // Check concurrency limit before registering
    if (!this.asyncRegistry.canAcceptMore()) {
      debugLogger.warn(
        `Async hook rejected due to concurrency limit: ${hookName}`,
      );
      return {
        hookConfig,
        eventName,
        success: false,
        outcome: 'non_blocking_error',
        duration: 0,
        isAsync: true,
        error: new Error(
          'Async hook rejected: too many concurrent async hooks running',
        ),
        output: { continue: true }, // Non-blocking, continue execution
      };
    }

    // Register in async registry
    const registeredId = this.asyncRegistry.register({
      hookId,
      hookName,
      dedupKey: getCircuitBreakerKey(hookConfig, eventName),
      hookEvent: eventName,
      sessionId: input.session_id,
      startTime: Date.now(),
      timeout: resolveCommandHookTimeoutMs(hookConfig.timeout, hookName),
      stdout: '',
      stderr: '',
    });

    // Double-check registration succeeded (race condition protection)
    if (!registeredId) {
      debugLogger.warn(
        `Async hook registration failed due to concurrency limit: ${hookName}`,
      );
      return {
        hookConfig,
        eventName,
        success: false,
        outcome: 'non_blocking_error',
        duration: 0,
        isAsync: true,
        error: new Error(
          'Async hook rejected: too many concurrent async hooks running',
        ),
        output: { continue: true },
      };
    }

    // Execute in background with proper error handling
    holdTurnResourcesFor(
      this.executeCommandHookInBackground(
        hookConfig,
        eventName,
        input,
        hookId,
        signal,
        executionPolicy,
      ),
    ).catch((error) => {
      // This catch handles any unexpected errors that escape the try-catch in executeCommandHookInBackground
      debugLogger.error(
        `Unexpected error in async hook background execution: ${hookId} (${hookName}): ${error instanceof Error ? error.message : String(error)}`,
      );
      // Ensure the hook is marked as failed in the registry
      try {
        this.asyncRegistry.fail(
          hookId,
          error instanceof Error
            ? error
            : new Error(`Unexpected error: ${String(error)}`),
        );
      } catch (registryError) {
        // Registry operation failed, log but don't throw
        debugLogger.error(
          `Failed to update async registry for hook ${hookId}: ${registryError}`,
        );
      }
    });

    // Return immediately with success
    debugLogger.debug(`Started async hook: ${hookId} (${hookName})`);
    return {
      hookConfig,
      eventName,
      success: true,
      outcome: 'success',
      duration: 0,
      isAsync: true,
      output: { continue: true },
    };
  }

  /**
   * Execute a command hook in the background
   */
  private async executeCommandHookInBackground(
    hookConfig: CommandHookConfig,
    eventName: HookEventName,
    input: HookInput,
    hookId: string,
    signal?: AbortSignal,
    executionPolicy?: CommandExecutionPolicy,
  ): Promise<void> {
    const hookName = hookConfig.name || hookConfig.command || 'async-hook';

    try {
      debugLogger.debug(`Executing async hook in background: ${hookId}`);

      let suppressedDuplicateMissingCommand = false;
      const result = await this.executeCommandHook(
        hookConfig,
        eventName,
        input,
        Date.now(),
        signal,
        {
          asyncMode: true,
          ...(executionPolicy ? { executionPolicy } : {}),
          onSuppressedMissingCommand: () => {
            suppressedDuplicateMissingCommand = true;
          },
        },
      );

      // Update registry with result
      const breakerKey = getCircuitBreakerKey(hookConfig, eventName);
      if (result.success) {
        this.asyncRegistry.updateOutput(hookId, result.stdout, result.stderr);
        this.asyncRegistry.complete(hookId, result.output);
        this.circuitBreaker.recordSuccess(breakerKey);
        debugLogger.debug(
          `Async hook completed successfully: ${hookId} (${hookName})`,
        );
      } else if (suppressedDuplicateMissingCommand) {
        this.circuitBreaker.recordOutcome(breakerKey, hookConfig, result);
        this.asyncRegistry.discard(hookId);
        debugLogger.debug(
          `Suppressed repeated missing-command async hook failure: ${hookId} (${this.getMissingCommandLabel(hookConfig)})`,
        );
      } else {
        const systemMessage =
          typeof result.output?.systemMessage === 'string'
            ? truncateDetail(
                cleanSingleLine(result.output.systemMessage).replace(
                  /^Warning:\s*/,
                  '',
                ),
                MAX_ASYNC_FAILURE_DETAIL_LENGTH,
              )
            : '';
        const sanitizedStderr = result.stderr
          ? sanitizeSingleLineDetail(
              result.stderr,
              MAX_ASYNC_FAILURE_DETAIL_LENGTH,
            )
          : '';
        const sanitizedStdout = result.stdout
          ? sanitizeSingleLineDetail(
              result.stdout,
              MAX_ASYNC_FAILURE_DETAIL_LENGTH,
            )
          : '';
        const failureDetail =
          systemMessage ||
          sanitizedStderr ||
          sanitizedStdout ||
          (result.exitCode !== undefined && result.exitCode >= 0
            ? `Hook exited with code ${result.exitCode}`
            : 'Unknown error');
        const error = result.error || new Error(failureDetail);
        this.circuitBreaker.recordOutcome(breakerKey, hookConfig, {
          ...result,
          error,
        });
        this.asyncRegistry.fail(hookId, error);
        debugLogger.warn(
          `Async hook failed: ${hookId} (${hookName}): ${error.message}`,
        );
      }
    } catch (error) {
      const errorObj =
        error instanceof Error ? error : new Error(String(error));
      this.circuitBreaker.recordFailure(
        getCircuitBreakerKey(hookConfig, eventName),
        hookConfig,
        {
          hookConfig,
          eventName,
          success: false,
          outcome: 'non_blocking_error',
          error: errorObj,
          duration: 0,
        },
      );
      this.asyncRegistry.fail(hookId, errorObj);
      debugLogger.error(
        `Async hook threw exception: ${hookId} (${hookName}): ${errorObj.message}`,
      );
      // Re-throw to be caught by the .catch() in executeAsyncHook
      throw error;
    }
  }

  /**
   * Execute multiple hooks in parallel
   * @param context Optional function hook context (messages, toolUseID)
   */
  async executeHooksParallel(
    hookConfigs: HookConfig[],
    eventName: HookEventName,
    input: HookInput,
    onHookStart?: (config: HookConfig, index: number) => void,
    onHookEnd?: (
      config: HookConfig,
      result: HookExecutionResult,
      index: number,
    ) => void,
    signal?: AbortSignal,
    context?: FunctionHookContext,
  ): Promise<HookExecutionResult[]> {
    const promises = hookConfigs.map(async (config, index) => {
      onHookStart?.(config, index);
      const result = await this.executeHook(
        config,
        eventName,
        isolatedHookInput(eventName, input),
        { ...context, signal },
      );
      onHookEnd?.(config, result, index);
      return result;
    });

    return Promise.all(promises);
  }

  /**
   * Execute multiple hooks sequentially
   * @param context Optional function hook context (messages, toolUseID)
   */
  async executeHooksSequential(
    hookConfigs: HookConfig[],
    eventName: HookEventName,
    input: HookInput,
    onHookStart?: (config: HookConfig, index: number) => void,
    onHookEnd?: (
      config: HookConfig,
      result: HookExecutionResult,
      index: number,
    ) => void,
    signal?: AbortSignal,
    context?: FunctionHookContext,
    shouldRun?: (
      config: HookConfig,
      input: HookInput,
    ) => boolean | Promise<boolean>,
  ): Promise<HookExecutionResult[]> {
    const results: HookExecutionResult[] = [];
    let currentInput = input;

    for (let i = 0; i < hookConfigs.length; i++) {
      // Check if aborted before each hook
      if (signal?.aborted) {
        break;
      }
      const config = hookConfigs[i];
      if (shouldRun) {
        const matches = await shouldRun(config, currentInput);
        if (signal?.aborted) break;
        if (!matches) continue;
      }
      onHookStart?.(config, i);
      const result = await this.executeHook(
        config,
        eventName,
        isolatedHookInput(eventName, currentInput),
        { ...context, signal },
      );
      onHookEnd?.(config, result, i);
      results.push(result);

      // If the hook succeeded and has output, use it to modify the input for the next hook
      if (result.success && result.output) {
        currentInput = applyHookOutputToInput(
          currentInput,
          result.output,
          eventName,
        );
      }
    }

    return results;
  }

  /**
   * Execute a command hook
   * @param hookConfig Hook configuration
   * @param eventName Event name
   * @param input Hook input
   * @param startTime Start time for duration calculation
   * @param signal Optional AbortSignal to cancel hook execution
   */
  private async executeCommandHook(
    hookConfig: CommandHookConfig,
    eventName: HookEventName,
    input: HookInput,
    startTime: number,
    signal?: AbortSignal,
    options?: {
      waitForProcessTree?: true;
      cgroupRoot?: string;
      environment?: NodeJS.ProcessEnv;
      trackHttpRequest?: true;
      asyncMode?: boolean;
      onSuppressedMissingCommand?: () => void;
      executionPolicy?: CommandExecutionPolicy;
    },
  ): Promise<HookExecutionResult> {
    const timeout = resolveCommandHookTimeoutMs(
      hookConfig.timeout,
      hookConfig.name || hookConfig.command,
    );

    return new Promise((resolve) => {
      if (!hookConfig.command) {
        const errorMessage = 'Command hook missing command';
        debugLogger.warn(
          `Hook configuration error (non-fatal): ${errorMessage}`,
        );
        resolve({
          hookConfig,
          eventName,
          success: false,
          error: new Error(errorMessage),
          duration: Date.now() - startTime,
        });
        return;
      }

      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let aborted = false;
      let settled = false;
      let terminationPromise: Promise<void> | undefined;
      let childClosed = false;
      let processTreeDrained = false;
      let survivingHookPid: number | undefined;
      let survivingHookOutcome:
        | 'completed'
        | 'timed_out'
        | 'terminated'
        | 'failed'
        | undefined;
      let supervisorStatusBuffer = '';
      let resolveChildClosed: () => void;
      const childClosedPromise = new Promise<void>((resolve) => {
        resolveChildClosed = resolve;
      });
      let resolveSupervisorStarted = () => {};
      const supervisorStartedPromise = new Promise<void>((resolve) => {
        resolveSupervisorStarted = resolve;
      });

      const consumeSupervisorStatusLine = (line: string) => {
        if (line.startsWith('pid:')) {
          const pid = Number(line.slice('pid:'.length));
          if (Number.isSafeInteger(pid) && pid > 0) {
            survivingHookPid = pid;
            resolveSupervisorStarted();
          }
          return;
        }
        if (!line.startsWith('outcome:')) {
          return;
        }
        const outcome = line.slice('outcome:'.length);
        switch (outcome) {
          case 'completed':
          case 'timed_out':
          case 'terminated':
          case 'failed':
            survivingHookOutcome = outcome;
            break;
          default:
            break;
        }
      };

      const consumeSupervisorStatus = (data: Buffer) => {
        supervisorStatusBuffer += data.toString();
        let newlineIndex = supervisorStatusBuffer.indexOf('\n');
        while (newlineIndex !== -1) {
          consumeSupervisorStatusLine(
            supervisorStatusBuffer.slice(0, newlineIndex),
          );
          supervisorStatusBuffer = supervisorStatusBuffer.slice(
            newlineIndex + 1,
          );
          newlineIndex = supervisorStatusBuffer.indexOf('\n');
        }
      };

      const shellType =
        hookConfig.args === undefined
          ? this.getShellConfigForHook(hookConfig).shell
          : undefined;
      const warningEpoch = this.missingCommandWarningEpoch;
      const missingCommandDedupKey =
        shellType !== undefined
          ? this.getMissingCommandDedupKey(
              hookConfig,
              eventName,
              input,
              shellType,
              options?.asyncMode ? 'async' : 'sync',
            )
          : undefined;
      const {
        executable,
        args,
        env,
        cwd = input.cwd,
      } = this.commandInvocation(hookConfig, input, options?.environment);
      const portable = isPortableHook(hookConfig);
      let chunks: Buffer[] | undefined = portable ? [] : undefined;
      let bytes = 0;

      const survivesParentExit =
        !options?.waitForProcessTree && canOutliveParent(eventName);

      // Evaluate and apply executionPolicy BEFORE allocating a cgroup so a
      // fail-closed policy error (e.g. invalid env config or missing bwrap)
      // never leaks a cgroup or leaves `processTreeDrained` indeterminate.
      let wrappedCommand: ReturnType<typeof wrapCommandWithExecutionPolicy>;
      try {
        const shellConfig = this.config?.getShellExecutionConfig?.();
        const effectiveExecutionPolicy = resolveSessionExecutionPolicy(
          options?.executionPolicy ?? shellConfig?.executionPolicy,
          shellConfig?.sessionRoot ?? this.config?.getTargetDir?.(),
        );
        wrappedCommand = wrapCommandWithExecutionPolicy(
          {
            executable,
            args,
            cwd,
            env,
          },
          effectiveExecutionPolicy,
        );
      } catch (error) {
        resolveSupervisorStarted();
        resolve({
          hookConfig,
          eventName,
          success: false,
          outcome: 'non_blocking_error',
          error: error instanceof Error ? error : new Error(String(error)),
          processTreeDrained: true,
          duration: Date.now() - startTime,
        });
        return;
      }

      let processUnit: HookCommandCgroup | undefined;
      if (options?.waitForProcessTree) {
        try {
          processUnit = HookCommandCgroup.create(options.cgroupRoot);
        } catch {
          resolve({
            hookConfig,
            eventName,
            success: false,
            outcome: 'non_blocking_error',
            error: new HookCommandIsolationUnavailableError(),
            processTreeDrained: true,
            duration: Date.now() - startTime,
          });
          return;
        }
      }
      let isolationUnavailable = false;

      let parentIndependentInputPath: string | undefined;
      let parentIndependentInvocationPath: string | undefined;
      const removeParentIndependentFiles = () => {
        if (parentIndependentInputPath) {
          rmSync(parentIndependentInputPath, { force: true });
          parentIndependentInputPath = undefined;
        }
        if (parentIndependentInvocationPath) {
          rmSync(parentIndependentInvocationPath, { force: true });
          parentIndependentInvocationPath = undefined;
        }
      };
      let child: ChildProcess;
      if (survivesParentExit) {
        const supervisorEnv = { ...wrappedCommand.env };
        delete supervisorEnv['NODE_OPTIONS'];
        try {
          parentIndependentInputPath = createSurvivingHookFile('input', input);
          parentIndependentInvocationPath = createSurvivingHookFile(
            'invocation',
            {
              executable: wrappedCommand.executable,
              args: wrappedCommand.args,
              originalNodeOptions: wrappedCommand.env['NODE_OPTIONS'] ?? null,
            },
          );
          child = spawn(
            getJsInterpreterCommand(import.meta.url).command,
            [
              '--input-type=commonjs',
              '--eval',
              SURVIVING_HOOK_SUPERVISOR_SOURCE,
              parentIndependentInputPath,
              parentIndependentInvocationPath,
              String(timeout),
              String(HOOK_TERMINATE_GRACE_MS),
            ],
            {
              env: supervisorEnv,
              cwd,
              stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
              shell: false,
              detached: true,
            },
          );
          const statusStream = child.stdio?.[3] as
            | (NodeJS.ReadableStream & { unref?: () => void })
            | null
            | undefined;
          if (statusStream) {
            statusStream.on('data', consumeSupervisorStatus);
            statusStream.on('error', resolveSupervisorStarted);
            statusStream.unref?.();
          } else {
            resolveSupervisorStarted();
          }
          child.unref();
        } catch (error) {
          removeParentIndependentFiles();
          throw error;
        }
      } else {
        resolveSupervisorStarted();
        const launch = processUnit?.launch(
          wrappedCommand.executable,
          wrappedCommand.args,
          wrappedCommand.env,
          {
            reapOnParentExit: true,
          },
        );
        child = spawn(
          launch?.executable ?? wrappedCommand.executable,
          launch?.args ?? wrappedCommand.args,
          {
            env: launch?.env ?? wrappedCommand.env,
            cwd,
            stdio: processUnit
              ? ['pipe', 'pipe', 'pipe', 'pipe']
              : ['pipe', 'pipe', 'pipe'],
            shell: false,
            // Own a process group for legacy cancellation.
            detached: process.platform !== 'win32',
            // Give the child a windowless console, so a hook command that hides
            // its own window cannot minimize the terminal hosting the session.
            windowsHide: process.platform === 'win32',
          },
        );
        if (processUnit) {
          let status = '';
          child.stdio[3]?.on('data', (data: Buffer) => {
            status += data.toString();
            isolationUnavailable = status.includes('unavailable\n');
          });
          activeHookCgroups.set(child, processUnit);
        }
      }
      if (!survivesParentExit) {
        registerActivePosixHookProcess(child);
      }

      let abortListenerAttached = false;
      let timeoutHandle: NodeJS.Timeout | undefined;

      const cleanup = () => {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
        }
        removeParentIndependentFiles();
        if (
          !survivesParentExit &&
          (!options?.waitForProcessTree || processTreeDrained)
        ) {
          unregisterActivePosixHookProcess(child);
        }
        if (processTreeDrained) {
          try {
            processUnit?.remove();
          } catch {
            debugLogger.warn('Failed to remove an empty hook cgroup');
          }
        }
        if (child.pid) {
          try {
            processUnit?.removeReaper(child.pid);
          } catch {
            // The launcher may still be resident; the worker-start sweep
            // owns the leftover sibling unit.
          }
        }
        if (signal && abortListenerAttached) {
          signal.removeEventListener('abort', abortHandler);
          abortListenerAttached = false;
        }
      };

      const finish = (result: HookExecutionResult) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(
          options?.waitForProcessTree
            ? { ...result, processTreeDrained }
            : result,
        );
      };

      const finishCancellation = async () => {
        try {
          await terminationPromise;
        } catch (error) {
          debugLogger.warn(
            `Unexpected hook process tree cleanup failure: ${error instanceof Error ? error.message : String(error)}`,
          );
        }

        if (!childClosed) {
          await new Promise<void>((resolve) => {
            const closeWaitHandle = setTimeout(
              resolve,
              HOOK_CHILD_CLOSE_WAIT_MS,
            );
            void childClosedPromise.then(() => {
              clearTimeout(closeWaitHandle);
              resolve();
            });
          });
        }

        if (!childClosed) {
          debugLogger.debug(
            `Hook process ${child.pid ?? 'unknown'} did not close within ${HOOK_CHILD_CLOSE_WAIT_MS}ms after cancellation; destroying streams`,
          );
          child.stdin?.destroy();
          child.stdout?.destroy();
          child.stderr?.destroy();
        }

        if (processUnit) {
          processTreeDrained =
            childClosed &&
            (await processUnit.waitForEmpty(HOOK_CHILD_CLOSE_WAIT_MS));
        }
        const duration = Date.now() - startTime;
        finish({
          hookConfig,
          eventName,
          success: false,
          outcome: aborted ? 'cancelled' : 'timeout',
          error: new Error(
            aborted
              ? 'Hook execution cancelled (aborted)'
              : `Hook timed out after ${timeout / 1000}s`,
          ),
          stdout,
          stderr,
          duration,
        });
      };

      const startTermination = () => {
        if (!terminationPromise) {
          const childTermination = processUnit
            ? (async () => {
                // A launcher neither the unit nor its reaper sibling covers
                // yet cannot be stopped by the unit's signals; stop it
                // before it can join and spawn. Once covered, it must
                // survive the SIGTERM sweep so its parent-death reaper
                // covers a worker death during the grace period.
                if (!child.pid || !processUnit.covers(child.pid)) {
                  killDirectChild(child, 'SIGKILL');
                }
                await processUnit.terminate(HOOK_TERMINATE_GRACE_MS);
                killDirectChild(child, 'SIGKILL');
              })()
            : terminateHookProcessTree(
                child,
                survivesParentExit
                  ? SURVIVING_HOOK_SUPERVISOR_GRACE_MS
                  : HOOK_TERMINATE_GRACE_MS,
              );
          terminationPromise = survivesParentExit
            ? Promise.all([
                childTermination,
                (async () => {
                  await supervisorStartedPromise;
                  if (survivingHookPid) {
                    await terminateSurvivingHookProcessGroup(survivingHookPid);
                  }
                })(),
              ]).then(() => undefined)
            : childTermination;
          void finishCancellation();
        }
      };

      if (!survivesParentExit) {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          startTermination();
        }, timeout);
      }

      // Set up abort handler
      const abortHandler = () => {
        aborted = true;
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
        }
        startTermination();
      };

      if (signal) {
        if (signal.aborted) {
          abortHandler();
        } else {
          signal.addEventListener('abort', abortHandler, { once: true });
          abortListenerAttached = true;
        }
      }

      // Send input to stdin
      if (child.stdin) {
        child.stdin.on('error', (err: NodeJS.ErrnoException) => {
          // Ignore EPIPE errors which happen when the child process closes stdin early
          if (err.code !== 'EPIPE') {
            debugLogger.debug(`Hook stdin error: ${err}`);
          }
        });

        // Wrap write operations in try-catch to handle synchronous EPIPE errors
        // that occur when the child process exits before we finish writing
        try {
          child.stdin.write(
            JSON.stringify(portable ? portableInput(input) : input),
          );
          child.stdin.end();
        } catch (err) {
          // Ignore EPIPE errors which happen when the child process closes stdin early
          if (err instanceof Error && 'code' in err && err.code !== 'EPIPE') {
            debugLogger.debug(`Hook stdin write error: ${err}`);
          }
        }
      }

      // Collect stdout
      child.stdout?.on('data', (data: Buffer) => {
        if (portable) {
          bytes += data.length;
          if (bytes > MAX_OUTPUT_LENGTH) chunks = undefined;
          else chunks?.push(data);
          return;
        }
        if (stdout.length < MAX_OUTPUT_LENGTH) {
          const remaining = MAX_OUTPUT_LENGTH - stdout.length;
          stdout += data.slice(0, remaining).toString();
          if (data.length > remaining) {
            debugLogger.warn(
              `Hook stdout exceeded max length (${MAX_OUTPUT_LENGTH} bytes), truncating`,
            );
          }
        }
      });

      // Collect stderr
      child.stderr?.on('data', (data: Buffer) => {
        if (stderr.length < MAX_OUTPUT_LENGTH) {
          const remaining = MAX_OUTPUT_LENGTH - stderr.length;
          stderr += data.slice(0, remaining).toString();
          if (data.length > remaining) {
            debugLogger.warn(
              `Hook stderr exceeded max length (${MAX_OUTPUT_LENGTH} bytes), truncating`,
            );
          }
        }
      });

      // Handle process exit
      child.on('close', async (exitCode) => {
        childClosed = true;
        resolveChildClosed();
        resolveSupervisorStarted();
        if (settled || aborted || timedOut) {
          return;
        }
        if (processUnit) {
          processTreeDrained = await processUnit.waitForEmpty(
            Math.max(0, timeout - (Date.now() - startTime)),
            () => aborted || timedOut,
          );
          if (aborted || timedOut) return;
          if (!processTreeDrained) {
            timedOut = true;
            startTermination();
            return;
          }
        }
        const duration = Date.now() - startTime;

        if (isolationUnavailable) {
          finish({
            hookConfig,
            eventName,
            success: false,
            outcome: 'non_blocking_error',
            error: new HookCommandIsolationUnavailableError(),
            duration,
          });
          return;
        }

        if (survivesParentExit && survivingHookOutcome === 'timed_out') {
          timedOut = true;
          finish({
            hookConfig,
            eventName,
            success: false,
            outcome: 'timeout',
            error: new Error(`Hook timed out after ${timeout / 1000}s`),
            stdout,
            stderr,
            duration,
          });
          return;
        }

        if (portable) {
          finish(
            portableResult(hookConfig, eventName, exitCode, duration, chunks),
          );
          return;
        }
        const { result, isMissingCommand } = this.buildCommandResult(
          hookConfig,
          eventName,
          stdout,
          stderr,
          exitCode,
          duration,
          { shellType, stdioIgnored: survivesParentExit },
        );
        if (
          missingCommandDedupKey !== undefined &&
          this.missingCommandWarningEpoch === warningEpoch
        ) {
          if (exitCode === EXIT_CODE_SUCCESS) {
            this.reportedMissingCommands.delete(missingCommandDedupKey);
          } else if (isMissingCommand) {
            const alreadyReported = this.recordReportedMissingCommand(
              missingCommandDedupKey,
            );
            if (alreadyReported) {
              // Keep an empty HookOutput object (not undefined) so downstream
              // tool hook triggers do not treat suppressed repeats as a runner
              // contract violation with no output.
              result.output = {};
              options?.onSuppressedMissingCommand?.();
            }
          }
        }
        finish(result);
      });

      // Handle process errors
      child.on('error', (error) => {
        if (options?.waitForProcessTree && !child.pid)
          processTreeDrained = true;
        if (aborted || timedOut) {
          return;
        }
        const duration = Date.now() - startTime;

        finish({
          hookConfig,
          eventName,
          success: false,
          outcome: 'non_blocking_error',
          error,
          stdout,
          stderr,
          duration,
        });
      });
    });
  }

  /**
   * The process a command hook runs. In exec form (`args` set) `command` is
   * spawned directly with `args`, and `shell` is ignored; otherwise the
   * command line runs through the hook's shell.
   */
  commandInvocation(
    hookConfig: CommandHookConfig,
    input: HookInput,
    environment?: NodeJS.ProcessEnv,
  ) {
    const env: NodeJS.ProcessEnv = {
      // Hook commands must not inherit Qwen-internal daemon secrets.
      ...sanitizeChildEnv(environment ?? process.env),
      GEMINI_PROJECT_DIR: input.cwd,
      CLAUDE_PROJECT_DIR: input.cwd,
      QWEN_PROJECT_DIR: input.cwd,
      ...getShellContextEnvVars(),
      ...hookConfig.env,
    };
    let executable: string;
    let args: string[];
    const portable = isPortableHook(hookConfig)
      ? portableInvocation(hookConfig, env)
      : undefined;
    if (hookConfig.args !== undefined) {
      const substitute = (value: string) =>
        value.replace(EXEC_FORM_PROJECT_DIR_PLACEHOLDER, () => input.cwd);
      executable = portable?.command ?? substitute(hookConfig.command);
      args = portable?.args ?? hookConfig.args.map(substitute);
      if (process.platform === 'win32') {
        if (/\.(cmd|bat)$/i.test(executable)) {
          throw new Error(
            `"${executable}" is a .cmd or .bat file, which cannot run without a shell. Remove "args" to run it through the shell, or run the script it wraps with its interpreter, such as node.`,
          );
        }
        executable = resolveWindowsHookExecutable(
          executable,
          portable?.cwd ?? input.cwd,
          env,
        );
      }
    } else {
      const shellConfig = this.getShellConfigForHook(hookConfig);
      executable = shellConfig.executable;
      args = [
        ...shellConfig.argsPrefix,
        this.expandCommand(hookConfig.command, input, shellConfig.shell),
      ];
    }
    return { executable, args, env, ...(portable && { cwd: portable.cwd }) };
  }

  commandResult(
    hookConfig: CommandHookConfig,
    eventName: HookEventName,
    stdout: string,
    stderr: string,
    exitCode: number | null,
    duration: number,
  ): HookExecutionResult {
    return this.buildCommandResult(
      hookConfig,
      eventName,
      stdout,
      stderr,
      exitCode,
      duration,
    ).result;
  }

  private buildCommandResult(
    hookConfig: CommandHookConfig,
    eventName: HookEventName,
    stdout: string,
    stderr: string,
    exitCode: number | null,
    duration: number,
    options?: {
      shellType?: ShellType;
      stdioIgnored?: boolean;
    },
  ): { result: HookExecutionResult; isMissingCommand: boolean } {
    // Parse output
    // Exit code 2 is a blocking error - ignore stdout, use stderr only
    let output: HookOutput | undefined;
    let isMissingCommand = false;
    const isBlockingError = exitCode === 2;

    // For exit code 2, only use stderr (ignore stdout)
    const stdoutText = stdout.trim();
    const stderrText = stderr.trim();
    const shellType =
      hookConfig.args === undefined
        ? (options?.shellType ?? this.getShellConfigForHook(hookConfig).shell)
        : undefined;
    const isMissingCommandCandidate =
      !options?.stdioIgnored &&
      hookConfig.args === undefined &&
      !stdoutText &&
      isCommandNotFoundExitCode(exitCode, shellType);
    const textToParse = isBlockingError ? stderrText : stdoutText || stderrText;
    // Only stdout is promoted as plain-text context; the stderr fallback
    // stays a system message. JSON on stderr is still parsed as structured
    // output when stdout is empty, as it was before.
    const parsedFromStdout = !isBlockingError && stdoutText !== '';

    if (textToParse) {
      // Structured output is a JSON object, possibly double-encoded as a
      // JSON string (applies to both exit 0 and exit 2). Anything else,
      // including bare JSON values such as `42` or `[1, 2]`, is plain text.
      let parsed: unknown;
      let parseFailed = false;
      try {
        parsed = JSON.parse(textToParse);
        if (typeof parsed === 'string') {
          parsed = JSON.parse(parsed);
        }
      } catch {
        parseFailed = true;
      }
      if (
        !parseFailed &&
        parsed !== null &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed)
      ) {
        output = parsed as HookOutput;
        if (
          isBlockingError &&
          eventName === HookEventName.PreCompact &&
          ![output.stopReason, output.reason].some(
            (reason) => typeof reason === 'string' && reason.trim(),
          )
        ) {
          output.reason = textToParse;
        }
      } else if (
        parseFailed &&
        !isBlockingError &&
        textToParse.startsWith('{')
      ) {
        // Output that starts like a JSON object but does not parse is a
        // broken structured payload, not context or a message: as in
        // Claude Code, it is a non-blocking error and nothing of it reaches
        // the model. Exit code 2 still blocks on its stderr text below.
        debugLogger.warn(
          `Hook "${hookConfig.name || hookConfig.command}" printed output that starts like a JSON object but is not valid JSON; it is ignored`,
        );
        return {
          result: {
            hookConfig,
            eventName,
            success: false,
            outcome: 'non_blocking_error',
            error: new Error('Hook output is not valid JSON'),
            stdout,
            stderr,
            exitCode: exitCode ?? -1,
            duration,
          },
          isMissingCommand: false,
        };
      } else if (isMissingCommandCandidate) {
        isMissingCommand = true;
        output = this.buildMissingCommandOutput(
          eventName,
          hookConfig,
          stderrText,
        );
      } else {
        output = this.convertPlainTextToHookOutput(
          textToParse,
          isBlockingError
            ? exitCode
            : exitCode === EXIT_CODE_SUCCESS
              ? EXIT_CODE_SUCCESS
              : EXIT_CODE_NON_BLOCKING_ERROR,
          parsedFromStdout ? eventName : undefined,
        );
      }
    } else if (isMissingCommandCandidate) {
      isMissingCommand = true;
      output = this.buildMissingCommandOutput(eventName, hookConfig, '');
    }

    // Stop, PreCompact and UserPromptSubmit consumers receive the output
    // decision without the process result.
    if (
      isBlockingError &&
      (eventName === HookEventName.Stop ||
        eventName === HookEventName.SubagentStop ||
        eventName === HookEventName.PreCompact ||
        eventName === HookEventName.UserPromptSubmit) &&
      output?.decision !== 'block' &&
      output?.decision !== 'deny'
    ) {
      output = { ...output, decision: 'deny' };
    }

    const killedBySignal = exitCode === null;
    return {
      result: {
        hookConfig,
        eventName,
        success: exitCode === EXIT_CODE_SUCCESS,
        // A signal this runner did not send (it returned above for its own
        // abort and timeout) leaves exitCode null: a failure, not a cancel.
        outcome:
          exitCode === EXIT_CODE_SUCCESS
            ? 'success'
            : exitCode === 2
              ? 'blocking'
              : 'non_blocking_error',
        output,
        stdout,
        stderr,
        exitCode: exitCode ?? -1,
        duration,
        ...(killedBySignal && {
          error: new Error('Hook killed by signal'),
        }),
      },
      isMissingCommand,
    };
  }

  /**
   * Resolve project directory variables in a command string before launch.
   *
   * `QWEN_PROJECT_DIR`, `CLAUDE_PROJECT_DIR` and `GEMINI_PROJECT_DIR` are
   * always exported in the hook's environment. Bash expands exported
   * variables itself, so a bash command is passed through unchanged: a text
   * substitution would put shell quotes inside a double-quoted
   * `"$CLAUDE_PROJECT_DIR/..."` and break the path. cmd.exe never expands
   * `$VAR`, and PowerShell reads a bare `$VAR` as an undefined variable, so
   * for those shells each variable is replaced with the quoted project
   * directory. `$env:QWEN_PROJECT_DIR` in PowerShell does not match and is
   * left for the shell to read.
   */
  private expandCommand(
    command: string,
    input: HookInput,
    shellType: ShellType,
  ): string {
    if (shellType === 'bash') {
      return command;
    }
    debugLogger.debug(`Expanding hook command: ${command} (cwd: ${input.cwd})`);
    const escapedCwd = escapeShellArg(input.cwd, shellType);
    return command
      .replace(/\$GEMINI_PROJECT_DIR\b/g, () => escapedCwd)
      .replace(/\$CLAUDE_PROJECT_DIR\b/g, () => escapedCwd)
      .replace(/\$QWEN_PROJECT_DIR\b/g, () => escapedCwd);
  }

  /**
   * Convert plain text output to structured HookOutput.
   *
   * @param stdoutEvent The firing event, passed only when `text` is the
   *   hook's stdout. On a successful exit, stdout of a
   *   {@link PLAIN_TEXT_CONTEXT_EVENTS} event becomes additional context.
   */
  private convertPlainTextToHookOutput(
    text: string,
    exitCode: number,
    stdoutEvent?: HookEventName,
  ): HookOutput {
    if (exitCode === EXIT_CODE_SUCCESS) {
      if (stdoutEvent && PLAIN_TEXT_CONTEXT_EVENTS.has(stdoutEvent)) {
        return {
          decision: 'allow',
          reason: 'Hook executed successfully',
          hookSpecificOutput: {
            hookEventName: stdoutEvent,
            // Terminal escapes from colored tool output must not reach the
            // model; strip per line so newlines survive.
            additionalContext: text
              .split('\n')
              .map((line) => stripAnsiAndControl(line))
              .join('\n'),
          },
        };
      }
      return {
        decision: 'allow',
        reason: 'Hook executed successfully',
        systemMessage: text,
      };
    } else if (exitCode === EXIT_CODE_NON_BLOCKING_ERROR) {
      // Non-blocking error (EXIT_CODE_NON_BLOCKING_ERROR = 1)
      return {
        decision: 'allow',
        reason: `Non-blocking error: ${text}`,
        systemMessage: `Warning: ${text}`,
      };
    } else {
      // All other non-zero exit codes (including 2) are blocking
      return {
        decision: 'deny',
        reason: text,
      };
    }
  }
}
