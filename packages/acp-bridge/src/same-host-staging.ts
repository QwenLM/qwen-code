/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  MAX_RETAINED_SNAPSHOTS,
  snapshotArgsUnavailable,
  type WorkflowSnapshot,
} from '@qwen-code/qwen-code-core/agents/workflow-snapshot.js';
import {
  openNoFollow,
  readRangeAsync,
} from '@qwen-code/qwen-code-core/noFollowOpen';
import {
  LOAD_REPLAY_META_KEY,
  type BridgeSessionState,
} from './bridgeTypes.js';
import { DAEMON_ACP_NDJSON_LIMITS } from './ndJsonStream.js';
import type {
  ServeSessionTaskStatus,
  ServeSessionTasksStatus,
  ServeSessionWorkflowTaskStatus,
} from './status.js';

/**
 * Capability advertised in `initialize.clientCapabilities._meta` by a
 * same-host `qwen serve` daemon to let its child `qwen --acp` process stage
 * oversized text writes and bulk load-replay envelopes through a private
 * daemon-owned `0o700` directory instead of serializing >256 KiB inline over
 * the single-threaded ACP stdio NDJSON pipe.
 */
export const SAME_HOST_STAGING_CAPABILITY_META_KEY = 'qwenSameHostStaging';
export const STAGED_WRITE_META_KEY = 'qwenStagedWrite';
export const STAGED_LOAD_REPLAY_META_KEY = 'qwenLoadReplayStaged';
export const SAME_HOST_STAGING_VERSION = 1 as const;

/**
 * Default payload threshold (128 KiB) above which same-host writes and bulk
 * replay envelopes are staged to keep ACP stdio NDJSON frames safely below the
 * 256 KiB large-frame observer threshold even after JSON escaping.
 */
export const SAME_HOST_STAGING_THRESHOLD_BYTES = 128 * 1024;

/**
 * Upper bound on staged `fs/write_text_file` payload reads (16 MiB). Kept
 * above `WorkspaceFileSystem`'s 5 MiB `MAX_WRITE_BYTES` ceiling so oversized
 * writes still reach WFS and produce its standard `file_too_large` error and
 * audit event while bounding daemon heap allocation.
 */
export const STAGED_WRITE_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Upper bound on staged `LOAD_REPLAY` envelope reads, aligned with the ACP
 * NDJSON frame cap.
 */
export const STAGED_LOAD_REPLAY_MAX_BYTES =
  DAEMON_ACP_NDJSON_LIMITS.maxFrameBytes;

export type StagedPayloadExtension = 'txt' | 'json';

const STAGED_FILENAME_PATTERNS: Record<StagedPayloadExtension, RegExp> = {
  txt: /^[0-9a-f]{32}\.txt$/,
  json: /^[0-9a-f]{32}\.json$/,
};

export interface SameHostStagingCapability {
  v: typeof SAME_HOST_STAGING_VERSION;
  dir: string;
  thresholdBytes: number;
}

export interface StagedPayloadRef {
  v: typeof SAME_HOST_STAGING_VERSION;
  fileName: string;
  byteLength: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function hasOwnMetaKey(meta: unknown, key: string): boolean {
  return isRecord(meta) && Object.hasOwn(meta, key);
}

export function parseSameHostStagingCapability(
  clientCapabilitiesMeta: unknown,
): SameHostStagingCapability | undefined {
  if (!isRecord(clientCapabilitiesMeta)) return undefined;
  const raw = clientCapabilitiesMeta[SAME_HOST_STAGING_CAPABILITY_META_KEY];
  if (!isRecord(raw)) return undefined;
  if (raw['v'] !== SAME_HOST_STAGING_VERSION) return undefined;
  const dir = raw['dir'];
  const thresholdBytes = raw['thresholdBytes'];
  if (typeof dir !== 'string' || dir.length === 0 || !path.isAbsolute(dir)) {
    return undefined;
  }
  if (
    typeof thresholdBytes !== 'number' ||
    !Number.isSafeInteger(thresholdBytes) ||
    thresholdBytes <= 0
  ) {
    return undefined;
  }
  return {
    v: SAME_HOST_STAGING_VERSION,
    dir,
    thresholdBytes,
  };
}

export function parseStagedPayloadRef(
  raw: unknown,
  extension: StagedPayloadExtension,
  maxBytes: number,
): StagedPayloadRef | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw['v'] !== SAME_HOST_STAGING_VERSION) return undefined;
  const fileName = raw['fileName'];
  const byteLength = raw['byteLength'];
  if (
    typeof fileName !== 'string' ||
    !STAGED_FILENAME_PATTERNS[extension].test(fileName)
  ) {
    return undefined;
  }
  if (
    typeof byteLength !== 'number' ||
    !Number.isSafeInteger(byteLength) ||
    byteLength < 0 ||
    byteLength > maxBytes
  ) {
    return undefined;
  }
  return {
    v: SAME_HOST_STAGING_VERSION,
    fileName,
    byteLength,
  };
}

