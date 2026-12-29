/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { diffArrays } from 'diff';
import fs from 'node:fs/promises';
import type { Stats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDebugLogger } from '../utils/debugLogger.js';
import { escapeSystemReminderTags } from '../utils/xml.js';
import {
  decodeBufferWithEncodingInfoAsync,
  isBinarySample,
} from '../utils/fileUtils.js';
import { FileReadCache, type FileReadCacheObserver } from './fileReadCache.js';

const debugLogger = createDebugLogger('DIFF_REMEMBER');

export const MAX_FILE_BYTES = 1048576;
export const MAX_TRACKED_FILES = 100;
export const MAX_DIFF_LINES_PER_FILE = 200;
export const MAX_DIFF_BYTES_PER_FILE = 8192;
export const MAX_PROMPT_BYTES = 20480;
export const MAX_DETAILED_FILES = 15;
export const CONTEXT_LINES = 3;
export const MAX_DIFF_EDIT_LENGTH = 1000;
export const DIFF_TIMEOUT_MS = 100;

const displayPath = (filePath: string) => escapeSystemReminderTags(filePath);
const DETECTED_HEADER = (filePath: string) =>
  `Note: ${displayPath(filePath)} changed on disk since you last read it. That's usually deliberate, so take it as the current state rather than reverting it; if the change looks wrong, say so rather than undoing it yourself — otherwise no need to call it out. Here are the relevant changes (shown with line numbers):`;
const SIGNIFICANT_MESSAGE = (
  filePath: string,
  added: number,
  removed: number,
) =>
  `Note: ${displayPath(filePath)} changed on disk significantly (+${added}/-${removed} lines). Read it again via read_file before relying on its contents.`;
const LARGE_MESSAGE = (filePath: string) =>
  `Note: ${displayPath(filePath)} changed on disk and is larger than 1 MB. Read it again via read_file before relying on its contents.`;
const DELETED_MESSAGE = (filePath: string) =>
  `Note: ${displayPath(filePath)} was deleted on disk since you last read it.`;
const OMITTED_SUFFIX = '(changed on disk, diff omitted due to context budget)';

export interface TrackedSnapshot {
  readonly inodeKey: string;
  readonly path: string;
  readonly content: string;
  readonly mtimeMs: number;
  readonly sizeBytes: number;
  readonly dev: number;
  readonly ino: number;
  readonly lastAccess: number;
}

export interface PreparedDiffReminder {
  readonly reminder: string | undefined;
  commit(): void;
}

type DiffOp =
  | { type: 'equal'; line: string }
  | { type: 'insert'; line: string }
  | { type: 'delete'; line: string };

interface ReminderEntryBase {
  readonly pathKey: string;
}

type ReminderEntry = ReminderEntryBase &
  (
    | { kind: 'detailed'; path: string; fragment: string }
    | { kind: 'text'; text: string }
  );

export function normalizeText(text: string): string {
  return text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

export function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function expandHome(rawPath: string): string {
  if (rawPath === '~') return os.homedir();
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return path.join(os.homedir(), rawPath.slice(2));
  }
  return rawPath;
}

export function resolveTrackedPath(rawPath: string, cwd: string): string {
  return path.resolve(cwd || process.cwd(), expandHome(rawPath));
}

function estimateChanges(
  oldLines: string[],
  newLines: string[],
): { added: number; removed: number } {
  let start = 0;
  while (
    start < oldLines.length &&
    start < newLines.length &&
    oldLines[start] === newLines[start]
  ) {
    start += 1;
  }
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (
    oldEnd > start &&
    newEnd > start &&
    oldLines[oldEnd - 1] === newLines[newEnd - 1]
  ) {
    oldEnd -= 1;
    newEnd -= 1;
  }
  return { added: newEnd - start, removed: oldEnd - start };
}

export function diffLines(
  oldLines: string[],
  newLines: string[],
): DiffOp[] | undefined {
  const changes = diffArrays(oldLines, newLines, {
    maxEditLength: MAX_DIFF_EDIT_LENGTH,
    timeout: DIFF_TIMEOUT_MS,
  });
  if (!changes) return undefined;
  const ops: DiffOp[] = [];
  for (const change of changes) {
    if (change.added) {
      for (const line of change.value) ops.push({ type: 'insert', line });
    } else if (change.removed) {
      for (const line of change.value) ops.push({ type: 'delete', line });
    } else {
      for (const line of change.value) ops.push({ type: 'equal', line });
    }
  }
  return ops;
}

