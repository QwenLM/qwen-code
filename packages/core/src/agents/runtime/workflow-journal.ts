/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Same-session workflow resume via a JSONL journal. Every
 * `agent()` dispatch in a run appends a `started` line to
 * `<projectDir>/workflows/<runId>/journal.jsonl`, then a `result` line when
 * it returns a value or a `failed` line when it settles without one.
 * Re-running the workflow with `Workflow({resumeFromRunId})` loads the
 * journal and serves cached results for the longest UNCHANGED PREFIX of
 * `agent()` calls — the first call whose (rolling prefix + prompt + opts)
 * hash diverges, or that has no journaled result, runs live, and every call
 * after it runs live too.
 *
 * A run's first line is `launched`, written once at its start and never on a
 * resume, so the journal of a run that launched is never empty. A resume whose
 * journal is not on disk is refused: there is nothing to replay, and running
 * every agent again under the old run id would only read as a continuation.
 *
 * `started` and `failed` invalidate older results for the same key. On the
 * first cache miss, results outside the reused prefix are removed atomically
 * before live work begins. Diagnostic records remain to explain retries:
 * `failed` means the previous run's dispatch settled without a value, while
 * a bare `started` means the run was interrupted with that agent in flight.
 * A run the user cancelled writes no `failed` records at all, so every key it
 * left open reads as interrupted rather than as broken.
 *
 * Key derivation (matches upstream `v2`): each dispatch's key is
 * `v2:sha256(prefixHash ‖ prompt ‖ canonicalOpts)`, where `prefixHash` is
 * the PREVIOUS dispatch's key (rolling chain, empty for the first call).
 * Chaining is what gives "longest unchanged prefix" semantics: editing
 * call #3 changes its key, which changes #4's prefix, which changes #4's
 * key, and so on — so the cache naturally invalidates from the edit point.
 *
 * The `canonicalOpts` projection keeps only the dispatch-affecting opts
 * (`schema`, `model`, `effort`, `isolation`, `agentType`, `workingDir`,
 * `disallowedTools`, `tools`) with object keys sorted, so cosmetic opt
 * differences (a re-ordered schema, a `label` change) don't bust the cache.
 *
 * Determinism requirement: workflow scripts are deterministic (`Date.now`
 * / `Math.random` throw in the sandbox), so the sequence of `agent()`
 * calls — and therefore the key chain — is stable across runs. That is the
 * precondition that makes prefix-hash caching correct.
 */

import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  openNoFollowAppendRegularFile,
  parseLineTolerantWithIntegrity,
  writeLine,
} from '../../utils/jsonl-utils.js';
import { renameWithRetry } from '../../utils/atomicFileWrite.js';
import {
  isUnverifiableIdentityError,
  openNoFollowWithParentIdentity,
} from '../../utils/no-follow-open.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { isSymlinkedRoot } from './workflow-saved.js';
import type { WorkflowAgentOpts } from './workflow-sandbox.js';
import {
  readWorkflowSourceRef,
  type WorkflowSourceRef,
} from '../workflow-correlation.js';

const debugLogger = createDebugLogger('WORKFLOW_JOURNAL');

/** Journal-format version tag, prefixed onto every key. */
export const JOURNAL_KEY_VERSION = 'v2';

export interface JournalStartedEntry {
  type: 'started';
  key: string;
  agentId: string;
}

export interface JournalResultEntry {
  type: 'result';
  key: string;
  agentId: string;
  result: unknown;
}

/**
 * The dispatch for this key settled without a result: it failed on its own
 * (turn/time cap, model error, setup error, or exhausted stall retries).
 *
 * Written only when the outcome belongs to the dispatch. A run the user
 * cancelled writes nothing, because that is a different thing on resume: an
 * interrupted agent is worth respawning quietly, one that actually failed is
 * worth saying so — and before this record the two were indistinguishable,
 * both leaving a `started` with no `result` behind.
 */
export interface JournalFailedEntry {
  type: 'failed';
  key: string;
  agentId: string;
}

