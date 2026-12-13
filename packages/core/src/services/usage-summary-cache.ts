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
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  parseLineTolerantWithIntegrity,
  read as readJsonl,
} from '../utils/jsonl-utils.js';
import {
  isUnverifiableIdentityError,
  openNoFollow,
  openNoFollowWrite,
} from '../utils/no-follow-open.js';
import {
  buildTranscriptSummaryFromRustData,
  usesReadlineUnicodeSeparators,
} from './usage-scanner.js';
import type { UsageSummaryRecord } from './usageHistoryService.js';

const debugLogger = createDebugLogger('USAGE_HISTORY');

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
  // The writer serializes rawRustData verbatim and the reader rebuilds
  // supplements from these events, so omitting the key would silently drop
  // every compact checkpoint that carries post-run usage.
  postRunApiEvents: z
    .array(
      z.strictObject({
        isError: z.boolean(),
        executionId: z.string(),
        effectiveTime: number,
        model: name,
        durationMs: number,
        inputTokens: number,
        outputTokens: number,
        cachedTokens: number,
        thoughtsTokens: number,
        totalTokens: number,
      }),
    )
    .optional(),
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

/** Normalized file stamps, so every gate compares the same fields. */
export interface UsageFileStamp {
  size: number;
  dev?: string;
  ino?: string;
  mtimeSecs?: number;
  mtimeNanos?: number;
  mtimeMs?: number;
  ctimeNs?: string;
}
export interface UsageStampPolicy {
  /** `required` refuses stamps a platform did not report; `when-reported` skips them. */
  identity: 'required' | 'when-reported';
  /** `equal` compares ctime even when only one side carries it. */
  ctime: 'equal' | 'ignore';
  /** Fallback when either side lacks nanosecond mtime. `rounded-ms` tolerates
   * only the sub-millisecond rounding of a stamp derived from integer parts. */
  mtime: 'native-only' | 'exact-ms' | 'rounded-ms';
}
/** Disk hydration trusts a checkpoint only with full native identity. */
export const DISK_HYDRATION_STAMP_POLICY: UsageStampPolicy = {
  identity: 'required',
  ctime: 'ignore',
  mtime: 'native-only',
};
/** A Rust checkpoint carries no ctime, and JS discovery may lack native mtime. */
export const RUST_CHECKPOINT_STAMP_POLICY: UsageStampPolicy = {
  identity: 'when-reported',
  ctime: 'ignore',
  mtime: 'rounded-ms',
};
/** In-process replay compares two measured stamps, so no rounding is allowed. */
export const REPLAY_STAMP_POLICY: UsageStampPolicy = {
  identity: 'when-reported',
  ctime: 'equal',
  mtime: 'exact-ms',
};
/**
 * The single fingerprint↔file-identity rule. Adding a stamp field here reaches
 * every gate at once; the policies above name each gate's tolerance explicitly.
 */
