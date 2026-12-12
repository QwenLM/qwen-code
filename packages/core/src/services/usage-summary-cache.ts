/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { z } from 'zod';
import { parseLineTolerantWithIntegrity } from '../utils/jsonl-utils.js';
import {
  openNoFollow,
  openSyncNoFollow,
  openSyncNoFollowWrite,
} from '../utils/no-follow-open.js';
import {
  buildTranscriptSummaryFromRustData,
  usesReadlineUnicodeSeparators,
} from './usage-scanner.js';
import type { UsageSummaryRecord } from './usageHistoryService.js';

const version = 2;
const filename = `usage-summary.v${version}.json`;
const maxBytes = 64 * 1024 * 1024;
const defaultLimits = { maxEntries: 10_000, maxEntryBytes: 4 * 1024 * 1024 };
let limits = defaultLimits;
export function setUsageSummaryCacheLimitsForTest(
  overrides?: Partial<typeof defaultLimits>,
): void {
  limits = { ...defaultLimits, ...overrides };
}

const id = z.string().regex(/^\d{1,20}$/);
const number = z.number();
const optionalTime = number.optional();
const ids = z.array(z.string()).max(10_000).optional();
const execution = {
  requestExecutionIds: ids,
  successfulRequestExecutionIds: ids,
};
const model = {
  requests: number,
  inputTokens: number,
  outputTokens: number,
  cachedTokens: number,
  thoughtsTokens: number,
  totalTokens: number,
  totalLatencyMs: optionalTime,
  errors: optionalTime,
  errorLatencyMs: optionalTime,
};
const tool = {
  count: number,
  success: number,
  fail: number,
  totalDurationMs: optionalTime,
};
const totals = { totalCalls: number, totalSuccess: number, totalFail: number };
const name = z
  .string()
  .refine((s) => !Object.hasOwn(Object.prototype, s) && s !== 'prototype');
const record = z.strictObject({
  version: z.literal(1),
  sessionId: z.string(),
  timestamp: number,
  startTime: number,
  project: z.string(),
  durationMs: number,
  totalLatencyMs: optionalTime,
  models: z.record(name, z.strictObject(model)),
  tools: z.strictObject({
    ...totals,
    byName: z.record(name, z.strictObject(tool)),
  }),
  skills: z
    .strictObject({ ...totals, byName: z.record(name, z.strictObject(tool)) })
    .optional(),
  files: z.strictObject({ linesAdded: number, linesRemoved: number }),
  runScoped: z.boolean().optional(),
  transcriptRebuild: z.boolean().optional(),
  transcriptSupplement: z.boolean().optional(),
  ...execution,
});
const scope = {
  projectKey: z.string().optional(),
  beforeMs: optionalTime,
  afterMs: optionalTime,
  excludedRequestIdsKey: z.string().optional(),
  futureOwnedRequestIdsKey: z.string().optional(),
};
const summary = z
  .strictObject({
    ...scope,
    sessionId: z.string(),
    maxObservedTime: optionalTime,
    hasUnreadableTime: z.boolean().optional(),
    record: record.nullable(),
    supplements: z.array(record).optional(),
  })
  .nullable();
const omitted = {
  executionIdsOmitted: z.boolean().optional(),
  hasRequestExecutionIds: z.boolean().optional(),
};
const raw = z.strictObject({
  sessionId: z.string(),
  cwd: z.string(),
  headerTimestamp: z.string().nullable(),
  endTimestamp: z.string().nullable(),
  lastTsFallback: z.string().nullable(),
  hasEvents: z.boolean(),
  hasUnreadableTime: z.boolean(),
  maxObservedTime: number.nullable(),
  firstEventTime: number.nullable(),
  latestEventTime: number.nullable(),
  models: z.array(
    z.strictObject({
      ...model,
      name,
      errors: number,
      errorLatencyMs: number,
      totalLatencyMs: number,
    }),
  ),
  toolTotalCalls: number,
  toolTotalSuccess: number,
  toolTotalFail: number,
  toolsByName: z.array(
    z.strictObject({ ...tool, name, totalDurationMs: number }),
  ),
  linesAdded: number,
  linesRemoved: number,
  ...omitted,
  ...execution,
  seenExecIdEvents: z.int().min(0).max(10000).optional(),
  execIdsOverflowed: z.boolean().optional(),
  prefixFingerprint: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  fpSize: z.int().positive().optional(),
  fpDev: id.optional(),
  fpIno: id.optional(),
  fpMtimeSecs: z.int().optional(),
  fpMtimeNanos: z.int().optional(),
  floatInputAbs: z.int().nonnegative().optional(),
});
const diskEntry = z.strictObject({
  ctime: z.string().optional(),
  size: z.int().nonnegative(),
  mtimeMs: number,
  nativeMtimeSecs: z.int().optional(),
  nativeMtimeNanos: z.int().optional(),
  dev: id,
  ino: id,
  ...scope,
  ...omitted,
  lastAccessedAt: number,
  summarized: summary.optional(),
  rawRustData: raw.optional(),
});
export type PersistedUsageSummaryCacheEntry = Omit<
  z.infer<typeof diskEntry>,
  'summarized' | 'dev' | 'ino' | 'lastAccessedAt' | 'rawRustData'