/**
 * The first record of every run, written once when the run starts and never on
 * a resume. It carries nothing: its job is to make the journal of a run that
 * launched non-empty before any agent settles, so "this run was interrupted
 * before its first result" and "this run's journal is gone" are different
 * files on disk.
 */
export interface JournalLaunchedEntry {
  type: 'launched';
  version: 1;
}

export type JournalEntry =
  | JournalLaunchedEntry
  | JournalStartedEntry
  | JournalResultEntry
  | JournalFailedEntry
  | { type: 'source'; version: 1; sourceRef: WorkflowSourceRef };

/**
 * What reading a run's journal found. `missing` and `unreadable` are kept
 * apart from an empty replay because a resume means something different for
 * each: an empty journal belongs to a run that had nothing to cache yet, while
 * a journal that is not there leaves nothing to resume at all.
 */
export type JournalLoadResult =
  | { kind: 'loaded'; replay: JournalReplay }
  | { kind: 'missing' }
  | { kind: 'unreadable'; reason: string };

/** Parsed journal: completed results + started-but-maybe-incomplete markers. */
export interface JournalReplay {
  sourceRef?: WorkflowSourceRef;
  sourceError?: string;
  /** key → the latest success, unless a later attempt invalidated it. */
  results: Map<string, JournalResultEntry>;
  /** key → all `started` entries seen (length > 1 ⇒ prior respawns). */
  started: Map<string, JournalStartedEntry[]>;
  /** Keys whose dispatch settled without a result. See JournalFailedEntry. */
  failed: Set<string>;
}

/**
 * The `agent()` options that change what a dispatch does, as one list: the
 * resume key projects exactly these, and the orchestrator's fast path, which
 * hands the session config to the agent untouched, is taken only when every
 * one of them is absent. `label` / `phase` / `stallMs` are deliberately not
 * here: they are cosmetic or operational.
 */
export const DISPATCH_AFFECTING_AGENT_OPTS = [
  'schema',
  'model',
  'effort',
  'isolation',
  'agentType',
  'workingDir',
  'disallowedTools',
  'tools',
] as const;

/**
 * Project the dispatch-affecting opts into a stable canonical string. Only
 * `schema` / `model` / `effort` / `isolation` / `agentType` / `workingDir` /
 * `disallowedTools` / `tools` change what the dispatch does; `label` / `phase` /
 * `stallMs` are cosmetic or operational and must NOT bust the cache. Object
 * keys are sorted recursively so a re-serialized schema with reordered keys
 * hashes the same.
 *
 * `effort`, `disallowedTools` and `tools` change how hard the agent thinks and
 * what it may do, so a resume that changed any of them has to run live. The
 * sandbox normalizes them before they get here — an effort alias to its tier, a
 * tool list to a sorted, de-duplicated array with built-in display names mapped
 * to tool names — so `'med'` and `'medium'`, `Edit` and `edit`, or the same
 * tools in another order, are one key. Any other name is kept as written, so
 * two spellings that reach the same MCP tool are two keys.
 *
 * `workingDir` is dispatch-affecting for the same reason it exists: the same
 * prompt run against two different worktrees is two different questions. Were
 * it projected away, a resume that changed only the directory would replay
 * the previous tree's answers as if they were this one's.
 */
export function canonicalizeAgentOpts(opts: WorkflowAgentOpts): string {
  const projected: Record<string, unknown> = {};
  for (const k of DISPATCH_AFFECTING_AGENT_OPTS) {
    const v = opts[k];
    if (v === undefined || typeof v === 'function') continue;
    projected[k] = v;
  }
  const sortDeep = (val: unknown): unknown => {
    if (typeof val === 'function') return undefined;
    if (Array.isArray(val)) return val.map(sortDeep);
    if (val && typeof val === 'object') {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(val as Record<string, unknown>).sort()) {
        if (key === '__proto__') continue;
        out[key] = sortDeep((val as Record<string, unknown>)[key]);
      }
      return out;
    }
    return val;
  };
  try {
    return JSON.stringify(sortDeep(projected));
  } catch {
    // A non-serializable opt (shouldn't happen — opts are JSON-revived
    // before crossing the vm boundary) falls back to an empty projection
    // so the dispatch still gets a stable (prompt-only) key.
    return '{}';
  }
}

