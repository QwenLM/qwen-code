/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The sub-session completion TTL — the roster-hygiene half of the
 * sub-session launcher (`create-sub-session.ts`), extracted so the
 * launcher stays within its size-ratchet pin.
 *
 * Roster hygiene on top of that, opt-in via
 * `serve.subSessionCompletionTtlHours` (default `0` = keep forever): once a
 * sub-session's turn ends in a clean completion (`end_turn`), the completion
 * TTL starts its clock. When it expires, the launcher closes the live entry
 * (if the reaper has not already) and removes the persisted transcript/catalog
 * row that would otherwise keep the finished thread in the session list
 * forever. Removal is an allowlist: failed and cancelled turns keep their
 * diagnostic transcripts. A revived sub-session (a new prompt after completion)
 * restarts its clock from the latest activity; running sub-sessions are never
 * removal candidates. After a daemon restart the launcher re-discovers this
 * workspace's persisted sub-session rows and starts their clocks from the
 * transcript's last write — but only for rows whose last persisted turn result
 * is a clean completion (`completed`/`end_turn`): the restart path reaps only
 * what it can prove clean, and a failed, cancelled, or unclassifiable transcript
 * stays with the user. Once removed, the session is not continuable.
 */

import fs from 'node:fs';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { isScheduledTaskRunSource } from '@qwen-code/acp-bridge/sessionSource';
import { writeStderrLine } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import type { SessionArchiveCoordinator } from './server/session-archive.js';

const log = createDebugLogger('SUB_SESSION_TTL');

/** Default completion TTL: `0` — completed sub-sessions are kept forever
 * (the pre-TTL behavior). Auto-removal is opt-in: set
 * `serve.subSessionCompletionTtlHours` to a non-zero number of hours to
 * enable it. */
export const DEFAULT_SUB_SESSION_COMPLETION_TTL_MS = 0;

/** How far back (bytes) discovery reads a transcript's tail to find the last
 * persisted turn result. Turn results are small and are appended at turn
 * settle, so a bounded tail reaches them for any realistic transcript; a tail
 * that cannot reach one yields "unclassifiable" and the row is kept. */
const TTL_DISCOVERY_TAIL_BYTES = 1024 * 1024;

/** How often the launcher looks for expired completed sub-sessions. TTL
 * precision is not user-visible at hour scale, so a five-minute cadence keeps
 * each sweep to a handful of map lookups and (at removal) file ops. */
const COMPLETION_TTL_SWEEP_INTERVAL_MS = 5 * 60_000;

/** Reads the state/stop-reason of the transcript's last persisted turn
 * result (`turn_result` system record, appended at turn settle). Returns
 * undefined when the transcript or a turn result cannot be read: discovery
 * must then treat the row as unclassifiable and keep it, so a bounded tail
 * that cannot reach the record fails toward retention, never toward removal.
 * Scans the tail window from the end; the window's first line may be a
 * fragment of a record the bounded tail cut mid-way, and such a fragment
 * fails to parse and is skipped. Any other unparseable line is a crash
 * mid-append inside the window — the turn being judged — so the row is
 * kept. A user-role record met before any turn result means the session's
 * last turn never settled — a revival, a delivered notification or cron
 * turn, or a future turn-start shape interrupted before settle leaves such
 * a record at the tail — so the row is unclassifiable: an older result
 * must not classify it clean, or the sweep would remove a transcript with
 * an unfinished turn. The one user-role subtype that is not a turn start is
 * `agent_message`: an agent envelope does not ask for a reply (the same
 * exclusion core's interruption detection applies), so a trailing one
 * leaves the last settled result standing. A `turn_attempt` system record
 * is a turn start on its own. */
