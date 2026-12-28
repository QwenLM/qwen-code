/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { Stats } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { hasVerifiableInode } from '../utils/file-identity.js';

/**
 * Session-scoped cache that tracks which files the model has Read or
 * written in the current conversation, plus the (mtime, size) snapshot at
 * the time of that operation. It exists so that Edit / WriteFile can
 * verify the model is editing a file it has actually seen, and so that
 * repeated full Reads, and repeated identical offset/limit Reads, of an
 * unchanged file can be short-circuited.
 *
 * This is a pure in-memory data structure. Callers are responsible for
 * `fs.stat`-ing the file and passing the resulting Stats in — the cache
 * never touches the filesystem itself, which keeps it trivially testable
 * and avoids double-stat overhead at the call sites (Read / Edit /
 * WriteFile already stat for their own reasons).
 *
 * Identity: entries are keyed by `${dev}:${ino}`, not by path. This is
 * deliberate: it makes symlinks, hardlinks, and case-variant paths on
 * case-insensitive filesystems all collapse onto the same entry, which
 * is what we want — the cache is reasoning about *files*, not strings.
 *
 * Platform note: when `Stats.ino` is `0` (seen on FAT/exFAT and some
 * SMB-style filesystems), inode identity is unverifiable. The cache
 * deliberately does not store those reads/writes, so later mutation
 * checks fail closed instead of treating unrelated files as the same
 * `dev:0` entry. On Windows, non-zero `ino` values from `nFileIndex`
 * can also collide across volumes and on ReFS; a path-based key
 * fallback for that case is not yet implemented.
 *
 * Keying on the resolved path when `ino === 0` would keep Edit /
 * WriteFile usable on those filesystems while still giving distinct
 * paths distinct entries, and it is the obvious follow-up if anyone
 * reports the loss. It is deliberately not done here: a path key is
 * strictly weaker (an in-place replacement that preserves mtime and
 * size reads as the same file, and FAT's 2-second mtime granularity
 * makes that collision cheap), so it trades a silent wrong edit for
 * an availability win. This cache chose the honest failure first;
 * availability can be added later behind an explicit decision.
 *
 * Lifecycle: one instance is created per `Config` via the field
 * initializer, so any code that constructs its own Config — notably
 * subagents — automatically gets an independent cache. The cache itself
 * does not enforce isolation; it relies on the Config-per-session
 * invariant maintained by the surrounding code.
 */

/**
 * An exact line range as an explicit request asked for it (offset is the
 * 0-based line index; `limit` undefined means open-ended).
 */
export type FileReadRange = { offset: number; limit?: number };

