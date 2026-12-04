/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Runtime status sidecar for an active interactive Qwen Code session.
 *
 * This module writes a small JSON file alongside the session's chat log
 * while an interactive session is alive. It exists so that **external**
 * tools (terminal multiplexers, tab managers, IDE integrations,
 * observability daemons) can answer the question:
 *
 *     "Which Qwen Code session is the running PID X serving?"
 *
 * The CLI does not embed the session id in `argv` for fresh
 * (non-resumed) sessions, and the OS process title can be truncated, so
 * a side-channel file that records the explicit
 * `(pid, session_id, work_dir, ...)` tuple is the most reliable
 * cross-platform signal.
 *
 * Lifecycle:
 * - Written on session start (clean launch or resume); the resume case
 *   atomically overwrites whatever the previous PID wrote.
 * - **Not** deleted on clean `/quit` or on crash. From an external
 *   observer's standpoint the recorded PID no longer exists in either
 *   case. Check both liveness and `proc_start` when present: a recycled
 *   PID can otherwise make an old record look live.
 * - `clearRuntimeStatus` exists for the narrow case where the same PID
 *   keeps running while no longer serving the recorded session
 *   (e.g. a hypothetical future mode-switch). Not currently invoked.
 *
 * The file is written via `atomicWriteJSON` (write-to-temp + rename,
 * with in-place fallback when ownership differs).
 * The schema is small and stable; external consumers should treat
 * unknown fields as forward-compatible additions.
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { atomicWriteJSON } from './atomicFileWrite.js';
import { isNodeError } from './errors.js';
import {
  isZombie,
  readPidNamespaceId,
  readProcStartToken,
} from './process-liveness.js';

export const RUNTIME_STATUS_SCHEMA_VERSION = 1;

/** Snapshot of a live Qwen Code session process for external observers. */
export interface RuntimeStatus {
  schemaVersion: number;
  pid: number;
  /** Identity of the recorded PID; null when the platform has no token. */
  procStart: string | null;
  /**
   * PID-namespace identity of the writer (see `readPidNamespaceId`); null
   * when the platform does not expose it or the record predates the field.
   * A PID number and its `procStart` token only identify a process within
   * the namespace that assigned them, so a reader in a different namespace
   * must not judge this record by its own `/proc`.
   */
  pidNs: number | null;
  sessionId: string;
  workDir: string;
  hostname: string;
  /** Epoch seconds (with sub-second precision). Matches kimi-cli's format. */
  startedAt: number;
  qwenVersion: string | null;
}

/**
 * On-disk JSON shape. Keys are snake_case to match the cross-tool
 * convention established by kimi-cli's `runtime.json`, so external
 * observers can use one parser for both ecosystems.
 */
interface RuntimeStatusOnDisk {
  schema_version: number;
  pid: number;
  proc_start: string | null;
  pid_ns: number | null;
  session_id: string;
  work_dir: string;
  hostname: string;
  started_at: number;
  qwen_version: string | null;
}

export interface WriteRuntimeStatusFields {
  sessionId: string;
  workDir: string;
  /** Defaults to `process.pid`. */
  pid?: number;
  /**
   * Defaults to the platform token for `pid`. Tests and trusted records can
   * override it; `null` means no identity token is available.
   */
  procStart?: string | null;
  /**
   * Defaults to the local PID-namespace id. Tests and trusted records can
   * override it; `null` means no namespace identity is available.
   */
  pidNs?: number | null;
  /** Defaults to `null`. Pass the value of `getCliVersion()`. */
  qwenVersion?: string | null;
}

/**
 * Write the runtime status file at `filePath`.
 *
 * The parent directory is created on demand. Exceptions propagate to
 * the caller; callers that want best-effort semantics should wrap in
 * a try/catch.
 */
export async function writeRuntimeStatus(
  filePath: string,
  fields: WriteRuntimeStatusFields,
): Promise<string> {
  const pid = fields.pid ?? process.pid;
  let procStart = fields.procStart;
  if (procStart === undefined) {
    procStart = readProcStartToken(pid);
    // Startup registration runs under fd pressure, and boot-id read failures
    // are never cached, so one retry is what the sibling writers rely on to
    // recover instead of persisting a null token for the whole session.
    if (procStart === null && process.platform === 'linux') {
      procStart = readProcStartToken(pid);
    }
  }
  let pidNs = fields.pidNs;
  if (pidNs === undefined) {
    pidNs = readPidNamespaceId();
    // Same transient fd-pressure window as the start token above; one retry
    // mirrors the sibling writers. A null namespace is tolerated here (unlike
    // the session registry): runtime.json is never swept by this writer, and
    // readers fall back to the proc_start comparison for namespace-less records.
    if (pidNs === null && process.platform === 'linux') {
      pidNs = readPidNamespaceId();
    }
  }
  const payload: RuntimeStatusOnDisk = {
    schema_version: RUNTIME_STATUS_SCHEMA_VERSION,
    pid,
    proc_start: procStart,
    pid_ns: pidNs,
    session_id: fields.sessionId,
    work_dir: fields.workDir,
    hostname: os.hostname(),
    started_at: Date.now() / 1000,
    qwen_version: fields.qwenVersion ?? null,
  };

  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await atomicWriteJSON(filePath, payload);
  return filePath;
}