async function lastPersistedTurnOutcome(
  service: SessionService,
  sessionId: string,
): Promise<{ state?: string; stopReason?: string } | undefined> {
  let filePath: string;
  try {
    filePath = service.getSessionTranscriptPath(sessionId);
  } catch {
    return undefined;
  }
  let size: number;
  try {
    size = fs.statSync(filePath).size;
  } catch {
    return undefined;
  }
  const start = Math.max(0, size - TTL_DISCOVERY_TAIL_BYTES);
  let fd: number;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch {
    // EACCES after an ownership change, or the ENOENT in the stat/open
    // race: the tail cannot be read, so the row is unclassifiable — a
    // single poison row must not abort a whole discovery scan.
    return undefined;
  }
  let buffer: Buffer;
  try {
    buffer = Buffer.alloc(size - start);
    fs.readSync(fd, buffer, 0, buffer.length, start);
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
  const lines = buffer.toString('utf8').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      // Only the window's first line may be a fragment of a record the
      // bounded tail cut mid-way; any other unparseable line is a crash
      // mid-append inside the window, and the row is kept.
      if (i !== 0) return undefined;
      continue;
    }
    if (typeof record !== 'object' || record === null) continue;
    const typed = record as {
      type?: unknown;
      subtype?: unknown;
      systemPayload?: unknown;
    };
    if (typed.type === 'user') {
      // A bare prompt and every subtype the sender can turn into work — a
      // delivered notification or cron turn, a goal or teammate record, and
      // any future one — can start a turn, so only the reply-free agent
      // envelope is allowed through; anything else fails toward retention.
      if (typed.subtype !== 'agent_message') return undefined;
      continue;
    }
    if (typed.subtype === 'turn_attempt') {
      return undefined;
    }
    if (typed.subtype !== 'turn_result') continue;
    const payload = typed.systemPayload;
    if (typeof payload !== 'object' || payload === null) continue;
    const outcome = payload as { state?: unknown; stopReason?: unknown };
    return {
      state: typeof outcome.state === 'string' ? outcome.state : undefined,
      stopReason:
        typeof outcome.stopReason === 'string' ? outcome.stopReason : undefined,
    };
  }
  return undefined;
}

export interface SubSessionCompletionTtlDeps {
  /** Completion TTL in ms; `0` (the default) keeps them forever. */
  completionTtlMs?: number;
  boundWorkspace: string;
  runtimeBaseDir?: string;
  /** The launcher's tracked-spawned cap (`MAX_TRACKED_SPAWNED_SESSIONS`). */
  maxTrackedSpawnedSessions: number;
  /** The launcher's shared AbortController; the sweep stops on abort. */
  stopAc: AbortController;
  getBridge: () => AcpSessionBridge | undefined;
  getArchiveCoordinator?: () => SessionArchiveCoordinator | undefined;
}

export interface SubSessionCompletionTtl {
  /** True when auto-removal is enabled (a non-zero TTL). */
  readonly enabled: boolean;
  /** Track a freshly spawned sub-session (roster id + launch mark). */
  noteSpawned(sessionId: string): void;
  recordTurnOutcome(
    sessionId: string,
    stopReason: string,
    isSubSession: boolean,
  ): void;
  /** Note a terminal outcome that is not a clean completion (kept). */
  noteNonCleanTerminal(sessionId: string): void;
  /** Arm the sweep interval; a no-op when disabled. */
  start(): void;
  /** Clear the sweep interval. */
  stop(): void;
  /** The refusal for a session the TTL removed after a clean completion. */
  removedSessionError(sessionId: string, workspace: string): Error;
}