export function countChanges(ops: DiffOp[]): {
  added: number;
  removed: number;
} {
  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op.type === 'insert') added += 1;
    else if (op.type === 'delete') removed += 1;
  }
  return { added, removed };
}

export function formatDiff(ops: DiffOp[]): string {
  let newLine = 1;
  const items = ops.map((op) => {
    if (op.type === 'equal') {
      const item = { op, newLine };
      newLine += 1;
      return item;
    }
    if (op.type === 'delete') {
      return { op, newLine: null as number | null };
    }
    const item = { op, newLine };
    newLine += 1;
    return item;
  });

  const changedIndexes: number[] = [];
  for (let i = 0; i < items.length; i += 1) {
    if (items[i]!.op.type !== 'equal') changedIndexes.push(i);
  }
  if (changedIndexes.length === 0) return '';

  const ranges: Array<{ start: number; end: number }> = [];
  for (const index of changedIndexes) {
    const start = Math.max(0, index - CONTEXT_LINES);
    const end = Math.min(items.length - 1, index + CONTEXT_LINES);
    const last = ranges[ranges.length - 1];
    if (last && start <= last.end + 1) {
      if (end > last.end) last.end = end;
    } else {
      ranges.push({ start, end });
    }
  }

  const output: string[] = [];
  for (const range of ranges) {
    for (let i = range.start; i <= range.end; i += 1) {
      const item = items[i]!;
      if (item.op.type === 'delete' || item.newLine === null) continue;
      output.push(`${item.newLine}\t${escapeSystemReminderTags(item.op.line)}`);
    }
  }
  return output.join('\n');
}

function buildReminder(entries: ReminderEntry[]): {
  reminder: string | undefined;
  deliveredKeys: Set<string>;
} {
  const header = '<system-reminder>';
  const footer = '</system-reminder>';
  const wrapperBytes =
    Buffer.byteLength(header, 'utf8') +
    1 +
    1 +
    Buffer.byteLength(footer, 'utf8');
  const detailedText = (entry: Extract<ReminderEntry, { kind: 'detailed' }>) =>
    `${DETECTED_HEADER(entry.path)}\n${entry.fragment}`;
  const omittedText = (entry: Extract<ReminderEntry, { kind: 'detailed' }>) =>
    `${displayPath(entry.path)} ${OMITTED_SUFFIX}`;

  interface Chunk {
    text: string;
    pathKey?: string;
    delivered: boolean;
  }
  const chunks: Chunk[] = [];
  const deliveredKeys = new Set<string>();
  let usedBytes = wrapperBytes;
  let detailedCount = 0;
  let skippedCount = 0;

  for (const entry of entries) {
    const addChunk = (chunk: Chunk): boolean => {
      const chunkBytes = 1 + Buffer.byteLength(chunk.text, 'utf8');
      if (usedBytes + chunkBytes > MAX_PROMPT_BYTES) return false;
      usedBytes += chunkBytes;
      chunks.push(chunk);
      if (chunk.delivered && chunk.pathKey) deliveredKeys.add(chunk.pathKey);
      return true;
    };

    if (entry.kind === 'detailed') {
      const omitted = omittedText(entry);
      let rendered: Chunk | undefined;
      if (detailedCount < MAX_DETAILED_FILES) {
        const full = detailedText(entry);
        if (
          usedBytes + 1 + Buffer.byteLength(full, 'utf8') <=
          MAX_PROMPT_BYTES
        ) {
          rendered = { text: full, pathKey: entry.pathKey, delivered: true };
          detailedCount += 1;
        }
      }
      if (!rendered) {
        if (
          usedBytes + 1 + Buffer.byteLength(omitted, 'utf8') <=
          MAX_PROMPT_BYTES
        ) {
          rendered = {
            text: omitted,
            pathKey: entry.pathKey,
            delivered: false,
          };
        }
      }
      if (!rendered || !addChunk(rendered)) skippedCount += 1;
      continue;
    }

    if (
      !addChunk({
        text: entry.text,
        pathKey: entry.pathKey,
        delivered: true,
      })
    ) {
      skippedCount += 1;
    }
  }

  if (skippedCount > 0) {
    const aggregateText = (count: number) =>
      `... (+${count} more files changed on disk; diff omitted due to context budget)`;
    let aggregate = aggregateText(skippedCount);
    while (
      chunks.length > 0 &&
      usedBytes + 1 + Buffer.byteLength(aggregate, 'utf8') > MAX_PROMPT_BYTES
    ) {
      const removed = chunks.pop()!;
      usedBytes -= 1 + Buffer.byteLength(removed.text, 'utf8');
      if (removed.delivered && removed.pathKey) {
        deliveredKeys.delete(removed.pathKey);
      }
      skippedCount += 1;
      aggregate = aggregateText(skippedCount);
    }
    if (
      usedBytes + 1 + Buffer.byteLength(aggregate, 'utf8') <=
      MAX_PROMPT_BYTES
    ) {
      usedBytes += 1 + Buffer.byteLength(aggregate, 'utf8');
      chunks.push({ text: aggregate, delivered: false });
    }
  }

  if (chunks.length === 0) {
    return { reminder: undefined, deliveredKeys };
  }
  const reminder = `${header}\n${chunks.map((chunk) => chunk.text).join('\n')}\n${footer}`;
  return { reminder, deliveredKeys };
}

