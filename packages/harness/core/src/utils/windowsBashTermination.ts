/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { quote } from 'shell-quote';
import { spawnAsync } from './shell-utils.js';
import { runLogger } from './runLogger.js';
import { windowsPathToPosixPath } from './windowsPaths.js';

/** Hard bound for `<GitRoot>\usr\bin\ps.exe -l`, aligned with CC 2.1.337 (`1000ms`). */
export const MSYS_PS_TIMEOUT_MS = 1_000;
const WINDOWS_TASKKILL_TIMEOUT_MS = 2_000;
// Bash cold start on a loaded Windows host can exceed 300ms before the owner
// script writes its identity; keep the pinned child wait long enough to avoid
// an early fallback racing a late user-shell spawn.
const BOUND_CHILD_IDENTITY_READY_TIMEOUT_MS = 1_500;
const UNBOUND_IDENTITY_READY_TIMEOUT_MS = 2_000;
const FALLBACK_IDENTITY_READY_GRACE_MS = 500;
const WINDOWS_BASH_STOP_TIMEOUT_MS = 10_000;
const MAX_STOP_ROUNDS = 6;

export const WINDOWS_BASH_OUTPUT_SETUP_ERROR =
  'Could not create Windows Bash task output';
export const WINDOWS_BASH_COMMAND_READ_ERROR =
  'Could not read Windows Bash command from stdin';
export const WINDOWS_BASH_COMMAND_READ_EXIT_CODE = 126;

interface WindowsBashCommand {
  args: string[];
  stdinInput?: string;
}

// Bypass Windows/MSYS2 argv parsing only for the provider's flags + command form.
export function prepareWindowsBashCommand(
  args: string[],
  command: string,
): WindowsBashCommand | { error: string } {
  const flags = args.slice(0, -1);
  if (
    args.at(-1) !== command ||
    !flags.includes('-c') ||
    !flags.every((arg) => arg.startsWith('-') && arg !== '--')
  ) {
    return { args };
  }
  if (command.includes('\0')) {
    return {
      error: 'Windows Bash command contains a NUL byte and cannot be executed safely',
    };
  }
  return { args: flags, stdinInput: `${command}\0` };
}

export function windowsBashStartupError(code: number, readFromStdin: boolean) {
  return readFromStdin && code === WINDOWS_BASH_COMMAND_READ_EXIT_CODE
    ? WINDOWS_BASH_COMMAND_READ_ERROR
    : WINDOWS_BASH_OUTPUT_SETUP_ERROR;
}

export interface MsysProcess {
  pid: number;
  parent: number;
  group: number;
  started: string;
  windowsPid: number;
}

const GIT_BASH_ROOT_PATTERN = /^(.+?)(?:[\\/]usr)?[\\/]bin[\\/]bash\.exe$/i;
const MSYS_PS_ROW_PATTERN = /^[A-Z ] *(\d+) +(\d+) +(\d+) +(\d+)\b.*$/gm;

/**
 * Resolves `<GitRoot>\usr\bin\ps.exe` directly from a Git Bash path so stop
 * probes invoke the native MSYS `ps.exe` utility directly instead of spawning
 * `Git\bin\bash.exe` shims or enumerating `/proc/<pid>/stat`.
 */
export function resolveGitUsrBinPsPath(shellPath: string): string {
  const match = GIT_BASH_ROOT_PATTERN.exec(shellPath.trim());
  if (match?.[1]) {
    const sep = shellPath.includes('\\') ? '\\' : '/';
    return `${match[1]}${sep}usr${sep}bin${sep}ps.exe`;
  }
  const sep = shellPath.includes('\\') ? path.win32 : path.posix;
  return sep.join(sep.dirname(shellPath), 'ps.exe');
}