/**
 * Derive a dispatch's resume key from the rolling prefix hash, the prompt,
 * and the canonical opts. Returns `{key}`; the caller chains by setting the
 * next `prefixHash = key`.
 */
export function deriveAgentKey(
  prefixHash: string,
  prompt: string,
  opts: WorkflowAgentOpts,
): string {
  const hash = createHash('sha256');
  hash.update(prefixHash);
  hash.update('\0');
  hash.update(prompt);
  hash.update('\0');
  hash.update(canonicalizeAgentOpts(opts));
  return `${JOURNAL_KEY_VERSION}:${hash.digest('hex')}`;
}

/**
 * Seed for the resume prefix-hash chain, derived from the run's `args`. Folding
 * `args` into the chain root means a resume with DIFFERENT args produces a
 * disjoint key space: every `agent()` call misses the journal and re-runs live
 * instead of silently replaying the previous run's results. (The tool documents
 * "pass the same args" as a user obligation; this enforces it.)
 */
export function deriveArgsSeed(args: unknown): string {
  const hash = createHash('sha256');
  let serialized: string;
  try {
    serialized = JSON.stringify(args ?? null) ?? 'null';
  } catch {
    // `args` is contractually JSON; a non-serializable value (cycle/BigInt)
    // hashes to a stable sentinel so the chain stays deterministic.
    serialized = 'non-serializable-args';
  }
  hash.update(serialized);
  return `${JOURNAL_KEY_VERSION}:${hash.digest('hex')}`;
}

/**
 * Build replay maps in record order: the latest attempt supersedes an older
 * success or failure. Starts accumulate for respawn telemetry.
 *
 * An entry type this build does not know is skipped rather than rejected, so
 * a journal written by a newer build still replays here for the records this
 * one understands.
 */
