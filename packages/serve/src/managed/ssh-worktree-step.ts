/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const LEASE_MUTEX_SUFFIX = '.lease-mutex-candidate.';
const LEASE_MUTEX_WAIT_MS = 3_000;
const LEASE_MUTEX_RETRY_MS = 25;

const execFileAsync = promisify(execFile);
// libuv truncates process.kill pid arguments to signed int32: 2**32 wraps to 0
// (probing the caller's own process group) and 2**32 - 1 wraps to -1.
const MAX_INT32_PID = 0x7fffffff;

function isValidPid(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_INT32_PID
  );
}

export interface WorktreeStep {
  operationId?: string;
  generation: number;
  execution: string;
}

export type StepState = 'active' | 'completed' | 'fenced';
export type GitStepState = 'idle' | 'spawning' | 'running' | 'exited';

export interface StepRecord {
  version: 1;
  state: StepState;
  worktreeId: string;
  operationId: string | null;
  generation: number | null;
  execution: string | null;
  pid: number;
  bootId: string | null;
  processStart: string | null;
  gitState: GitStepState;
  gitPid: number | null;
  gitPgid: number | null;
  gitStart: string | null;
}

export interface StepGitTracker {
  setGitSpawning(): void;
  setGitRunning(gitPid: number, gitStart: string | null): void;
  setGitIdle(): void;
  setGitExited(): void;
  markGitStillLive(): void;
}

export type StepErrorFactory = (
  code: string,
  message: string,
  retryable?: boolean,
) => Error;

export function parseWorktreeStep(
  value: unknown,
  makeError: StepErrorFactory,
): WorktreeStep | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw makeError('invalid_request', 'Invalid worktree step.');
  }
  const raw = value as Record<string, unknown>;
  const generation = raw['generation'];
  const execution = raw['execution'];
  const operationId = raw['operationId'];
  if (
    typeof generation !== 'number' ||
    !Number.isSafeInteger(generation) ||
    generation <= 0 ||
    typeof execution !== 'string' ||
    execution.length === 0 ||
    execution.length > 128
  ) {
    throw makeError('invalid_request', 'Invalid worktree step.');
  }
  if (
    operationId !== undefined &&
    operationId !== null &&
    (typeof operationId !== 'string' ||
      operationId.length === 0 ||
      operationId.length > 128)
  ) {
    throw makeError('invalid_request', 'Invalid worktree step.');
  }
  return typeof operationId === 'string'
    ? { operationId, generation, execution }
    : { generation, execution };
}

export function stepLeasePath(
  containerDir: string,
  worktreeId: string,
): string {
  return path.join(containerDir, `${worktreeId}.step`);
}

interface LeaseMutexOwner {
  pid: number;
  bootId: string | null;
  processStart: string | null;
  order: string | null;
}

async function readLeaseMutexOwner(file: string): Promise<{
  present: boolean;
  owner: LeaseMutexOwner | null;
}> {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) {
      return { present: true, owner: null };
    }
    const value = JSON.parse(await fs.readFile(file, 'utf8')) as Partial<
      Record<keyof LeaseMutexOwner, unknown>
    >;
    if (!value || typeof value !== 'object' || !isValidPid(value.pid)) {
      return { present: true, owner: null };
    }
    const rawOrder = value.order;
    if (
      rawOrder !== undefined &&
      rawOrder !== null &&
      (typeof rawOrder !== 'string' || !/^[0-9]+$/.test(rawOrder))
    ) {
      return { present: true, owner: null };
    }
    return {
      present: true,
      owner: {
        pid: value.pid,
        bootId: typeof value.bootId === 'string' ? value.bootId : null,
        processStart:
          typeof value.processStart === 'string' ? value.processStart : null,
        order: typeof rawOrder === 'string' ? rawOrder : null,
      },
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { present: false, owner: null };
    }
    return { present: true, owner: null };
  }
}