export function usageFileStampMatches(
  stored: UsageFileStamp,
  current: UsageFileStamp,
  policy: UsageStampPolicy,
): boolean {
  if (stored.size !== current.size) return false;
  if (policy.ctime === 'equal' && stored.ctimeNs !== current.ctimeNs)
    return false;
  const identityReported =
    stored.dev !== undefined &&
    stored.ino !== undefined &&
    current.dev !== undefined &&
    current.ino !== undefined;
  if (identityReported) {
    if (stored.dev !== current.dev || stored.ino !== current.ino) return false;
  } else if (policy.identity === 'required') {
    return false;
  }
  if (
    stored.mtimeSecs !== undefined &&
    stored.mtimeNanos !== undefined &&
    current.mtimeSecs !== undefined &&
    current.mtimeNanos !== undefined
  ) {
    return (
      stored.mtimeSecs === current.mtimeSecs &&
      stored.mtimeNanos === current.mtimeNanos
    );
  }
  if (policy.mtime === 'native-only') return false;
  if (policy.mtime === 'exact-ms')
    return stored.mtimeMs !== undefined && stored.mtimeMs === current.mtimeMs;
  // A Rust checkpoint carries integer parts but no measured milliseconds, so
  // each side contributes whichever representation it actually has.
  const msOf = (stamp: UsageFileStamp): number | undefined =>
    stamp.mtimeSecs !== undefined && stamp.mtimeNanos !== undefined
      ? stamp.mtimeSecs * 1000 + stamp.mtimeNanos / 1_000_000
      : stamp.mtimeMs;
  const storedMs = msOf(stored);
  const currentMs = msOf(current);
  return (
    storedMs !== undefined &&
    currentMs !== undefined &&
    Math.abs(storedMs - currentMs) < 1
  );
}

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
function header(): string {
  return JSON.stringify([
    version,
    usesReadlineUnicodeSeparators(),
    Intl.DateTimeFormat().resolvedOptions().timeZone,
  ]);
}
// Small enough that one chunk's synchronous validation burst stays short; the
// per-entry summary rebuild, not the I/O, is what costs CPU inside a chunk.
const ioChunkBytes = 256 * 1024;
/** Let queued I/O and timers run between batches of synchronous validation. */
const yieldToLoop = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });
/**
 * A handle write is one syscall and may be short, unlike `fs.writeFileSync`.
 * A short payload would leave the recorded digest describing bytes that never
 * reached the file.
 */
async function writeAllBytes(
  handle: fs.promises.FileHandle,
  data: Buffer,
  position?: number,
): Promise<void> {
  let offset = 0;
  while (offset < data.length) {
    const { bytesWritten } = await handle.write(
      data,
      offset,
      data.length - offset,
      position === undefined ? null : position + offset,
    );
    if (!bytesWritten) throw new Error('Usage snapshot write made no progress');
    offset += bytesWritten;
  }
}

/**
 * Streamed so a multi-MB snapshot never blocks the daemon event loop for the
 * whole read + hash + validate pass. Entries are committed only after the
 * trailing checksum matches, so a corrupt snapshot still yields nothing.
 */