function snapshotFingerprintMatches(
  snapshot: TrackedSnapshot,
  stats: Stats,
): boolean {
  return (
    stats.mtimeMs === snapshot.mtimeMs &&
    stats.size === snapshot.sizeBytes &&
    stats.dev === snapshot.dev &&
    stats.ino === snapshot.ino
  );
}

function createSnapshot(
  absPath: string,
  stats: Stats,
  content: string,
): TrackedSnapshot {
  return {
    inodeKey: FileReadCache.inodeKey(stats),
    path: path.resolve(absPath),
    content: normalizeText(content),
    mtimeMs: stats.mtimeMs,
    sizeBytes: stats.size,
    dev: stats.dev,
    ino: stats.ino,
    lastAccess: Date.now(),
  };
}

export class DiffRememberService implements FileReadCacheObserver {
  private readonly snapshots = new Map<string, TrackedSnapshot>();
  private readonly pendingCaptures = new Set<Promise<void>>();

  constructor(private readonly cache: FileReadCache) {
    cache.setObserver(this);
  }

  onRecordedRead(
    absPath: string,
    stats: Stats,
    snapshotContent?: string,
    captureFromDisk?: boolean,
  ): void {
    if (snapshotContent !== undefined) {
      this.put(absPath, stats, snapshotContent);
      return;
    }
    if (captureFromDisk === true) {
      this.trackCapture(this.captureFromDisk(absPath, stats));
    }
  }

  onRecordedWrite(
    absPath: string,
    stats: Stats,
    snapshotContent?: string,
    captureFromDisk?: boolean,
  ): void {
    if (snapshotContent !== undefined) {
      this.put(absPath, stats, snapshotContent);
      return;
    }
    if (captureFromDisk !== false) {
      this.trackCapture(this.captureFromDisk(absPath, stats));
    }
  }

  onEntriesDropped(_inodeKeys: readonly string[]): void {
    const entries = this.cache.listEntries();
    const trackedPaths = new Set(
      entries.map((entry) => path.resolve(entry.realPath)),
    );
    const trackedInodes = new Set(entries.map((entry) => entry.inodeKey));
    for (const [pathKey, snapshot] of this.snapshots) {
      if (
        !trackedPaths.has(path.resolve(snapshot.path)) &&
        !trackedInodes.has(snapshot.inodeKey)
      ) {
        this.snapshots.delete(pathKey);
      }
    }
  }

  clear(): void {
    this.snapshots.clear();
  }

  size(): number {
    return this.snapshots.size;
  }

  getSnapshot(inodeKeyOrPath: string): TrackedSnapshot | undefined {
    const direct = this.snapshots.get(inodeKeyOrPath);
    if (direct) return direct;
    const normalized = path.resolve(inodeKeyOrPath);
    const byPath = this.snapshots.get(normalized);
    if (byPath) return byPath;
    for (const snapshot of this.snapshots.values()) {
      if (
        snapshot.inodeKey === inodeKeyOrPath ||
        path.resolve(snapshot.path) === normalized
      ) {
        return snapshot;
      }
    }
    return undefined;
  }

  rearmSnapshot(absPath: string, stats: Stats): void {
    const pathKey = path.resolve(absPath);
    if (this.snapshots.has(pathKey)) return;
    this.trackCapture(this.captureFromDisk(absPath, stats));
  }

