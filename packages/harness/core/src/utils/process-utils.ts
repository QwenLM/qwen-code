/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import os from 'node:os';
import { readdir, readFile } from 'node:fs/promises';
import { spawn, type ChildProcess } from 'node:child_process';

import {
  sanitizeEnvironment,
  getSecureSanitizationConfig,
} from '../services/environmentSanitization.js';
import { spawnAsync } from './shell-utils.js';
import { runLogger } from './runLogger.js';

/** Default timeout for SIGKILL escalation on Unix systems. */
export const SIGKILL_TIMEOUT_MS = 1500;

/** Bounded wait budget for draining async kill backstops during CLI shutdown. */
export const DEFAULT_KILL_BACKSTOP_DRAIN_TIMEOUT_MS = 5_000;

/** Interval between process-tree exit checks during graceful shutdown. */
const PROCESS_EXIT_POLL_INTERVAL_MS = 100;

/** Maximum time allowed for enumerating descendant processes. */
const DESCENDANT_ENUM_TIMEOUT_MS = 500;

/** Configuration for process termination. */
export interface KillOptions {
  /** The process ID to terminate. */
  pid: number;
  /** Whether to attempt SIGTERM before SIGKILL on Unix systems. */
  escalate?: boolean;
  /** Initial signal to use (defaults to SIGTERM if escalate is true, else SIGKILL). */
  signal?: NodeJS.Signals | number;
  /** Live child-process state; a known exit must never be inferred from PID alone. */
  isLeaderExited?: () => boolean;
  /** Called when termination was directed at the original leader. */
  onLeaderSignaled?: () => void;
  /** Opt-in taskkill bound, expressed as an absolute performance.now() deadline. */
  windowsTaskkill?: { deadline: number };
}

export class WindowsTaskkillError extends Error {
  readonly reason: string;
  readonly retryable: boolean;
  readonly cleanupDeadline?: number;

  constructor(
    message: string,
    options: {
      reason: string;
      retryable: boolean;
      cleanupDeadline?: number;
      cause?: unknown;
    },
  ) {
    super(message, { cause: options.cause });
    this.name = 'WindowsTaskkillError';
    this.reason = options.reason;
    this.retryable = options.retryable;
    this.cleanupDeadline = options.cleanupDeadline;
  }
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  return typeof error.code === 'string' ? error.code : undefined;
}

async function enumerateDescendantPids(rootPid: number): Promise<number[]> {
  try {
    const { stdout } = await spawnAsync(
      'ps',
      ['-A', '-o', 'pid=', '-o', 'ppid='],
      { cwd: '/', timeout: DESCENDANT_ENUM_TIMEOUT_MS },
    );
    const childrenByParent = new Map<number, number[]>();

    for (const line of stdout.split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
      if (!match) {
        continue;
      }
      const childPid = Number(match[1]);
      const parentPid = Number(match[2]);
      if (childPid <= 1 || childPid === rootPid) {
        continue;
      }
      const children = childrenByParent.get(parentPid) ?? [];
      children.push(childPid);
      childrenByParent.set(parentPid, children);
    }

    const descendants: number[] = [];
    const visited = new Set<number>([rootPid]);
    const queue = [...(childrenByParent.get(rootPid) ?? [])];
    while (queue.length > 0) {
      const pid = queue.shift();
      if (pid === undefined || visited.has(pid)) {
        continue;
      }
      visited.add(pid);
      descendants.push(pid);
      queue.push(...(childrenByParent.get(pid) ?? []));
    }
    return descendants;
  } catch (error) {
    runLogger.debug(
      `[ProcessUtils] failed to enumerate descendants for pid=${rootPid}: ${String(error)}`,
    );
    return [];
  }
}

async function signalProcessTree(
  rootPid: number,
  signal: NodeJS.Signals | number,
  descendants: Set<number>,
  isLeaderExited: () => boolean,
  onLeaderSignaled?: () => void,
  forceImmediately = false,
): Promise<Error | undefined> {
  // Try every known target even if signaling one of them is denied.
  let signalError: Error | undefined;
  const sendSignal = (pid: number): boolean => {
    try {
      return process.kill(pid, signal);
    } catch (error) {
      if (getErrorCode(error) !== 'ESRCH') {
        signalError ??= error instanceof Error ? error : new Error(String(error));
      }
      return false;
    }
  };
  const signalLeaderAndGroup = () => {
    // Queue the leader's signal before a group broadcast can wake its children.
    // The callback identifies the original child, unlike kill(pid, 0).
    if (!isLeaderExited() && sendSignal(rootPid)) onLeaderSignaled?.();
    runLogger.debug(
      `[ProcessUtils] sending ${String(signal)} to process group -${rootPid}`,
    );
    sendSignal(-rootPid);
  };
  // Do not let a process-table query delay forced termination.
  if (forceImmediately) signalLeaderAndGroup();
  if (!isLeaderExited()) {
    const snapshot = await enumerateDescendantPids(rootPid);
    // Exit/reaping can happen while ps is in flight. Such a snapshot may now
    // describe a reused PID's children; retain only earlier trusted entries.
    if (!isLeaderExited()) {
      for (const pid of snapshot) descendants.add(pid);
    }
  }
  if (!forceImmediately) signalLeaderAndGroup();
  for (const descendantPid of descendants) {
    sendSignal(descendantPid);
  }
  return signalError;
}

function isSignalTargetGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return getErrorCode(error) === 'ESRCH';
  }
}

function isProcessTreeGone(
  rootPid: number,
  descendants: Set<number>,
  isLeaderExited: () => boolean,
): boolean {
  return (
    isSignalTargetGone(-rootPid) &&
    (isLeaderExited() || isSignalTargetGone(rootPid)) &&
    [...descendants].every(isSignalTargetGone)
  );
}

export interface LinuxProcStat {
  state: string;
  ppid: number;
  pgid: number;
}

/**
 * Parses `/proc/<pid>/stat` safely even when `<comm>` contains spaces or `)`.
 */
export function parseLinuxProcStat(
  statContent: string,
): LinuxProcStat | undefined {
  const closeParen = statContent.lastIndexOf(')');
  if (closeParen < 0 || closeParen + 2 >= statContent.length) {
    return undefined;
  }
  const fields = statContent.slice(closeParen + 2).trim().split(/\s+/);
  const state = fields[0];
  const ppid = Number.parseInt(fields[1] ?? '', 10);
  const pgid = Number.parseInt(fields[2] ?? '', 10);
  if (!state || Number.isNaN(ppid) || Number.isNaN(pgid)) {
    return undefined;
  }
  return { state, ppid, pgid };
}

const pendingKillBackstops = new Set<Promise<void>>();

/**
 * Tracks an asynchronous process-tree kill backstop so logical task stops can
 * settle immediately while CLI shutdown still awaits best-effort OS cleanup.
 */
export function trackKillBackstop<T>(promise: Promise<T>): Promise<T> {
  const settled = promise.then(
    () => undefined,
    () => undefined,
  );
  pendingKillBackstops.add(settled);
  void settled.finally(() => {
    pendingKillBackstops.delete(settled);
  });
  return promise;
}