> & {
  summarized: z.infer<typeof summary>;
  dev?: string;
  ino?: string;
  lastAccessedAt?: number;
  rawRustData?: import('./usage-scanner.js').RustUsageTranscriptData;
};

export function getUsageSummaryCacheDir(root: string): string {
  return path.resolve(root, 'cache', 'usage-summary');
}
export function getUsageSummaryCachePath(root: string): string {
  return path.join(getUsageSummaryCacheDir(root), filename);
}
function safeDir(root: string, create: boolean): string {
  let dir = fs.realpathSync(root);
  for (const component of ['cache', 'usage-summary']) {
    dir = path.join(dir, component);
    if (create && !fs.lstatSync(dir, { throwIfNoEntry: false }))
      fs.mkdirSync(dir, { mode: 0o700 });
    const st = fs.lstatSync(dir);
    if (
      !st.isDirectory() ||
      fs.realpathSync(dir) !== dir ||
      (process.getuid &&
        (st.uid !== process.getuid() || (st.mode & 0o022) !== 0))
    )
      throw new Error('Unsafe cache directory');
  }
  return dir;
}
function disabled(): boolean {
  return /^(1|true)$/i.test(
    process.env['QWEN_DISABLE_USAGE_SUMMARY_CACHE']?.trim() ?? '',
  );
}
function checksum(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
function header(): string {
  return JSON.stringify([
    version,
    usesReadlineUnicodeSeparators(),
    Intl.DateTimeFormat().resolvedOptions().timeZone,
  ]);
}
export function readPersistedUsageSummaryCache(
  root: string,
): Map<string, PersistedUsageSummaryCacheEntry> {
  const entries = new Map<string, PersistedUsageSummaryCacheEntry>();
  if (disabled()) return entries;
  let fd: number | undefined;
  try {
    const target = path.join(safeDir(root, false), filename);
    fd = openSyncNoFollow(target, { nonBlocking: true });
    const stat = fs.fstatSync(fd, { bigint: true });
    if (
      !stat.isFile() ||
      stat.nlink !== 1n ||
      (process.getuid &&
        (stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o077n) !== 0n))
    )
      return entries;
    const size = Number(stat.size);
    let data = '';
    if (size > 0 && size <= maxBytes) {
      const buf = Buffer.allocUnsafe(size);
      let pos = 0;
      while (pos < size) {
        const n = fs.readSync(fd, buf, pos, size - pos, pos);
        if (!n) return entries;
        pos += n;
      }
      data = buf.toString('utf8');
    }
    const payload = data.slice(65);
    if (data[64] !== '\n' || checksum(payload) !== data.slice(0, 64)) {
      const current = fs.lstatSync(target, { bigint: true });
      if (
        current.dev === stat.dev &&
        current.ino === stat.ino &&
        current.isFile()
      )
        fs.unlinkSync(target);
      return entries;
    }
    const lines = payload.split('\n');
    if (lines.shift() !== header()) return entries;
    for (const line of lines) {
      if (entries.size >= limits.maxEntries) break;
      if (!line || Buffer.byteLength(line) > limits.maxEntryBytes) continue;
      const [key, value]: [string, z.infer<typeof diskEntry>] =
        JSON.parse(line);
      if (
        typeof key !== 'string' ||
        !key.startsWith(path.resolve(root, 'projects') + path.sep) ||
        path.resolve(key) !== key
      )
        continue;
      const parsed = diskEntry.safeParse(value);
      if (!parsed.success) continue;
      // Validation reconstructs objects in schema order, not replay wire order.
      const entry = value;
      const r = entry.rawRustData;
      if (r) {
        if (
          entry.summarized !== undefined ||
          entry.projectKey !== `${r.sessionId}\0${r.cwd}` ||
          entry.afterMs !== undefined ||
          entry.beforeMs !== undefined ||
          entry.excludedRequestIdsKey !== undefined ||
          entry.futureOwnedRequestIdsKey !== undefined ||
          entry.executionIdsOmitted !== r.executionIdsOmitted
        )
          continue;
        if (
          r.prefixFingerprint &&
          (r.fpSize !== entry.size ||
            r.fpDev !== entry.dev ||
            r.fpIno !== entry.ino ||
            r.fpMtimeSecs !== entry.nativeMtimeSecs ||
            r.fpMtimeNanos !== entry.nativeMtimeNanos)
        )
          continue;
        entries.set(key, {
          ...entry,
          summarized: buildTranscriptSummaryFromRustData(r, entry.projectKey),
        });
      } else if (entry.summarized !== undefined) {
        entries.set(key, { ...entry, summarized: entry.summarized });
      }
    }
  } catch {
    entries.clear();
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* best effort */
      }
    }
  }
  return entries;
}