export async function readPersistedUsageSummaryCache(
  root: string,
): Promise<Map<string, PersistedUsageSummaryCacheEntry>> {
  const entries = new Map<string, PersistedUsageSummaryCacheEntry>();
  if (disabled()) return entries;
  let handle: fs.promises.FileHandle | undefined;
  let target: string | undefined;
  let stat: fs.BigIntStats | undefined;
  try {
    target = path.join(safeDir(root, false), filename);
    handle = await openNoFollow(target, { nonBlocking: true });
    stat = await handle.stat({ bigint: true });
    if (
      !stat.isFile() ||
      stat.nlink !== 1n ||
      (process.getuid &&
        (stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o077n) !== 0n))
    )
      return entries;
    const size = Number(stat.size);
    if (size < 65 || size > maxBytes) {
      await discardCorruptSnapshot(target, stat);
      return entries;
    }
    const preamble = Buffer.alloc(65);
    let got = 0;
    while (got < preamble.length) {
      const { bytesRead } = await handle.read(
        preamble,
        got,
        preamble.length - got,
        got,
      );
      if (!bytesRead) break;
      got += bytesRead;
    }
    if (got !== preamble.length || preamble[64] !== 0x0a) {
      await discardCorruptSnapshot(target, stat);
      return entries;
    }
    const expected = preamble.subarray(0, 64).toString('ascii');
    const hash = createHash('sha256');
    const projectsPrefix = path.resolve(root, 'projects') + path.sep;
    let carry: Buffer = Buffer.alloc(0);
    let headerChecked = false;
    let headerOk = false;
    let pos = preamble.length;
    let truncated = false;
    const takeLine = (line: string): void => {
      if (!headerChecked) {
        headerChecked = true;
        headerOk = line === header();
        return;
      }
      if (!headerOk || entries.size >= limits.maxEntries) return;
      if (!line || Buffer.byteLength(line) > limits.maxEntryBytes) return;
      const [key, value]: [string, z.infer<typeof diskEntry>] =
        JSON.parse(line);
      if (
        typeof key !== 'string' ||
        !key.startsWith(projectsPrefix) ||
        path.resolve(key) !== key
      )
        return;
      const parsed = diskEntry.safeParse(value);
      if (!parsed.success) return;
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
          return;
        if (
          r.prefixFingerprint &&
          (r.fpSize === undefined ||
            !usageFileStampMatches(
              {
                size: r.fpSize,
                dev: r.fpDev,
                ino: r.fpIno,
                mtimeSecs: r.fpMtimeSecs,
                mtimeNanos: r.fpMtimeNanos,
              },
              {
                size: entry.size,
                dev: entry.dev,
                ino: entry.ino,
                mtimeSecs: entry.nativeMtimeSecs,
                mtimeNanos: entry.nativeMtimeNanos,
              },
              DISK_HYDRATION_STAMP_POLICY,
            ))
        )
          return;
        entries.set(key, {
          ...entry,
          summarized: buildTranscriptSummaryFromRustData(r, entry.projectKey),
        });
      } else if (entry.summarized !== undefined) {
        entries.set(key, { ...entry, summarized: entry.summarized });
      }
    };
    const buf = Buffer.allocUnsafe(Math.min(ioChunkBytes, size));
    while (pos < size) {
      const { bytesRead } = await handle.read(
        buf,
        0,
        Math.min(buf.length, size - pos),
        pos,
      );
      if (!bytesRead) {
        truncated = true;
        break;
      }
      const slice = buf.subarray(0, bytesRead);
      hash.update(slice);
      pos += bytesRead;
      // 0x0a never occurs inside a multi-byte UTF-8 sequence, so byte splitting
      // keeps every decoded line identical to a whole-payload split.
      let start = 0;
      for (let i = 0; i < slice.length; i++) {
        if (slice[i] !== 0x0a) continue;
        const part = slice.subarray(start, i);
        takeLine(
          carry.length
            ? Buffer.concat([carry, part]).toString('utf8')
            : part.toString('utf8'),
        );
        carry = Buffer.alloc(0);
        start = i + 1;
      }
      if (start < slice.length)
        carry = Buffer.concat([carry, slice.subarray(start)]);
    }
    if (truncated || hash.digest('hex') !== expected) {
      entries.clear();
      if (!truncated) await discardCorruptSnapshot(target, stat);
      return entries;
    }
    if (carry.length) takeLine(carry.toString('utf8'));
    if (!headerOk) entries.clear();
  } catch {
    entries.clear();
  } finally {
    await handle?.close().catch(() => {
      /* best effort */
    });
  }
  return entries;
}

async function discardCorruptSnapshot(
  target: string,
  stat: fs.BigIntStats,
): Promise<void> {
  const current = await fs.promises.lstat(target, { bigint: true });
  // The check and the unlink are not atomic against a concurrent writer's
  // rename, so also require the content stamps to be unmoved: a snapshot that
  // grew or was rewritten since the failed read is left for the next reader.
  if (
    current.dev === stat.dev &&
    current.ino === stat.ino &&
    current.isFile() &&
    current.size === stat.size &&
    current.mtimeNs === stat.mtimeNs
  )
    await fs.promises.unlink(target);
}