// comm may contain whitespace and parentheses. The fields after its final ')'
// follow proc(5); field 22 is the process start time, not a Windows PID.
export function parseMsysProcess(
  stat: string,
  windowsPid: string,
): MsysProcess {
  const match = /^(\d+) \(.*\) (.*)$/.exec(stat.trim());
  const fields = match?.[2]?.split(/\s+/);
  const result = {
    pid: Number(match?.[1]),
    parent: Number(fields?.[1]),
    group: Number(fields?.[2]),
    started: fields?.[19] ?? '',
    windowsPid: Number(windowsPid.trim()),
  };
  if (
    !fields ||
    fields.length < 20 ||
    !/^\d+$/.test(result.started) ||
    ![result.pid, result.windowsPid].every(
      (value) => Number.isSafeInteger(value) && value > 1,
    ) ||
    !Number.isSafeInteger(result.group) ||
    result.group < 0 ||
    !Number.isSafeInteger(result.parent) ||
    result.parent < 0
  ) {
    throw new Error('Invalid MSYS process identity');
  }
  return result;
}

/**
 * Parses `usr\bin\ps.exe -l` output rows (`PID PPID PGID WINPID ...`).
 */
export function parseMsysPsOutput(stdout: string): MsysProcess[] {
  const processes: MsysProcess[] = [];
  for (const match of stdout.matchAll(MSYS_PS_ROW_PATTERN)) {
    const pid = Number(match[1]);
    const parent = Number(match[2]);
    const group = Number(match[3]);
    const windowsPid = Number(match[4]);
    if (
      Number.isSafeInteger(pid) &&
      pid > 1 &&
      Number.isSafeInteger(windowsPid) &&
      windowsPid > 1 &&
      Number.isSafeInteger(parent) &&
      parent >= 0 &&
      Number.isSafeInteger(group) &&
      group >= 0
    ) {
      processes.push({
        pid,
        parent,
        group,
        started: '',
        windowsPid,
      });
    }
  }
  return processes;
}

function sameMsysProcess(a: MsysProcess, b: MsysProcess): boolean {
  if (a.pid !== b.pid || a.windowsPid !== b.windowsPid) {
    return false;
  }
  if (a.started && b.started && a.started !== b.started) {
    return false;
  }
  return true;
}

function processKey(process: MsysProcess): string {
  return `${process.pid}:${process.windowsPid}`;
}

export function parentsFirst(processes: MsysProcess[]): MsysProcess[] {
  const pending = new Map(processes.map((process) => [process.pid, process]));
  const result: MsysProcess[] = [];
  while (pending.size) {
    const parents = [...pending.values()].filter(
      (process) => !pending.has(process.parent),
    );
    if (!parents.length) throw new Error('Invalid MSYS parent cycle');
    for (const process of parents) {
      result.push(process);
      pending.delete(process.pid);
    }
  }
  return result;
}

/** Only claim a process group when the command itself created that group. */
export function selectMsysProcesses(
  snapshot: MsysProcess[],
  root: MsysProcess,
  known: MsysProcess[],
  options?: { groupConfirmed?: boolean },
): MsysProcess[] {
  const selected = snapshot.filter((process) =>
    known.some((entry) => sameMsysProcess(process, entry)),
  );
  const liveRoot = snapshot.find((process) => process.pid === root.pid);
  if (liveRoot && !sameMsysProcess(liveRoot, root)) {
    // A recycled group leader is never a continuation of this command.
    return selected;
  }
  if (!selected.length) {
    if (options?.groupConfirmed && root.group === root.pid && !liveRoot) {
      for (const process of snapshot) {
        if (process.group === root.group) {
          selected.push(process);
        }
      }
    }
    if (!selected.length) return [];
  }
  const pids = new Set(selected.map((process) => process.pid));
  let changed = true;
  while (changed) {
    changed = false;
    for (const process of snapshot) {
      if (pids.has(process.pid)) continue;
      if (
        pids.has(process.parent) ||
        (root.group === root.pid && process.group === root.group)
      ) {
        selected.push(process);
        pids.add(process.pid);
        changed = true;
      }
    }
  }
  return selected;
}

function isTaskkillNotFoundError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return /^Command failed with exit code 128:/m.test(error.message);
}