  async collectPromptReminder(
    cache: FileReadCache,
  ): Promise<string | undefined> {
    const prepared = await this.preparePromptReminder(cache);
    if (!prepared) return undefined;
    prepared.commit();
    return prepared.reminder;
  }

  async preparePromptReminder(
    cache: FileReadCache,
  ): Promise<PreparedDiffReminder | undefined> {
    try {
      await Promise.allSettled([...this.pendingCaptures]);
      const working = new Map(this.snapshots);
      const touchedDirect = new Map<string, TrackedSnapshot | null>();
      const candidateUpdates = new Map<string, TrackedSnapshot | null>();

      const trackedPaths = new Set(
        cache.listEntries().map((entry) => path.resolve(entry.realPath)),
      );
      const entries: ReminderEntry[] = [];

      for (const [pathKey, initialSnapshot] of [...working.entries()]) {
        const snapshot = initialSnapshot;
        const absPath = snapshot.path;
        if (!(await this.isTrackedPath(absPath, trackedPaths))) {
          touchedDirect.set(pathKey, null);
          continue;
        }

        let stats: Stats;
        try {
          stats = await fs.stat(absPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            candidateUpdates.set(pathKey, null);
            entries.push({
              pathKey,
              kind: 'text',
              text: DELETED_MESSAGE(absPath),
            });
          }
          continue;
        }
        if (!stats.isFile()) {
          candidateUpdates.set(pathKey, null);
          entries.push({
            pathKey,
            kind: 'text',
            text: DELETED_MESSAGE(absPath),
          });
          continue;
        }
        if (snapshotFingerprintMatches(snapshot, stats)) continue;

        if (stats.size > MAX_FILE_BYTES) {
          candidateUpdates.set(pathKey, null);
          entries.push({
            pathKey,
            kind: 'text',
            text: LARGE_MESSAGE(absPath),
          });
          continue;
        }

        const read = await this.readDecodedSnapshot(absPath);
        if (read.status === 'transient') continue;
        if (read.status === 'binary') {
          touchedDirect.set(pathKey, null);
          continue;
        }
        stats = read.stats;
        const content = read.content;
        if (content === snapshot.content) {
          touchedDirect.set(pathKey, createSnapshot(absPath, stats, content));
          continue;
        }

        const oldLines = splitLines(snapshot.content);
        const newLines = splitLines(content);
        const nextSnapshot = createSnapshot(absPath, stats, content);
        const ops = diffLines(oldLines, newLines);
        if (!ops) {
          const { added, removed } = estimateChanges(oldLines, newLines);
          candidateUpdates.set(pathKey, nextSnapshot);
          entries.push({
            pathKey,
            kind: 'text',
            text: SIGNIFICANT_MESSAGE(absPath, added, removed),
          });
          continue;
        }

        const { added, removed } = countChanges(ops);
        if (added + removed === 0) {
          touchedDirect.set(pathKey, nextSnapshot);
          continue;
        }
        if (added === 0 && removed > 0) {
          candidateUpdates.set(pathKey, nextSnapshot);
          entries.push({
            pathKey,
            kind: 'text',
            text: SIGNIFICANT_MESSAGE(absPath, added, removed),
          });
          continue;
        }

        const fragment = formatDiff(ops);
        const fragmentBytes = Buffer.byteLength(fragment, 'utf8');
        const fragmentLines = fragment === '' ? 0 : fragment.split('\n').length;
        candidateUpdates.set(pathKey, nextSnapshot);
        if (
          fragment === '' ||
          fragmentLines > MAX_DIFF_LINES_PER_FILE ||
          fragmentBytes > MAX_DIFF_BYTES_PER_FILE
        ) {
          entries.push({
            pathKey,
            kind: 'text',
            text: SIGNIFICANT_MESSAGE(absPath, added, removed),
          });
        } else {
          entries.push({
            pathKey,
            kind: 'detailed',
            path: absPath,
            fragment,
          });
        }
      }

      const { reminder, deliveredKeys } = buildReminder(entries);
      const commit = (): void => {
        const apply = (key: string, value: TrackedSnapshot | null): void => {
          if (value === null) this.snapshots.delete(key);
          else this.snapshots.set(key, value);
        };
        for (const [key, value] of touchedDirect) apply(key, value);
        for (const key of deliveredKeys) {
          if (candidateUpdates.has(key)) {
            apply(key, candidateUpdates.get(key) ?? null);
          }
        }
      };

      return { reminder, commit };
    } catch (error) {
      debugLogger.warn('preparePromptReminder failed', error);
      return undefined;
    }
  }