export async function writePersistedUsageSummaryCache(
  root: string,
  entries: ReadonlyMap<string, PersistedUsageSummaryCacheEntry>,
  options?: { hasRustScanned?: boolean; force?: boolean },
): Promise<boolean> {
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
      if (lines.length % 256 === 0) await yieldToLoop();
    }
    const hash = createHash('sha256');
    const candidate = path.join(
      dir,
      `usage-summary.v${version}.tmp.${randomUUID()}`,
    );
    const handle = await openNoFollowWrite(candidate, {
      access: 'write',
      createExclusive: true,
      mode: 0o600,
      nonBlocking: true,
    });
    tmp = candidate;
    try {
      // Reserve the preamble, then stream the payload so neither the joined
      // string nor a second full copy is materialized. The digest covers the
      // payload only, so it is written back over the placeholder at the end.
      await writeAllBytes(handle, Buffer.from(`${'0'.repeat(64)}\n`));
      let pending = '';
      for (const [index, line] of lines.entries()) {
        const text = index === 0 ? line : `\n${line}`;
        hash.update(text);
        pending += text;
        if (pending.length >= ioChunkBytes || index === lines.length - 1) {
          await writeAllBytes(handle, Buffer.from(pending, 'utf8'));
          pending = '';
          await yieldToLoop();
        }
      }
      await writeAllBytes(handle, Buffer.from(hash.digest('hex')), 0);
    } finally {
      await handle.close();
    }
    await fs.promises.rename(tmp, target);
    tmp = undefined;
    for (const item of await fs.promises.readdir(dir)) {
      const match = /^usage-summary\.v(\d+)\.(json|tmp\.[a-f0-9-]{36})$/.exec(
        item,
      );
      if (!match || Number(match[1]) > version || item === filename) continue;
      const file = path.join(dir, item);
      const st = await fs.promises.lstat(file);
      if (
        st.isFile() &&
        (match[2] === 'json' || Date.now() - st.mtimeMs > 300000)
      )
        await fs.promises.unlink(file);
    }
    return true;
  } catch {
    if (tmp) {
      await fs.promises.unlink(tmp).catch(() => {
        /* best effort */
      });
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
/**
 * Freeze once at insert so every later hit can share the parsed rows. Cloning
 * per call would cost O(rows) of synchronous CPU on each dashboard read, which
 * dominates the cached-read budget at corpus size.
 */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const nested of Object.values(value)) deepFreeze(nested);
  }
  return value;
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
    if (!before.isFile()) {
      // Opening a directory or FIFO read-only succeeds, so this gate is reached
      // without an error. Base logged the EISDIR here; keep that artifact.
      debugLogger.debug(
        `loadPersistedUsageHistoryCached: '${key}' is not a regular file; treating the history as empty`,
      );
      return [];
    }
    const signature = stamp(before);
    const cached = history.get(key);
    if (cached && cached.stamp === signature) return cached.records;
    history.delete(key);
    const records: UsageSummaryRecord[] = [];
    let parsedBytes = 0;
    const stream = handle.createReadStream({ autoClose: false });
    const reader = readline.createInterface({
      input: stream,
      crlfDelay: Infinity,
    });
    for await (const line of reader) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      parsedBytes += Buffer.byteLength(trimmed);
      for (const row of parseLineTolerantWithIntegrity<UsageSummaryRecord>(
        trimmed,
        key,
      ).records) {
        if (filter(row)) records.push(row);
      }
    }
    // The ledger is append-only and never compacted, so bound what stays
    // resident; an oversized ledger keeps the read-and-release behaviour.
    if (
      before.ino !== 0n &&
      records.length <= limits.maxEntries &&
      parsedBytes <= maxBytes &&
      signature === stamp(await handle.stat({ bigint: true }))
    ) {
      if (history.size >= 16) history.delete(history.keys().next().value!);
      history.set(key, { stamp: signature, records: deepFreeze(records) });
    }
    return records;
  } catch (error) {
    history.delete(key);
    // The authoritative ledger's writer follows symlinks on purpose, so a
    // stricter read policy would leave it write-only: every load would see an
    // empty history and re-append rebuilt records to a file it cannot read.
    if (
      (error as NodeJS.ErrnoException)?.code === 'ELOOP' ||
      isUnverifiableIdentityError(error)
    ) {
      debugLogger.debug(
        `loadPersistedUsageHistoryCached: '${key}' refused a no-follow open (${error}); reading it the way the writer opens it`,
      );
      try {
        return (await readJsonl<UsageSummaryRecord>(key)).filter(filter);
      } catch (fallbackError) {
        debugLogger.debug(
          `loadPersistedUsageHistoryCached: failed to read usage file '${key}' (${
            (fallbackError as NodeJS.ErrnoException)?.code ?? 'unknown'
          }): ${fallbackError}`,
        );
        return [];
      }
    }
    debugLogger.debug(
      `loadPersistedUsageHistoryCached: failed to read usage file '${key}' (${
        (error as NodeJS.ErrnoException)?.code ?? 'unknown'
      }): ${error}`,
    );
    return [];
  } finally {
    await handle?.close().catch(() => {});
  }
}
