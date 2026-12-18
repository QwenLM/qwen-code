/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import {
  atomicWriteFile,
  atomicWriteFileSync,
} from '../utils/atomicFileWrite.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import * as jsonl from '../utils/jsonl-utils.js';
import {
  openNoFollow,
  openNoFollowWrite,
  openSyncNoFollow,
} from '../utils/no-follow-open.js';
import { serializeFileOperation } from '../omni/json-cache-file.js';
import type { RootAgentToolOwnerResolver } from '../agents/agent-transcript.js';
import { isLifecycleUiTelemetryEvent } from '../utils/transcript-records.js';
import {
  telemetryRecordIdentity,
  type TelemetryDeletionIds,
} from '../utils/message-group-deletion.js';
import type {
  ChatRecord,
  UiTelemetryRecordPayload,
} from './chatRecordingService.js';
import {
  acquireSessionArchiveWriteLock,
  assertSessionArchiveGeneration,
  type SessionArchiveReadIdentity,
} from './session-archive-write-fence.js';
import {
  SessionWriterUnavailableError,
  type SessionWriterLease,
} from './session-writer-lease.js';
import type { UiEvent } from '../telemetry/uiTelemetry.js';

export const SESSION_TELEMETRY_SIDECAR_SUFFIX = '.telemetry.json';

const debugLogger = createDebugLogger('SESSION_TELEMETRY_SIDECAR');

export interface TelemetrySidecarLegacyGeneration {
  readonly filePath: string;
  readonly value?: string | undefined;
  readonly readIdentity?: SessionArchiveReadIdentity;
}

export function sessionTelemetrySidecarPath(
  chatsDir: string,
  sessionId: string,
): string {
  return path.join(chatsDir, `${sessionId}${SESSION_TELEMETRY_SIDECAR_SUFFIX}`);
}

export function sessionTelemetrySidecarPathForTranscript(
  transcriptPath: string,
): string {
  const sessionId = path.basename(transcriptPath, '.jsonl');
  return sessionTelemetrySidecarPath(path.dirname(transcriptPath), sessionId);
}

export function probeSessionTelemetrySidecar(transcriptPath: string): {
  exists: boolean;
  mtimeMs: number | undefined;
} {
  const sidecarPath = sessionTelemetrySidecarPathForTranscript(transcriptPath);
  try {
    const stats = fs.lstatSync(sidecarPath, { throwIfNoEntry: false });
    if (stats === undefined) {
      return { exists: false, mtimeMs: undefined };
    }
    if (stats.isFile()) {
      return { exists: true, mtimeMs: stats.mtimeMs };
    }
    return { exists: fs.existsSync(sidecarPath), mtimeMs: undefined };
  } catch {
    return { exists: false, mtimeMs: undefined };
  }
}

export function hasSessionTelemetrySidecar(transcriptPath: string): boolean {
  try {
    return fs.existsSync(
      sessionTelemetrySidecarPathForTranscript(transcriptPath),
    );
  } catch {
    return false;
  }
}

function isTelemetryRecord(record: ChatRecord): boolean {
  return record.type === 'system' && record.subtype === 'ui_telemetry';
}