/** A single tracked file. Mutated in place by {@link FileReadCache}. */
export interface FileReadEntry {
  /** `${stats.dev}:${stats.ino}` — the canonical identity. */
  readonly inodeKey: string;
  /**
   * Last absolute path we observed pointing at this inode. Diagnostic
   * only — it is *not* used for lookup, since multiple paths can resolve
   * to the same inode (symlinks, case variants).
   */
  realPath: string;
  /** mtime in ms at the time of the most recent record(). */
  mtimeMs: number;
  /** Size in bytes at the time of the most recent record(). */
  sizeBytes: number;
  /** ms epoch of the last successful Read. Undefined if never read. */
  lastReadAt?: number;
  /** ms epoch of the last successful write. Undefined if never written. */
  lastWriteAt?: number;
  /**
   * True iff the most recent Read produced the whole file's current
   * content: no offset / limit / pages on the request AND the content
   * was not truncated by the truncate-tool-output limit. A truncated
   * full read records `false` here because the model only saw the
   * head of the file.
   *
   * Sole consumer is the Read fast-path, which uses this flag
   * (combined with `lastReadCacheable` and a write-newer-than-read
   * check) to decide whether a follow-up "no-args" Read can return
   * a `file_unchanged` placeholder.
   *
   * **`priorReadEnforcement.ts` does NOT consult this flag and must
   * not start.** PR #3932 wired it into a `requireFullRead` option
   * for WriteFile's overwrite path; PR #4002 removed that wiring
   * because the truncate-tool-output limit makes "fully read" an
   * impossible precondition on files larger than the limit (issue
   * #3945 deadlock). The current contract aligns with Claude Code's
   * `readFileState`: any prior read clears enforcement, the
   * mtime/size drift check is the safety net. `fileReadCacheDisabled:
   * true` is an OPT-OUT (it bypasses the cache and thus enforcement
   * entirely so application-level locking can take over) — it is NOT
   * an opt-in to stricter behaviour.
   */
  lastReadWasFull: boolean;
  /**
   * True iff the most recent Read produced plain-text content — i.e.
   * a text payload the Edit / WriteFile tools can mutate as text.
   * False for binary, image, audio, video, PDF, and notebook reads,
   * which produce structured payloads the mutating tools cannot
   * safely alter.
   *
   * Note: this flag is purely about *content type* (text vs.
   * non-text), not about whether the read was complete. Truncation
   * is tracked separately on {@link lastReadWasFull}; conflating
   * the two caused the issue #3964 regression where a partial /
   * truncated text read caused the next Edit to be rejected with
   * the misleading "binary / image / audio / video / PDF / notebook
   * payload" error.
   *
   * Two independent consumers read this flag:
   *  - the ReadFile fast-path uses it (combined with
   *    `lastReadWasFull`) to decide whether to serve the
   *    `file_unchanged` placeholder.
   *  - `priorReadEnforcement.ts` uses it to detect non-text payloads
   *    and reject Edit / WriteFile against them (re-reading would
   *    produce the same non-text payload, so the message tells the
   *    model to use a different mechanism rather than re-read).
   */
  lastReadCacheable: boolean;
  /**
   * A recovered Edit preserved external bytes the model has not Read. The
   * disk fingerprint is current, but Edit must keep using its recovery
   * guards and WriteFile must wait for a successful text Read (partial is OK).
   */
  readBaselineNeedsRefresh: boolean;
  /**
   * True iff the read/write that the fast-path would point at is still
   * quotable from conversation history — i.e. it has NOT been blanked
   * by idle microcompaction.
   *
   * Sole consumer is the ReadFile fast-path: the `file_unchanged`
   * placeholder ("you already have this earlier in the conversation")
   * is only honest while that content is still in history. Set `true`
   * only by a full {@link recordRead} / {@link recordWrite} (a partial
   * read does not make the whole file resident); flipped to `false` by
   * {@link markReadEvictedFromHistory} when microcompaction blanks it.
   *
   * `priorReadEnforcement.ts` does NOT consult this flag and must not
   * start: read-before-write only needs that the model saw the file
   * and the on-disk fingerprint is current, neither of which history
   * blanking invalidates. Wiping read-rights on idle cleanup was the
   * issue #4239 false-block this whole marker exists to avoid.
   */
  readResidentInHistory: boolean;
  /**
   * The request range of the most recent read when it was an explicit
   * offset/limit text read; `undefined` when the most recent read was a
   * no-args read, non-text, or page-based (PDF).
   *
   * With {@link lastReadRangeResident} this gates the ranged-read half
   * of the ReadFile fast-path: a repeat Read with the same offset/limit
   * against an unchanged file returns the `file_unchanged` placeholder
   * instead of re-emitting bytes the model already holds. The full-read
   * half keeps gating on {@link lastReadWasFull} +
   * {@link readResidentInHistory}, so this field never widens what a
   * no-args Read may quote.
   */
  lastReadRange?: FileReadRange;
  /**
   * True iff the view recorded in {@link lastReadRange} is still
   * quotable from conversation history. Armed whenever a view is
   * recorded; disarmed by {@link markReadEvictedFromHistory} /
   * {@link markAllReadsEvictedFromHistory} alongside
   * {@link readResidentInHistory}.
   */
  lastReadRangeResident: boolean;
}