// Mutual exclusion must outlast a paused holder: liveness comes from the
// holder's process identity, never from elapsed time. A file owned by a live
// process is never removed; only a provably dead owner's candidate is.
// Candidates are ranked by a host-wide monotonic timestamp, so a live holder
// or earlier waiter is never outranked by a newly arriving contender.
async function leaseMutexContended(
  containerDir: string,
  prefix: string,
  ownName: string,
  ownOrder: bigint,
  bootId: string | null,
): Promise<boolean> {
  let entries: string[];
  try {
    entries = await fs.readdir(containerDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw error;
    return true;
  }
  for (const name of entries) {
    if (name === ownName || !name.startsWith(prefix)) continue;
    const candidate = path.join(containerDir, name);
    const read = await readLeaseMutexOwner(candidate);
    if (!read.present) continue;
    if (read.owner === null) return true;
    const { pid, bootId: ownerBootId, processStart, order } = read.owner;
    const hostChanged =
      bootId !== null &&
      ownerBootId !== null &&
      ownerBootId.length > 0 &&
      bootId !== ownerBootId;
    if (hostChanged || !(await singleProcessAlive(pid, processStart))) {
      await removeIfPresent(candidate);
      continue;
    }
    if (order === null) return true;
    // Equal ranks are never ordered by a name a later publisher could choose;
    // both wait instead of risking two winners.
    if (BigInt(order) <= ownOrder) return true;
  }
  return false;
}

async function withLeaseMutex<T>(
  containerDir: string,
  worktreeId: string,
  run: () => Promise<T>,
): Promise<T> {
  const prefix = `${worktreeId}${LEASE_MUTEX_SUFFIX}`;
  const ownName = `${prefix}${process.pid}.${randomBytes(8).toString('hex')}`;
  const ownPath = path.join(containerDir, ownName);
  const bootId = await currentBootId();
  const identity = {
    pid: process.pid,
    bootId,
    processStart: processStartTimeSync(process.pid),
  };
  writeFileAtomicExclusiveSync(
    ownPath,
    JSON.stringify({ ...identity, order: null } satisfies LeaseMutexOwner),
  );
  // Publish before ranking: any contender ranking earlier has already made its
  // placeholder visible, so it cannot appear after this process decides.
  const ownOrder = process.hrtime.bigint();
  writeFileAtomicReplaceSync(
    ownPath,
    JSON.stringify({ ...identity, order: ownOrder.toString() }),
  );
  try {
    const deadline = Date.now() + LEASE_MUTEX_WAIT_MS;
    for (;;) {
      if (
        !(await leaseMutexContended(
          containerDir,
          prefix,
          ownName,
          ownOrder,
          bootId,
        ))
      ) {
        return await run();
      }
      if (Date.now() >= deadline) {
        throw Object.assign(
          new Error('Another live process holds the step lease mutex.'),
          { code: 'ELOCKED' },
        );
      }
      await new Promise((resolve) =>
        setTimeout(
          resolve,
          LEASE_MUTEX_RETRY_MS + Math.floor(Math.random() * 15),
        ),
      );
    }
  } finally {
    await removeIfPresent(ownPath);
  }
}

export function stepRecordPath(
  containerDir: string,
  worktreeId: string,
  step: WorktreeStep,
): string {
  const digest = createHash('sha256')
    .update(
      `${worktreeId}\0${step.operationId ?? ''}\0${step.generation}\0${step.execution}`,
    )
    .digest('hex')
    .slice(0, 32);
  return path.join(containerDir, `${worktreeId}.step.${digest}`);
}

async function removeIfPresent(file: string): Promise<void> {
  try {
    await fs.unlink(file);
  } catch {
    // Absent already.
  }
}

async function removeIfPresentStrict(file: string): Promise<boolean> {
  try {
    await fs.unlink(file);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

function fsyncDirectorySync(dir: string): void {
  let fd: number | undefined;
  try {
    fd = fsSync.openSync(dir, 'r');
    fsSync.fsyncSync(fd);
  } catch {
    // Best-effort on filesystems that do not support directory fsync.
  } finally {
    if (fd !== undefined) {
      try {
        fsSync.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

function writeTempSyncedSync(
  dir: string,
  prefix: string,
  content: string,
): string {
  const tmp = path.join(
    dir,
    `.${prefix}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`,
  );
  const fd = fsSync.openSync(tmp, 'wx', 0o600);
  try {
    fsSync.writeFileSync(fd, content, 'utf8');
    fsSync.fsyncSync(fd);
  } catch (error) {
    try {
      fsSync.closeSync(fd);
    } catch {
      // Ignore close error.
    }
    try {
      fsSync.unlinkSync(tmp);
    } catch {
      // Ignore cleanup error.
    }
    throw error;
  }
  fsSync.closeSync(fd);
  return tmp;
}

// Kernel-atomic exclusive creation: any reader observing `target` sees the
// complete, fsynced JSON rather than an empty or half-written file.
function writeFileAtomicExclusiveSync(target: string, content: string): void {
  const dir = path.dirname(target);
  const tmp = writeTempSyncedSync(dir, 'step', content);
  try {
    fsSync.linkSync(tmp, target);
    fsyncDirectorySync(dir);
  } finally {
    try {
      fsSync.unlinkSync(tmp);
    } catch {
      // Ignore cleanup error.
    }
  }
}

function writeFileAtomicReplaceSync(target: string, content: string): void {
  const dir = path.dirname(target);
  const tmp = writeTempSyncedSync(dir, 'step', content);
  try {
    fsSync.renameSync(tmp, target);
    fsyncDirectorySync(dir);
  } catch (error) {
    try {
      fsSync.unlinkSync(tmp);
    } catch {
      // Ignore cleanup error.
    }
    throw error;
  }
}

function readLinuxProcStatSync(pid: number): {
  state: string;
  pgrp: number | null;
  startTime: string | null;
} | null {
  try {
    const stat = fsSync.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    if (close < 0) return null;
    const fields = stat
      .slice(close + 1)
      .trim()
      .split(/\s+/);
    const parsedPgrp = Number(fields[2]);
    return {
      state: fields[0] ?? '',
      pgrp: Number.isInteger(parsedPgrp) && parsedPgrp > 0 ? parsedPgrp : null,
      startTime: fields[19] ?? null,
    };
  } catch {
    return null;
  }
}

function linuxProcessGroupHasLiveMemberSync(pgid: number): boolean {
  let entries: string[];
  try {
    entries = fsSync.readdirSync('/proc');
  } catch {
    return true;
  }
  for (const entry of entries) {
    if (!/^[0-9]+$/.test(entry)) continue;
    const info = readLinuxProcStatSync(Number(entry));
    if (
      info !== null &&
      info.pgrp === pgid &&
      info.state !== 'Z' &&
      info.state !== 'X'
    ) {
      return true;
    }
  }
  return false;
}

function pinnedTimeEnv(): NodeJS.ProcessEnv {
  return { TZ: 'UTC', LC_ALL: 'C', LANG: 'C' };
}

export async function currentBootId(): Promise<string | null> {
  try {
    if (process.platform === 'linux') {
      return (
        await fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8')
      ).trim();
    }
    if (process.platform === 'darwin') {
      const { stdout } = await execFileAsync(
        '/usr/sbin/sysctl',
        ['-n', 'kern.bootsessionuuid'],
        { timeout: 5_000, env: pinnedTimeEnv() },
      );
      return stdout.trim() || null;
    }
  } catch {
    return null;
  }
  return null;
}

function processStartTimeSync(pid: number): string | null {
  try {
    if (process.platform === 'linux') {
      return readLinuxProcStatSync(pid)?.startTime ?? null;
    }
    if (process.platform === 'darwin') {
      const stdout = execFileSync(
        '/bin/ps',
        ['-p', String(pid), '-o', 'lstart='],
        {
          encoding: 'utf8',
          timeout: 5_000,
          env: pinnedTimeEnv(),
        },
      );
      return stdout.trim() || null;
    }
  } catch {
    return null;
  }
  return null;
}

async function processStartTime(pid: number): Promise<string | null> {
  try {
    if (process.platform === 'linux') {
      return readLinuxProcStatSync(pid)?.startTime ?? null;
    }
    if (process.platform === 'darwin') {
      const { stdout } = await execFileAsync(
        '/bin/ps',
        ['-p', String(pid), '-o', 'lstart='],
        { timeout: 5_000, env: pinnedTimeEnv() },
      );
      return stdout.trim() || null;
    }
  } catch {
    return null;
  }
  return null;
}

async function singleProcessAlive(
  pid: number,
  expectedStart: string | null,
): Promise<boolean> {
  if (!isValidPid(pid)) {
    return false;
  }
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
      return false;
    }
    return true;
  }
  if (process.platform === 'linux') {
    const info = readLinuxProcStatSync(pid);
    if (info !== null) {
      if (info.state === 'Z' || info.state === 'X') {
        return false;
      }
      if (
        expectedStart !== null &&
        expectedStart.length > 0 &&
        info.startTime !== null &&
        info.startTime !== expectedStart
      ) {
        return false;
      }
    }
    return true;
  }
  if (expectedStart !== null && expectedStart.length > 0) {
    const actualStart = await processStartTime(pid);
    if (actualStart !== null && actualStart !== expectedStart) {
      return false;
    }
  }
  return true;
}

async function processGroupAlive(
  pgid: number,
  leaderPid: number | null,
  leaderStart: string | null,
): Promise<boolean> {
  if (!isValidPid(pgid)) {
    return false;
  }
  try {
    process.kill(-pgid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
      return false;
    }
    return true;
  }
  // POSIX kernels cannot reuse `pgid` as a PID while any member of the old
  // process group still exists. The only way an unrelated group can share
  // `pgid` is if the leader PID now exists with a different start time.
  if (
    leaderPid !== null &&
    leaderPid === pgid &&
    leaderStart !== null &&
    leaderStart.length > 0
  ) {
    if (process.platform === 'linux') {
      const info = readLinuxProcStatSync(leaderPid);
      if (info !== null) {
        if (info.startTime !== null && info.startTime !== leaderStart) {
          return false;
        }
        // In minimal containers without a reaping PID 1, an exited Git leader
        // can remain as a zombie (Z) so kill(-pgid, 0) still returns 0 even
        // though no live process can write. Only report alive if a non-zombie
        // member still belongs to the group.
        if (info.state === 'Z' || info.state === 'X') {
          return linuxProcessGroupHasLiveMemberSync(pgid);
        }
      }
    } else {
      const actualStart = await processStartTime(leaderPid);
      if (actualStart !== null && actualStart !== leaderStart) {
        return false;
      }
    }
  }
  return true;
}

async function waitForProcessGroupExit(
  pgid: number,
  leaderPid: number | null,
  leaderStart: string | null,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (await processGroupAlive(pgid, leaderPid, leaderStart)) {
    if (Date.now() >= deadline) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return true;
}

async function readStepRecordIfPresent(
  file: string,
): Promise<{ present: boolean; record: StepRecord | null }> {
  try {
    await fs.lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { present: false, record: null };
    }
    return { present: true, record: null };
  }
  return { present: true, record: await readStepRecord(file) };
}

async function readStepRecord(file: string): Promise<StepRecord | null> {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64 * 1024) {
      return null;
    }
    const value = JSON.parse(await fs.readFile(file, 'utf8')) as Partial<
      Record<keyof StepRecord, unknown>
    >;
    if (!value || typeof value !== 'object') return null;
    const state: StepState =
      value.state === 'completed' || value.state === 'fenced'
        ? value.state
        : 'active';
    const gitState: GitStepState =
      value.gitState === 'spawning' ||
      value.gitState === 'running' ||
      value.gitState === 'exited'
        ? value.gitState
        : 'idle';
    const rawPid = value.pid;
    if (
      rawPid !== undefined &&
      rawPid !== null &&
      rawPid !== 0 &&
      !isValidPid(rawPid)
    ) {
      return null;
    }
    const rawGitPid = value.gitPid;
    if (
      rawGitPid !== undefined &&
      rawGitPid !== null &&
      !isValidPid(rawGitPid)
    ) {
      return null;
    }
    const rawGitPgid = value.gitPgid;
    if (
      rawGitPgid !== undefined &&
      rawGitPgid !== null &&
      !isValidPid(rawGitPgid)
    ) {
      return null;
    }
    return {
      version: 1,
      state,
      worktreeId: String(value.worktreeId ?? ''),
      operationId:
        typeof value.operationId === 'string' ? value.operationId : null,
      generation:
        typeof value.generation === 'number' ? value.generation : null,
      execution: typeof value.execution === 'string' ? value.execution : null,
      pid: typeof rawPid === 'number' ? rawPid : 0,
      bootId: typeof value.bootId === 'string' ? value.bootId : null,
      processStart:
        typeof value.processStart === 'string' ? value.processStart : null,
      gitState,
      gitPid: typeof rawGitPid === 'number' ? rawGitPid : null,
      gitPgid: typeof rawGitPgid === 'number' ? rawGitPgid : null,
      gitStart: typeof value.gitStart === 'string' ? value.gitStart : null,
    };
  } catch {
    return null;
  }
}

type StepLivenessResult =
  | {
      alive: false;
      reason: 'host-rebooted' | 'process-gone' | 'completed' | 'fenced';
      record: StepRecord;
    }
  | {
      alive: true;
      reason:
        | 'running'
        | 'git-running'
        | 'git-pid-unrecorded'
        | 'unreadable-lease';
      record: StepRecord | null;
    };

async function checkStepLiveness(
  file: string,
  initial: StepRecord,
): Promise<StepLivenessResult> {
  const bootId = await currentBootId();
  if (
    bootId !== null &&
    initial.bootId !== null &&
    initial.bootId.length > 0 &&
    bootId !== initial.bootId
  ) {
    return { alive: false, reason: 'host-rebooted', record: initial };
  }
  if (initial.state === 'completed' || initial.state === 'fenced') {
    if (
      initial.gitPgid !== null &&
      (await processGroupAlive(
        initial.gitPgid,
        initial.gitPid,
        initial.gitStart,
      ))
    ) {
      return { alive: true, reason: 'git-running', record: initial };
    }
    return { alive: false, reason: initial.state, record: initial };
  }
  if (await singleProcessAlive(initial.pid, initial.processStart)) {
    return { alive: true, reason: 'running', record: initial };
  }
  // Parent bootstrap process is now proven dead and can no longer write to
  // `file`. Re-read `file` from disk so a transition into `spawning` or
  // `running(gitPgid)` that happened between the first read and parent exit
  // is guaranteed to be observed. Any read failure must fail closed rather
  // than falling back to the potentially stale initial record.
  const latest = await readStepRecord(file);
  if (latest === null) {
    return { alive: true, reason: 'unreadable-lease', record: null };
  }
  if (latest.state === 'completed' || latest.state === 'fenced') {
    if (
      latest.gitPgid !== null &&
      (await processGroupAlive(latest.gitPgid, latest.gitPid, latest.gitStart))
    ) {
      return { alive: true, reason: 'git-running', record: latest };
    }
    return { alive: false, reason: latest.state, record: latest };
  }
  if (
    latest.gitState === 'spawning' ||
    (latest.gitState === 'running' && latest.gitPgid === null)
  ) {
    return { alive: true, reason: 'git-pid-unrecorded', record: latest };
  }
  if (
    latest.gitPgid !== null &&
    (await processGroupAlive(latest.gitPgid, latest.gitPid, latest.gitStart))
  ) {
    return { alive: true, reason: 'git-running', record: latest };
  }
  return { alive: false, reason: 'process-gone', record: latest };
}

type LeaseRecordProof = 'stopped' | 'not-stopped' | 'unreadable';

function sameLeaseIdentity(record: StepRecord, lease: StepRecord): boolean {
  return (
    record.worktreeId === lease.worktreeId &&
    record.operationId === lease.operationId &&
    record.generation === lease.generation &&
    record.execution === lease.execution &&
    record.pid === lease.pid &&
    record.bootId === lease.bootId &&
    record.processStart === lease.processStart
  );
}

async function leaseStoppedByStepRecord(
  containerDir: string,
  worktreeId: string,
  lease: StepRecord,
): Promise<LeaseRecordProof> {
  if (
    lease.worktreeId !== worktreeId ||
    lease.generation === null ||
    !Number.isSafeInteger(lease.generation) ||
    lease.generation <= 0 ||
    typeof lease.execution !== 'string' ||
    lease.execution.length === 0 ||
    lease.execution.length > 128
  ) {
    return 'not-stopped';
  }
  const step: WorktreeStep =
    lease.operationId !== null
      ? {
          operationId: lease.operationId,
          generation: lease.generation,
          execution: lease.execution,
        }
      : { generation: lease.generation, execution: lease.execution };
  const recordFile = stepRecordPath(containerDir, worktreeId, step);
  const read = await readStepRecordIfPresent(recordFile);
  if (read.present && read.record === null) return 'unreadable';
  if (read.record === null || !sameLeaseIdentity(read.record, lease)) {
    return 'not-stopped';
  }
  const liveness = await checkStepLiveness(recordFile, read.record);
  return liveness.alive ? 'not-stopped' : 'stopped';
}

function matchesStep(
  record: StepRecord,
  worktreeId: string,
  step: WorktreeStep,
): boolean {
  if (
    record.worktreeId !== worktreeId ||
    record.generation !== step.generation ||
    record.execution !== step.execution
  ) {
    return false;
  }
  if (
    step.operationId !== undefined &&
    record.operationId !== step.operationId
  ) {
    return false;
  }
  return true;
}

export async function runTrackedGit(options: {
  cwd: string;
  hardeningArgs: readonly string[];
  args: string[];
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxBuffer: number;
  tracker: StepGitTracker;
  makeError: StepErrorFactory;
  trimOutput?: boolean;
}): Promise<string> {
  const {
    cwd,
    hardeningArgs,
    args,
    env,
    timeoutMs,
    maxBuffer,
    tracker,
    makeError,
    trimOutput = true,
  } = options;
  tracker.setGitSpawning();
  return new Promise<string>((resolve, reject) => {
    const child = spawn('git', [...hardeningArgs, ...args], {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const gitPid =
      typeof child.pid === 'number' && isValidPid(child.pid) ? child.pid : null;

    const killGroup = () => {
      if (gitPid === null) return;
      try {
        process.kill(-gitPid, 'SIGKILL');
      } catch {
        // Process group already gone or signal failed; waitForProcessGroupExit
        // verifies whether any member is still live.
      }
    };

    let gitStart: string | null = null;
    if (gitPid !== null) {
      // Once Git is spawned, never mark the step completed or remove its lease
      // until the process group is proven exited.
      tracker.markGitStillLive();
      gitStart = processStartTimeSync(gitPid);
      try {
        tracker.setGitRunning(gitPid, gitStart);
      } catch (persistError) {
        child.on('error', () => {});
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        killGroup();
        void (async () => {
          try {
            const exited = await waitForProcessGroupExit(
              gitPid,
              gitPid,
              gitStart,
              500,
            );
            if (!exited) {
              reject(
                makeError(
                  'ssh_runtime_outcome_unknown',
                  'Failed to persist Git step state and could not confirm the Git process group exited.',
                ),
              );
              return;
            }
            try {
              tracker.setGitExited();
            } catch {
              // The process group is proven exited; finally will attempt final
              // completion and lease cleanup.
            }
            reject(
              persistError instanceof Error
                ? persistError
                : new Error(String(persistError)),
            );
          } catch {
            reject(
              makeError(
                'ssh_runtime_outcome_unknown',
                'Failed to persist Git step state and could not confirm the Git process group exited.',
              ),
            );
          }
        })();
        return;
      }
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    let failedReason: string | null = null;

    const settleWithGroupCheck = (
      errorMessage: string | null,
      stdoutText?: string,
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void (async () => {
        try {
          if (gitPid !== null) {
            const exited = await waitForProcessGroupExit(
              gitPid,
              gitPid,
              gitStart,
              250,
            );
            if (!exited) {
              tracker.markGitStillLive();
              reject(
                makeError(
                  'ssh_runtime_outcome_unknown',
                  'The Git process group is still running after its leader exited.',
                ),
              );
              return;
            }
            tracker.setGitExited();
          } else {
            tracker.setGitIdle();
          }
          if (errorMessage !== null) {
            reject(makeError('worktree_git_failed', errorMessage));
          } else {
            resolve(stdoutText ?? '');
          }
        } catch (error) {
          reject(error);
        }
      })();
    };

    const timer = setTimeout(() => {
      failedReason = `git ${args[0] ?? ''} timed out after ${timeoutMs}ms`;
      killGroup();
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBuffer) {
        failedReason = `git ${args[0] ?? ''} exceeded output buffer limit`;
        killGroup();
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBuffer) {
        failedReason = `git ${args[0] ?? ''} exceeded output buffer limit`;
        killGroup();
        return;
      }
      stderrChunks.push(chunk);
    });

    child.on('error', (error) => {
      settleWithGroupCheck(error.message);
    });

    child.on('close', (code, signal) => {
      if (failedReason !== null) {
        settleWithGroupCheck(failedReason);
        return;
      }
      if (code !== 0 || signal !== null) {
        const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
        settleWithGroupCheck(
          stderr || `git ${args[0] ?? ''} exited with ${signal ?? code}`,
        );
        return;
      }
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      settleWithGroupCheck(null, trimOutput ? stdout.trim() : stdout);
    });
  });
}

async function hasFencedStepRecord(
  containerDir: string,
  worktreeId: string,
): Promise<boolean> {
  const prefix = `${worktreeId}.step.`;
  let entries: string[];
  try {
    entries = await fs.readdir(containerDir);
  } catch {
    return false;
  }
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    const record = await readStepRecord(path.join(containerDir, name));
    if (record === null || record.state === 'fenced') {
      return true;
    }
  }
  return false;
}

export async function withWorktreeStepLease<T>(
  containerDir: string,
  worktreeId: string,
  step: WorktreeStep | undefined,
  makeError: StepErrorFactory,
  body: (tracker: StepGitTracker) => Promise<T>,
): Promise<T> {
  const leaseFile = stepLeasePath(containerDir, worktreeId);
  const recordFile =
    step !== undefined ? stepRecordPath(containerDir, worktreeId, step) : null;
  let record: StepRecord = {
    version: 1,
    state: 'active',
    worktreeId,
    operationId: step?.operationId ?? null,
    generation: step?.generation ?? null,
    execution: step?.execution ?? null,
    pid: process.pid,
    bootId: await currentBootId(),
    processStart: processStartTimeSync(process.pid),
    gitState: 'idle',
    gitPid: null,
    gitPgid: null,
    gitStart: null,
  };

  // Atomically claim this execution BEFORE any Git call. If stop-proof already
  // fenced this step, `linkSync` fails with EEXIST and a delayed request exits
  // without reading config or mutating anything. A stepless request cannot
  // bypass an existing fence either.
  if (recordFile !== null) {
    try {
      writeFileAtomicExclusiveSync(recordFile, JSON.stringify(record));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const existing = await readStepRecord(recordFile);
      if (existing !== null && existing.state === 'active') {
        throw makeError(
          'worktree_git_busy',
          'Another worktree operation is still running.',
        );
      }
      throw makeError(
        'worktree_step_fenced',
        'This worktree step was already fenced or completed.',
      );
    }
  } else if (await hasFencedStepRecord(containerDir, worktreeId)) {
    throw makeError(
      'worktree_step_fenced',
      'A step for this worktree was fenced; supply a new step identity.',
    );
  }

  let ownsLeaseFile = false;
  let gitGroupStillLive = false;

  const persistCurrent = () => {
    const serialized = JSON.stringify(record);
    if (recordFile !== null) {
      writeFileAtomicReplaceSync(recordFile, serialized);
    }
    if (ownsLeaseFile) {
      writeFileAtomicReplaceSync(leaseFile, serialized);
    }
  };

  const tracker: StepGitTracker = {
    setGitSpawning() {
      record = {
        ...record,
        gitState: 'spawning',
        gitPid: null,
        gitPgid: null,
        gitStart: null,
      };
      persistCurrent();
    },
    setGitRunning(gitPid, gitStart) {
      record = {
        ...record,
        gitState: 'running',
        gitPid,
        gitPgid: gitPid,
        gitStart,
      };
      persistCurrent();
    },
    setGitIdle() {
      record = {
        ...record,
        gitState: 'idle',
        gitPid: null,
        gitPgid: null,
        gitStart: null,
      };
      persistCurrent();
    },
    setGitExited() {
      gitGroupStillLive = false;
      record = {
        ...record,
        gitState: 'exited',
        gitPid: null,
        gitPgid: null,
        gitStart: null,
      };
      persistCurrent();
    },
    markGitStillLive() {
      gitGroupStillLive = true;
    },
  };

  try {
    try {
      await withLeaseMutex(containerDir, worktreeId, async () => {
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            writeFileAtomicExclusiveSync(leaseFile, JSON.stringify(record));
            ownsLeaseFile = true;
            break;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
            const existing = await readStepRecord(leaseFile);
            if (existing === null) {
              throw makeError(
                'worktree_git_busy',
                'Another worktree operation holds an unreadable lease.',
              );
            }
            const recordProof = await leaseStoppedByStepRecord(
              containerDir,
              worktreeId,
              existing,
            );
            if (recordProof === 'unreadable') {
              throw makeError(
                'worktree_git_busy',
                'Another worktree operation holds an unreadable lease.',
              );
            }
            if (recordProof !== 'stopped') {
              const liveness = await checkStepLiveness(leaseFile, existing);
              if (liveness.alive) {
                throw makeError(
                  'worktree_git_busy',
                  'Another worktree operation is still running.',
                );
              }
            }
            if (!(await removeIfPresentStrict(leaseFile))) {
              throw makeError(
                'worktree_git_busy',
                'Another worktree operation holds a lease that could not be removed.',
              );
            }
          }
        }
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ELOCKED') {
        throw makeError(
          'worktree_git_busy',
          'Another worktree operation is negotiating the step lease.',
        );
      }
      throw error;
    }
    if (!ownsLeaseFile) {
      throw makeError(
        'worktree_git_busy',
        'The worktree step lease could not be acquired.',
      );
    }
    return await body(tracker);
  } finally {
    if (!gitGroupStillLive) {
      if (recordFile !== null) {
        record = {
          ...record,
          state: 'completed',
          gitState: 'exited',
          gitPid: null,
          gitPgid: null,
          gitStart: null,
        };
        try {
          writeFileAtomicReplaceSync(recordFile, JSON.stringify(record));
        } catch {
          // Best-effort final transition.
        }
      }
      if (ownsLeaseFile) {
        try {
          await withLeaseMutex(containerDir, worktreeId, async () => {
            const lease = await readStepRecordIfPresent(leaseFile);
            if (
              lease.record !== null &&
              lease.record.pid === process.pid &&
              lease.record.worktreeId === worktreeId &&
              lease.record.operationId === record.operationId &&
              lease.record.generation === record.generation &&
              lease.record.execution === record.execution
            ) {
              await removeIfPresent(leaseFile);
            }
          });
        } catch {
          // Best-effort cleanup; stop-proof can settle a leftover lease.
        }
      }
    }
  }
}

export async function evaluateWorktreeStopProof(options: {
  containerDir: string;
  worktreeId: string;
  step: WorktreeStep;
  nodeId: string | null;
  hostId: string | null;
}): Promise<Record<string, unknown>> {
  const { containerDir, worktreeId, step, nodeId, hostId } = options;
  const bootId = await currentBootId();
  const recordFile = stepRecordPath(containerDir, worktreeId, step);
  const leaseFile = stepLeasePath(containerDir, worktreeId);

  const buildProof = (
    stopped: boolean,
    reason: string,
    lease: StepRecord | null,
  ): Record<string, unknown> => ({
    version: 1,
    nodeId,
    platform: process.platform,
    hostId,
    bootId,
    worktreeId,
    operationId: step.operationId ?? null,
    generation: step.generation,
    execution: step.execution,
    stopped,
    reason,
    lease,
  });

  const fencedRecord: StepRecord = {
    version: 1,
    state: 'fenced',
    worktreeId,
    operationId: step.operationId ?? null,
    generation: step.generation,
    execution: step.execution,
    pid: 0,
    bootId,
    processStart: null,
    gitState: 'idle',
    gitPid: null,
    gitPgid: null,
    gitStart: null,
  };

  let createdFence = false;
  try {
    writeFileAtomicExclusiveSync(recordFile, JSON.stringify(fencedRecord));
    createdFence = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }

  const checkActiveLeaseFile = async (): Promise<Record<
    string,
    unknown
  > | null> => {
    const runCheck = async (): Promise<Record<string, unknown> | null> => {
      const lease = await readStepRecordIfPresent(leaseFile);
      if (!lease.present) {
        return null;
      }
      const active = lease.record;
      if (active === null) {
        return buildProof(false, 'unreadable-lease', null);
      }
      if (!matchesStep(active, worktreeId, step)) {
        return buildProof(false, 'unbound-lease', active);
      }
      const recordProof = await leaseStoppedByStepRecord(
        containerDir,
        worktreeId,
        active,
      );
      if (recordProof === 'unreadable') {
        return buildProof(false, 'unreadable-lease', null);
      }
      if (recordProof === 'stopped') {
        return (await removeIfPresentStrict(leaseFile))
          ? null
          : buildProof(false, 'unreadable-lease', null);
      }
      const activeLiveness = await checkStepLiveness(leaseFile, active);
      if (activeLiveness.alive) {
        return buildProof(false, activeLiveness.reason, activeLiveness.record);
      }
      const current = await readStepRecordIfPresent(leaseFile);
      if (current.present && current.record === null) {
        return buildProof(false, 'unreadable-lease', null);
      }
      if (
        current.record !== null &&
        !matchesStep(current.record, worktreeId, step)
      ) {
        return buildProof(false, 'unbound-lease', current.record);
      }
      if (
        current.record !== null &&
        !(await removeIfPresentStrict(leaseFile))
      ) {
        return buildProof(false, 'unreadable-lease', null);
      }
      return buildProof(true, activeLiveness.reason, activeLiveness.record);
    };
    try {
      return await withLeaseMutex(containerDir, worktreeId, runCheck);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ELOCKED') {
        return buildProof(false, 'unreadable-lease', null);
      }
      throw error;
    }
  };

  if (createdFence) {
    const leaseOutcome = await checkActiveLeaseFile();
    if (leaseOutcome !== null) {
      return leaseOutcome;
    }
    return buildProof(true, 'fenced', null);
  }

  const existing = await readStepRecord(recordFile);
  if (existing === null) {
    return buildProof(false, 'unreadable-lease', null);
  }
  if (!matchesStep(existing, worktreeId, step)) {
    return buildProof(false, 'unbound-lease', existing);
  }
  const liveness = await checkStepLiveness(recordFile, existing);
  if (liveness.alive) {
    return buildProof(false, liveness.reason, liveness.record);
  }
  if (
    liveness.record.state === 'fenced' ||
    liveness.record.state === 'completed'
  ) {
    const leaseOutcome = await checkActiveLeaseFile();
    if (leaseOutcome !== null) {
      return leaseOutcome;
    }
  }
  if (liveness.record.state === 'active') {
    try {
      const blocked = await withLeaseMutex(
        containerDir,
        worktreeId,
        async (): Promise<Record<string, unknown> | null> => {
          const lease = await readStepRecordIfPresent(leaseFile);
          if (lease.present && lease.record === null) {
            return buildProof(false, 'unreadable-lease', null);
          }
          if (lease.record !== null) {
            if (!matchesStep(lease.record, worktreeId, step)) {
              return buildProof(false, 'unbound-lease', lease.record);
            }
            const recordProof = await leaseStoppedByStepRecord(
              containerDir,
              worktreeId,
              lease.record,
            );
            if (recordProof === 'unreadable') {
              return buildProof(false, 'unreadable-lease', null);
            }
            if (recordProof !== 'stopped') {
              return buildProof(false, 'unbound-lease', lease.record);
            }
            // Remove the matching lease while the record still holds the
            // evidence that proves the step stopped. A failed removal must not
            // clear that evidence, or retries can no longer resolve the lease.
            if (!(await removeIfPresentStrict(leaseFile))) {
              return buildProof(false, 'unreadable-lease', null);
            }
          }
          const settled: StepRecord = {
            ...liveness.record,
            state: 'fenced',
            gitState: 'exited',
            gitPid: null,
            gitPgid: null,
            gitStart: null,
          };
          writeFileAtomicReplaceSync(recordFile, JSON.stringify(settled));
          return null;
        },
      );
      if (blocked !== null) return blocked;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ELOCKED') {
        return buildProof(false, 'unreadable-lease', null);
      }
      throw error;
    }
  }
  return buildProof(true, liveness.reason, liveness.record);
}