export function createSubSessionCompletionTtl(
  deps: SubSessionCompletionTtlDeps,
): SubSessionCompletionTtl {
  const {
    completionTtlMs = DEFAULT_SUB_SESSION_COMPLETION_TTL_MS,
    boundWorkspace,
    runtimeBaseDir,
    maxTrackedSpawnedSessions,
    stopAc,
    getBridge,
    getArchiveCoordinator,
  } = deps;
  // Ids of the sub-sessions this launcher spawned — the depth-1 gate reads it.
  // Insertion-ordered and evicted FIFO past the cap so a long-lived daemon
  // can't accumulate ids forever; an evicted id belongs to a sub-session old
  // enough to have been idle-reaped long ago. Ids also leave when a TTL
  // removal confirms the session fully gone (live entry closed, transcript
  // gone); the gate's durable fallback (the caller's persisted parent
  // lineage) covers restored children either way.
  const spawnedSessionIds = new Set<string>();
  // Completion clocks — the completion TTL candidate source. A clean
  // completion (`end_turn`) stamps it in-process; a persisted row discovered
  // on disk (previous daemon lifetime) is seeded from its transcript's last
  // write. The sweep iterates THIS map, so FIFO eviction of the gate set
  // above never loses a clock; entries leave only when a removal confirms the
  // session gone or the user archived it.
  const completedAt = new Map<string, number>();
  // Observed terminal outcomes that are not clean completions (`error`,
  // `cancelled`, ...): the turn is over, but its diagnostic transcript is
  // kept — these ids never become removal candidates, even once their live
  // entry is idle-reaped.
  const nonCleanTerminal = new Set<string>();
  // The sessions this launcher spawned in its lifetime — the only ids whose
  // live summary includes the launcher's own client registration. A
  // transcript discovered from a previous daemon lifetime, or a target the
  // launcher only resumed, has no such registration, so a single attached
  // reader already keeps it live (the sweep's client-count baseline is 0,
  // not 1). Kept separately from the capped `spawnedSessionIds` gate set:
  // a FIFO-evicted id must still close under its own registration, and an
  // id leaves only with a confirmed removal or an archive.
  const launchedByThisProcess = new Set<string>();

  const noteSpawned = (sessionId: string): void => {
    spawnedSessionIds.add(sessionId);
    launchedByThisProcess.add(sessionId);
    while (spawnedSessionIds.size > maxTrackedSpawnedSessions) {
      const oldest = spawnedSessionIds.values().next().value;
      if (oldest === undefined) break;
      spawnedSessionIds.delete(oldest);
      // The completion clock is NOT evicted here: the sweep iterates
      // `completedAt`, so an evicted-but-completed id still gets removed
      // when its TTL fires (eviction bounds the depth-1 gate set only).
    }
  };

  /** Record a turn outcome for the completion TTL. Only a genuine
   * `create_sub_session` child may be clocked: a follow-up may name any
   * session in the workspace, and a reused top-level session — or a
   * scheduled-task run — is not this launcher's to remove, whatever it
   * settles to. A clean completion (`end_turn`) starts the clock. An
   * observed terminal failure (`error`, `cancelled`, and any future
   * non-success reason) keeps the diagnostic transcript: removal is an
   * allowlist, so those transcripts are never candidates. The first-turn
   * observer's undecided reportings — 'timeout' (wall-clock ceiling: the
   * turn may still be running), 'incomplete' (stream closed before the
   * turn ended), 'shutdown' (daemon going away) — start nothing here; if
   * the reaper later closes the session work-free, the sweep's
   * unobserved-completion fallback starts the clock. */
  const recordTurnOutcome = (
    sessionId: string,
    stopReason: string,
    isSubSession: boolean,
  ): void => {
    if (completionTtlMs <= 0 || !isSubSession) return;
    if (
      stopReason === 'timeout' ||
      stopReason === 'incomplete' ||
      stopReason === 'shutdown'
    ) {
      return;
    }
    if (stopReason === 'end_turn') {
      completedAt.set(sessionId, Date.now());
      return;
    }
    nonCleanTerminal.add(sessionId);
  };

  /** Remove the persisted transcript/catalog row of a sub-session, resolved
   * under the launcher's runtime base dir when it has one, so the removed row
   * is the one the disk-scan session listing reads. Returns whether the
   * transcript was removed. Used by the TTL sweep; the launch rollbacks keep
   * their own teardown, because they remove-with-guard rather than remove. */
  const removeSubSessionTranscript = async (
    sessionId: string,
  ): Promise<boolean> => {
    const removeTranscript = () =>
      new SessionService(boundWorkspace).removeSession(sessionId);
    return runtimeBaseDir
      ? await Storage.runWithResolvedRuntimeBaseDir(
          runtimeBaseDir,
          removeTranscript,
        )
      : await removeTranscript();
  };

  /** The persisted state a removal must confirm against: the transcript's
   * last write (ms) and the row's archive state. Read only on the removal
   * path, not per session per tick. `archived` is tri-state: a row whose
   * location cannot be read (`undefined`) fails toward retention — the
   * caller keeps it and its clock armed for the next sweep. */
  const persistedRemovalState = async (
    sessionId: string,
  ): Promise<{
    lastActivity?: number;
    /** `true`: the row is archived, or present in both the active and the
     * archive directories — keep it forever. `false`: the row is active or
     * absent. `undefined`: the location read failed — neither; keep and
     * retry. */
    archived: boolean | undefined;
  }> => {
    const read = async (): Promise<{
      lastActivity?: number;
      archived: boolean | undefined;
    }> => {
      const service = new SessionService(boundWorkspace);
      let archived: boolean | undefined;
      try {
        // The keep-forever guard must classify with the lifecycle
        // classifier: `getSessionLocation` cannot see an archived copy
        // whose head is empty or damaged (it returns undefined) and
        // reports a both-dirs row as a conflict the removal would then
        // destroy, archived copy included.
        const location =
          await service.getMaintainableSessionLocation(sessionId);
        archived = location !== undefined && location !== 'active';
      } catch {
        archived = undefined;
      }
      let lastActivity: number | undefined;
      try {
        lastActivity = fs.statSync(
          service.getSessionTranscriptPath(sessionId),
        ).mtimeMs;
      } catch {
        lastActivity = undefined;
      }
      return { lastActivity, archived };
    };
    try {
      return runtimeBaseDir
        ? await Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, read)
        : await read();
    } catch {
      return { archived: undefined };
    }
  };

  /** The removal allowlist, judged on disk: the transcript's last persisted
   * turn result must be a proven clean completion, with discovery's
   * predicate. `missing` (no transcript) keeps today's path — the removal
   * is a no-op that prints nothing; `keep` (a non-clean or unclassifiable
   * tail) fails toward retention and leaves the clock armed. */
  const persistedRemovalOutcome = async (
    sessionId: string,
  ): Promise<'clean' | 'keep' | 'missing'> => {
    const check = async (): Promise<'clean' | 'keep' | 'missing'> => {
      const service = new SessionService(boundWorkspace);
      let exists = false;
      try {
        fs.statSync(service.getSessionTranscriptPath(sessionId));
        exists = true;
      } catch {
        return 'missing';
      }
      const outcome = await lastPersistedTurnOutcome(service, sessionId);
      return exists &&
        outcome?.state === 'completed' &&
        outcome?.stopReason === 'end_turn'
        ? 'clean'
        : 'keep';
    };
    return runtimeBaseDir
      ? await Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, check)
      : await check();
  };

  /** A live entry is a removal candidate only when it is free of work: an
   * admitted prompt, running background tasks, or an active work state each
   * keep the transcript. */
  const isWorkFree = (summary: BridgeSessionSummary): boolean =>
    !summary.hasActivePrompt &&
    summary.hasRunningBackgroundTasks !== true &&
    summary.activeWorkState !== 'active';

  /** Remove a TTL-expired completed sub-session whose clock fell due at
   * `due`. The eligibility decision and the mutation are one step under the
   * session's exclusive lifecycle lane (the guard archive/delete take and
   * prompt admission shares): while it is held no prompt can be admitted, and
   * a lane already held — an in-flight admission, an archive or delete —
   * refuses the removal, which keeps the clock armed for the next sweep.
   * Under the lane the removal re-checks the persisted row first (an
   * archived row is kept forever — the single archive authority, since the
   * live summary never carries its own archived state; a location that
   * cannot be read keeps the clock armed), then "still terminal and
   * inactive" (a second attached client keeps the session live; activity
   * newer than `due` restarts the clock), conditionally closes the live
   * entry (it may already be gone — the idle reaper wins that race all the
   * time; a client attached in the gap leaves it live), re-validates that
   * no revival re-created it, and re-judges the removal allowlist on disk
   * — the transcript's last persisted turn result must still be a proven
   * clean completion, so a revival whose turn failed or never settled keeps
   * its diagnostic transcript. Only then it removes the persisted
   * transcript/catalog row, drops the session's attachment store
   * best-effort, and advances the catalog clock. Mirrors the rollback
   * cleanup of a failed launch. Any failure keeps the entry in
   * `completedAt` so the next sweep retries.
   * Terminal state: once the live entry is confirmed gone and the transcript
   * is gone (removed here or already absent), the id leaves both clocks, so a
   * later sweep cannot re-process it; the operator line prints only when this
   * call actually removed the transcript. */
  const removeExpiredSubSession = async (
    sessionId: string,
    due: number,
  ): Promise<void> => {
    const bridge = getBridge();
    if (!bridge) return;
    /** The live summary; `undefined` when the entry is gone, `null` when the
     * read failed (skip — the next sweep retries). */
    const readSummary = (): BridgeSessionSummary | undefined | null => {
      try {
        return bridge.getSessionSummary(sessionId);
      } catch (error) {
        if (error instanceof SessionNotFoundError) return undefined;
        log.debug('sub-session: TTL summary failed', sessionId, error);
        return null;
      }
    };
    const removeUnderLane = async (): Promise<void> => {
      // The single archive authority is the persisted row's location: the
      // live summary never carries its own archived state (the bridge
      // builder does not set it), so both the live and the reaped branch
      // must consult the row. A row the user archived is kept forever.
      const persisted = await persistedRemovalState(sessionId);
      if (persisted.archived === true) {
        completedAt.delete(sessionId);
        nonCleanTerminal.delete(sessionId);
        launchedByThisProcess.delete(sessionId);
        return;
      }
      if (persisted.archived === undefined) {
        return; // the location read failed: keep, clock stays armed
      }
      let summary = readSummary();
      if (summary === null) return;
      if (summary === undefined) {
        // A reaped (or discovered) transcript: activity newer than the
        // armed clock restarts it (a revived turn re-created the
        // transcript). Whether the revived turn settled clean is judged
        // again below, on disk, before any mutation.
        if (
          persisted.lastActivity !== undefined &&
          persisted.lastActivity > due
        ) {
          completedAt.set(sessionId, persisted.lastActivity);
          return;
        }
        // The read above awaited: decide on the live entry as it is now.
        summary = readSummary();
        if (summary === null) return;
      }
      if (summary !== undefined) {
        if (!isWorkFree(summary)) return;
        // The launcher's own registration counts in the summary only for a
        // session it spawned this lifetime; a discovered or resumed target
        // has baseline 0, so any attached reader keeps the session live.
        if (
          (summary.clientCount ?? 0) >
          (launchedByThisProcess.has(sessionId) ? 1 : 0)
        ) {
          return;
        }
        const lastActivity = Date.parse(summary.updatedAt ?? summary.createdAt);
        if (Number.isFinite(lastActivity) && lastActivity > due) {
          completedAt.set(sessionId, lastActivity);
          return;
        }
      }
      // No await between the decision above and the close. Conditional:
      // a client that attached in the gap leaves the session live and the
      // re-validation below keeps its transcript with the clock armed.
      try {
        await bridge.closeSession(sessionId, undefined, {
          reason: 'sub_session_completion_ttl',
          closeIfUnheld: true,
        });
      } catch (error) {
        if (error instanceof SessionNotFoundError) {
          // Already gone (idle-reaped) — proceed to the persisted row.
        } else {
          log.debug('sub-session: TTL close failed', sessionId, error);
          return; // keep the entry armed for the next sweep
        }
      }
      // Re-validate immediately before the persisted mutation: a revival
      // that bypasses the lifecycle lane can still re-create a live entry
      // after the close, and that session must keep its transcript (the next
      // sweep restarts its clock from the fresh activity).
      if (readSummary() !== undefined) return;
      // The removal allowlist, judged on disk at removal time: a revival's
      // failed or never-settled turn is only visible there (the in-process
      // observation missed it), and its transcript is kept.
      if ((await persistedRemovalOutcome(sessionId)) === 'keep') return;
      let transcriptRemoved: boolean;
      try {
        transcriptRemoved = await removeSubSessionTranscript(sessionId);
      } catch (error) {
        log.debug(
          'sub-session: TTL transcript removal failed',
          sessionId,
          error,
        );
        return; // keep the entry armed for the next sweep
      }
      // Terminal state: the live entry is confirmed gone and the transcript
      // is gone. Leave no clock behind for the id.
      completedAt.delete(sessionId);
      spawnedSessionIds.delete(sessionId);
      nonCleanTerminal.delete(sessionId);
      launchedByThisProcess.delete(sessionId);
      if (transcriptRemoved) {
        bridge.markSessionCatalogChanged();
        writeStderrLine(
          `qwen serve: removed completed sub-session ${sessionId} from the roster ` +
            `(completion TTL ${Math.round(completionTtlMs / 60_000)}min expired)`,
        );
      }
      // A reaped orphan is never looked up again; without this the
      // attachment bytes leak from both storage roots (mirror the
      // daemon's own delete path).
      try {
        await bridge.deleteSessionAttachments(sessionId);
      } catch (error) {
        log.debug(
          'sub-session: TTL attachment removal failed',
          sessionId,
          error,
        );
      }
    };
    const coordinator = getArchiveCoordinator?.();
    try {
      await (coordinator
        ? coordinator.runExclusiveMany([sessionId], removeUnderLane)
        : removeUnderLane());
    } catch (error) {
      // The lane is held (SessionArchivingError: a prompt being admitted, an
      // archive, delete, or restore) or the daemon is draining: keep the
      // entry armed for the next sweep.
      log.debug('sub-session: TTL removal deferred', sessionId, error);
    }
  };

  /** Discover persisted sub-session transcripts once per launcher lifetime.
   * The in-memory clocks are process-local, so after a daemon restart every
   * previously completed sub-session would be orphaned — its transcript would
   * outlive the configured retention indefinitely. A one-time disk scan
   * re-arms the transcripts it can prove finished: an active catalog row whose
   * persisted creation metadata names a parent session is a sub-session (it
   * cannot be the daemon's primary session), except a scheduled-task run,
   * which carries the same parent linkage with the run source mark and is
   * the task's to keep. A sub-session's last persisted turn
   * result must be a clean completion (`completed`/`end_turn`) — a failed or
   * cancelled turn keeps its diagnostic transcript, and a transcript without
   * a readable turn result, or whose last turn started but never settled, is
   * unclassifiable, so it stays with the user. An
   * armed row's TTL clock starts at the transcript's last write. Discovered
   * rows are seeded into `completedAt` only — never into `spawnedSessionIds`,
   * whose depth-1 gate must count only the live roster. A scan failure
   * re-arms the discovery for the next sweep. */
  let persistedSubSessionsDiscovered = false;
  const discoverPersistedSubSessions = async (): Promise<void> => {
    if (persistedSubSessionsDiscovered) return;
    persistedSubSessionsDiscovered = true;
    const listAll = async (): Promise<void> => {
      const service = new SessionService(boundWorkspace);
      // Tie-safe exhaustive enumeration (see listAllProjectSessionIds): the
      // paged listSessions mtime cursor silently skips sessions whose mtime
      // ties with a page's last entry, which an all-sessions sweep must
      // never do.
      const sessionIds = await service.listAllProjectSessionIds('active');
      for (const sessionId of sessionIds) {
        if (completedAt.has(sessionId)) continue;
        // Only sub-sessions are TTL candidates: the persisted creation
        // metadata names a parent session. A scheduled-task run carries
        // the same parent linkage (its bound task session) plus the run
        // source mark — it is the task's transcript, not a sub-session's.
        const creation = await service.readCreationMetadata(sessionId);
        if (
          creation.parentSessionId === undefined ||
          isScheduledTaskRunSource(creation)
        ) {
          continue;
        }
        // The restart path reaps only what it can prove clean.
        const outcome = await lastPersistedTurnOutcome(service, sessionId);
        if (
          outcome?.state !== 'completed' ||
          outcome?.stopReason !== 'end_turn'
        ) {
          continue;
        }
        const lastActivity = (await persistedRemovalState(sessionId))
          .lastActivity;
        if (lastActivity !== undefined) {
          completedAt.set(sessionId, lastActivity);
        }
      }
    };
    try {
      await (runtimeBaseDir
        ? Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, listAll)
        : listAll());
    } catch (error) {
      log.debug('sub-session: TTL discovery failed', error);
      persistedSubSessionsDiscovered = false;
    }
  };

  /** One sweep over the removal candidates. The candidate set is the
   * completion clocks (`completedAt`) plus any tracked roster id that never
   * got a clock — iterating the clocks means a FIFO-evicted completedAt entry
   * is never lost, while the gate set itself keeps its cap. A live entry is
   * removable only when it is free of work: an admitted prompt, running
   * background tasks, or an active work state all keep the transcript, and a
   * post-completion send_message revival restarts the clock from the fresh
   * activity. An entry with no live summary is a reaped (or discovered)
   * transcript; its clock starts at the persisted last write, and sessions
   * whose turn ended non-clean (error, cancel, …) are kept — their diagnostic
   * transcripts are retained until the user archives or deletes them. */
  const sweepCompletedSubSessions = async (): Promise<void> => {
    if (stopAc.signal.aborted || completionTtlMs <= 0) return;
    await discoverPersistedSubSessions();
    if (stopAc.signal.aborted) return;
    const now = Date.now();
    const candidates = [
      ...completedAt.keys(),
      ...[...spawnedSessionIds].filter((id) => !completedAt.has(id)),
    ];
    for (const sessionId of candidates) {
      if (stopAc.signal.aborted) return;
      const bridge = getBridge();
      if (!bridge) return;
      let due = completedAt.get(sessionId);
      let summary: BridgeSessionSummary | undefined;
      try {
        summary = bridge.getSessionSummary(sessionId);
      } catch (error) {
        if (!(error instanceof SessionNotFoundError)) {
          log.debug('sub-session: TTL summary failed', sessionId, error);
          continue;
        }
      }
      if (summary !== undefined) {
        if (!isWorkFree(summary)) continue; // running — never remove
        // The launcher's own registration counts in the summary only for a
        // session it spawned this lifetime; a discovered or resumed target
        // has baseline 0, so any attached reader keeps it live until it
        // detaches — the removal path checks the same baseline.
        if (
          (summary.clientCount ?? 0) >
          (launchedByThisProcess.has(sessionId) ? 1 : 0)
        ) {
          continue;
        }
        const lastActivity = Date.parse(summary.updatedAt ?? summary.createdAt);
        if (due !== undefined && Number.isFinite(lastActivity)) {
          if (lastActivity > due) {
            due = lastActivity;
            completedAt.set(sessionId, due);
          }
        }
        if (due === undefined) continue;
      } else {
        if (due === undefined) {
          if (nonCleanTerminal.has(sessionId)) continue;
          // No live entry and no recorded completion: either the idle
          // reaper closed a work-free session or discovery re-armed a
          // persisted transcript. The blind arm starts a clock its own
          // observer never saw, so it arms only what the disk proves
          // clean — an error, cancelled, or never-settled tail stays
          // with the user, and the removal-time check re-judges the same
          // predicate before any mutation.
          if ((await persistedRemovalOutcome(sessionId)) === 'keep') {
            nonCleanTerminal.add(sessionId);
            continue;
          }
          // Start the clock at the persisted last write (falling back to
          // now for a missing transcript) — the TTL bounds the extra
          // lifetime of turns whose completion the observer missed.
          due = (await persistedRemovalState(sessionId)).lastActivity ?? now;
          completedAt.set(sessionId, due);
        }
      }
      if (now - due < completionTtlMs) continue;
      await removeExpiredSubSession(sessionId, due);
    }
  };

  /** The refusal for a session the TTL may have removed after a clean
   * completion. The generic "No active session" refusal is false for the
   * creator (it IS the parent) and sends the caller hunting for "another
   * workspace", so it names the setting that removes completed
   * sub-sessions. */
  const removedSessionError = (sessionId: string, workspace: string): Error =>
    new Error(
      `Session ${sessionId} is no longer available in ${workspace}. ` +
        `If it was a sub-session you created, it was removed after a clean ` +
        `completion — see \`serve.subSessionCompletionTtlHours\`: a ` +
        `completed sub-session is removed once it stays clean-completed ` +
        `for that long.`,
    );

  // `unref` so the sweeper alone never keeps the daemon process alive;
  // stop() clears it. Overlapping sweeps are serialized: a removal can wait
  // out `agentCloseTimeoutMs`, and a second sweep on the same id would
  // double-close/double-remove.
  let sweeper: ReturnType<typeof setInterval> | undefined;
  let sweepInFlight = false;
  const start = (): void => {
    if (completionTtlMs <= 0) return;
    sweeper = setInterval(() => {
      if (sweepInFlight) return;
      sweepInFlight = true;
      void sweepCompletedSubSessions().finally(() => {
        sweepInFlight = false;
      });
    }, COMPLETION_TTL_SWEEP_INTERVAL_MS);
    if (typeof sweeper.unref === 'function') {
      sweeper.unref();
    }
  };
  const stop = (): void => {
    if (sweeper !== undefined) {
      clearInterval(sweeper);
      sweeper = undefined;
    }
  };
  return {
    enabled: completionTtlMs > 0,
    noteSpawned,
    recordTurnOutcome,
    noteNonCleanTerminal: (sessionId: string) => {
      if (completionTtlMs <= 0) return;
      nonCleanTerminal.add(sessionId);
    },
    start,
    stop,
    removedSessionError,
  };
}
