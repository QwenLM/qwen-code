/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { SessionArchiveCoordinator } from './server/session-archive.js';

/* Siblings: create-sub-session.completion-ttl-sweep.test.ts */
/** Captures the launcher's operator-facing stderr output. */
const { stderrLines, updateSessionOrganization } = vi.hoisted(() => ({
  stderrLines: [] as string[],
  updateSessionOrganization: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStderrLine: (line: string) => stderrLines.push(line),
}));
vi.mock('./session-organization-helpers.js', () => ({
  createSessionOrganizationService: () => ({ updateSessionOrganization }),
}));

const { createSubSessionLauncher } = await import('./create-sub-session.js');

import {
  chunk,
  makeFakeBridge,
  turnComplete,
} from './__tests__/create-sub-session-fakes.js';

describe('sub-session completion TTL: discovery and targeting', () => {
  // The launcher's fixed sweep cadence; TTL tests advance in its steps.
  const SWEEP_MS = 5 * 60_000;
  const TTL_MS = 60_000;
  const OLD = '2026-01-01T00:00:00.000Z';
  // Real setImmediate, captured before fake timers: fake-timer advances
  // flush microtasks only, while the sweep chain may wait on real fs I/O
  // (the disk discovery), which needs real event-loop turns.
  const realSetImmediate = globalThis.setImmediate;
  // Real setTimeout, captured before fake timers: a fire-and-forget sweep
  // driven by real fs I/O must be awaited on real time, not fake turns.
  const realSetTimeout = globalThis.setTimeout;
  const drainRealEvents = (check: () => boolean, maxTurns = 5000) => {
    let turns = 0;
    return new Promise<void>((resolve) => {
      const step = (): void => {
        if (check() || turns >= maxTurns) {
          resolve();
          return;
        }
        turns++;
        realSetImmediate(step);
      };
      step();
    });
  };

  // A sweep started by a fake-time advance may be suspended on real fs
  // I/O (the discovery and re-validation chains); advanceTimersByTime
  // Async flushes microtasks only, so settle the real loop before the
  // assertions to make the sweep deterministic.
  const settleSweep = (): Promise<void> => drainRealEvents(() => false);
  let liveSummaries: Map<
    string,
    {
      createdAt?: string;
      updatedAt?: string;
      hasActivePrompt?: boolean;
      hasRunningBackgroundTasks?: boolean;
      activeWorkState?: string;
      /** Attached clients (the production summary always reports at least
       * the launcher's own registration, 1). */
      clientCount?: number;
    } | null
  >;
  let ws: string;
  let runtimeBaseDir: string;
  const createdDirs: string[] = [];

  const mkDir = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sub-session-ttl-'));
    createdDirs.push(dir);
    return dir;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    stderrLines.length = 0;
    liveSummaries = new Map();
    liveSummaries.set('sub-1', {
      createdAt: OLD,
      updatedAt: OLD,
      hasActivePrompt: false,
    });
    ws = mkDir();
    runtimeBaseDir = mkDir();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await settleSweep();
    for (const dir of createdDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const makeTtlBridge = (opts?: Parameters<typeof makeFakeBridge>[0]) =>
    makeFakeBridge({
      events: (promptId) => [chunk('done'), turnComplete(promptId)],
      liveSessionSummaries: liveSummaries,
      ...opts,
    });

  it('removes a completed sub-session after the completion TTL', async () => {
    const fake = makeTtlBridge();
    let transcriptRemovalRuntimeBaseDir: string | undefined;
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockImplementation(async () => {
        transcriptRemovalRuntimeBaseDir = Storage.getRuntimeBaseDir();
        return true;
      });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      const res = await launcher.launch({
        prompt: 'do it',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      expect(res.stopReason).toBe('end_turn');
      // First sweep (t=5min): the 1min clock has expired — the row goes.
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      expect(fake.closes).toEqual(['sub-1']);
      expect(removeSession).toHaveBeenCalledWith('sub-1');
      expect(transcriptRemovalRuntimeBaseDir).toBe(runtimeBaseDir);
      expect(fake.bridge.markSessionCatalogChanged).toHaveBeenCalledTimes(1);
      expect(stderrLines.join('\n')).toContain(
        'removed completed sub-session sub-1 from the roster',
      );
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('reports TTL removal only for a transcript it actually deleted', async () => {
    const fake = makeTtlBridge({ notLive: ['unknown'] });
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });
    const followUp = (sessionId: string) =>
      launcher.launch({
        prompt: 'continue',
        completion: 'first-turn',
        callerSessionId: 'c1',
        sessionId,
      });
    try {
      await launcher.launch({
        prompt: 'start',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      expect(removeSession).toHaveBeenCalledWith('sub-1');
      await expect(followUp('sub-1')).rejects.toThrow(
        'serve.subSessionCompletionTtlHours',
      );
      await expect(followUp('unknown')).rejects.toThrow(
        'also pass that `workspace`',
      );
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('stays terminal after removal: later cycles do not re-remove, re-log, or re-mark', async () => {
    const fake = makeTtlBridge();
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      await launcher.launch({
        prompt: 'do it',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      // Sweep 1: the removal lands.
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      expect(fake.closes).toEqual(['sub-1']);
      expect(removeSession).toHaveBeenCalledTimes(1);
      // Model the shape the phantom re-sweep lived in: the live entry is
      // gone (the reaper owns it from here) and the transcript is gone too.
      liveSummaries.set('sub-1', null);
      // Three more full cycles: nothing left to do — no second close,
      // removal, catalog mark, or operator line.
      await vi.advanceTimersByTimeAsync(SWEEP_MS * 3);
      await settleSweep();
      expect(fake.closes).toEqual(['sub-1']);
      expect(removeSession).toHaveBeenCalledTimes(1);
      expect(fake.bridge.markSessionCatalogChanged).toHaveBeenCalledTimes(1);
      expect(
        stderrLines.filter((l) => l.includes('removed completed sub-session'))
          .length,
      ).toBe(1);
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('discovers a persisted completed sub-session after a daemon restart and removes it after the TTL', async () => {
    // A fresh launcher (no in-memory clocks) must rediscover transcripts of
    // previously completed sub-sessions instead of orphaning them forever.
    const service = new SessionService(ws, { runtimeBaseDir });
    const childId = '550e8400-e29b-41d4-a716-446655440000';
    const primaryId = '660e8400-e29b-41d4-a716-446655440001';
    const writeTranscript = (sessionId: string, withParent: boolean) => {
      const p = service.getSessionTranscriptPath(sessionId);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      const head = {
        uuid: 'u1',
        parentUuid: null,
        sessionId,
        timestamp: '2026-01-01T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'x' }] },
        cwd: ws,
        version: '1.0.0',
      };
      const lines = [JSON.stringify(head)];
      if (withParent) {
        lines.push(
          JSON.stringify({
            type: 'system',
            subtype: 'parent_session',
            systemPayload: { parentSessionId: 'parent-1' },
            sessionId,
            cwd: ws,
          }),
          // The persisted turn result discovery classifies on: a clean
          // completion is what the restart path reaps.
          JSON.stringify({
            type: 'system',
            subtype: 'turn_result',
            systemPayload: {
              promptId: 'p1',
              state: 'completed',
              stopReason: 'end_turn',
              endedAt: Date.parse(OLD),
            },
            sessionId,
            cwd: ws,
          }),
        );
      }
      fs.writeFileSync(p, lines.map((l) => `${l}\n`).join(''), 'utf8');
      return p;
    };
    const childPath = writeTranscript(childId, true);
    const primaryPath = writeTranscript(primaryId, false);
    // Age both transcripts past the TTL (relative to the frozen clock).
    const aged = (Date.now() - TTL_MS - SWEEP_MS) / 1000;
    fs.utimesSync(childPath, aged, aged);
    fs.utimesSync(primaryPath, aged, aged);

    const fake = makeTtlBridge();
    liveSummaries.set(childId, null); // no live entry — the reaper already won
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockImplementation(async (id: string) => {
        if (id === childId) return true;
        throw new Error(`unexpected removal of ${id}`);
      });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      // No launch in this process: the first sweep must find the child on
      // disk (its transcript names a parent session) and must not touch the
      // primary (no parent lineage).
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      // The discovery reads real files — let the sweep chain settle.
      await drainRealEvents(() => removeSession.mock.calls.length > 0);
      expect(fake.closes).toEqual([childId]);
      expect(removeSession).toHaveBeenCalledWith(childId);
      expect(removeSession).toHaveBeenCalledTimes(1);
      expect(stderrLines.join('\n')).toContain(
        `removed completed sub-session ${childId}`,
      );
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('discovers every persisted sub-session whose mtime ties across the old page boundary', async () => {
    // The paged listSessions mtime cursor silently skipped rows whose mtime
    // tied with a page's last entry; discovery enumerates exhaustively
    // instead, so a same-mtime batch must be fully discovered and reaped.
    const service = new SessionService(ws, { runtimeBaseDir });
    const writeCleanChild = (sessionId: string) => {
      const p = service.getSessionTranscriptPath(sessionId);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      const head = {
        uuid: 'u1',
        parentUuid: null,
        sessionId,
        timestamp: OLD,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'x' }] },
        cwd: ws,
        version: '1.0.0',
      };
      fs.writeFileSync(
        p,
        [
          JSON.stringify(head),
          JSON.stringify({
            type: 'system',
            subtype: 'parent_session',
            systemPayload: { parentSessionId: 'parent-1' },
            sessionId,
            cwd: ws,
          }),
          JSON.stringify({
            type: 'system',
            subtype: 'turn_result',
            systemPayload: {
              promptId: 'p1',
              state: 'completed',
              stopReason: 'end_turn',
              endedAt: Date.parse(OLD),
            },
            sessionId,
            cwd: ws,
          }),
        ]
          .map((l) => `${l}\n`)
          .join(''),
        'utf8',
      );
      return p;
    };
    // One more than one old discovery page (500 rows), all sharing a single
    // mtime: the paged cursor would have stopped after the first page.
    const ids: string[] = [];
    const aged = (Date.now() - TTL_MS - SWEEP_MS) / 1000;
    for (let i = 0; i < 520; i++) {
      const id =
        '990e8400-e29b-41d4-a716-' +
        (0x446600000000 + i).toString(16).padStart(12, '0');
      ids.push(id);
      fs.utimesSync(writeCleanChild(id), aged, aged);
      liveSummaries.set(id, null);
    }
    const fake = makeTtlBridge();
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      // The sweep is fire-and-forget and its per-child discovery + removal
      // is a chain of real fs reads, so wait on real time (the fake clock
      // is already at the sweep tick) until every child is removed. The
      // cap stays under the test timeout (15s local / 60s ECS).
      const maxRealWaits = process.env['RUNNER_NAME']?.startsWith('ecs-qwen-')
        ? 3000
        : 1000;
      let realWaits = 0;
      while (
        removeSession.mock.calls.length < ids.length &&
        realWaits < maxRealWaits
      ) {
        await new Promise((resolve) => realSetTimeout(resolve, 10));
        realWaits++;
      }
      expect(removeSession.mock.calls.length).toBe(ids.length);
      expect(fake.closes).toHaveLength(ids.length);
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('keeps persisted sub-sessions whose last turn failed, was cancelled, or has no persisted turn result', async () => {
    // After a restart the discovery may only reap what it can prove clean:
    // the last persisted turn result must be completed/end_turn. A failed or
    // cancelled turn keeps its diagnostic transcript, and a transcript
    // without a readable turn result is unclassifiable, so it stays too.
    const service = new SessionService(ws, { runtimeBaseDir });
    const writeChild = (sessionId: string, turnResult: unknown | null) => {
      const p = service.getSessionTranscriptPath(sessionId);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      const lines = [
        JSON.stringify({
          uuid: 'u1',
          parentUuid: null,
          sessionId,
          timestamp: OLD,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'x' }] },
          cwd: ws,
          version: '1.0.0',
        }),
        JSON.stringify({
          type: 'system',
          subtype: 'parent_session',
          systemPayload: { parentSessionId: 'parent-1' },
          sessionId,
          cwd: ws,
        }),
      ];
      if (turnResult !== null) {
        lines.push(
          JSON.stringify({
            type: 'system',
            subtype: 'turn_result',
            systemPayload: turnResult,
            sessionId,
            cwd: ws,
          }),
        );
      }
      fs.writeFileSync(p, lines.map((l) => `${l}\n`).join(''), 'utf8');
      return p;
    };
    const erroredId = '770e8400-e29b-41d4-a716-446655440001';
    const cancelledId = '770e8400-e29b-41d4-a716-446655440002';
    const unclassifiedId = '770e8400-e29b-41d4-a716-446655440003';
    const aged = (Date.now() - TTL_MS - SWEEP_MS) / 1000;
    fs.utimesSync(
      writeChild(erroredId, {
        promptId: 'p1',
        state: 'error',
        endedAt: Date.parse(OLD),
      }),
      aged,
      aged,
    );
    fs.utimesSync(
      writeChild(cancelledId, {
        promptId: 'p1',
        state: 'cancelled',
        endedAt: Date.parse(OLD),
      }),
      aged,
      aged,
    );
    fs.utimesSync(writeChild(unclassifiedId, null), aged, aged);
    for (const id of [erroredId, cancelledId, unclassifiedId]) {
      liveSummaries.set(id, null);
    }
    const fake = makeTtlBridge();
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      // Let the discovery and sweep chain settle on real event-loop turns.
      for (let i = 0; i < 200; i++) {
        await new Promise((resolve) => realSetImmediate(resolve));
      }
      expect(fake.closes).toEqual([]);
      expect(removeSession).not.toHaveBeenCalled();
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('keeps a clean sub-session whose later turn started but never settled, and a clean session without parent lineage', async () => {
    // A clean result is the session's outcome only while no later turn has
    // started: a send_message revival writes its user prompt (then a
    // turn_attempt), a retry or continuation writes only the turn_attempt,
    // a delivered notification or cron turn writes its user entry, and a
    // daemon that dies before the turn settles leaves the start at the
    // tail. Such a row is unclassifiable and must stay. A clean session
    // without a parent_session record is not a sub-session at all. Two
    // siblings in the same sweep prove the sweep ran: a plain clean
    // sub-session, and one whose trailing user record is a multi-agent
    // message (the reply-free agent envelope is not a turn start); the
    // notification and cron siblings prove a turn-start subtype after the
    // clean result keeps its row.
    const service = new SessionService(ws, { runtimeBaseDir });
    const cleanResult = {
      type: 'system',
      subtype: 'turn_result',
      systemPayload: {
        promptId: 'p1',
        state: 'completed',
        stopReason: 'end_turn',
        endedAt: Date.parse(OLD),
      },
    };
    const userPrompt = (uuid: string) => ({
      uuid,
      timestamp: OLD,
      type: 'user',
      message: { role: 'user', parts: [{ text: uuid }] },
      version: '1.0.0',
    });
    const turnAttempt = {
      type: 'system',
      subtype: 'turn_attempt',
      promptId: 'p1',
      daemonPromptId: 'd2',
    };
    const writeTranscript = (
      sessionId: string,
      withParent: boolean,
      tail: Array<Record<string, unknown>>,
    ) => {
      const p = service.getSessionTranscriptPath(sessionId);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      const records: Array<Record<string, unknown>> = [
        userPrompt('u1'),
        ...(withParent
          ? [
              {
                type: 'system',
                subtype: 'parent_session',
                systemPayload: { parentSessionId: 'parent-1' },
              },
            ]
          : []),
        cleanResult,
        ...tail,
      ];
      fs.writeFileSync(
        p,
        records
          .map((r) => `${JSON.stringify({ ...r, sessionId, cwd: ws })}\n`)
          .join(''),
        'utf8',
      );
      const aged = (Date.now() - TTL_MS - SWEEP_MS) / 1000;
      fs.utimesSync(p, aged, aged);
    };
    const cleanId = '880e8400-e29b-41d4-a716-446655440001';
    const agentMessageId = '880e8400-e29b-41d4-a716-446655440002';
    const interruptedId = '880e8400-e29b-41d4-a716-446655440003';
    const userAfterCleanId = '880e8400-e29b-41d4-a716-446655440004';
    const attemptAfterCleanId = '880e8400-e29b-41d4-a716-446655440005';
    const topLevelId = '880e8400-e29b-41d4-a716-446655440006';
    const notificationId = '880e8400-e29b-41d4-a716-446655440007';
    const cronId = '880e8400-e29b-41d4-a716-446655440008';
    writeTranscript(cleanId, true, []);
    writeTranscript(agentMessageId, true, [
      { ...userPrompt('u2'), subtype: 'agent_message' },
    ]);
    writeTranscript(interruptedId, true, [userPrompt('u2'), turnAttempt]);
    writeTranscript(userAfterCleanId, true, [userPrompt('u2')]);
    writeTranscript(attemptAfterCleanId, true, [turnAttempt]);
    writeTranscript(topLevelId, false, []);
    // The notification turn's own user entry (deliveredTurn) and one of its
    // assistant records sit after the older clean result: the turn never
    // settled, so the older result must not classify the row clean.
    writeTranscript(notificationId, true, [
      {
        ...userPrompt('u2'),
        subtype: 'notification',
        provenance: 'system',
        deliveredTurn: true,
      },
      {
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'n' }] },
      },
    ]);
    // A cron-fired run carries no deliveredTurn stamp at all.
    writeTranscript(cronId, true, [
      { ...userPrompt('u2'), subtype: 'cron', provenance: 'system' },
    ]);
    for (const id of [
      cleanId,
      agentMessageId,
      interruptedId,
      userAfterCleanId,
      attemptAfterCleanId,
      topLevelId,
      notificationId,
      cronId,
    ]) {
      liveSummaries.set(id, null);
    }
    const fake = makeTtlBridge();
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      // Discovery classifies every row before the sweep removes any, so
      // once both clean siblings are gone the kept rows were decided; the
      // extra turns let a wrongly armed row's removal land before the check.
      await drainRealEvents(() => removeSession.mock.calls.length >= 2);
      for (let i = 0; i < 200; i++) {
        await new Promise((resolve) => realSetImmediate(resolve));
      }
      expect([...fake.closes].sort()).toEqual([cleanId, agentMessageId].sort());
      expect(removeSession.mock.calls.map(([id]) => id).sort()).toEqual(
        [cleanId, agentMessageId].sort(),
      );
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('restarts the TTL from persisted freshness when a reaped transcript was revived cleanly', async () => {
    const fake = makeTtlBridge();
    const service = new SessionService(ws, { runtimeBaseDir });
    const transcriptPath = service.getSessionTranscriptPath('sub-1');
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    const head = JSON.stringify({
      uuid: 'u1',
      parentUuid: null,
      sessionId: 'sub-1',
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'x' }] },
      cwd: ws,
      version: '1.0.0',
    });
    // The revival's turn settles clean: its persisted turn_result is what
    // the removal-time allowlist accepts.
    const cleanResult = JSON.stringify({
      type: 'system',
      subtype: 'turn_result',
      systemPayload: {
        promptId: 'p1',
        state: 'completed',
        stopReason: 'end_turn',
        endedAt: Date.parse(OLD),
      },
    });
    fs.writeFileSync(transcriptPath, `${head}\n`, 'utf8');
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      await launcher.launch({
        prompt: 'x',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      const startedAt = Date.now();
      // The live entry is reaped, then a revival writes fresh activity to
      // the transcript (a new prompt after completion) — all before the
      // next sweep sees the session.
      liveSummaries.set('sub-1', null);
      const revivedAt = (startedAt + 100_000) / 1000;
      fs.appendFileSync(transcriptPath, `${cleanResult}\n`, 'utf8');
      fs.utimesSync(transcriptPath, revivedAt, revivedAt);
      // Sweep 1: the completion clock is due, but the persisted transcript
      // is newer than the clock — the revival restarts it, no removal.
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      expect(fake.closes).toEqual([]);
      expect(removeSession).not.toHaveBeenCalled();
      // One TTL after the revival's activity, the next sweep removes: the
      // on-disk tail still proves a clean completion.
      await vi.advanceTimersByTimeAsync(SWEEP_MS * 2);
      await settleSweep();
      expect(fake.closes).toEqual(['sub-1']);
      expect(removeSession).toHaveBeenCalledWith('sub-1');
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it.each(['failed', 'unfinished'])(
    'keeps a reaped transcript after a %s revival',
    async (revival) => {
      const fake = makeTtlBridge();
      const service = new SessionService(ws, { runtimeBaseDir });
      const transcriptPath = service.getSessionTranscriptPath('sub-1');
      fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
      const head = JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId: 'sub-1',
        timestamp: '2026-01-01T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'x' }] },
        cwd: ws,
        version: '1.0.0',
      });
      fs.writeFileSync(transcriptPath, `${head}\n`, 'utf8');
      const removeSession = vi
        .spyOn(SessionService.prototype, 'removeSession')
        .mockResolvedValue(true);
      const launcher = createSubSessionLauncher({
        getBridge: () => fake.bridge,
        boundWorkspace: ws,
        runtimeBaseDir,
        completionTtlMs: TTL_MS,
      });

      try {
        await launcher.launch({
          prompt: 'x',
          completion: 'first-turn',
          callerSessionId: 'c1',
        });
        const startedAt = Date.now();
        liveSummaries.set('sub-1', null);
        const revivedAt = (startedAt + 100_000) / 1000;
        fs.appendFileSync(transcriptPath, `${head}\n`, 'utf8');
        if (revival === 'failed') {
          const failed = {
            type: 'system',
            subtype: 'turn_result',
            systemPayload: { state: 'error' },
          };
          fs.appendFileSync(
            transcriptPath,
            `${JSON.stringify(failed)}\n`,
            'utf8',
          );
        }
        fs.utimesSync(transcriptPath, revivedAt, revivedAt);
        // Sweep 1: the completion clock is due, but the persisted transcript
        // is newer than the clock — the revival restarts it, no removal.
        await vi.advanceTimersByTimeAsync(SWEEP_MS);
        await settleSweep();
        expect(fake.closes).toEqual([]);
        expect(removeSession).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(SWEEP_MS);
        await settleSweep();
        expect(fake.closes).toEqual(['sub-1']);
        expect(removeSession).not.toHaveBeenCalled();
        // A settled failure is terminal. An interrupted tail can still settle.
        await vi.advanceTimersByTimeAsync(SWEEP_MS);
        await settleSweep();
        expect(fake.closes).toHaveLength(revival === 'failed' ? 1 : 2);
        expect(removeSession).not.toHaveBeenCalled();
        expect(fs.existsSync(transcriptPath)).toBe(true);
      } finally {
        await launcher.stop();
        removeSession.mockRestore();
      }
    },
  );

  it('keeps a reaped transcript the user archived, even when the archived head is empty', async () => {
    // A UUID-format id: the persisted-row lifecycle classifier only inspects
    // ids that match the session-file pattern (production sub-sessions are
    // UUIDs), so a non-UUID id would leave the keep-forever guard a no-op.
    const subId = '880e8400-e29b-41d4-a716-446655440020';
    liveSummaries.set(subId, {
      createdAt: OLD,
      updatedAt: OLD,
      hasActivePrompt: false,
    });
    const fake = makeTtlBridge({ spawnedSessionId: subId });
    const service = new SessionService(ws, { runtimeBaseDir });
    const transcriptPath = service.getSessionTranscriptPath(subId);
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    const head = JSON.stringify({
      uuid: 'u1',
      parentUuid: null,
      sessionId: subId,
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'x' }] },
      cwd: ws,
      version: '1.0.0',
    });
    fs.writeFileSync(transcriptPath, `${head}\n`, 'utf8');
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      await launcher.launch({
        prompt: 'x',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      // The user archives the finished sub-session, and the archived copy's
      // head line is damaged (the archive action accepts a truncated
      // transcript): a head-reading classifier cannot see the row at all,
      // but the file occupies its archived state.
      liveSummaries.set(subId, null);
      const archivedPath = path.join(
        path.dirname(transcriptPath),
        'archive',
        `${subId}.jsonl`,
      );
      fs.mkdirSync(path.dirname(archivedPath), { recursive: true });
      fs.renameSync(transcriptPath, archivedPath);
      fs.writeFileSync(archivedPath, `${head.slice(0, 12)}\n`, 'utf8');
      // The clock is due, but the row is archived — kept forever, and the
      // clock is dropped: later sweeps no-op.
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      expect(fake.closes).toEqual([]);
      expect(removeSession).not.toHaveBeenCalled();
      expect(fs.existsSync(archivedPath)).toBe(true);
      const summary = vi.spyOn(fake.bridge, 'getSessionSummary');
      await vi.advanceTimersByTimeAsync(SWEEP_MS * 2);
      await settleSweep();
      expect(summary).not.toHaveBeenCalledWith(subId);
      expect(fake.closes).toEqual([]);
      expect(removeSession).not.toHaveBeenCalled();
      expect(fs.existsSync(archivedPath)).toBe(true);
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('keeps a row present in both the active and the archive directories', async () => {
    // A UUID-format id, as in the archived case above: the conflict
    // classification (`getMaintainableSessionLocation`) only inspects
    // ids that match the session-file pattern.
    const subId = '880e8400-e29b-41d4-a716-446655440021';
    liveSummaries.set(subId, {
      createdAt: OLD,
      updatedAt: OLD,
      hasActivePrompt: false,
    });
    const fake = makeTtlBridge({ spawnedSessionId: subId });
    const service = new SessionService(ws, { runtimeBaseDir });
    const transcriptPath = service.getSessionTranscriptPath(subId);
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    const head = JSON.stringify({
      uuid: 'u1',
      parentUuid: null,
      sessionId: subId,
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'x' }] },
      cwd: ws,
      version: '1.0.0',
    });
    fs.writeFileSync(transcriptPath, `${head}\n`, 'utf8');
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      await launcher.launch({
        prompt: 'x',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      // A torn archive: the row is in both directories. The lifecycle
      // classifier calls that a conflict, and the keep-forever guard must
      // treat it as archived — removeSession unlinks every identity in a
      // single call, so "not archived" would destroy the archived copy.
      liveSummaries.set(subId, null);
      const archivedPath = path.join(
        path.dirname(transcriptPath),
        'archive',
        `${subId}.jsonl`,
      );
      fs.mkdirSync(path.dirname(archivedPath), { recursive: true });
      fs.copyFileSync(transcriptPath, archivedPath);
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      expect(fake.closes).toEqual([]);
      expect(removeSession).not.toHaveBeenCalled();
      expect(fs.existsSync(archivedPath)).toBe(true);
      await vi.advanceTimersByTimeAsync(SWEEP_MS * 2);
      await settleSweep();
      expect(removeSession).not.toHaveBeenCalled();
      expect(fs.existsSync(archivedPath)).toBe(true);
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('keeps scanning when one persisted transcript cannot be opened', async () => {
    const service = new SessionService(ws, { runtimeBaseDir });
    const poisonId = '880e8400-e29b-41d4-a716-446655440010';
    const cleanId = '880e8400-e29b-41d4-a716-446655440011';
    const cleanResult = {
      type: 'system',
      subtype: 'turn_result',
      systemPayload: {
        promptId: 'p1',
        state: 'completed',
        stopReason: 'end_turn',
        endedAt: Date.parse(OLD),
      },
    };
    const writeRow = (sessionId: string) => {
      const p = service.getSessionTranscriptPath(sessionId);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      const records = [
        {
          uuid: 'u1',
          timestamp: OLD,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'x' }] },
          version: '1.0.0',
        },
        {
          type: 'system',
          subtype: 'parent_session',
          systemPayload: { parentSessionId: 'parent-1' },
        },
        cleanResult,
      ];
      fs.writeFileSync(
        p,
        records
          .map((r) => `${JSON.stringify({ ...r, sessionId, cwd: ws })}\n`)
          .join(''),
        'utf8',
      );
      const aged = (Date.now() - TTL_MS - SWEEP_MS) / 1000;
      fs.utimesSync(p, aged, aged);
    };
    writeRow(poisonId);
    writeRow(cleanId);
    // The poison row's head is readable (it lists and passes the parent
    // check), but its tail read's open fails — EACCES after an ownership
    // change, say. It must be skipped, not fatal: the clean sibling is
    // still armed and removed.
    const poisonPath = service.getSessionTranscriptPath(poisonId);
    const realOpen = fs.promises.open;
    const openSpy = vi
      .spyOn(fs.promises, 'open')
      .mockImplementation(async (file, flags, mode) => {
        if (file === poisonPath) {
          throw Object.assign(new Error('unreadable tail'), { code: 'EACCES' });
        }
        return realOpen(file, flags, mode);
      });
    liveSummaries.set(poisonId, null);
    liveSummaries.set(cleanId, null);
    const fake = makeTtlBridge();
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      await drainRealEvents(() => removeSession.mock.calls.length >= 1);
      for (let i = 0; i < 200; i++) {
        await new Promise((resolve) => realSetImmediate(resolve));
      }
      expect(removeSession.mock.calls.map(([id]) => id)).toEqual([cleanId]);
    } finally {
      openSpy.mockRestore();
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('keeps a TTL-expired sub-session while a second client is attached, and removes after it detaches', async () => {
    const fake = makeTtlBridge();
    const service = new SessionService(ws, { runtimeBaseDir });
    const transcriptPath = service.getSessionTranscriptPath('sub-1');
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    const head = JSON.stringify({
      uuid: 'u1',
      parentUuid: null,
      sessionId: 'sub-1',
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'x' }] },
      cwd: ws,
      version: '1.0.0',
    });
    const cleanResult = JSON.stringify({
      type: 'system',
      subtype: 'turn_result',
      systemPayload: {
        promptId: 'p1',
        state: 'completed',
        stopReason: 'end_turn',
        endedAt: Date.parse(OLD),
      },
    });
    fs.writeFileSync(transcriptPath, `${head}\n${cleanResult}\n`, 'utf8');
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      await launcher.launch({
        prompt: 'x',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      // A reader opens the finished sub-session from the roster: the
      // launcher holds the first registration, the reader is the second.
      liveSummaries.set('sub-1', {
        createdAt: OLD,
        updatedAt: OLD,
        hasActivePrompt: false,
        clientCount: 2,
      });
      // The clock is due, but the attached reader keeps the session live —
      // no close, no removal.
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      expect(fake.closes).toEqual([]);
      expect(removeSession).not.toHaveBeenCalled();
      // The reader detaches (back to the launcher's own registration):
      // the next sweep removes.
      liveSummaries.set('sub-1', {
        createdAt: OLD,
        updatedAt: OLD,
        hasActivePrompt: false,
        clientCount: 1,
      });
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      expect(fake.closes).toEqual(['sub-1']);
      expect(removeSession).toHaveBeenCalledWith('sub-1');
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('keeps a discovered transcript while a reader is attached, and removes it after the reader detaches', async () => {
    // A transcript discovered from a previous daemon lifetime is not
    // registered with this launcher: its client-count baseline is 0, so a
    // single attached reader (a restore that preserved the pre-TTL activity
    // stamp, so the freshness restart cannot save it) keeps it live.
    const service = new SessionService(ws, { runtimeBaseDir });
    const childId = '990e8400-e29b-41d4-a716-446655440020';
    const p = service.getSessionTranscriptPath(childId);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const lines = [
      JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId: childId,
        timestamp: OLD,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'x' }] },
        cwd: ws,
        version: '1.0.0',
      }),
      JSON.stringify({
        type: 'system',
        subtype: 'parent_session',
        systemPayload: { parentSessionId: 'parent-1' },
        sessionId: childId,
        cwd: ws,
      }),
      JSON.stringify({
        type: 'system',
        subtype: 'turn_result',
        systemPayload: {
          promptId: 'p1',
          state: 'completed',
          stopReason: 'end_turn',
          endedAt: Date.parse(OLD),
        },
        sessionId: childId,
        cwd: ws,
      }),
    ];
    fs.writeFileSync(p, lines.map((l) => `${l}\n`).join(''), 'utf8');
    const aged = (Date.now() - TTL_MS - SWEEP_MS) / 1000;
    fs.utimesSync(p, aged, aged);
    liveSummaries.set(childId, {
      createdAt: OLD,
      updatedAt: OLD,
      hasActivePrompt: false,
      clientCount: 1,
    });
    const fake = makeTtlBridge();
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      // First sweep: discovered and due, but the attached reader keeps it.
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      for (let i = 0; i < 200; i++) {
        await new Promise((resolve) => realSetImmediate(resolve));
      }
      expect(fake.closes).toEqual([]);
      expect(removeSession).not.toHaveBeenCalled();
      // The reader detaches: the next sweep closes and removes.
      liveSummaries.set(childId, {
        createdAt: OLD,
        updatedAt: OLD,
        hasActivePrompt: false,
        clientCount: 0,
      });
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      await drainRealEvents(() => removeSession.mock.calls.length > 0);
      expect(fake.closes).toEqual([childId]);
      expect(removeSession).toHaveBeenCalledWith(childId);
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('discovers sub-sessions after a restart but never a scheduled-task run', async () => {
    // A run keeps its task's parent linkage plus the run source mark — the
    // parent check alone would make the task's transcript a TTL candidate.
    const service = new SessionService(ws, { runtimeBaseDir });
    const childId = '880e8400-e29b-41d4-a716-446655440010';
    const runId = '880e8400-e29b-41d4-a716-446655440011';
    const writeTranscript = (sessionId: string, isRun: boolean) => {
      const p = service.getSessionTranscriptPath(sessionId);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      const lines = [
        JSON.stringify({
          uuid: 'u1',
          parentUuid: null,
          sessionId,
          timestamp: OLD,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'x' }] },
          cwd: ws,
          version: '1.0.0',
        }),
        JSON.stringify({
          type: 'system',
          subtype: 'parent_session',
          systemPayload: { parentSessionId: isRun ? 'task-1' : 'parent-1' },
          sessionId,
          cwd: ws,
        }),
      ];
      if (isRun) {
        lines.push(
          JSON.stringify({
            type: 'system',
            subtype: 'session_source',
            systemPayload: {
              sourceType: 'default',
              sourceId: 'scheduled_task_run:task-1',
            },
            sessionId,
            cwd: ws,
          }),
        );
      }
      lines.push(
        JSON.stringify({
          type: 'system',
          subtype: 'turn_result',
          systemPayload: {
            promptId: 'p1',
            state: 'completed',
            stopReason: 'end_turn',
            endedAt: Date.parse(OLD),
          },
          sessionId,
          cwd: ws,
        }),
      );
      fs.writeFileSync(p, lines.map((l) => `${l}\n`).join(''), 'utf8');
      return p;
    };
    const aged = (Date.now() - TTL_MS - SWEEP_MS) / 1000;
    fs.utimesSync(writeTranscript(childId, false), aged, aged);
    fs.utimesSync(writeTranscript(runId, true), aged, aged);
    liveSummaries.set(childId, null);
    liveSummaries.set(runId, null);
    const fake = makeTtlBridge();
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockImplementation(async (id: string) => {
        if (id === childId) return true;
        throw new Error(`unexpected removal of ${id}`);
      });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      await drainRealEvents(() => removeSession.mock.calls.length > 0);
      expect(fake.closes).toEqual([childId]);
      expect(removeSession).toHaveBeenCalledTimes(1);
      expect(removeSession).toHaveBeenCalledWith(childId);
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('never arms the completion clock for a top-level session reused as a follow-up target', async () => {
    // A person may send a follow-up to ANY session in the workspace; only a
    // genuine sub-session child may start the completion clock, or a
    // top-level session would be closed and deleted at TTL. The aged
    // sibling child proves the sweep ran in the same window: only it is
    // reaped, the follow-up target survives.
    const service = new SessionService(ws, { runtimeBaseDir });
    const childId = '880e8400-e29b-41d4-a716-446655440021';
    const p = service.getSessionTranscriptPath(childId);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const lines = [
      JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId: childId,
        timestamp: OLD,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'x' }] },
        cwd: ws,
        version: '1.0.0',
      }),
      JSON.stringify({
        type: 'system',
        subtype: 'parent_session',
        systemPayload: { parentSessionId: 'parent-1' },
        sessionId: childId,
        cwd: ws,
      }),
      JSON.stringify({
        type: 'system',
        subtype: 'turn_result',
        systemPayload: {
          promptId: 'p1',
          state: 'completed',
          stopReason: 'end_turn',
          endedAt: Date.parse(OLD),
        },
        sessionId: childId,
        cwd: ws,
      }),
    ];
    fs.writeFileSync(p, lines.map((l) => `${l}\n`).join(''), 'utf8');
    const aged = (Date.now() - TTL_MS - SWEEP_MS) / 1000;
    fs.utimesSync(p, aged, aged);
    liveSummaries.set(childId, null);
    const fake = makeTtlBridge({
      resumable: ['top-1'],
      defaultMode: 'default',
    });
    liveSummaries.set('top-1', {
      createdAt: OLD,
      updatedAt: OLD,
      hasActivePrompt: false,
      clientCount: 0,
    });
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockImplementation(async (id: string) => {
        if (id === childId) return true;
        throw new Error(`unexpected removal of ${id}`);
      });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      const res = await launcher.launch({
        prompt: 'follow-up',
        completion: 'sent',
        sessionId: 'top-1',
        callerSessionId: 'c1',
      });
      expect(res.sessionId).toBe('top-1');
      // Two sweeps: a wrongly armed clock (TTL is 1 min) would have
      // fired and reaped the follow-up target; the control child is
      // reaped in the first sweep — proof the sweep ran and decided.
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      await drainRealEvents(() => removeSession.mock.calls.length > 0);
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      expect(fake.closes).toEqual([childId]);
      expect(removeSession).toHaveBeenCalledTimes(1);
      expect(removeSession).toHaveBeenCalledWith(childId);
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('never arms the completion clock for a scheduled-task run reused as a follow-up target', async () => {
    // A scheduled-task run is top-level as far as the TTL is concerned:
    // its parent is the task, not a session, so a follow-up to it must
    // not start the completion clock either. Same control shape as the
    // top-level case.
    const service = new SessionService(ws, { runtimeBaseDir });
    const childId = '880e8400-e29b-41d4-a716-446655440022';
    const p = service.getSessionTranscriptPath(childId);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const lines = [
      JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId: childId,
        timestamp: OLD,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'x' }] },
        cwd: ws,
        version: '1.0.0',
      }),
      JSON.stringify({
        type: 'system',
        subtype: 'parent_session',
        systemPayload: { parentSessionId: 'parent-1' },
        sessionId: childId,
        cwd: ws,
      }),
      JSON.stringify({
        type: 'system',
        subtype: 'turn_result',
        systemPayload: {
          promptId: 'p1',
          state: 'completed',
          stopReason: 'end_turn',
          endedAt: Date.parse(OLD),
        },
        sessionId: childId,
        cwd: ws,
      }),
    ];
    fs.writeFileSync(p, lines.map((l) => `${l}\n`).join(''), 'utf8');
    const aged = (Date.now() - TTL_MS - SWEEP_MS) / 1000;
    fs.utimesSync(p, aged, aged);
    liveSummaries.set(childId, null);
    const fake = makeTtlBridge({
      resumable: ['run-1'],
      defaultMode: 'default',
      restoredCallerParents: { 'run-1': 'task-1' },
      callerSourceTypes: { 'run-1': 'default' },
      sourceIds: { 'run-1': 'scheduled_task_run:task-1' },
    });
    liveSummaries.set('run-1', {
      createdAt: OLD,
      updatedAt: OLD,
      hasActivePrompt: false,
      clientCount: 0,
    });
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockImplementation(async (id: string) => {
        if (id === childId) return true;
        throw new Error(`unexpected removal of ${id}`);
      });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      const res = await launcher.launch({
        prompt: 'follow-up',
        completion: 'sent',
        sessionId: 'run-1',
        callerSessionId: 'c1',
      });
      expect(res.sessionId).toBe('run-1');
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      await drainRealEvents(() => removeSession.mock.calls.length > 0);
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      expect(fake.closes).toEqual([childId]);
      expect(removeSession).toHaveBeenCalledTimes(1);
      expect(removeSession).toHaveBeenCalledWith(childId);
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('keeps the transcript when a revival re-creates the live entry after the close', async () => {
    const fake = makeTtlBridge({ reviveAfterClose: ['sub-1'] });
    const service = new SessionService(ws, { runtimeBaseDir });
    const transcriptPath = service.getSessionTranscriptPath('sub-1');
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    const head = JSON.stringify({
      uuid: 'u1',
      parentUuid: null,
      sessionId: 'sub-1',
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'x' }] },
      cwd: ws,
      version: '1.0.0',
    });
    fs.writeFileSync(transcriptPath, `${head}\n`, 'utf8');
    // Age the transcript well before the armed clock: the reaped branch
    // restarts the clock when the persisted last write is newer than the
    // due time, which would otherwise pre-empt the close under fake timers.
    const aged = (Date.now() - TTL_MS - SWEEP_MS) / 1000;
    fs.utimesSync(transcriptPath, aged, aged);
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      await launcher.launch({
        prompt: 'x',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      // The entry is idle-reaped, the clock is due, the close succeeds —
      // and a revival that bypasses the lifecycle lane re-creates the
      // live entry between the close and the unlink.
      liveSummaries.set('sub-1', null);
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      expect(fake.closes).toEqual(['sub-1']);
      expect(removeSession).not.toHaveBeenCalled();
      expect(fs.existsSync(transcriptPath)).toBe(true);
      // The re-validation saw the revived entry: it is live again, and the
      // clock restarts from its fresh activity on the next sweeps.
      expect(fake.bridge.getSessionSummary('sub-1').sessionId).toBe('sub-1');
      await vi.advanceTimersByTimeAsync(SWEEP_MS * 2);
      await settleSweep();
      expect(removeSession).not.toHaveBeenCalled();
      expect(fs.existsSync(transcriptPath)).toBe(true);
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('still removes when the close throws SessionNotFoundError for an idle-reaped entry', async () => {
    const fake = makeTtlBridge({ closeThrowsWhenNotLive: true });
    const service = new SessionService(ws, { runtimeBaseDir });
    const transcriptPath = service.getSessionTranscriptPath('sub-1');
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    const head = JSON.stringify({
      uuid: 'u1',
      parentUuid: null,
      sessionId: 'sub-1',
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'x' }] },
      cwd: ws,
      version: '1.0.0',
    });
    const cleanResult = JSON.stringify({
      type: 'system',
      subtype: 'turn_result',
      systemPayload: {
        promptId: 'p1',
        state: 'completed',
        stopReason: 'end_turn',
        endedAt: Date.parse(OLD),
      },
    });
    fs.writeFileSync(transcriptPath, `${head}\n${cleanResult}\n`, 'utf8');
    // Age the transcript well before the armed clock (see the revival test):
    // a persisted last write newer than the due time would restart the clock
    // and pre-empt the close under fake timers.
    const aged = (Date.now() - TTL_MS - SWEEP_MS) / 1000;
    fs.utimesSync(transcriptPath, aged, aged);
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      await launcher.launch({
        prompt: 'x',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      // The idle reaper already won: the close throws the normal
      // production path (SessionNotFoundError), which the sweep tolerates
      // and proceeds past — replacing the tolerance with a
      // catch-and-return would silently remove nothing.
      liveSummaries.set('sub-1', null);
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      expect(fake.closes).toEqual(['sub-1']);
      expect(removeSession).toHaveBeenCalledWith('sub-1');
      expect(stderrLines.join('\n')).toContain(
        'removed completed sub-session sub-1',
      );
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('stays armed when the transcript removal rejects, and removes on the retry', async () => {
    const fake = makeTtlBridge();
    const service = new SessionService(ws, { runtimeBaseDir });
    const transcriptPath = service.getSessionTranscriptPath('sub-1');
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    const head = JSON.stringify({
      uuid: 'u1',
      parentUuid: null,
      sessionId: 'sub-1',
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'x' }] },
      cwd: ws,
      version: '1.0.0',
    });
    const cleanResult = JSON.stringify({
      type: 'system',
      subtype: 'turn_result',
      systemPayload: {
        promptId: 'p1',
        state: 'completed',
        stopReason: 'end_turn',
        endedAt: Date.parse(OLD),
      },
    });
    fs.writeFileSync(transcriptPath, `${head}\n${cleanResult}\n`, 'utf8');
    // Age the transcript well before the armed clock (see the revival test):
    // a persisted last write newer than the due time would restart the clock
    // and pre-empt the removal under fake timers.
    const aged = (Date.now() - TTL_MS - SWEEP_MS) / 1000;
    fs.utimesSync(transcriptPath, aged, aged);
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockRejectedValueOnce(new Error('unlink failed'))
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      await launcher.launch({
        prompt: 'x',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      liveSummaries.set('sub-1', null);
      // The first removal attempt rejects: nothing is removed, marked, or
      // logged, and the entry stays armed.
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      expect(removeSession).toHaveBeenCalledTimes(1);
      expect(fake.bridge.markSessionCatalogChanged).not.toHaveBeenCalled();
      expect(stderrLines.join('\n')).not.toContain(
        'removed completed sub-session',
      );
      // The next sweep retries and lands.
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      expect(removeSession).toHaveBeenCalledTimes(2);
      expect(fake.bridge.markSessionCatalogChanged).toHaveBeenCalledTimes(1);
      expect(stderrLines.join('\n')).toContain(
        'removed completed sub-session sub-1',
      );
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('drops the attachment store when the TTL removes a sub-session, and a failed drop does not break the removal', async () => {
    const fake = makeTtlBridge();
    const service = new SessionService(ws, { runtimeBaseDir });
    const transcriptPath = service.getSessionTranscriptPath('sub-1');
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    const head = JSON.stringify({
      uuid: 'u1',
      parentUuid: null,
      sessionId: 'sub-1',
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'x' }] },
      cwd: ws,
      version: '1.0.0',
    });
    const cleanResult = JSON.stringify({
      type: 'system',
      subtype: 'turn_result',
      systemPayload: {
        promptId: 'p1',
        state: 'completed',
        stopReason: 'end_turn',
        endedAt: Date.parse(OLD),
      },
    });
    fs.writeFileSync(transcriptPath, `${head}\n${cleanResult}\n`, 'utf8');
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      await launcher.launch({
        prompt: 'x',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      // (the live entry is work-free; no reaping needed)
      await vi.advanceTimersByTimeAsync(SWEEP_MS * 2);
      await settleSweep();
      expect(removeSession).toHaveBeenCalledWith('sub-1');
      // A reaped orphan is never looked up again: the attachment bytes
      // must not leak from both storage roots.
      expect(fake.attachmentDeletions).toEqual(['sub-1']);
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }

    // A failing attachment drop logs instead of failing the sweep: the
    // transcript removal still lands.
    const failingFake = makeTtlBridge();
    const failingService = new SessionService(ws, { runtimeBaseDir });
    const failingPath = failingService.getSessionTranscriptPath('sub-1');
    fs.writeFileSync(failingPath, `${head}\n${cleanResult}\n`, 'utf8');
    const failingRemove = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const failingLauncher = createSubSessionLauncher({
      getBridge: () => failingFake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });
    const failingAttachments = vi
      .spyOn(failingFake.bridge, 'deleteSessionAttachments')
      .mockRejectedValue(new Error('attachment store gone'));
    try {
      await failingLauncher.launch({
        prompt: 'x',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      await vi.advanceTimersByTimeAsync(SWEEP_MS * 2);
      await settleSweep();
      expect(failingRemove).toHaveBeenCalledWith('sub-1');
      expect(stderrLines.join('\n')).toContain(
        'removed completed sub-session sub-1',
      );
    } finally {
      failingLauncher.stop();
      failingAttachments.mockRestore();
      failingRemove.mockRestore();
    }
  });
});