/** Result of {@link FileReadCache.check}. */
export type FileReadCheckResult =
  | { state: 'fresh'; entry: FileReadEntry }
  | { state: 'stale'; entry: FileReadEntry }
  | { state: 'unverifiable' }
  | { state: 'unknown' };

/** What a recorded read produced; see {@link FileReadCache.recordRead}. */
export type FileReadRecordOpts = {
  full: boolean;
  cacheable: boolean;
  range?: FileReadRange;
  /**
   * Optional bounded text snapshot content for observers such as
   * diff-remember. Presence of this field (or `captureSnapshotFromDisk`)
   * opts the read into snapshot tracking; grep reads omit both.
   */
  snapshotContent?: string;
  /** Ask an observer to capture a bounded snapshot from disk. */
  captureSnapshotFromDisk?: boolean;
};

/** Read-only summary used by snapshot observers traversing the cache. */
export interface FileReadCacheEntrySummary {
  readonly inodeKey: string;
  readonly realPath: string;
  readonly mtimeMs: number;
  readonly sizeBytes: number;
  readonly dev: number;
  readonly ino: number;
}

/** Observer for accepted cache mutations (including staged commits). */
export interface FileReadCacheObserver {
  onRecordedRead(
    absPath: string,
    stats: Stats,
    snapshotContent?: string,
    captureFromDisk?: boolean,
  ): void;
  onRecordedWrite(
    absPath: string,
    stats: Stats,
    snapshotContent?: string,
    captureFromDisk?: boolean,
  ): void;
  onEntriesDropped(inodeKeys: readonly string[]): void;
}

type StagedFileReadCacheOp =
  | {
      kind: 'recordRead';
      absPath: string;
      stats: Stats;
      opts: FileReadRecordOpts;
    }
  | { kind: 'invalidate'; stats: Stats };

const stagedFileReadCacheContext = new AsyncLocalStorage<
  FileReadCacheStage | undefined
>();

/**
 * Isolated write buffer for a speculative read-only tool call. While a call
 * runs inside {@link runWithStagedFileReadCache}, `recordRead` and
 * `invalidate` calls targeting the same {@link FileReadCache} instance are
 * recorded here instead of mutating shared session state. The batch commits the
 * stage only when the call is accepted (and only if the underlying cache was
 * not invalidated or cleared in the meantime); discarded calls never pollute
 * the shared cache.
 */
export class FileReadCacheStage {
  readonly baseClearGeneration: number;
  readonly baseMutationGeneration: number;
  readonly baseEntryRevision: number;
  private readonly ops: StagedFileReadCacheOp[] = [];
  private settled = false;

  constructor(readonly target: FileReadCache) {
    this.baseClearGeneration = target.getClearGeneration();
    this.baseMutationGeneration = target.getMutationGeneration();
    this.baseEntryRevision = target.getEntryRevision();
  }

  stageRecordRead(
    absPath: string,
    stats: Stats,
    opts: FileReadRecordOpts,
  ): void {
    if (this.settled) return;
    this.ops.push({ kind: 'recordRead', absPath, stats, opts });
  }

  stageInvalidate(stats: Stats): void {
    if (this.settled) return;
    this.ops.push({ kind: 'invalidate', stats });
  }

  isValid(): boolean {
    if (
      this.settled ||
      this.target.getClearGeneration() !== this.baseClearGeneration ||
      this.target.getMutationGeneration() !== this.baseMutationGeneration
    ) {
      return false;
    }
    for (const op of this.ops) {
      if (this.target.getInodeRevision(op.stats) > this.baseEntryRevision) {
        return false;
      }
    }
    return true;
  }