export async function createSameHostStagingDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-acp-stage-'));
  if (process.platform !== 'win32') {
    await fs.chmod(dir, 0o700);
  }
  return fs.realpath(dir);
}

export async function cleanupSameHostStagingDir(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
}

export async function verifySameHostStagingDir(dir: string): Promise<void> {
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('Same-host staging directory is not a regular directory');
  }
  if (process.getuid !== undefined && stat.uid !== process.getuid()) {
    throw new Error('Same-host staging directory is not owned by current user');
  }
  if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
    throw new Error('Same-host staging directory permissions must be 0700');
  }
}

export async function writeStagedPayload(
  dir: string,
  payload: string | Buffer,
  extension: StagedPayloadExtension,
): Promise<{ ref: StagedPayloadRef; filePath: string }> {
  await verifySameHostStagingDir(dir);
  const buf =
    typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  const fileName = `${randomBytes(16).toString('hex')}.${extension}`;
  const filePath = path.join(dir, fileName);
  await fs.writeFile(filePath, buf, { flag: 'wx', mode: 0o600 });
  return {
    ref: {
      v: SAME_HOST_STAGING_VERSION,
      fileName,
      byteLength: buf.byteLength,
    },
    filePath,
  };
}

export async function readAndUnlinkStagedPayload(
  dir: string,
  rawRef: unknown,
  extension: StagedPayloadExtension,
  maxBytes: number,
): Promise<string> {
  const ref = parseStagedPayloadRef(rawRef, extension, maxBytes);
  if (!ref) {
    throw new Error('Invalid staged payload metadata');
  }
  await verifySameHostStagingDir(dir);
  const filePath = path.join(dir, ref.fileName);
  let handle: fs.FileHandle | undefined;
  let shouldUnlink = false;
  try {
    handle = await openNoFollow(filePath, { nonBlocking: true });
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error('Staged payload is not a regular file');
    }
    if (process.platform !== 'win32' && stat.nlink !== 1) {
      throw new Error('Staged payload must not have multiple hard links');
    }
    if (process.getuid !== undefined && stat.uid !== process.getuid()) {
      throw new Error('Staged payload is not owned by current user');
    }
    shouldUnlink = true;
    if (stat.size !== ref.byteLength || stat.size > maxBytes) {
      throw new Error(
        `Staged payload size mismatch (expected ${ref.byteLength}, got ${stat.size})`,
      );
    }
    const buf = Buffer.allocUnsafe(ref.byteLength);
    const bytesRead =
      ref.byteLength > 0
        ? await readRangeAsync(handle, buf, ref.byteLength, 0)
        : 0;
    if (bytesRead !== ref.byteLength) {
      throw new Error(
        `Staged payload truncated (expected ${ref.byteLength}, read ${bytesRead})`,
      );
    }
    const probe = Buffer.allocUnsafe(1);
    const extra = await handle.read(probe, 0, 1, ref.byteLength);
    if (extra.bytesRead !== 0) {
      throw new Error('Staged payload grew during read');
    }
    return buf.toString('utf8');
  } finally {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    if (shouldUnlink) {
      await fs.unlink(filePath).catch(() => undefined);
    }
  }
}

export interface SameHostStagingManager {
  getCapability(): Promise<SameHostStagingCapability | undefined>;
  getDir(): string | undefined;
  cleanup(): Promise<void>;
}

