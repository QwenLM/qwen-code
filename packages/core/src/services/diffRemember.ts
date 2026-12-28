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
import { parseAtMentions } from '../utils/at-path-mentions.js';
import { FileReadCache, type FileReadCacheObserver } from './fileReadCache.js';

const debugLogger = createDebugLogger('DIFF_REMEMBER');

export const MAX_FILE_BYTES = 1048576;
export const MAX_TRACKED_FILES = 100;
export const MAX_DIFF_LINES_PER_FILE = 200;
export const MAX_DIFF_BYTES_PER_FILE = 8192;
export const MAX_PROMPT_BYTES = 20480;
export const MAX_DETAILED_FILES = 15;
export const CONTEXT_LINES = 3;

const DETECTED_HEADER = (filePath: string) =>
  `Note: ${filePath} changed on disk since you last read it. That's usually deliberate, so take it as the current state rather than reverting it; if the change looks wrong, say so rather than undoing it yourself — otherwise no need to call it out. Here are the relevant changes (shown with line numbers):`;
const SIGNIFICANT_MESSAGE = (
  filePath: string,
  added: number,
  removed: number,
) =>
  `Note: ${filePath} changed on disk significantly (+${added}/-${removed} lines). Read it again via read_file before relying on its contents.`;
const LARGE_MESSAGE = (filePath: string) =>
  `Note: ${filePath} changed on disk and is larger than 1 MB. Read it again via read_file before relying on its contents.`;
const DELETED_MESSAGE = (filePath: string) =>
  `Note: ${filePath} was deleted on disk since you last read it.`;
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

type ReminderEntry =
  | { kind: 'detailed'; path: string; fragment: string }
  | { kind: 'text'; text: string };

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

export function diffLines(oldLines: string[], newLines: string[]): DiffOp[] {
  const ops: DiffOp[] = [];
  for (const change of diffArrays(oldLines, newLines)) {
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

function escapeReminderTags(line: string): string {
  return line.replace(/<\/?system-reminder>/gi, (tag) =>
    tag.replace(/</g, '&lt;').replace(/>/g, '&gt;'),
  );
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
    if (items[i].op.type !== 'equal') changedIndexes.push(i);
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
      output.push(`${item.newLine}\t${escapeReminderTags(item.op.line)}`);
    }
  }
  return output.join('\n');
}

