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
  openNoFollow,
  readRangeAsync,
} from '@qwen-code/qwen-code-core/noFollowOpen';
import {
  LOAD_REPLAY_META_KEY,
  type BridgeSessionState,
} from '../bridgeTypes.js';
import { DAEMON_ACP_NDJSON_LIMITS } from '../channel/ndJsonStream.js';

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

/** Upper bound on creating the staging directory before staging is given up. */
const SAME_HOST_STAGING_CREATION_TIMEOUT_MS = 10_000;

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
  let creationSettled = false;
  let abandoned = false;
  let disposed = false;

  return {
    async getCapability(): Promise<SameHostStagingCapability | undefined> {
      if (!enabled || disposed || abandoned) return undefined;
      if (!dir) {
        if (!pending) {
          // Settled-ness belongs to this creation, not to the manager: a
          // fail-fast attempt followed by a hung retry must not inherit the
          // previous attempt's `true` and re-pin `cleanup()`.
          creationSettled = false;
          // A wedged TMPDIR would otherwise stay memoized in `pending` and
          // re-stall every later channel startup. Bound the attempt, and on
          // expiry give up staging for the rest of this manager's life while
          // still removing a directory that materialises afterwards.
          const creation = createSameHostStagingDir();
          let timedOut = false;
          void creation.then(
            (created) => {
              if (abandoned) void cleanupSameHostStagingDir(created);
            },
            () => {},
          );
          let expiryTimer: NodeJS.Timeout | undefined;
          const expiry = new Promise<string>((_resolve, reject) => {
            expiryTimer = setTimeout(() => {
              timedOut = true;
              reject(new Error('Same-host staging creation timed out'));
            }, SAME_HOST_STAGING_CREATION_TIMEOUT_MS);
            expiryTimer.unref?.();
          });
          pending = Promise.race([creation, expiry]).then(
            async (created) => {
              if (expiryTimer) clearTimeout(expiryTimer);
              creationSettled = true;
              if (disposed || abandoned) {
                await cleanupSameHostStagingDir(created);
                throw new Error('Same-host staging disposed during creation');
              }
              dir = created;
              return created;
            },
            (err) => {
              if (expiryTimer) clearTimeout(expiryTimer);
              creationSettled = true;
              pending = undefined;
              if (timedOut) abandoned = true;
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
      // A creation that never settles (hung TMPDIR) must not pin shutdown:
      // `bridge.shutdown()` awaits this in Promise.allSettled. The disposed
      // branch above removes the directory if the creation ever completes.
      if (inFlight && creationSettled && !abandoned) {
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

export async function discardStagedLoadReplayState(
  state: unknown,
  stagingDir: string | undefined,
): Promise<void> {
  if (!stagingDir || !isRecord(state)) return;
  if (!hasOwnMetaKey(state['_meta'], STAGED_LOAD_REPLAY_META_KEY)) return;
  const rawMeta = state['_meta'] as Record<string, unknown>;
  const ref = parseStagedPayloadRef(
    rawMeta[STAGED_LOAD_REPLAY_META_KEY],
    'json',
    STAGED_LOAD_REPLAY_MAX_BYTES,
  );
  if (!ref) return;
  try {
    await verifySameHostStagingDir(stagingDir);
    await fs.unlink(path.join(stagingDir, ref.fileName));
  } catch {
    // Best-effort cleanup for abandoned or failed restores.
  }
}

export {
  mergeLocalWorkflowHistoryTasks,
  serializeWorkflowSnapshot,
  stripWorkflowHistoryAnchor,
  type SessionTasksResponseWithAnchor,
  type WorkflowHistoryStorageAnchor,
} from '../session/workflow-history.js';