export function createSameHostStagingManager(
  enabled: boolean,
): SameHostStagingManager {
  let dir: string | undefined;
  let pending: Promise<string> | undefined;
  let disposed = false;

  return {
    async getCapability(): Promise<SameHostStagingCapability | undefined> {
      if (!enabled || disposed) return undefined;
      if (!dir) {
        if (!pending) {
          pending = createSameHostStagingDir().then(
            (created) => {
              if (disposed) {
                void cleanupSameHostStagingDir(created);
                throw new Error('Same-host staging disposed during creation');
              }
              dir = created;
              return created;
            },
            (err) => {
              pending = undefined;
              throw err;
            },
          );
        }
        try {
          dir = await pending;
        } catch {
          return undefined;
        }
      }
      if (disposed || !dir) return undefined;
      return {
        v: SAME_HOST_STAGING_VERSION,
        dir,
        thresholdBytes: SAME_HOST_STAGING_THRESHOLD_BYTES,
      };
    },
    getDir(): string | undefined {
      return disposed ? undefined : dir;
    },
    async cleanup(): Promise<void> {
      disposed = true;
      const inFlight = pending;
      pending = undefined;
      const created = dir;
      dir = undefined;
      if (inFlight) {
        const resolved = await inFlight.catch(() => undefined);
        if (resolved) await cleanupSameHostStagingDir(resolved);
      }
      if (created) {
        await cleanupSameHostStagingDir(created);
      }
    },
  };
}

