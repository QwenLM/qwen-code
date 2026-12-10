/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { quote } from 'shell-quote';
import { spawnAsync } from './shell-utils.js';
import { runLogger } from './runLogger.js';
import { windowsPathToPosixPath } from './windowsPaths.js';
import {
  readWindowsProcessSnapshot,
  selectWindowsDescendants,
  terminateWindowsProcesses,
  type WindowsProcessIdentity,
} from './windowsProcessSnapshot.js';

const WINDOWS_BASH_STOP_TIMEOUT_MS = 120_000;

export interface MsysProcess {
  pid: number;
  parent: number;
  group: number;
  started: string;
  windowsPid: number;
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
  )
    throw new Error('Invalid MSYS process identity');
  return result;
}

function identity(process: MsysProcess): string {
  return `${process.pid}:${process.started}:${process.windowsPid}`;
}

// Snapshot enumeration order is unrelated to ancestry. Stop producers before
// their children so a shell cannot advance to its next command after wait exits.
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
): MsysProcess[] {
  const identities = new Set(known.map(identity));
  const selected = snapshot.filter((process) =>
    identities.has(identity(process)),
  );
  const liveRoot = snapshot.find((process) => process.pid === root.pid);
  if (liveRoot && identity(liveRoot) !== identity(root)) {
    // A recycled group leader is never a continuation of this command.
    return selected;
  }
  if (!selected.length) return [];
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

const STOPPED_MARKER = '#qoder-stop:stopped';

const SNAPSHOT = String.raw`
# qoder-stop:snapshot
for entry in /proc/[0-9]*; do
  stat=$(< "$entry/stat") 2>/dev/null || continue
  winpid=$(< "$entry/winpid") 2>/dev/null || continue
  builtin printf '%s\t%s\n' "$winpid" "$stat"
done
`;

// The first probe also suspends the ownership anchor so the supervisor cannot
// exit while its descendants are being reclaimed. Enumeration and suspension
// share one MSYS process to avoid a second slow probe on the stop path. A
// missing or recycled anchor prints no marker and exits successfully so the
// caller can apply its own leader-exit policy from the snapshot.
const SNAPSHOT_AND_STOP = String.raw`
# qoder-stop:snapshot+stop
for entry in /proc/[0-9]*; do
  stat=$(< "$entry/stat") 2>/dev/null || continue
  winpid=$(< "$entry/winpid") 2>/dev/null || continue
  builtin printf '%s\t%s\n' "$winpid" "$stat"
done
pid=$1; started=$2; winpid=$3; shift 3
stat=$(< "/proc/$pid/stat") 2>/dev/null || exit 0
current=$(< "/proc/$pid/winpid") 2>/dev/null || exit 0
fields=\${stat##*) }; builtin read -r -a fields <<< "$fields"
[[ \${fields[19]} == "$started" && $current == "$winpid" ]] || exit 0
builtin kill -STOP -- "$pid" 2>/dev/null && builtin printf '%s\n' ${STOPPED_MARKER} || { builtin echo 'Could not suspend Windows Bash ownership anchor' >&2; exit 1; }
exit 0
`.replaceAll('\\$', '$');

// Targeted identity check for already known members. A full /proc rescan would
// repeat the expensive enumeration only to answer whether these are alive.
const VERIFY = String.raw`
# qoder-stop:verify
while (( $# )); do
  pid=$1; started=$2; winpid=$3; shift 3
  stat=$(< "/proc/$pid/stat") 2>/dev/null || continue
  current=$(< "/proc/$pid/winpid") 2>/dev/null || continue
  fields=\${stat##*) }; builtin read -r -a fields <<< "$fields"
  [[ \${fields[19]} == "$started" && $current == "$winpid" ]] || continue
  builtin printf '%s\t%s\t%s\n' "$pid" "$started" "$winpid"
done
exit 0
`.replaceAll('\\$', '$');

// Signal in the MSYS namespace after rechecking identity. Native descendants
// are captured separately before this step, so losing their parent is harmless
// for already observed children.
const TERMINATE = String.raw`
# qoder-stop:signal
while (( $# )); do
  pid=$1; started=$2; winpid=$3; shift 3
  stat=$(< "/proc/$pid/stat") 2>/dev/null || continue
  current=$(< "/proc/$pid/winpid") 2>/dev/null || continue
  fields=\${stat##*) }; builtin read -r -a fields <<< "$fields"
  [[ \${fields[19]} == "$started" && $current == "$winpid" ]] || continue
  builtin kill -KILL -- "$pid" 2>/dev/null
done
exit 0
`.replaceAll('\\$', '$');

/** No bundled helper or native addon: use the same MSYS runtime as the command. */
export function prepareWindowsBashTermination(shellPath: string) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'qoder-bash-owner-'));
  const file = path.join(directory, 'identity');
  const shellFile = quote([windowsPathToPosixPath(file)]);
  const env = { ...process.env };
  // A cleanup probe must not execute user shell initialization.
  delete env['BASH_ENV'];
  delete env['ENV'];
  delete env['SHELLOPTS'];
  delete env['BASHOPTS'];
  const run = (script: string, args: string[], deadline: number) => {
    const remainingMs = Math.floor(deadline - performance.now());
    if (remainingMs <= 0)
      throw new Error(
        'Windows Bash stop deadline exceeded; cleanup is unconfirmed',
      );
    return spawnAsync(
      shellPath,
      ['--noprofile', '--norc', '-c', script, 'qoder-stop', ...args],
      { env, windowsHide: true, timeout: Math.min(5000, remainingMs) },
    );
  };
  const parseSnapshot = (stdout: string) =>
    stdout
      .trim()
      .split('\n')
      .filter((line) => line && !line.startsWith('#'))
      .map((line) => {
        const separator = line.indexOf('\t');
        return parseMsysProcess(
          line.slice(separator + 1),
          line.slice(0, separator),
        );
      });
  const triples = (processes: MsysProcess[]) =>
    processes.flatMap((process) => [
      String(process.pid),
      process.started,
      String(process.windowsPid),
    ]);
  const snapshot = async (deadline: number) => {
    const startedAt = performance.now();
    const { stdout } = await run(SNAPSHOT, [], deadline);
    const processes = parseSnapshot(stdout);
    runLogger.debug(
      `[WindowsBashStop] phase=msys-snapshot, count=${processes.length}, elapsedMs=${Math.round(performance.now() - startedAt)}`,
    );
    return processes;
  };
  const snapshotAndStop = async (root: MsysProcess, deadline: number) => {
    const startedAt = performance.now();
    const { stdout } = await run(SNAPSHOT_AND_STOP, triples([root]), deadline);
    const processes = parseSnapshot(stdout);
    runLogger.debug(
      `[WindowsBashStop] phase=msys-snapshot+stop, count=${processes.length}, elapsedMs=${Math.round(performance.now() - startedAt)}`,
    );
    return { processes, stopped: stdout.includes(STOPPED_MARKER) };
  };
  const verify = async (processes: MsysProcess[], deadline: number) => {
    const startedAt = performance.now();
    const { stdout } = await run(VERIFY, triples(processes), deadline);
    const matched = new Set(
      stdout
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => line.trim().split('\t'))
        .filter((fields) => fields.length === 3)
        .map((fields) => fields.join(':')),
    );
    runLogger.debug(
      `[WindowsBashStop] phase=msys-verify, count=${processes.length}, matched=${matched.size}, elapsedMs=${Math.round(performance.now() - startedAt)}`,
    );
    return matched;
  };
  const signal = async (
    processes: MsysProcess[],
    name: 'CONT' | 'KILL',
    deadline: number,
  ) => {
    const startedAt = performance.now();
    await run(
      TERMINATE.replace(
        'builtin kill -KILL -- "$pid" 2>/dev/null',
        `builtin kill -${name} -- "$pid" 2>/dev/null`,
      ),
      triples(processes),
      deadline,
    );
    runLogger.debug(
      `[WindowsBashStop] phase=msys-signal, signal=${name}, count=${processes.length}, elapsedMs=${Math.round(performance.now() - startedAt)}`,
    );
  };
  return {
    // Keep the owner alive even when user code replaces its own shell with exec.
    // Pass the provider's original argv through so only the user shell runs profiles.
    wrapArgs: (args: string[]) => [
      '--noprofile',
      '--norc',
      '-p',
      '-c',
      `stat=$(< /proc/$$/stat) && winpid=$(< /proc/$$/winpid) && builtin printf '%s\\n%s\\n' "$stat" "$winpid" >| ${shellFile} || { builtin echo 'Could not record Windows Bash process identity' >&2; exit 1; }
"$BASH" "$@"
exit $?`,
      'qoder-bash-owner',
      ...args,
    ],
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
    async kill(
      onLeaderSignaled?: () => void,
      userStopLeaderExited?: () => boolean,
    ): Promise<void> {
      const deadline = performance.now() + WINDOWS_BASH_STOP_TIMEOUT_MS;
      let root: MsysProcess | undefined;
      const readyDeadline = performance.now() + 2000;
      do {
        try {
          const [stat, winpid] = readFileSync(file, 'utf8').trim().split('\n');
          root = parseMsysProcess(stat ?? '', winpid ?? '');
        } catch {
          if (performance.now() >= readyDeadline) {
            throw new Error(
              'Cannot confirm Windows Bash process identity; stop was not confirmed',
            );
          }
          await delay(25);
        }
      } while (!root);

      let known = [root];
      let nativeKnown: WindowsProcessIdentity[] = [];
      let first = true;
      let ownerStopped = false;
      let iteration = 0;
      try {
        while (true) {
          iteration++;
          let current: MsysProcess[];
          if (first) {
            // Keep the ownership anchor alive while descendants are being
            // killed. Otherwise the supervisor exits as soon as its user shell
            // exits. Count ownership as suspended until the probe reports
            // otherwise so a lost probe result still gets a resume attempt.
            ownerStopped = true;
            const result = await snapshotAndStop(root, deadline);
            current = result.processes;
            ownerStopped = result.stopped;
            if (result.stopped) onLeaderSignaled?.();
          } else {
            current = await snapshot(deadline);
          }
          if (
            first &&
            !current.some((process) => identity(process) === identity(root))
          ) {
            // Only the child handle can confirm that the original shell exited.
            // A stale or reused PID is never sufficient authority to kill.
            if (
              userStopLeaderExited?.() &&
              !current.some((process) =>
                process.pid === root.pid ||
                process.parent === root.pid ||
                (root.group === root.pid && process.group === root.group),
              )
            ) {
              const native = await readWindowsProcessSnapshot(deadline);
              const nativeTreePresent = native.some(
                (process) =>
                  process.pid === root.windowsPid ||
                  process.parent === root.windowsPid,
              );
              if (!nativeTreePresent) return;
            }
            throw new Error(
              'Windows Bash leader exited before ownership could be confirmed',
            );
          }
          first = false;
          known = selectMsysProcesses(current, root, known);
          if (
            !known.length &&
            root.group === root.pid &&
            current.some((process) => process.group === root.group)
          ) {
            throw new Error(
              'Windows Bash group ownership changed; stop was not confirmed',
            );
          }
          runLogger.debug(
            `[WindowsBashStop] iteration=${iteration}, known=${known.length}, nativeKnown=${nativeKnown.length}`,
          );
          // With no MSYS identity to root it at, a full CIM query can only
          // re-confirm an already empty native set.
          if (!known.length && !nativeKnown.length) return;
          const nativeSnapshot = await readWindowsProcessSnapshot(deadline);
          // CIM can be slow. Re-validate the known MSYS identities before
          // treating Windows PIDs from the earlier snapshot as roots of native
          // trees; a full rescan would only repeat the expensive enumeration.
          const confirmed = known.length
            ? await verify(known, deadline)
            : new Set<string>();
          const nativeRoots = known
            .filter((process) => confirmed.has(identity(process)))
            .map((process) => process.windowsPid);
          nativeKnown = nativeSnapshot.filter((process) =>
            nativeKnown.some(
              (entry) =>
                entry.pid === process.pid && entry.created === process.created,
            ),
          );
          nativeKnown = selectWindowsDescendants(nativeSnapshot, [
            ...nativeRoots,
            ...nativeKnown.map((process) => process.pid),
          ]);
          if (!known.length && !nativeKnown.length) return;
          if (performance.now() >= deadline)
            throw new Error('Windows Bash descendants remain after stop');
          const descendants = known.filter(
            (process) => identity(process) !== identity(root),
          );
          const nativeDescendants = nativeKnown.filter(
            (process) => process.pid !== root.windowsPid,
          );
          const releaseOwner = !descendants.length && !nativeDescendants.length;
          const members = parentsFirst(releaseOwner ? known : descendants);
          if (members.length) await signal(members, 'KILL', deadline);
          await terminateWindowsProcesses(
            releaseOwner ? nativeKnown : nativeDescendants,
            deadline,
          );
          await delay(50);
        }
      } finally {
        // A failed query must not leave a suspended supervisor behind.
        if (ownerStopped) {
          await signal([root], 'CONT', performance.now() + 5000).catch(
            (error) => {
              runLogger.warn(
                `[WindowsStop] Could not resume supervisor: ${String(error)}`,
              );
            },
          );
        }
      }
    },
  };
}