  commit(): boolean {
    if (!this.isValid()) {
      this.discard();
      return false;
    }
    this.settled = true;
    const pending = this.ops.splice(0, this.ops.length);
    // A sibling stage committing the same inode is not an external newer read:
    // applying these ops must not raise the revision other in-flight stages
    // captured, or two concurrent early reads of one file would re-read it.
    this.target.applyStagedOps(() => {
      stagedFileReadCacheContext.run(undefined, () => {
        for (const op of pending) {
          if (op.kind === 'recordRead') {
            this.target.recordRead(op.absPath, op.stats, op.opts);
          } else {
            this.target.invalidate(op.stats);
          }
        }
      });
    });
    return true;
  }

  discard(): void {
    this.settled = true;
    this.ops.length = 0;
  }
}

export function runWithStagedFileReadCache<T>(
  stage: FileReadCacheStage,
  fn: () => T,
): T {
  return stagedFileReadCacheContext.run(stage, fn);
}

export class FileReadCache {
  private readonly byInode = new Map<string, FileReadEntry>();
  private readonly inodeRevisions = new Map<string, number>();
  private clearGeneration = 0;
  private mutationGeneration = 0;
  private entryRevision = 0;
  private applyingStagedCommit = false;
  private observer?: FileReadCacheObserver;
  private static readonly MAX_ENTRIES = 4096;

  /** Install or remove the accepted-mutation observer (snapshot layer). */
  setObserver(observer: FileReadCacheObserver | undefined): void {
    this.observer = observer;
  }

  /** Read-only view of tracked inode entries for snapshot-layer traversal. */
  listEntries(): FileReadCacheEntrySummary[] {
    return [...this.byInode.values()].map((entry) => {
      const separator = entry.inodeKey.indexOf(':');
      const dev = Number(entry.inodeKey.slice(0, separator));
      const ino = Number(entry.inodeKey.slice(separator + 1));
      return {
        inodeKey: entry.inodeKey,
        realPath: entry.realPath,
        mtimeMs: entry.mtimeMs,
        sizeBytes: entry.sizeBytes,
        dev,
        ino,
      };
    });
  }

  /**
   * Apply a {@link FileReadCacheStage}'s accepted ops. Reads applied here are
   * the batch's own work, so they must not raise the per-inode revision that
   * sibling in-flight stages captured, nor the mutation generation a capacity
   * eviction would otherwise advance. Genuinely external reads still raise
   * that revision, and external evictions still advance the generation.
   */
  applyStagedOps(apply: () => void): void {
    const previous = this.applyingStagedCommit;
    this.applyingStagedCommit = true;
    try {
      apply();
    } finally {
      this.applyingStagedCommit = previous;
    }
  }

  /** Build the canonical key for a file from its Stats. */
  static inodeKey(stats: Stats): string {
    return `${stats.dev}:${stats.ino}`;
  }

  /** See {@link hasVerifiableInode}. */
  static hasVerifiableIdentity(stats: Stats): boolean {
    return hasVerifiableInode(stats.ino);
  }