export async function drainPendingKillBackstops(
  timeoutMs = DEFAULT_KILL_BACKSTOP_DRAIN_TIMEOUT_MS,
): Promise<void> {
  if (pendingKillBackstops.size === 0) {
    return;
  }
  const pending = Array.from(pendingKillBackstops);
  if (!(timeoutMs > 0 && Number.isFinite(timeoutMs))) {
    await Promise.allSettled(pending);
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = await Promise.race([
      Promise.allSettled(pending).then(() => 'drained' as const),
      new Promise<'timed_out'>((resolve) => {
        timer = setTimeout(() => resolve('timed_out'), timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (outcome === 'timed_out') {
      runLogger.warn(
        `[process-utils] Timed out after ${timeoutMs}ms waiting for ${pendingKillBackstops.size} async kill backstop(s) to settle.`,
      );
    }
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

// A container init may never reap its children. Signal 0 still succeeds for
// a zombie (and its group), although it can no longer execute any code.
// Read `/proc/<pid>/stat` directly in-process instead of spawning `ps`, which
// can time out under heavy container CPU load.
async function onlyLinuxZombiesRemain(
  rootPid: number,
  descendants: Set<number>,
  isLeaderExited: () => boolean,
): Promise<boolean> {
  try {
    const mounts = await readFile('/proc/self/mounts', 'utf8');
    const proc = mounts
      .split('\n')
      .map((line) => line.split(' '))
      .find(([, mount, type]) => mount === '/proc' && type === 'proc');
    const options = proc?.[3]?.split(',');
    if (!options) return false;
    const visibility = options.find((option) => option.startsWith('hidepid='));
    if (
      visibility &&
      visibility !== 'hidepid=0' &&
      visibility !== 'hidepid=off'
    ) {
      return false;
    }
    const entries = await readdir('/proc');
    const pids = entries
      .filter((entry) => /^\d+$/.test(entry))
      .map((entry) => Number.parseInt(entry, 10));
    if (pids.length === 0) return false;

    const remaining = new Set(descendants);
    if (!isLeaderExited()) remaining.add(rootPid);
    let foundGroup = false;
    for (const pid of pids) {
      let rawStat: string;
      try {
        rawStat = await readFile(`/proc/${pid}/stat`, 'utf8');
      } catch (error) {
        const code = getErrorCode(error);
        if (
          code === 'ENOENT' ||
          code === 'ESRCH' ||
          code === 'EACCES' ||
          code === 'EPERM'
        ) {
          continue;
        }
        return false;
      }
      const parsed = parseLinuxProcStat(rawStat);
      if (!parsed) return false;
      const inGroup = parsed.pgid === rootPid;
      const known = remaining.delete(pid);
      if ((inGroup || known) && !/^[ZX]/i.test(parsed.state)) return false;
      if (inGroup) foundGroup = true;
    }
    return (
      (foundGroup || isSignalTargetGone(-rootPid)) &&
      [...remaining].every(isSignalTargetGone)
    );
  } catch {
    return false;
  }
}

async function waitForProcessTreeExit(
  rootPid: number,
  descendants: Set<number>,
  isLeaderExited: () => boolean,
): Promise<boolean> {
  const deadline = Date.now() + SIGKILL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (isProcessTreeGone(rootPid, descendants, isLeaderExited)) {
      return true;
    }
    const remainingMs = deadline - Date.now();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(
        resolve,
        Math.min(PROCESS_EXIT_POLL_INTERVAL_MS, remainingMs),
      );
      timer.unref?.();
    });
  }
  return isProcessTreeGone(rootPid, descendants, isLeaderExited);
}

/**
 * Robustly terminates a process tree across platforms.
 *
 * On Windows, it requests tree termination with `taskkill /f /t` and rejects
 * on failure. This cannot recover descendants whose parent chain is gone.
 *
 * On Unix, it enumerates descendants, signals the leader before the process
 * group and each known descendant, then optionally escalates from SIGTERM to
 * SIGKILL after waiting for the group and its leader to exit.
 */
export async function killProcessGroup(options: KillOptions): Promise<void> {
  const { pid, escalate = false } = options;
  const isWindows = os.platform() === 'win32';
  let leaderExited = false;
  const isLeaderExited = () =>
    (leaderExited ||= options.isLeaderExited?.() ?? false);

  if (!Number.isInteger(pid) || pid <= 1) {
    runLogger.warn(`[ProcessUtils] refusing to kill invalid pid=${pid}`);
    return;
  }

  runLogger.debug(
    `[ProcessUtils] killProcessGroup: pid=${pid}, escalate=${escalate}, isWindows=${isWindows}`,
  );

  if (isWindows) {
    if (isLeaderExited()) {
      const message = `Cannot terminate process tree pid=${pid}: original leader exited; descendant cleanup is unconfirmed`;
      if (options.windowsTaskkill) {
        throw new WindowsTaskkillError(message, {
          reason: 'leader_exited',
          retryable: false,
        });
      }
      throw new Error(message);
    }
    if (options.windowsTaskkill) {
      await executeWindowsTaskkill(pid, options.windowsTaskkill.deadline);
      options.onLeaderSignaled?.();
      return;
    }
    // Do not turn access errors, missing taskkill, or a missing root into a
    // successful stop. Even a missing root cannot prove its descendants exited.
    try {
      await spawnAsync('taskkill', ['/pid', pid.toString(), '/f', '/t'], {
        windowsHide: true,
        timeout: 2000,
      });
      options.onLeaderSignaled?.();
    } catch (error) {
      runLogger.warn(
        `[ProcessUtils] taskkill failed: pid=${pid}, timeoutMs=2000, error=${String(error)}`,
      );
      throw new Error(
        `Failed to terminate process tree pid=${pid}: ${String(error)}`,
        {
          cause: error,
        },
      );
    }
    return;
  }

  const initialSignal = options.signal || (escalate ? 'SIGTERM' : 'SIGKILL');
  // Keep the original descendants even when the leader exits or they reparent.
  const descendants = new Set<number>();
  const initialError = await signalProcessTree(
    pid, initialSignal, descendants, isLeaderExited, options.onLeaderSignaled,
  );

  if (!escalate) {
    if (initialError) throw initialError;
    return;
  }

  if (await waitForProcessTreeExit(pid, descendants, isLeaderExited)) {
    return;
  }

  runLogger.debug(
    `[ProcessUtils] escalating to SIGKILL for process tree pid=${pid}`,
  );
  const forceError = await signalProcessTree(
    pid, 'SIGKILL', descendants, isLeaderExited, options.onLeaderSignaled, true,
  );
  if (!(await waitForProcessTreeExit(pid, descendants, isLeaderExited))) {
    const signalError = forceError ?? initialError;
    if (signalError) throw signalError;
    if (os.platform() === 'linux' && await onlyLinuxZombiesRemain(pid, descendants, isLeaderExited)) return;
    throw new Error(`Could not confirm process tree exit after SIGKILL (pid=${pid})`);
  }
}

function executeWindowsTaskkill(
  pid: number,
  overallDeadline: number,
): Promise<void> {
  const resultDeadline = Math.min(performance.now() + 2000, overallDeadline);
  const createTimeoutError = (now: number) => {
    const reason =
      now >= overallDeadline ? 'deadline_exceeded' : 'taskkill_timeout';
    return new WindowsTaskkillError(`taskkill did not finish: ${reason}`, {
      reason,
      retryable: false,
      cleanupDeadline: Math.min(overallDeadline, now + 500),
    });
  };
  if (performance.now() >= resultDeadline) {
    return Promise.reject(createTimeoutError(performance.now()));
  }

  let child: ChildProcess;
  try {
    child = spawn('taskkill', ['/pid', pid.toString(), '/f', '/t'], {
      windowsHide: true,
      env: sanitizeEnvironment(process.env, getSecureSanitizationConfig()),
    });
  } catch (error) {
    return Promise.reject(
      performance.now() >= resultDeadline
        ? createTimeoutError(performance.now())
        : new WindowsTaskkillError(`Failed to spawn taskkill: ${String(error)}`, {
            reason: `taskkill_spawn_error: ${String(error)}`,
            retryable: false,
            cause: error,
          }),
    );
  }

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let released = false;
    let stderr = '';
    let cleanupDeadline = overallDeadline;
    let resultTimer: ReturnType<typeof setTimeout> | undefined;
    let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
    const hasExited = () => child.exitCode !== null || child.signalCode !== null;

    const release = () => {
      if (released) return;
      released = true;
      clearTimeout(resultTimer);
      clearTimeout(cleanupTimer);
      child.on('error', ignoreWindowsTaskkillError);
      child.off('exit', onResult);
      child.off('close', onResult);
      child.off('error', onError);
      child.stderr?.off('data', onStderr);
      stderr = '';
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
    };

    const expire = (now: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(resultTimer);
      const error = createTimeoutError(now);
      cleanupDeadline = error.cleanupDeadline!;
      stderr = '';
      reject(error);
      if (!hasExited()) {
        if (cleanupDeadline > now) {
          cleanupTimer = setTimeout(release, Math.ceil(cleanupDeadline - now));
          cleanupTimer.unref?.();
        }
        try {
          if (!child.kill('SIGKILL')) {
            runLogger.warn(
              `[ProcessUtils] taskkill termination request failed: pid=${pid}`,
            );
          }
        } catch (killError) {
          runLogger.warn(
            `[ProcessUtils] taskkill termination request threw: pid=${pid}, code=${getErrorCode(killError) ?? 'unknown'}`,
          );
        }
      }
      if (hasExited() || performance.now() >= cleanupDeadline) release();
    };

    const onResult = (code: number | null, signal: NodeJS.Signals | null) => {
      const now = performance.now();
      if (!settled && now >= resultDeadline) expire(now);
      if (settled) {
        if (!released && now < cleanupDeadline) {
          runLogger.debug(
            `[ProcessUtils] late taskkill exit: pid=${pid}, code=${code}, signal=${signal}`,
          );
        }
        release();
        return;
      }
      settled = true;
      const error =
        code === 0
          ? undefined
          : new WindowsTaskkillError(
              `taskkill failed with code=${code}, signal=${signal}`,
              {
                reason: `taskkill_exit_${code ?? signal ?? 'unknown'}`,
                retryable: code !== null || signal !== null || hasExited(),
                cause: new Error(stderr.trim()),
              },
            );
      release();
      if (error) reject(error);
      else resolve();
    };

    const onError = (error: Error) => {
      const now = performance.now();
      if (!settled && now >= resultDeadline) expire(now);
      if (settled) {
        if (!released && now < cleanupDeadline) {
          runLogger.debug(
            `[ProcessUtils] late taskkill error: pid=${pid}, code=${getErrorCode(error) ?? 'unknown'}`,
          );
        }
        if (hasExited() || now >= cleanupDeadline) release();
        return;
      }
      settled = true;
      const failure = new WindowsTaskkillError(error.message, {
        reason: `taskkill_error: ${error.message}`,
        retryable: hasExited(),
        cause: error,
      });
      release();
      reject(failure);
    };

    const onStderr = (data: Buffer) => {
      if (!settled) stderr += data.toString();
    };
    const onTimeout = () => {
      const now = performance.now();
      if (now >= resultDeadline) {
        expire(now);
      } else {
        resultTimer = setTimeout(onTimeout, Math.ceil(resultDeadline - now));
        resultTimer.unref?.();
      }
    };

    child.stdout?.resume();
    child.stderr?.on('data', onStderr);
    child.on('exit', onResult);
    child.on('close', onResult);
    child.on('error', onError);
    resultTimer = setTimeout(
      onTimeout,
      Math.max(0, Math.ceil(resultDeadline - performance.now())),
    );
    resultTimer.unref?.();
  });
}

function ignoreWindowsTaskkillError(): void {}