export function writePersistedUsageSummaryCache(
  root: string,
  entries: ReadonlyMap<string, PersistedUsageSummaryCacheEntry>,
  options?: { hasRustScanned?: boolean; force?: boolean },
): boolean {
  if (disabled()) return false;
  let tmp: string | undefined;
  try {
    if (
      !options?.force &&
      !options?.hasRustScanned &&
      entries.size < 16 &&
      [...entries.values()].reduce((n, e) => n + e.size, 0) < 256 * 1024 &&
      !fs.existsSync(getUsageSummaryCachePath(root))
    )
      return false;
    const dir = safeDir(root, true);
    const target = path.join(dir, filename);
    const prior = fs.lstatSync(target, { throwIfNoEntry: false });
    if (prior && !prior.isFile()) return false;
    const lines = [header()];
    let bytes = 65 + Buffer.byteLength(lines[0]!);
    const sorted = [...entries].sort(
      ([a, x], [b, y]) =>
        (y.lastAccessedAt ?? y.mtimeMs) - (x.lastAccessedAt ?? x.mtimeMs) ||
        y.mtimeMs - x.mtimeMs ||
        a.localeCompare(b),
    );
    for (const [key, entry] of sorted) {
      if (lines.length > limits.maxEntries) break;
      if (!entry.dev || !entry.ino || entry.ino === '0') continue;
      const { rawRustData, summarized, ...meta } = entry;
      const compact =
        rawRustData &&
        summarized &&
        meta.beforeMs === undefined &&
        meta.afterMs === undefined &&
        meta.excludedRequestIdsKey === undefined &&
        meta.futureOwnedRequestIdsKey === undefined;
      const line = JSON.stringify([
        key,
        {
          ...meta,
          lastAccessedAt: meta.lastAccessedAt ?? meta.mtimeMs,
          ...(compact ? { rawRustData } : { summarized }),
        },
      ]);
      const length = Buffer.byteLength(line);
      if (length > limits.maxEntryBytes || bytes + length + 1 > maxBytes)
        continue;
      lines.push(line);
      bytes += length + 1;
    }
    const payload = lines.join('\n');
    const candidate = path.join(
      dir,
      `usage-summary.v${version}.tmp.${randomUUID()}`,
    );
    const fd = openSyncNoFollowWrite(candidate, {
      access: 'write',
      createExclusive: true,
      mode: 0o600,
      nonBlocking: true,
    });
    tmp = candidate;
    try {
      fs.writeFileSync(fd, `${checksum(payload)}\n${payload}`);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, target);
    tmp = undefined;
    for (const item of fs.readdirSync(dir)) {
      const match = /^usage-summary\.v(\d+)\.(json|tmp\.[a-f0-9-]{36})$/.exec(
        item,
      );
      if (!match || Number(match[1]) > version || item === filename) continue;
      const file = path.join(dir, item);
      const st = fs.lstatSync(file);
      if (
        st.isFile() &&
        (match[2] === 'json' || Date.now() - st.mtimeMs > 300000)
      )
        fs.unlinkSync(file);
    }
    return true;
  } catch {
    if (tmp) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* best effort */
      }
    }
    return false;
  }
}

const history = new Map<
  string,
  { stamp: string; records: UsageSummaryRecord[] }
>();
export function resetPersistedUsageHistoryCacheForTesting(): void {
  history.clear();
}
function stamp(st: fs.BigIntStats): string {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
}
export async function loadPersistedUsageHistoryCached(
  file: string,
  filter: (record: UsageSummaryRecord) => boolean,
): Promise<UsageSummaryRecord[]> {
  const key = path.resolve(file);
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await openNoFollow(key, { nonBlocking: true });
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) return [];
    const signature = stamp(before);
    const cached = history.get(key);
    if (cached && cached.stamp === signature)
      return structuredClone(cached.records);
    history.delete(key);
    const records: UsageSummaryRecord[] = [];
    const stream = handle.createReadStream({ autoClose: false });
    const reader = readline.createInterface({
      input: stream,
      crlfDelay: Infinity,
    });
    for await (const line of reader) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      for (const row of parseLineTolerantWithIntegrity<UsageSummaryRecord>(
        trimmed,
        key,
      ).records) {
        if (filter(row)) records.push(row);
      }
    }
    if (
      before.ino !== 0n &&
      signature === stamp(await handle.stat({ bigint: true }))
    ) {
      if (history.size >= 16) history.delete(history.keys().next().value!);
      history.set(key, { stamp: signature, records });
    }
    return structuredClone(records);
  } catch {
    history.delete(key);
    return [];
  } finally {
    await handle?.close().catch(() => {});
  }
}