  /**
   * Record a successful Read of `absPath`.
   *
   *  - `full`      — the Read produced the entire current content of
   *    the file: no offset / limit / pages on the request AND the
   *    output was not truncated. Pass `false` for ranged reads OR
   *    for full-request reads whose content was truncated by the
   *    truncate-tool-output limit; both leave the model without
   *    sight of every current byte. This gates the `file_unchanged`
   *    fast-path and notebook-specific prior-read checks.
   *  - `cacheable` — the produced content is plain text (vs. binary /
   *    image / audio / video / PDF / notebook). This flag is purely
   *    about content type, not about whether the read was complete:
   *    a partial / truncated text read still records `cacheable: true`
   *    because the bytes the model saw were text. (Bundling
   *    truncation into `cacheable` was the issue #3964 regression
   *    that caused partial reads of `.kt` / `.cpp` / `.py` files to
   *    be rejected on the next Edit with a misleading "binary
   *    payload" message.)
   *
   * The `lastReadWasFull` and `lastReadCacheable` flags are
   * **sticky-on-true** when the recorded fingerprint matches the
   * existing entry's `(mtimeMs, sizeBytes)`. That preserves the
   * model's read-rights across `Read full → Read partial` and
   * `WriteFile(create) → Read partial → Edit` sequences against
   * the same bytes.
   *
   * When the fingerprint drifts — i.e. the file was mutated between
   * the prior record and this one — the flags are **reset** to
   * exactly what this read produced. Sticky-on-true across drift
   * would let a `Read full @X → external write → Read partial @Y →
   * Edit` sequence pass enforcement against bytes the model only
   * saw the first 10 lines of, exactly the regression flagged in
   * the maintainer review.
   *
   * The fast-path `file_unchanged` check gates full reads on the
   * incoming request's own `isFullRead` and ranged reads on an exact
   * match against `lastReadRange`, so a read never receives a
   * placeholder for a view it did not produce.
   *
   *  - `range`     — the request's `{ offset, limit }` on an explicit
   *    ranged read (omit it for no-args and page reads); recorded as
   *    {@link FileReadEntry.lastReadRange} when the read was cacheable.
   *
   * When `stats.ino` is `0` the read is not stored and the returned
   * entry is **detached**: it describes this read for the immediate
   * caller, but it is not in the map, so mutating it has no effect
   * and a later {@link check} still reports `unverifiable`.
   */
  recordRead(
    absPath: string,
    stats: Stats,
    opts: FileReadRecordOpts,
  ): FileReadEntry {
    const activeStage = stagedFileReadCacheContext.getStore();
    if (activeStage && activeStage.target === this) {
      activeStage.stageRecordRead(absPath, stats, opts);
      const entry = FileReadCache.createEntry(absPath, stats);
      entry.lastReadAt = Date.now();
      entry.readResidentInHistory = opts.full;
      entry.lastReadWasFull = opts.full;
      entry.lastReadCacheable = opts.cacheable;
      entry.lastReadRange = opts.cacheable ? opts.range : undefined;
      entry.lastReadRangeResident = entry.lastReadRange !== undefined;
      return entry;
    }

    if (!FileReadCache.hasVerifiableIdentity(stats)) {
      const entry = FileReadCache.createEntry(absPath, stats);
      entry.lastReadAt = Date.now();
      entry.readResidentInHistory = opts.full;
      entry.lastReadWasFull = opts.full;
      entry.lastReadCacheable = opts.cacheable;
      entry.lastReadRange = opts.cacheable ? opts.range : undefined;
      entry.lastReadRangeResident = entry.lastReadRange !== undefined;
      return entry;
    }

    const key = FileReadCache.inodeKey(stats);
    const existing = this.byInode.get(key);
    const sameFingerprint =
      existing !== undefined &&
      existing.mtimeMs === stats.mtimeMs &&
      existing.sizeBytes === stats.size &&
      !existing.readBaselineNeedsRefresh;
    const entry = this.upsert(absPath, stats);
    entry.lastReadAt = Date.now();
    if (opts.cacheable) entry.readBaselineNeedsRefresh = false;
    if (opts.full) {
      // Only a full read re-arms: a partial read leaves a mere slice
      // in history while sticky `lastReadWasFull` stays true, so
      // re-arming on it would resurrect a dangling placeholder for an
      // evicted full read. Leaving it untouched for partial reads is
      // correct either way (a still-resident full read stays true).
      entry.readResidentInHistory = true;
    }
    if (sameFingerprint) {
      // Same bytes the entry already described — sticky-on-true
      // preserves prior `true` flags from full reads or writes.
      if (opts.full) {
        entry.lastReadWasFull = true;
      }
      if (opts.cacheable) {
        entry.lastReadCacheable = true;
      }
    } else {
      // Drift detected (or fresh entry): the prior flags described
      // different bytes. Reset to what this read actually produced.
      // `readResidentInHistory` is intentionally NOT reset here — it
      // tracks whether the read is still quotable from history, which
      // is orthogonal to the on-disk fingerprint and already handled
      // by the `opts.full` branch above.
      entry.lastReadWasFull = opts.full;
      entry.lastReadCacheable = opts.cacheable;
    }
    entry.lastReadRange = opts.cacheable ? opts.range : undefined;
    entry.lastReadRangeResident = entry.lastReadRange !== undefined;
    if (!this.applyingStagedCommit) {
      this.entryRevision++;
      this.inodeRevisions.set(key, this.entryRevision);
    }
    if (
      opts.snapshotContent !== undefined ||
      opts.captureSnapshotFromDisk === true
    ) {
      this.observer?.onRecordedRead(
        absPath,
        stats,
        opts.snapshotContent,
        opts.captureSnapshotFromDisk,
      );
    }
    return entry;
  }