export function buildReplay(entries: JournalEntry[]): JournalReplay {
  let sourceRef: WorkflowSourceRef | undefined;
  let sourceError: string | undefined;
  const results = new Map<string, JournalResultEntry>();
  const started = new Map<string, JournalStartedEntry[]>();
  const failed = new Set<string>();
  for (const e of entries) {
    if (e.type === 'result') {
      results.set(e.key, e);
      failed.delete(e.key);
    } else if (e.type === 'started') {
      results.delete(e.key);
      // A later attempt supersedes the prior terminal failure. If it is
      // interrupted, the next resume must describe it as interrupted rather
      // than carrying the stale failure classification forward forever.
      failed.delete(e.key);
      const list = started.get(e.key);
      if (list) list.push(e);
      else started.set(e.key, [e]);
    } else if (e.type === 'failed') {
      results.delete(e.key);
      failed.add(e.key);
    } else if (e.type === 'source') {
      try {
        const ref = readWorkflowSourceRef(e.sourceRef);
        if (
          e.version !== 1 ||
          !ref ||
          (sourceRef &&
            (sourceRef.id !== ref.id || sourceRef.revision !== ref.revision))
        ) {
          throw new Error('Conflicting or unsupported workflow source record.');
        }
        sourceRef = ref;
      } catch {
        sourceError = 'Workflow journal contains invalid source metadata.';
      }
    }
  }
  return {
    results,
    started,
    failed,
    ...(sourceRef ? { sourceRef } : {}),
    ...(sourceError ? { sourceError } : {}),
  };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class WorkflowJournalEntryTypeError extends Error {}

function isPermanentJournalError(cause: unknown): boolean {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  return (
    cause instanceof WorkflowJournalEntryTypeError ||
    isUnverifiableIdentityError(cause) ||
    code === 'ELOOP' ||
    code === 'ENXIO' ||
    code === 'EISDIR'
  );
}

export class WorkflowJournalWriteError extends Error {
  readonly __wfRunFailure = true;

  constructor(cause: unknown) {
    super(
      isPermanentJournalError(cause)
        ? 'The journal cannot be read safely for replay because its type or identity cannot be verified. Do not retry.'
        : 'Could not persist workflow replay invalidation; subsequent agents were not started. Check storage and retry.',
      { cause },
    );
    this.name = 'WorkflowJournalWriteError';
  }
}

async function readEntries(journalPath: string): Promise<JournalEntry[]> {
  const handle = await openNoFollowWithParentIdentity(journalPath, {
    nonBlocking: true,
  });
  let contents: string;
  try {
    if (!(await handle.stat()).isFile()) {
      throw new WorkflowJournalEntryTypeError(
        `Workflow journal is not a regular file: ${journalPath}`,
      );
    }
    contents = await handle.readFile('utf8');
  } finally {
    try {
      await handle.close();
    } catch (closeError) {
      debugLogger.warn(
        `closing workflow journal ${journalPath} failed: ${closeError}`,
      );
    }
  }
  const entries: JournalEntry[] = [];
  for (const line of contents.split('\n')) {
    if (!line.trim()) continue;
    const parsed = parseLineTolerantWithIntegrity<Record<string, unknown>>(
      line,
      journalPath,
    );
    if (!parsed.complete)
      throw new Error('Workflow journal contains incomplete records.');
    for (const entry of parsed.records) {
      if (
        typeof entry['type'] !== 'string' ||
        (['started', 'failed', 'result'].includes(entry['type']) &&
          (typeof entry['key'] !== 'string' ||
            typeof entry['agentId'] !== 'string' ||
            (entry['type'] === 'result' && !Object.hasOwn(entry, 'result')))) ||
        (entry['type'] === 'launched' && entry['version'] !== 1)
      ) {
        throw new Error('Workflow journal contains invalid records.');
      }
      entries.push(entry as unknown as JournalEntry);
    }
  }
  return entries;
}

/**
 * JSONL journal with serialized append and atomic replay-prefix retention.
 * Ordinary appends are best-effort at the call site. Prefix retention must
 * succeed before a resumed run starts live work.
 */
export class WorkflowJournal {
  private pending = Promise.resolve();
  private writeError: WorkflowJournalWriteError | undefined;
  readonly path: string;

  constructor(
    journalPath: string,
    private readonly root = path.dirname(path.dirname(journalPath)),
  ) {
    this.path = journalPath;
  }

  private async hasSymlinkedPath(): Promise<boolean> {
    if (
      (await isSymlinkedRoot(this.root)) ||
      (await isSymlinkedRoot(path.dirname(this.path)))
    ) {
      return true;
    }
    return fs
      .lstat(this.path)
      .then((stat) => stat.isSymbolicLink())
      .catch(() => false);
  }

  /** Ensure the advertised journal path exists without affecting the run. */
  async ensureExists(): Promise<boolean> {
    try {
      if (await this.hasSymlinkedPath()) return false;
      const file = await openNoFollowAppendRegularFile(this.path, 0o600);
      try {
        if (await this.hasSymlinkedPath()) return false;
        await file.chmod(0o600);
      } finally {
        await file.close();
      }
      return true;
    } catch (error) {
      debugLogger.warn(
        `WorkflowJournal.ensureExists failed for ${this.path}: ${error}`,
      );
      return false;
    }
  }

  /**
   * Remove a never-registered run's journal file, best-effort.
   *
   * Waits for every append already queued first. An append still in flight
   * would otherwise land after the delete and recreate the file, leaving a run
   * id that never registered with a non-empty journal a later resume would
   * accept.
   */
  async remove(): Promise<void> {
    await this.drain();
    try {
      if (await this.hasSymlinkedPath()) return;
      await fs.rm(this.path, { force: true });
      await fs.rmdir(path.dirname(this.path)).catch((error) => {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTEMPTY') throw error;
      });
    } catch (error) {
      debugLogger.warn(
        `WorkflowJournal.remove failed for ${this.path}: ${error}`,
      );
    }
  }

  /**
   * Load and parse every entry into replay maps. A file that is not there and
   * a file that cannot be read are reported as such rather than as an empty
   * replay; a file that exists and holds no entries is `loaded`.
   */
  async load(): Promise<JournalLoadResult> {
    try {
      if (await this.hasSymlinkedPath())
        throw new WorkflowJournalEntryTypeError(
          'Workflow journal path is symlinked.',
        );
      await fs.stat(this.path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        return { kind: 'missing' };
      }
      debugLogger.warn(`WorkflowJournal.load failed for ${this.path}: ${e}`);
      return { kind: 'unreadable', reason: describeError(e) };
    }
    try {
      const entries = await readEntries(this.path);
      return { kind: 'loaded', replay: buildReplay(entries) };
    } catch (e) {
      debugLogger.warn(`WorkflowJournal.load failed for ${this.path}: ${e}`);
      return { kind: 'unreadable', reason: describeError(e) };
    }
  }

  /**
   * Record that the run launched. Best-effort: the record only sharpens what a
   * later resume can say, so failing to write it must not fail the launch.
   */
  async markLaunched(): Promise<void> {
    await this.append({ type: 'launched', version: 1 }).catch((error) =>
      debugLogger.warn(
        `WorkflowJournal.markLaunched failed for ${this.path}: ${error}`,
      ),
    );
  }

  retainReplayPrefix(keys: ReadonlySet<string>): Promise<void> {
    const prefix = new Set(keys);
    const operation = this.pending.then(async () => {
      if (this.writeError) throw this.writeError;
      let temporaryPath: string | undefined;
      try {
        if (await this.hasSymlinkedPath())
          throw new WorkflowJournalEntryTypeError(
            'Workflow journal path is symlinked.',
          );
        const stat = await fs.stat(this.path);
        if (!stat.isFile()) {
          throw new WorkflowJournalEntryTypeError(
            `Workflow journal is not a regular file: ${this.path}`,
          );
        }
        if (process.geteuid && stat.uid !== process.geteuid()) {
          throw new WorkflowJournalEntryTypeError(
            'Workflow journal is owned by another user.',
          );
        }
        const entries = await readEntries(this.path);
        const replay = buildReplay(entries);
        if (replay.sourceError) throw new Error(replay.sourceError);
        const retained = entries.filter(
          (entry) => entry.type !== 'result' || prefix.has(entry.key),
        );
        const candidate = `${this.path}.${randomUUID()}.tmp`;
        const file = await fs.open(candidate, 'wx', 0o600);
        temporaryPath = candidate;
        try {
          await file.writeFile(
            retained.map((entry) => JSON.stringify(entry) + '\n').join(''),
            'utf8',
          );
          await file.sync();
        } finally {
          await file.close();
        }
        if (await this.hasSymlinkedPath())
          throw new WorkflowJournalEntryTypeError(
            'Workflow journal path is symlinked.',
          );
        await renameWithRetry(temporaryPath, this.path, 3, 10, fs.rename);
        temporaryPath = undefined;
      } catch (cause) {
        this.writeError = new WorkflowJournalWriteError(cause);
        throw this.writeError;
      } finally {
        if (temporaryPath) {
          await fs
            .unlink(temporaryPath)
            .catch((error) =>
              debugLogger.warn(
                `Workflow journal temporary file cleanup failed: ${error}`,
              ),
            );
        }
      }
    });
    this.pending = operation.catch(() => undefined);
    return operation;
  }

  /** Append one entry; a failed invalidation blocks all later writes. */
  append(entry: JournalEntry): Promise<void> {
    const operation = this.pending.then(async () => {
      if (this.writeError) throw this.writeError;
      if (await this.hasSymlinkedPath()) {
        throw new WorkflowJournalWriteError(
          new WorkflowJournalEntryTypeError(
            'Workflow journal path is symlinked.',
          ),
        );
      }
      try {
        await writeLine(this.path, entry, { noFollow: true, mode: 0o600 });
      } catch (cause) {
        if ((cause as { nonRegularFile?: boolean })?.nonRegularFile === true) {
          throw new WorkflowJournalWriteError(
            new WorkflowJournalEntryTypeError(
              `Workflow journal is not a regular file: ${this.path}`,
            ),
          );
        }
        if (isPermanentJournalError(cause)) {
          throw new WorkflowJournalWriteError(cause);
        }
        throw cause;
      }
    });
    this.pending = operation.catch(() => undefined);
    return operation;
  }

  /** Wait until every append issued so far has settled. */
  drain(): Promise<void> {
    return this.pending;
  }
}