/**
 * Read the runtime status file at `filePath`, if present.
 *
 * Returns `null` if the file is missing, malformed (truncated UTF-8,
 * invalid JSON, non-object payload, wrong field types), or written by a
 * schema version this code does not understand. The function never
 * coerces null/array/object into a string just to satisfy the
 * dataclass.
 *
 * Note: a returned record only proves that *some* Qwen Code process
 * once claimed this session. The PID may already be dead (clean quit
 * or crash) or reused. Consumers must verify liveness and, when
 * `procStart` is non-null, process identity before treating the record
 * as a currently-running session.
 */
export async function readRuntimeStatus(
  filePath: string,
  options: { signal?: AbortSignal } = {},
): Promise<RuntimeStatus | null> {
  let raw: string;
  try {
    options.signal?.throwIfAborted();
    raw = options.signal
      ? await fs.readFile(filePath, {
          encoding: 'utf-8',
          signal: options.signal,
        })
      : await fs.readFile(filePath, 'utf-8');
  } catch {
    options.signal?.throwIfAborted();
    return null;
  }
  options.signal?.throwIfAborted();

  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  options.signal?.throwIfAborted();

  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return null;
  }
  const obj = data as Record<string, unknown>;

  // Schema gate first: an unknown schema_version is not our concern.
  if (obj['schema_version'] !== RUNTIME_STATUS_SCHEMA_VERSION) {
    return null;
  }

  const schemaVersion = obj['schema_version'];
  const pid = obj['pid'];
  const procStart = obj['proc_start'];
  const pidNs = obj['pid_ns'];
  const sessionId = obj['session_id'];
  const workDir = obj['work_dir'];
  const hostname = obj['hostname'];
  const startedAt = obj['started_at'];
  const qwenVersion = obj['qwen_version'];

  if (!isFiniteInteger(schemaVersion)) return null;
  if (!isFiniteInteger(pid)) return null;
  if (procStart !== undefined && procStart !== null) {
    // An empty token is not a readable identity: it would always mismatch the
    // current token and judge a live session dead. Treat it as malformed.
    if (typeof procStart !== 'string' || procStart.length === 0) return null;
  }
  if (pidNs !== undefined && pidNs !== null && !isFiniteInteger(pidNs)) {
    return null;
  }
  if (typeof sessionId !== 'string') return null;
  if (typeof workDir !== 'string') return null;
  if (typeof hostname !== 'string') return null;
  if (typeof startedAt !== 'number' || !Number.isFinite(startedAt)) {
    return null;
  }
  if (qwenVersion !== null && typeof qwenVersion !== 'string') return null;

  return {
    schemaVersion,
    pid,
    procStart: procStart ?? null,
    pidNs: pidNs ?? null,
    sessionId,
    workDir,
    hostname,
    startedAt,
    qwenVersion,
  };
}

export type RuntimeStatusPathState = 'active' | 'dead' | 'unknown' | 'missing';

/** Classify one runtime sidecar without judging a PID outside its namespace. */
export async function getRuntimeStatusPathState(
  statusPath: string,
  sessionId: string,
): Promise<RuntimeStatusPathState> {
  return classifyRuntimeStatus(
    statusPath,
    sessionId,
    await readRuntimeStatus(statusPath),
  );
}

export async function classifyRuntimeStatus(
  statusPath: string,
  sessionId: string,
  status: RuntimeStatus | null,
): Promise<RuntimeStatusPathState> {
  if (!status) {
    try {
      await fs.lstat(statusPath);
      return 'unknown';
    } catch (error) {
      return isNodeError(error) && error.code === 'ENOENT'
        ? 'missing'
        : 'unknown';
    }
  }
  if (status.sessionId.toLowerCase() !== sessionId.toLowerCase())
    return 'unknown';
  if (status.hostname !== os.hostname()) return 'unknown';
  if (status.pidNs !== null && status.pidNs !== readPidNamespaceId()) {
    return 'unknown';
  }

  const procStartMatches = (): boolean => {
    if (status.procStart === null) return true;
    const current = readProcStartToken(status.pid);
    return current === null || current === status.procStart;
  };

  try {
    process.kill(status.pid, 0);
    return !procStartMatches() || isZombie(status.pid) ? 'dead' : 'active';
  } catch (error) {
    if (isNodeError(error) && error.code === 'ESRCH') return 'dead';
    if (isNodeError(error) && error.code === 'EPERM') {
      return !procStartMatches() || isZombie(status.pid) ? 'dead' : 'active';
    }
    return 'unknown';
  }
}

/**
 * Remove the runtime status file at `filePath`, if present.
 *
 * Intentionally **not** called on `/quit` — an external observer should
 * combine PID liveness with `proc_start`, which is enough to recognize
 * the exited process even if its PID is later reused. This helper exists
 * for the narrow case where the **same process continues running** but
 * stops serving the recorded session.
 *
 * Safe to call multiple times and on paths that no longer exist;
 * `ENOENT` and other `OSError`-class failures are swallowed so cleanup
 * cannot disrupt the surrounding control flow.
 */
export async function clearRuntimeStatus(filePath: string): Promise<void> {
  try {
    await fs.unlink(filePath);
  } catch {
    // ignored: best-effort cleanup
  }
}

function isFiniteInteger(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v);
}