  /**
   * Record a successful write (Edit, WriteFile, or any other tool that
   * mutates the file's bytes). After a write the on-disk mtime/size will
   * differ from any prior Read snapshot, so we refresh the cached
   * fingerprint to the post-write Stats; otherwise the next Edit would
   * see its own write as a "stale" external change.
   *
   * Read metadata is **always** refreshed alongside the write, not
   * just for brand-new entries. Ordinary writes author current content and
   * therefore count as having seen it; recovered writes retain the separate
   * read-baseline restriction below. Plain text writers use
   * the default `cacheable: true`; structured writers such as notebook cell
   * editors can set `cacheable: false` so regular Edit / WriteFile still
   * reject the file as a non-text payload. Recovered edits must explicitly
   * pass readBaselineNeedsRefresh, including after atomic inode replacement:
   * the new entry cannot inherit the old inode's baseline state. Only a
   * successful text recordRead clears that state on an existing entry.
   *
   * As with {@link recordRead}, an `ino === 0` write returns a
   * **detached** entry that was never added to the map.
   */
  recordWrite(
    absPath: string,
    stats: Stats,
    opts: {
      cacheable?: boolean;
      readBaselineNeedsRefresh?: true;
      snapshotContent?: string;
      captureSnapshotFromDisk?: boolean;
    } = {},
  ): FileReadEntry {
    this.mutationGeneration++;
    const storable = FileReadCache.hasVerifiableIdentity(stats);
    const entry = storable
      ? this.upsert(absPath, stats)
      : FileReadCache.createEntry(absPath, stats);
    const now = Date.now();
    entry.lastWriteAt = now;
    entry.lastReadAt = now;
    entry.readBaselineNeedsRefresh =
      opts.readBaselineNeedsRefresh ?? entry.readBaselineNeedsRefresh;
    entry.lastReadWasFull = !entry.readBaselineNeedsRefresh;
    entry.lastReadCacheable = opts.cacheable ?? true;
    // A recovery preserves unread external bytes; only ordinary writes can
    // make the complete result quotable from history.
    entry.readResidentInHistory = !entry.readBaselineNeedsRefresh;
    if (storable) {
      const captureFromDisk =
        opts.captureSnapshotFromDisk ?? opts.snapshotContent === undefined;
      this.observer?.onRecordedWrite(
        absPath,
        stats,
        opts.snapshotContent,
        captureFromDisk,
      );
    }
    return entry;
  }

  /**
   * Compare the cached fingerprint against `stats` for the same inode.
   *
   *  - `unverifiable` — the filesystem reported `ino === 0`, so the
   *    file identity cannot be safely compared or cached.
   *  - `unknown` — no entry. The file has never been Read or written in
   *    this session.
   *  - `stale`   — entry exists but mtime or size differs. The file has
   *    been changed by something outside our control (or by us, before
   *    this stats call was taken).
   *  - `fresh`   — entry exists and mtime + size match the last recorded
   *    operation. A recovered write may still require Read-baseline refresh;
   *    fingerprint freshness alone does not authorize a full overwrite.
   *
   * Note: mtime + size is a best-effort fingerprint, not a hash. A file
   * rewritten with identical mtime *and* identical size will read as
   * `fresh`. In practice the Edit path catches this via the
   * `0 occurrences` failure mode, which prompts the model to re-read.
   */
  check(stats: Stats): FileReadCheckResult {
    if (!FileReadCache.hasVerifiableIdentity(stats)) {
      return { state: 'unverifiable' };
    }

    const entry = this.byInode.get(FileReadCache.inodeKey(stats));
    if (!entry) return { state: 'unknown' };
    if (entry.mtimeMs !== stats.mtimeMs || entry.sizeBytes !== stats.size) {
      return { state: 'stale', entry };
    }
    return { state: 'fresh', entry };
  }