function buildReminder(entries: ReminderEntry[]): string {
  const header = '<system-reminder>';
  const footer = '</system-reminder>';
  const detailedText = (entry: Extract<ReminderEntry, { kind: 'detailed' }>) =>
    `${DETECTED_HEADER(entry.path)}\n${entry.fragment}`;
  const omittedText = (entry: Extract<ReminderEntry, { kind: 'detailed' }>) =>
    `${entry.path} ${OMITTED_SUFFIX}`;

  let estimatedBytes = Buffer.byteLength(`${header}\n${footer}`, 'utf8');
  for (const entry of entries) {
    const rendered =
      entry.kind === 'detailed' ? omittedText(entry) : entry.text;
    estimatedBytes += Buffer.byteLength(`${rendered}\n`, 'utf8');
  }

  let detailedCount = 0;
  const rendered: string[] = [];
  for (const entry of entries) {
    if (entry.kind !== 'detailed') {
      rendered.push(entry.text);
      continue;
    }
    const omitted = omittedText(entry);
    if (detailedCount < MAX_DETAILED_FILES) {
      const full = detailedText(entry);
      const extra =
        Buffer.byteLength(full, 'utf8') - Buffer.byteLength(omitted, 'utf8');
      if (estimatedBytes + extra <= MAX_PROMPT_BYTES) {
        rendered.push(full);
        estimatedBytes += extra;
        detailedCount += 1;
        continue;
      }
    }
    rendered.push(omitted);
  }
  return `${header}\n${rendered.join('\n')}\n${footer}`;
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

function withFingerprint(
  snapshot: TrackedSnapshot,
  stats: Stats,
  content?: string,
): TrackedSnapshot {
  return {
    ...snapshot,
    ...(content !== undefined ? { content } : {}),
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

  constructor(cache: FileReadCache) {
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

  onEntriesDropped(inodeKeys: readonly string[]): void {
    for (const key of inodeKeys) this.snapshots.delete(key);
  }

  clear(): void {
    this.snapshots.clear();
  }

  size(): number {
    return this.snapshots.size;
  }

  getSnapshot(inodeKey: string): TrackedSnapshot | undefined {
    return this.snapshots.get(inodeKey);
  }

  async collectPromptReminder(
    prompt: string,
    cwd: string,
    cache: FileReadCache,
  ): Promise<string | undefined> {
    const prepared = await this.preparePromptReminder(prompt, cwd, cache);
    if (!prepared) return undefined;
    prepared.commit();
    return prepared.reminder;
  }

  async preparePromptReminder(
    prompt: string,
    cwd: string,
    cache: FileReadCache,
  ): Promise<PreparedDiffReminder | undefined> {
    try {
      await Promise.allSettled([...this.pendingCaptures]);
      const working = new Map(this.snapshots);
      const touched = new Map<string, TrackedSnapshot | null>();
      const update = (key: string, value: TrackedSnapshot | null): void => {
        if (value === null) {
          working.delete(key);
        } else {
          working.set(key, value);
        }
        touched.set(key, value);
      };

      const mentioned = new Set<string>();
      for (const mention of parseAtMentions(prompt)) {
        const resolved = resolveTrackedPath(mention, cwd);
        mentioned.add(resolved);
        const real = await fs.realpath(resolved).catch(() => undefined);
        if (real) mentioned.add(real);
      }
      if (mentioned.size > 0) {
        for (const [key, snapshot] of [...working.entries()]) {
          const resolvedSnapshotPath = path.resolve(snapshot.path);
          if (!mentioned.has(resolvedSnapshotPath)) {
            const real = await fs
              .realpath(snapshot.path)
              .catch(() => undefined);
            if (!real || !mentioned.has(real)) continue;
          }
          const stats = await fs.stat(snapshot.path).catch(() => undefined);
          if (!stats?.isFile() || stats.size > MAX_FILE_BYTES) continue;
          if (snapshotFingerprintMatches(snapshot, stats)) continue;
          const bytes = await fs.readFile(snapshot.path).catch(() => undefined);
          if (bytes && !bytes.includes(0) && bytes.length <= MAX_FILE_BYTES) {
            update(
              key,
              withFingerprint(
                snapshot,
                stats,
                normalizeText(bytes.toString('utf8')),
              ),
            );
          }
        }
      }

      const entries: ReminderEntry[] = [];
      const cacheEntries = new Map(
        cache.listEntries().map((entry) => [entry.inodeKey, entry]),
      );

      for (const [inodeKey, snapshot] of [...working.entries()]) {
        const cacheEntry = cacheEntries.get(inodeKey);
        if (!cacheEntry) {
          update(inodeKey, null);
          continue;
        }
        const absPath = cacheEntry.realPath;
        let current = snapshot;
        if (current.path !== absPath) {
          current = { ...current, path: absPath };
          update(inodeKey, current);
        }

        let stats: Stats;
        try {
          stats = await fs.stat(absPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            update(inodeKey, null);
            entries.push({ kind: 'text', text: DELETED_MESSAGE(absPath) });
          }
          continue;
        }
        if (!stats.isFile()) {
          update(inodeKey, null);
          entries.push({ kind: 'text', text: DELETED_MESSAGE(absPath) });
          continue;
        }
        if (snapshotFingerprintMatches(current, stats)) {
          continue;
        }

        const check = cache.check(stats);
        if (check.state === 'unknown' || check.state === 'unverifiable') {
          continue;
        }

        if (stats.size > MAX_FILE_BYTES) {
          update(inodeKey, null);
          entries.push({ kind: 'text', text: LARGE_MESSAGE(absPath) });
          continue;
        }

        let bytes: Buffer;
        try {
          bytes = await fs.readFile(absPath);
        } catch {
          continue;
        }
        if (bytes.length > MAX_FILE_BYTES || bytes.includes(0)) {
          update(inodeKey, null);
          continue;
        }
        const content = normalizeText(bytes.toString('utf8'));
        if (content === current.content) {
          update(inodeKey, withFingerprint(current, stats));
          continue;
        }

        const ops = diffLines(splitLines(current.content), splitLines(content));
        const { added, removed } = countChanges(ops);
        current = withFingerprint(current, stats, content);
        update(inodeKey, current);

        if (added + removed === 0) continue;
        const fragment = formatDiff(ops);
        const fragmentBytes = Buffer.byteLength(fragment, 'utf8');
        const fragmentLines = fragment === '' ? 0 : fragment.split('\n').length;
        if (
          fragment === '' ||
          fragmentLines > MAX_DIFF_LINES_PER_FILE ||
          fragmentBytes > MAX_DIFF_BYTES_PER_FILE
        ) {
          entries.push({
            kind: 'text',
            text: SIGNIFICANT_MESSAGE(absPath, added, removed),
          });
        } else {
          entries.push({ kind: 'detailed', path: absPath, fragment });
        }
      }

      const commit = (): void => {
        for (const [key, value] of touched) {
          if (value === null) {
            this.snapshots.delete(key);
          } else {
            this.snapshots.set(key, value);
          }
        }
      };

      if (entries.length === 0) {
        return { reminder: undefined, commit };
      }
      return { reminder: buildReminder(entries), commit };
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

  private async captureFromDisk(
    absPath: string,
    expectedStats: Stats,
  ): Promise<void> {
    try {
      if (!FileReadCache.hasVerifiableIdentity(expectedStats)) return;
      if (!expectedStats.isFile() || expectedStats.size > MAX_FILE_BYTES) {
        this.snapshots.delete(FileReadCache.inodeKey(expectedStats));
        return;
      }
      const before = await fs.stat(absPath).catch(() => undefined);
      if (
        !before ||
        !before.isFile() ||
        before.size > MAX_FILE_BYTES ||
        before.mtimeMs !== expectedStats.mtimeMs ||
        before.size !== expectedStats.size ||
        before.ino !== expectedStats.ino ||
        before.dev !== expectedStats.dev
      ) {
        return;
      }
      const bytes = await fs.readFile(absPath).catch(() => undefined);
      if (!bytes || bytes.length > MAX_FILE_BYTES) return;
      if (bytes.includes(0)) {
        this.snapshots.delete(FileReadCache.inodeKey(expectedStats));
        return;
      }
      const after = await fs.stat(absPath).catch(() => undefined);
      if (
        !after ||
        after.mtimeMs !== before.mtimeMs ||
        after.size !== before.size ||
        after.ino !== before.ino ||
        after.dev !== before.dev
      ) {
        return;
      }
      this.put(absPath, after, bytes.toString('utf8'));
    } catch (error) {
      debugLogger.debug('captureFromDisk failed', absPath, error);
    }
  }

  private put(absPath: string, stats: Stats, content: string): void {
    if (!FileReadCache.hasVerifiableIdentity(stats)) return;
    if (!stats.isFile() || stats.size > MAX_FILE_BYTES) {
      this.snapshots.delete(FileReadCache.inodeKey(stats));
      return;
    }
    const inodeKey = FileReadCache.inodeKey(stats);
    this.snapshots.set(inodeKey, {
      inodeKey,
      path: absPath,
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