  private trackCapture(promise: Promise<void>): void {
    this.pendingCaptures.add(promise);
    void promise.finally(() => {
      this.pendingCaptures.delete(promise);
    });
  }

  private async isTrackedPath(
    absPath: string,
    trackedPaths: ReadonlySet<string>,
  ): Promise<boolean> {
    if (trackedPaths.has(path.resolve(absPath))) return true;
    const real = await fs.realpath(absPath).catch(() => undefined);
    return !!real && trackedPaths.has(path.resolve(real));
  }

  private async readDecodedSnapshot(
    absPath: string,
    expectedStats?: Stats,
  ): Promise<
    | { status: 'ok'; content: string; stats: Stats }
    | { status: 'binary' }
    | { status: 'transient' }
  > {
    try {
      const before = await fs.stat(absPath).catch(() => undefined);
      if (!before?.isFile() || before.size > MAX_FILE_BYTES) {
        return { status: 'binary' };
      }
      if (
        expectedStats &&
        (before.mtimeMs !== expectedStats.mtimeMs ||
          before.size !== expectedStats.size ||
          before.ino !== expectedStats.ino ||
          before.dev !== expectedStats.dev)
      ) {
        return { status: 'transient' };
      }
      const bytes = await fs.readFile(absPath).catch(() => undefined);
      if (!bytes || bytes.length > MAX_FILE_BYTES) {
        return { status: 'transient' };
      }
      if (isBinarySample(bytes)) return { status: 'binary' };
      const after = await fs.stat(absPath).catch(() => undefined);
      if (
        !after ||
        after.mtimeMs !== before.mtimeMs ||
        after.size !== before.size ||
        after.ino !== before.ino ||
        after.dev !== before.dev
      ) {
        return { status: 'transient' };
      }
      const decoded = await decodeBufferWithEncodingInfoAsync(bytes);
      return {
        status: 'ok',
        content: normalizeText(decoded.content),
        stats: after,
      };
    } catch (error) {
      debugLogger.debug('readDecodedSnapshot failed', absPath, error);
      return { status: 'transient' };
    }
  }

  private async captureFromDisk(
    absPath: string,
    expectedStats: Stats,
  ): Promise<void> {
    try {
      if (!FileReadCache.hasVerifiableIdentity(expectedStats)) return;
      const pathKey = path.resolve(absPath);
      if (!expectedStats.isFile() || expectedStats.size > MAX_FILE_BYTES) {
        this.snapshots.delete(pathKey);
        return;
      }
      const read = await this.readDecodedSnapshot(absPath, expectedStats);
      if (read.status === 'transient') return;
      if (read.status === 'binary') {
        this.snapshots.delete(pathKey);
        return;
      }
      this.put(absPath, read.stats, read.content);
    } catch (error) {
      debugLogger.debug('captureFromDisk failed', absPath, error);
    }
  }

  private put(absPath: string, stats: Stats, content: string): void {
    const pathKey = path.resolve(absPath);
    if (!FileReadCache.hasVerifiableIdentity(stats)) return;
    if (!stats.isFile() || stats.size > MAX_FILE_BYTES) {
      this.snapshots.delete(pathKey);
      return;
    }
    const inodeKey = FileReadCache.inodeKey(stats);
    for (const [key, snapshot] of this.snapshots) {
      if (key !== pathKey && snapshot.inodeKey === inodeKey) {
        this.snapshots.delete(key);
      }
    }
    this.snapshots.set(pathKey, {
      inodeKey,
      path: pathKey,
      content: normalizeText(content),
      mtimeMs: stats.mtimeMs,
      sizeBytes: stats.size,
      dev: stats.dev,
      ino: stats.ino,
      lastAccess: Date.now(),
    });
    while (this.snapshots.size > MAX_TRACKED_FILES) {
      let oldestKey: string | undefined;
      let oldestAccess = Infinity;
      for (const [key, entry] of this.snapshots) {
        if (entry.lastAccess < oldestAccess) {
          oldestAccess = entry.lastAccess;
          oldestKey = key;
        }
      }
      if (oldestKey === undefined) break;
      this.snapshots.delete(oldestKey);
    }
  }
}