  /**
   * Mark the entry for `stats` as no longer quotable from conversation
   * history — its read/edit/write output was blanked by idle
   * microcompaction.
   *
   * Surgical alternative to {@link clear} for microcompaction: only the
   * residency flags ({@link FileReadEntry.readResidentInHistory} and
   * {@link FileReadEntry.lastReadRangeResident}) are disarmed; the
   * fingerprint / `lastReadAt` / `lastReadCacheable` that
   * read-before-write depends on are preserved (that is the issue
   * #4239 fix).
   *
   * Returns `true` if a matching entry was found and disarmed; `false`
   * if there is no entry for `stats` (never tracked, or `stats`
   * resolved to a different inode than recorded — file replaced /
   * symlink retargeted since the read). A `false` can still leave a
   * stale entry armed, so callers that know the original path should
   * fall back to {@link invalidateByPath}; callers without a path must
   * fall back to {@link clear}.
   */
  markReadEvictedFromHistory(stats: Stats): boolean {
    if (!FileReadCache.hasVerifiableIdentity(stats)) {
      return false;
    }

    this.mutationGeneration++;
    const entry = this.byInode.get(FileReadCache.inodeKey(stats));
    if (entry) {
      entry.readResidentInHistory = false;
      entry.lastReadRangeResident = false;
      return true;
    }
    return false;
  }

  /** Disarm quote-back after truncation without revoking prior-read rights. */
  markAllReadsEvictedFromHistory(): void {
    this.mutationGeneration++;
    for (const entry of this.byInode.values()) {
      entry.readResidentInHistory = false;
      entry.lastReadRangeResident = false;
    }
  }

  /** Remove the entry for the given Stats, if any. */
  invalidate(stats: Stats): void {
    const activeStage = stagedFileReadCacheContext.getStore();
    if (activeStage && activeStage.target === this) {
      activeStage.stageInvalidate(stats);
      return;
    }

    if (!FileReadCache.hasVerifiableIdentity(stats)) {
      return;
    }

    this.mutationGeneration++;
    const key = FileReadCache.inodeKey(stats);
    const existed = this.byInode.delete(key);
    this.inodeRevisions.delete(key);
    if (existed) this.observer?.onEntriesDropped([key]);
  }

  /**
   * Best-effort targeted fallback when a caller cannot resolve a path to the
   * inode it previously read (for example the file was deleted or replaced).
   * Prefer {@link invalidate} / {@link markReadEvictedFromHistory} when Stats
   * are available; this only matches the last observed path string.
   *
   * @returns true when at least one entry was removed.
   */
  invalidateByPath(absPath: string): boolean {
    this.mutationGeneration++;
    const target = resolvePath(absPath);
    let removed = false;
    const removedKeys: string[] = [];
    for (const [key, entry] of this.byInode) {
      if (
        entry.realPath === absPath ||
        resolvePath(entry.realPath) === target
      ) {
        this.byInode.delete(key);
        this.inodeRevisions.delete(key);
        removedKeys.push(key);
        removed = true;
      }
    }
    if (removedKeys.length > 0) {
      this.observer?.onEntriesDropped(removedKeys);
    }
    return removed;
  }

  /** Drop every entry. Used by tests and on Config shutdown. */
  clear(): void {
    this.clearGeneration++;
    this.mutationGeneration++;
    this.dropEntries();
  }