export async function resolveStagedLoadReplayState(
  state: BridgeSessionState,
  stagingDir: string | undefined,
): Promise<BridgeSessionState> {
  if (!hasOwnMetaKey(state._meta, STAGED_LOAD_REPLAY_META_KEY)) {
    return state;
  }
  const rawMeta = state._meta as Record<string, unknown>;
  if (Object.hasOwn(rawMeta, LOAD_REPLAY_META_KEY)) {
    throw new Error(
      'Invalid load response: cannot carry both inline and staged qwen.session.loadReplay',
    );
  }
  if (!stagingDir) {
    throw new Error(
      'Staged qwen.session.loadReplay received while same-host staging is disabled',
    );
  }
  const jsonText = await readAndUnlinkStagedPayload(
    stagingDir,
    rawMeta[STAGED_LOAD_REPLAY_META_KEY],
    'json',
    STAGED_LOAD_REPLAY_MAX_BYTES,
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new Error(
      `Invalid staged qwen.session.loadReplay JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const nextMeta = { ...rawMeta };
  delete nextMeta[STAGED_LOAD_REPLAY_META_KEY];
  nextMeta[LOAD_REPLAY_META_KEY] = parsed;
  return { ...state, _meta: nextMeta };
}

export type WorkflowHistoryStorageAnchor = 'workspace' | 'effective';

export type SessionTasksResponseWithAnchor = ServeSessionTasksStatus & {
  workflowHistoryAnchor?: WorkflowHistoryStorageAnchor;
};

export function stripWorkflowHistoryAnchor(
  status: SessionTasksResponseWithAnchor,
): {
  clean: ServeSessionTasksStatus;
  anchor: WorkflowHistoryStorageAnchor | undefined;
} {
  const rawAnchor = status.workflowHistoryAnchor;
  const anchor =
    rawAnchor === 'workspace' || rawAnchor === 'effective'
      ? rawAnchor
      : undefined;
  if (!Object.hasOwn(status, 'workflowHistoryAnchor')) {
    return { clean: status, anchor };
  }
  const { workflowHistoryAnchor: _omitted, ...clean } = status;
  return { clean, anchor };
}

export function mergeLocalWorkflowHistoryTasks(
  status: ServeSessionTasksStatus,
  persistedHistory: readonly ServeSessionWorkflowTaskStatus[],
): ServeSessionTasksStatus {
  const nonHistoricalTasks: ServeSessionTaskStatus[] = [];
  const unpersistedHistorical: ServeSessionWorkflowTaskStatus[] = [];
  const liveWorkflowIds = new Set<string>();
  for (const task of status.tasks) {
    if (task.kind === 'workflow' && task.isHistorical === true) {
      unpersistedHistorical.push(task);
    } else {
      nonHistoricalTasks.push(task);
      if (task.kind === 'workflow') {
        liveWorkflowIds.add(task.id);
      }
    }
  }
  const byRunId = new Map<string, ServeSessionWorkflowTaskStatus>();
  for (const snapshot of persistedHistory) {
    byRunId.set(snapshot.id, snapshot);
  }
  for (const snapshot of unpersistedHistorical) {
    if (!byRunId.has(snapshot.id)) {
      byRunId.set(snapshot.id, snapshot);
    }
  }
  const retainedHistory = [...byRunId.values()]
    .sort((a, b) => b.startTime - a.startTime)
    .slice(0, MAX_RETAINED_SNAPSHOTS)
    .filter((snapshot) => !liveWorkflowIds.has(snapshot.id));
  const mergedTasks = [...nonHistoricalTasks, ...retainedHistory].sort(
    (a, b) => a.startTime - b.startTime,
  );
  return {
    ...status,
    tasks: mergedTasks,
  };
}

function optionalField<K extends string, V>(
  key: K,
  value: V | undefined,
): { [P in K]: V } | Record<string, never> {
  return value !== undefined
    ? ({ [key]: value } as { [P in K]: V })
    : ({} as Record<string, never>);
}

function plannedPhasesFromMeta(
  meta: WorkflowSnapshot['meta'] | undefined,
): ServeSessionWorkflowTaskStatus['plannedPhases'] {
  if (!meta?.phases?.length) return undefined;
  return meta.phases.map(({ title, detail }) =>
    detail === undefined ? { title } : { title, detail },
  );
}

export function serializeWorkflowSnapshot(
  snapshot: WorkflowSnapshot,
): ServeSessionWorkflowTaskStatus {
  const end = snapshot.endTime ?? snapshot.startTime;
  return {
    kind: 'workflow',
    id: snapshot.runId,
    ...optionalField('parentSessionId', snapshot.parentSessionId),
    isHistorical: true,
    ...optionalField('argsOmitted', snapshot.argsOmitted),
    ...optionalField(
      'argsUnavailable',
      snapshotArgsUnavailable(snapshot) === undefined
        ? undefined
        : (true as const),
    ),
    ...optionalField('toolUseId', snapshot.toolUseId),
    ...optionalField('workflowName', snapshot.workflowName),
    ...optionalField(
      'sourceRef',
      snapshot.sourceRef && { ...snapshot.sourceRef },
    ),
    ...optionalField(
      'workflowCalls',
      snapshot.workflowCalls?.map((call) => ({ ...call })),
    ),
    ...optionalField('workflowCallsTruncated', snapshot.workflowCallsTruncated),
    ...optionalField('sourceRunId', snapshot.sourceRunId),
    ...optionalField('startMode', snapshot.startMode),
    label:
      snapshot.meta?.name ??
      snapshot.workflowName ??
      snapshot.description ??
      snapshot.runId,
    description:
      snapshot.meta?.description ?? snapshot.description ?? snapshot.runId,
    status: snapshot.status,
    startTime: snapshot.startTime,
    ...optionalField('endTime', snapshot.endTime),
    runtimeMs: Math.max(0, end - snapshot.startTime),
    isBackgrounded: false,
    currentPhase: snapshot.phases.at(-1) ?? null,
    phaseVisits: (snapshot.phaseVisits ?? []).map((visit) => ({ ...visit })),
    ...optionalField('plannedPhases', plannedPhasesFromMeta(snapshot.meta)),
    dispatches: (snapshot.dispatches ?? []).map((dispatch) => ({
      ...dispatch,
      dependsOn: [...dispatch.dependsOn],
    })),
    agentsDispatched: snapshot.agentsDispatched,
    agentsCompleted: snapshot.agentsCompleted,
    agentsRespawned: snapshot.agentsRespawned ?? 0,
    ...optionalField(
      'sizeWarning',
      snapshot.sizeWarning ? { ...snapshot.sizeWarning } : undefined,
    ),
    tokensSpent: snapshot.tokensSpent,
    tokenBudgetTotal: snapshot.tokenBudgetTotal,
    recentLogs: [...snapshot.recentLogs],
    ...optionalField(
      'events',
      snapshot.events?.map((event) => ({ ...event })),
    ),
    pendingApprovalCount: 0,
    ...optionalField('error', snapshot.error),
  };
}