function selectTargetWindowsPids(processes: MsysProcess[]): number[] {
  const ordered = parentsFirst(processes);
  const selectedMsysPids = new Set(ordered.map((process) => process.pid));
  const roots = ordered.filter(
    (process) => !selectedMsysPids.has(process.parent),
  );
  const candidates = roots.length > 0 ? roots : ordered;
  const distinctWinPids: number[] = [];
  const seen = new Set<number>();
  for (const candidate of candidates) {
    if (!seen.has(candidate.windowsPid)) {
      seen.add(candidate.windowsPid);
      distinctWinPids.push(candidate.windowsPid);
    }
  }
  return distinctWinPids;
}

/**
 * Terminates Windows Git Bash commands using CC 2.1.337's mechanism:
 * - Spawn records self `/proc/$$/stat` + `/proc/$$/winpid` in `qoder-bash-owner`
 *   while preserving non-detached pipe startup (`CREATE_NO_WINDOW`).
 * - Stop probes `<GitRoot>\usr\bin\ps.exe -l` directly with a 1s hard timeout
 *   (never sending `SIGSTOP` and never spawning `qoder-stop` Bash `/proc` loops)
 *   and reclaims Win32 trees + reparented MSYS group members via `taskkill /f /t`.
 */
export function prepareWindowsBashTermination(shellPath: string) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'qoder-bash-owner-'));
  const file = path.join(directory, 'identity');
  const shellFile = quote([windowsPathToPosixPath(file)]);
  const psPath = resolveGitUsrBinPsPath(shellPath);
  const psCwd = shellPath.includes('\\')
    ? path.win32.dirname(psPath)
    : path.dirname(psPath);
  const env = { ...process.env };
  delete env['BASH_ENV'];
  delete env['ENV'];
  delete env['SHELLOPTS'];
  delete env['BASHOPTS'];

  let cachedRoot: MsysProcess | undefined;
  let boundChild: ChildProcess | undefined;

  const isBoundChildLive = (): boolean =>
    boundChild !== undefined &&
    boundChild.exitCode === null &&
    boundChild.signalCode === null &&
    typeof boundChild.pid === 'number' &&
    Number.isInteger(boundChild.pid) &&
    boundChild.pid > 1;

  const tryReadRoot = (): MsysProcess | undefined => {
    const [stat, winpid] = readFileSync(file, 'utf8').trim().split('\n');
    const parsed = parseMsysProcess(stat ?? '', winpid ?? '');
    cachedRoot = parsed;
    return parsed;
  };

  const ensureRemainingMs = (deadline: number): number => {
    const remainingMs = Math.floor(deadline - performance.now());
    if (remainingMs <= 0) {
      throw new Error(
        'Windows Bash stop deadline exceeded; cleanup is unconfirmed',
      );
    }
    return remainingMs;
  };

  const readMsysSnapshot = async (deadline: number): Promise<MsysProcess[]> => {
    const remainingMs = ensureRemainingMs(deadline);
    const startedAt = performance.now();
    const { stdout } = await spawnAsync(psPath, ['-l'], {
      cwd: psCwd,
      env,
      windowsHide: true,
      timeout: Math.min(MSYS_PS_TIMEOUT_MS, remainingMs),
    });
    const processes = parseMsysPsOutput(stdout);
    runLogger.debug(
      `[WindowsBashStop] phase=msys-ps, count=${processes.length}, elapsedMs=${Math.round(performance.now() - startedAt)}`,
    );
    return processes;
  };

  const killWindowsTree = async (
    windowsPid: number,
    deadline: number,
  ): Promise<'killed' | 'not_found'> => {
    const remainingMs = ensureRemainingMs(deadline);
    const startedAt = performance.now();
    try {
      await spawnAsync(
        'taskkill',
        ['/pid', String(windowsPid), '/f', '/t'],
        {
          env,
          windowsHide: true,
          timeout: Math.min(WINDOWS_TASKKILL_TIMEOUT_MS, remainingMs),
        },
      );
      runLogger.debug(
        `[WindowsBashStop] phase=taskkill, winpid=${windowsPid}, status=killed, elapsedMs=${Math.round(performance.now() - startedAt)}`,
      );
      return 'killed';
    } catch (error) {
      if (isTaskkillNotFoundError(error)) {
        runLogger.debug(
          `[WindowsBashStop] phase=taskkill, winpid=${windowsPid}, status=not_found, elapsedMs=${Math.round(performance.now() - startedAt)}`,
        );
        return 'not_found';
      }
      throw error;
    }
  };

  return {
    // Keep the owner alive even when user code replaces its own shell with exec.
    // Forward the provider's flags so only the user shell runs profiles.
    wrapArgs: ({ args, stdinInput }: WindowsBashCommand, outputPath?: string) => {
      const readCommandFromStdin = stdinInput !== undefined;
      // Read the NUL-terminated command before creating output files or recording
      // owner identity so truncated stdin fails as a pre-spawn error without
      // launching the user shell or leaving empty output files behind.
      const readCommand = readCommandFromStdin
        ? `LC_ALL=C IFS= builtin read -r -d '' qoder_command || {
  builtin echo '${WINDOWS_BASH_COMMAND_READ_ERROR}' >&2
  exit ${WINDOWS_BASH_COMMAND_READ_EXIT_CODE}
}
`
        : '';
      // Let Bash create the file exclusively so spawn can use pipes for all stdio.
      const shellOutput = outputPath
        ? quote([windowsPathToPosixPath(outputPath)])
        : undefined;
      const redirectOutput =
        shellOutput === undefined
          ? ''
          : `set -o noclobber
if [[ -e ${shellOutput} || -L ${shellOutput} ]] || ! exec > ${shellOutput} 2>&1; then
  builtin echo '${WINDOWS_BASH_OUTPUT_SETUP_ERROR}' >&2
  exit 1
fi
set +o noclobber
`;
      const invokeUserBash = readCommandFromStdin
        ? '"$BASH" "$@" -- "$qoder_command" < /dev/null'
        : '"$BASH" "$@"';
      return [
        '--noprofile',
        '--norc',
        '-p',
        '-c',
        `${readCommand}${redirectOutput}stat=$(< /proc/$$/stat) && winpid=$(< /proc/$$/winpid) && builtin printf '%s\\n%s\\n' "$stat" "$winpid" >| ${shellFile} || { builtin echo 'Could not record Windows Bash process identity' >&2; exit 1; }
${invokeUserBash}
exit $?`,
        'qoder-bash-owner',
        ...args,
      ];
    },
    bindChild: (child: ChildProcess) => {
      boundChild = child;
    },
    hasOwnerIdentity: () => cachedRoot !== undefined || existsSync(file),
    async waitForOwnerIdentity(signal: AbortSignal): Promise<void> {
      while (cachedRoot === undefined && !existsSync(file)) {
        await delay(10, undefined, { signal });
      }
    },
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
    async kill(
      onLeaderSignaled?: () => void,
      userStopLeaderExited?: () => boolean,
    ): Promise<void> {
      const deadline = performance.now() + WINDOWS_BASH_STOP_TIMEOUT_MS;
      const stopStartedAt = performance.now();
      let root = cachedRoot;
      let signaled = false;
      let fallbackTreeKilled = false;
      const notifySignaled = () => {
        if (!signaled) {
          signaled = true;
          onLeaderSignaled?.();
        }
      };

      if (!root) {
        const readyTimeoutMs = boundChild
          ? BOUND_CHILD_IDENTITY_READY_TIMEOUT_MS
          : UNBOUND_IDENTITY_READY_TIMEOUT_MS;
        const readyDeadline = performance.now() + readyTimeoutMs;
        do {
          try {
            root = tryReadRoot();
          } catch {
            const childExited =
              boundChild !== undefined &&
              (boundChild.exitCode !== null || boundChild.signalCode !== null);
            if ((userStopLeaderExited?.() || childExited) && !existsSync(file)) {
              return;
            }
            if (performance.now() >= readyDeadline) {
              if (isBoundChildLive()) {
                // Stop arrived before the owner wrote its identity, so the user
                // shell has not finished starting. Terminate the pinned outer
                // handle, then keep watching for a late identity write: the
                // wrapper may have spawned "$BASH" "$@" between the tree walk
                // and its own death, and that child is still ours to reclaim.
                notifySignaled();
                fallbackTreeKilled = true;
                await killWindowsTree(boundChild!.pid!, deadline);
                const identityGraceDeadline =
                  performance.now() + FALLBACK_IDENTITY_READY_GRACE_MS;
                while (performance.now() < identityGraceDeadline) {
                  try {
                    root = tryReadRoot();
                    break;
                  } catch {
                    await delay(25);
                  }
                }
                if (!root && !existsSync(file)) {
                  return;
                }
              }
              if (!root) {
                throw new Error(
                  'Cannot confirm Windows Bash process identity; stop was not confirmed',
                );
              }
            } else {
              await delay(25);
            }
          }
        } while (!root);
      }

      let known: MsysProcess[] = [root];
      let groupConfirmed = false;
      let groupChecked = false;
      let lateSpawnChecks = 0;
      let notFoundWinPids = new Set<number>();

      for (let round = 1; round <= MAX_STOP_ROUNDS; round++) {
        let current: MsysProcess[];
        try {
          current = await readMsysSnapshot(deadline);
        } catch (psError) {
          // Match CC 2.1.337: if ps.exe fails or times out while the spawned
          // handle is still live (pinned against PID reuse), tree-kill the
          // active Windows handle before surfacing the unconfirmed MSYS error.
          if (isBoundChildLive()) {
            notifySignaled();
            fallbackTreeKilled = true;
            await killWindowsTree(boundChild!.pid!, deadline).catch(() => {});
          }
          // The wrapper may have spawned the user shell while taskkill walked
          // the tree. Retry enumeration so a late child in the command's own
          // process group is still reclaimed instead of becoming an orphan.
          if (performance.now() < deadline && round < MAX_STOP_ROUNDS) {
            await delay(100);
            continue;
          }
          throw psError;
        }

        if (!groupChecked) {
          groupChecked = true;
          const rootAlive = current.some((process) =>
            sameMsysProcess(process, root),
          );
          if (rootAlive) {
            groupConfirmed = root.group === root.pid;
          } else if (fallbackTreeKilled && root.group === root.pid) {
            // The fallback killed the leader itself; a late user shell in the
            // command's own group is still ours to reclaim.
            groupConfirmed = true;
            if (
              userStopLeaderExited?.() &&
              !current.some((process) => process.group === root.group)
            ) {
              return;
            }
          } else {
            if (
              userStopLeaderExited?.() &&
              !current.some(
                (process) =>
                  process.pid === root.pid ||
                  process.parent === root.pid ||
                  (root.group === root.pid && process.group === root.group),
              )
            ) {
              return;
            }
            throw new Error(
              'Windows Bash leader exited before ownership could be confirmed',
            );
          }
        }

        known = selectMsysProcesses(current, root, known, { groupConfirmed });
        if (!known.length) {
          if (
            !groupConfirmed &&
            root.group === root.pid &&
            current.some((process) => process.group === root.group)
          ) {
            throw new Error(
              'Windows Bash group ownership changed; stop was not confirmed',
            );
          }
          // After a fallback kill, or when the stop itself ran long under load, the
          // identity may land just before the user shell is spawned. Re-check a
          // couple of times so a spawn that raced the tree walk cannot outlive
          // the stop confirmation.
          const slowStop = performance.now() - stopStartedAt > 1_500;
          if (
            (fallbackTreeKilled || slowStop) &&
            lateSpawnChecks < 2 &&
            round < MAX_STOP_ROUNDS &&
            performance.now() < deadline
          ) {
            lateSpawnChecks += 1;
            await delay(150);
            continue;
          }
          return;
        }

        for (const process of known) {
          if (notFoundWinPids.has(process.windowsPid)) {
            throw new Error(
              `Windows Bash process remained alive after taskkill reported not found (${processKey(process)})`,
            );
          }
        }

        if (round >= MAX_STOP_ROUNDS || performance.now() >= deadline) {
          throw new Error('Windows Bash descendants remain after stop');
        }

        notifySignaled();

        const nextNotFound = new Set<number>();
        for (const winPid of selectTargetWindowsPids(known)) {
          const outcome = await killWindowsTree(winPid, deadline);
          if (outcome === 'not_found') {
            nextNotFound.add(winPid);
          }
        }
        notFoundWinPids = nextNotFound;

        if (round > 1) {
          await delay(25);
        }
      }
    },
  };
}