  /** Reclaim local cache memory without invalidating another runtime's reads. */
  dropEntries(): void {
    this.mutationGeneration++;
    const droppedKeys = [...this.byInode.keys()];
    this.byInode.clear();
    this.inodeRevisions.clear();
    if (droppedKeys.length > 0) {
      this.observer?.onEntriesDropped(droppedKeys);
    }
  }

  getClearGeneration(): number {
    return this.clearGeneration;
  }

  getMutationGeneration(): number {
    return this.mutationGeneration;
  }

  getEntryRevision(): number {
    return this.entryRevision;
  }

  getInodeRevision(stats: Stats): number {
    if (!FileReadCache.hasVerifiableIdentity(stats)) {
      return 0;
    }
    return this.inodeRevisions.get(FileReadCache.inodeKey(stats)) ?? 0;
  }

  /**
   * Evict entries whose most recent Read (or Write; both set
   * {@link FileReadEntry.lastReadAt}) is older than `minutes`.
   *
   * This is a memory-pressure-driven eviction: it targets entries the
   * model is least likely to need again, trading cache hit rate for lower
   * memory footprint. Unlike {@link clear}, it preserves recently-read
   * entries so the file_unchanged fast-path stays available for active
   * files.
   *
   * @returns Number of entries evicted.
   */
  evictNotAccessedSince(minutes: number): number {
    if (!Number.isFinite(minutes) || minutes < 1) {
      return 0;
    }

    const cutoff = Date.now() - minutes * 60 * 1000;
    let evicted = 0;
    const evictedKeys: string[] = [];

    for (const [key, entry] of this.byInode) {
      if (entry.lastReadAt !== undefined && entry.lastReadAt < cutoff) {
        this.byInode.delete(key);
        this.inodeRevisions.delete(key);
        evictedKeys.push(key);
        evicted++;
      }
    }

    if (evicted > 0) {
      this.mutationGeneration++;
      this.observer?.onEntriesDropped(evictedKeys);
    }

    return evicted;
  }

  /** Number of tracked entries. Diagnostic / test use only. */
  size(): number {
    return this.byInode.size;
  }

  private upsert(absPath: string, stats: Stats): FileReadEntry {
    const key = FileReadCache.inodeKey(stats);
    const existing = this.byInode.get(key);
    if (existing) {
      // Bump: move existing entry to the end of the FIFO queue so that
      // frequently-updated entries survive eviction.
      this.byInode.delete(key);
      existing.realPath = absPath;
      existing.mtimeMs = stats.mtimeMs;
      existing.sizeBytes = stats.size;
      this.byInode.set(key, existing);
      return existing;
    }
    // Evict oldest entry when cache exceeds MAX_ENTRIES (FIFO)
    if (this.byInode.size >= FileReadCache.MAX_ENTRIES) {
      const oldestKey = this.byInode.keys().next().value;
      if (oldestKey) {
        this.byInode.delete(oldestKey);
        this.inodeRevisions.delete(oldestKey);
        this.observer?.onEntriesDropped([oldestKey]);
        // Capacity eviction triggered by a sibling's own commit is the batch's
        // work, not external activity, so it must not invalidate that sibling.
        if (!this.applyingStagedCommit) {
          this.mutationGeneration++;
        }
      }
    }
    const entry = FileReadCache.createEntry(absPath, stats);
    this.byInode.set(key, entry);
    return entry;
  }

  private static createEntry(absPath: string, stats: Stats): FileReadEntry {
    return {
      inodeKey: FileReadCache.inodeKey(stats),
      realPath: absPath,
      mtimeMs: stats.mtimeMs,
      sizeBytes: stats.size,
      lastReadWasFull: false,
      lastReadCacheable: false,
      readBaselineNeedsRefresh: false,
      readResidentInHistory: false,
      lastReadRangeResident: false,
    };
  }
}