export async function forEachSessionTelemetrySidecarRecord(
  filePath: string,
  onRecord: (record: ChatRecord) => void,
  options?: {
    lineFilter?: (rawLine: string) => boolean;
    throwOnReadError?: boolean;
  },
): Promise<void> {
  if (!fs.existsSync(filePath)) return;
  let handle: FileHandle | undefined;
  let stream: fs.ReadStream | undefined;
  let rl: readline.Interface | undefined;
  try {
    handle = await openNoFollow(filePath, { nonBlocking: true });
    const stat = await handle.stat();
    if (!stat.isFile()) return;
    stream = handle.createReadStream({ autoClose: false });
    rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    for await (const rawLine of rl) {
      if (!rawLine.trim()) continue;
      if (options?.lineFilter && !options.lineFilter(rawLine)) continue;
      for (const record of jsonl.parseLineTolerant<ChatRecord>(
        rawLine,
        filePath,
      )) {
        if (isTelemetryRecord(record)) onRecord(record);
      }
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (options?.throwOnReadError) {
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    } else if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP') {
      debugLogger.debug(
        `Failed to read telemetry sidecar ${filePath}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  } finally {
    rl?.close();
    stream?.destroy();
    await handle?.close().catch(() => undefined);
  }
}

export async function readSessionTelemetrySidecarRecords(
  filePath: string,
  filter?: (record: ChatRecord) => boolean,
  options?: {
    lineFilter?: (rawLine: string) => boolean;
    throwOnReadError?: boolean;
  },
): Promise<ChatRecord[]> {
  const records: ChatRecord[] = [];
  await forEachSessionTelemetrySidecarRecord(
    filePath,
    (record) => {
      if (!filter || filter(record)) records.push(record);
    },
    options,
  );
  return records;
}

export function isTelemetryRecordDeleted(
  record: ChatRecord,
  deletedTelemetry: TelemetryDeletionIds | undefined,
  resolveRootAgentToolOwner?: RootAgentToolOwnerResolver,
): boolean {
  if (
    !deletedTelemetry?.deletedTelemetryPromptIds?.length &&
    !deletedTelemetry?.deletedTelemetryAgentLaunchIds?.length
  ) {
    return false;
  }
  const { promptId, legacyLaunchId } = telemetryRecordIdentity(
    record,
    resolveRootAgentToolOwner,
  );
  if (promptId !== undefined) {
    return Boolean(
      deletedTelemetry.deletedTelemetryPromptIds?.includes(promptId),
    );
  }
  return (
    legacyLaunchId !== undefined &&
    Boolean(
      deletedTelemetry.deletedTelemetryAgentLaunchIds?.includes(legacyLaunchId),
    )
  );
}

/**
 * Keeps only sidecar telemetry written on the active conversation branch and
 * not covered by a deletion tombstone. `parentUuid` is the main transcript
 * tail the event was recorded against, so rewound branches detach naturally.
 */
export function filterActiveTelemetrySidecarRecords(
  records: readonly ChatRecord[],
  options: {
    sessionId?: string;
    activeUuids?: ReadonlySet<string>;
    deletedTelemetry?: TelemetryDeletionIds;
    resolveRootAgentToolOwner?: RootAgentToolOwnerResolver;
  },
): ChatRecord[] {
  const {
    sessionId,
    activeUuids,
    deletedTelemetry,
    resolveRootAgentToolOwner,
  } = options;
  return records.filter((record) => {
    if (sessionId !== undefined && record.sessionId !== sessionId) return false;
    if (
      activeUuids !== undefined &&
      record.parentUuid !== null &&
      !activeUuids.has(record.parentUuid)
    ) {
      return false;
    }
    return !isTelemetryRecordDeleted(
      record,
      deletedTelemetry,
      resolveRootAgentToolOwner,
    );
  });
}

export function collectReplayUiTelemetryEvents(
  records: readonly ChatRecord[],
): UiEvent[] {
  const events: UiEvent[] = [];
  for (const record of records) {
    const uiEvent = (
      record.systemPayload as UiTelemetryRecordPayload | undefined
    )?.uiEvent;
    if (uiEvent && !isLifecycleUiTelemetryEvent(uiEvent)) {
      events.push(uiEvent as UiEvent);
    }
  }
  return events;
}

/**
 * Selects sidecar telemetry whose anchor record is present in a transcript
 * page. Anchors absent from the page belong to other pages (or abandoned
 * branches) and are left for the page that carries them.
 */
export function selectPageTelemetrySidecarRecords(
  sidecarRecords: readonly ChatRecord[],
  pageRecords: readonly ChatRecord[],
  sessionId?: string,
): ChatRecord[] {
  const pageUuids = new Set(pageRecords.map((record) => record.uuid));
  const pageHasRoot = pageRecords.some((record) => record.parentUuid === null);
  return sidecarRecords.filter((record) => {
    if (sessionId !== undefined && record.sessionId !== sessionId) return false;
    if (record.parentUuid === null) return pageHasRoot;
    return pageUuids.has(record.parentUuid);
  });
}

/**
 * Inserts sidecar telemetry after the main-chain record it was anchored to,
 * preserving sidecar append order for events sharing an anchor.
 */
export function mergeTelemetryRecordsIntoMessages(
  messages: readonly ChatRecord[],
  sidecarRecords: readonly ChatRecord[],
): ChatRecord[] {
  if (sidecarRecords.length === 0) return [...messages];
  const afterAnchor = new Map<string | null, ChatRecord[]>();
  for (const record of sidecarRecords) {
    const anchor = record.parentUuid ?? null;
    const bucket = afterAnchor.get(anchor) ?? [];
    bucket.push(record);
    afterAnchor.set(anchor, bucket);
  }
  const merged: ChatRecord[] = [];
  const leading = afterAnchor.get(null);
  if (leading) merged.push(...leading);
  for (const message of messages) {
    merged.push(message);
    const bucket = afterAnchor.get(message.uuid);
    if (bucket) merged.push(...bucket);
  }
  return merged;
}

async function openTelemetrySidecarForAppend(
  filePath: string,
): Promise<FileHandle> {
  try {
    return await openNoFollowWrite(filePath, {
      access: 'append',
      createExclusive: false,
      mode: 0o600,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    try {
      return await openNoFollowWrite(filePath, {
        access: 'append',
        createExclusive: true,
        mode: 0o600,
      });
    } catch (createError) {
      if ((createError as NodeJS.ErrnoException).code === 'EEXIST') {
        return openNoFollowWrite(filePath, {
          access: 'append',
          createExclusive: false,
          mode: 0o600,
        });
      }
      throw createError;
    }
  }
}

export async function appendFencedSessionTelemetrySidecarRecord(
  sidecarPath: string,
  record: ChatRecord,
  lease?: SessionWriterLease,
  generation?: TelemetrySidecarLegacyGeneration,
): Promise<void> {
  const line = `${JSON.stringify(record)}\n`;
  const commit = async (assertCanCommit: () => void): Promise<void> => {
    await serializeFileOperation(path.resolve(sidecarPath), async () => {
      assertCanCommit();
      await fsPromises.mkdir(path.dirname(sidecarPath), { recursive: true });
      const handle = await openTelemetrySidecarForAppend(sidecarPath);
      try {
        assertCanCommit();
        await handle.writeFile(line, 'utf8');
      } finally {
        await handle.close().catch(() => undefined);
      }
    });
  };
  if (lease) {
    await lease.assertOwnedAndUnchanged();
    await commit(() => {
      if (lease.isReleased) throw new SessionWriterUnavailableError();
    });
    return;
  }
  if (!generation) {
    throw new SessionWriterUnavailableError();
  }
  const lock = await acquireSessionArchiveWriteLock(generation.filePath, {
    retryContention: true,
  });
  try {
    lock.assertHeld();
    assertSessionArchiveGeneration(
      generation.filePath,
      generation.value,
      generation.readIdentity,
    );
    await commit(() => lock.assertHeld());
  } finally {
    await lock.release();
  }
}

async function writeSessionTelemetrySidecarRecordsUnlocked(
  filePath: string,
  records: readonly ChatRecord[],
): Promise<void> {
  if (records.length === 0) {
    removeSessionTelemetrySidecar(filePath);
    return;
  }
  const payload = `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
  await fsPromises.mkdir(path.dirname(filePath), { recursive: true });
  await atomicWriteFile(filePath, payload, { mode: 0o600, noFollow: true });
}

export async function writeSessionTelemetrySidecarRecords(
  filePath: string,
  records: readonly ChatRecord[],
): Promise<void> {
  await serializeFileOperation(path.resolve(filePath), () =>
    writeSessionTelemetrySidecarRecordsUnlocked(filePath, records),
  );
}

export async function pruneSessionTelemetrySidecar(
  filePath: string,
  isRemoved: (record: ChatRecord) => boolean,
): Promise<boolean> {
  return serializeFileOperation(path.resolve(filePath), async () => {
    let handle: FileHandle | undefined;
    try {
      handle = await openNoFollow(filePath, { nonBlocking: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return false;
      throw error;
    }
    await handle.close().catch(() => undefined);
    const records = await readSessionTelemetrySidecarRecords(filePath);
    const kept = records.filter((record) => !isRemoved(record));
    if (kept.length === records.length) return false;
    await writeSessionTelemetrySidecarRecordsUnlocked(filePath, kept);
    return true;
  });
}

export function removeSessionTelemetrySidecar(filePath: string): void {
  try {
    fs.rmSync(filePath, { force: true });
  } catch (error) {
    debugLogger.warn(
      `Failed to remove telemetry sidecar ${filePath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

export function moveSessionTelemetrySidecar(from: string, to: string): void {
  if (path.resolve(from) === path.resolve(to)) return;
  const clearRegularTarget = () => {
    try {
      const targetStats = fs.lstatSync(to, { throwIfNoEntry: false });
      if (targetStats?.isFile()) {
        removeSessionTelemetrySidecar(to);
      }
    } catch {
      // Best-effort cleanup of stale destination sidecar.
    }
  };
  let stats: fs.Stats | undefined;
  try {
    stats = fs.lstatSync(from, { throwIfNoEntry: false });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      clearRegularTarget();
      return;
    }
    throw error;
  }
  if (!stats?.isFile()) {
    clearRegularTarget();
    return;
  }
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.renameSync(from, to);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      clearRegularTarget();
      return;
    }
    if (code !== 'EXDEV') throw error;
    let fd: number | undefined;
    let buf: Buffer | undefined;
    try {
      fd = openSyncNoFollow(from, { nonBlocking: true });
      if (fs.fstatSync(fd).isFile()) {
        buf = fs.readFileSync(fd);
      }
    } catch (readError) {
      if ((readError as NodeJS.ErrnoException).code === 'ENOENT') {
        clearRegularTarget();
        return;
      }
      throw readError;
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // Best-effort descriptor cleanup.
        }
      }
    }
    if (!buf) {
      clearRegularTarget();
      return;
    }
    atomicWriteFileSync(to, buf, { mode: 0o600, noFollow: true });
    try {
      fs.unlinkSync(from);
    } catch (unlinkError) {
      try {
        fs.rmSync(to, { force: true });
      } catch {
        // Best-effort rollback of destination copy.
      }
      throw unlinkError;
    }
  }
}
