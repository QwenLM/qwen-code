/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import {
  clearPersistedSessionListCacheForTest,
  listWorkspaceSessionsForResponse,
} from './session-list.js';
import {
  buildPromptTimeFlightScope,
  hasActivePromptTimeFlight,
  invalidatePromptTimeFlights,
  runPromptTimeSingleFlight,
} from './session-list-prompt-time-flight.js';

vi.mock('@qwen-code/native', () => ({
  isNativePackageAvailable: vi.fn(() => false),
  openWriteStream: vi.fn(),
  scrapeNative: vi.fn(() => null),
  execNativeBinary: vi.fn(),
}));

let root: string;
let runtimeBaseDir: string;
let workspaceCwd: string;
let chatsDir: string;

function makeId(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function isoMinute(minute: number): string {
  return new Date(Date.UTC(2026, 5, 1, 0, minute, 0)).toISOString();
}

async function writeTranscript(
  sessionId: string,
  timestamp: string,
  text = 'prompt',
): Promise<string> {
  await fs.mkdir(chatsDir, { recursive: true });
  const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
  await fs.writeFile(
    filePath,
    `${JSON.stringify({
      type: 'user',
      uuid: `${sessionId}-u1`,
      parentUuid: null,
      sessionId,
      timestamp,
      version: '1.0.0',
      message: { role: 'user', parts: [{ text }] },
      cwd: workspaceCwd,
    })}\n`,
  );
  return filePath;
}

function bridgeFor(live: BridgeSessionSummary[]): AcpSessionBridge {
  return {
    listWorkspaceSessions: vi.fn(() => live),
  } as unknown as AcpSessionBridge;
}

describe('session-list live timeline authority and prompt-time single-flight', () => {
  beforeEach(async () => {
    clearPersistedSessionListCacheForTest();
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-live-auth-'));
    runtimeBaseDir = path.join(root, 'runtime');
    workspaceCwd = path.join(root, 'workspace');
    await fs.mkdir(workspaceCwd, { recursive: true });
    chatsDir = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    clearPersistedSessionListCacheForTest();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('skips disk getLastUserPromptAt and getSessionRecencyAt for live sessions carrying authoritative values even during continuous transcript appends', async () => {
    const liveId = makeId(1);
    const coldId = makeId(2);
    const liveFile = await writeTranscript(liveId, isoMinute(10), 'first');
    await writeTranscript(coldId, isoMinute(5), 'cold');

    const promptSpy = vi.spyOn(SessionService.prototype, 'getLastUserPromptAt');
    const recencySpy = vi.spyOn(
      SessionService.prototype,
      'getSessionRecencyAt',
    );
    const bridge = bridgeFor([
      {
        sessionId: liveId,
        workspaceCwd,
        createdAt: isoMinute(10),
        updatedAt: isoMinute(25),
        lastUserPromptAt: isoMinute(20),
        recencyAt: isoMinute(25),
        clientCount: 1,
        hasActivePrompt: true,
      },
    ]);

    const firstPromptSort = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { view: 'organized', sortBy: 'lastUserPromptAt', size: 10 },
      { runtimeBaseDir },
    );
    expect(
      firstPromptSort.sessions.map((s) => [s.sessionId, s.lastUserPromptAt]),
    ).toEqual([
      [liveId, isoMinute(20)],
      [coldId, isoMinute(5)],
    ]);
    // Only coldId hit disk; liveId used its in-memory authoritative prompt time.
    expect(promptSpy.mock.calls.every(([id]) => id === coldId)).toBe(true);
    expect(recencySpy.mock.calls.every(([id]) => id === coldId)).toBe(true);

    // Append assistant output to liveId.jsonl continuously, invalidate cache,
    // and re-query under all three sort modes: liveId must STILL perform 0 disk reads.
    promptSpy.mockClear();
    recencySpy.mockClear();
    await fs.appendFile(
      liveFile,
      `${JSON.stringify({
        type: 'assistant',
        uuid: `${liveId}-a1`,
        parentUuid: `${liveId}-u1`,
        sessionId: liveId,
        timestamp: isoMinute(26),
        message: { role: 'model', parts: [{ text: 'streaming output' }] },
        cwd: workspaceCwd,
      })}\n`,
    );

    for (const sortBy of [
      'lastUserPromptAt',
      'recencyAt',
      'updatedAt',
    ] as const) {
      const page = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', sortBy, size: 10 },
        { runtimeBaseDir },
      );
      const liveRow = page.sessions.find((s) => s.sessionId === liveId);
      expect(liveRow?.lastUserPromptAt).toBe(isoMinute(20));
      expect(liveRow?.recencyAt).toBe(isoMinute(25));
    }
    expect(promptSpy.mock.calls.filter(([id]) => id === liveId)).toHaveLength(
      0,
    );
    expect(recencySpy.mock.calls.filter(([id]) => id === liveId)).toHaveLength(
      0,
    );
  });

  it('falls back to disk when a live session omits lastUserPromptAt or recencyAt (e.g. post-rewind)', async () => {
    const liveId = makeId(3);
    await writeTranscript(liveId, isoMinute(12), 'surviving prompt');

    const promptSpy = vi.spyOn(SessionService.prototype, 'getLastUserPromptAt');
    const recencySpy = vi.spyOn(
      SessionService.prototype,
      'getSessionRecencyAt',
    );
    const bridge = bridgeFor([
      {
        sessionId: liveId,
        workspaceCwd,
        createdAt: isoMinute(12),
        updatedAt: isoMinute(18),
        clientCount: 1,
        hasActivePrompt: false,
      },
    ]);

    const page = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { view: 'organized', sortBy: 'lastUserPromptAt', size: 10 },
      { runtimeBaseDir },
    );
    expect(page.sessions[0]?.lastUserPromptAt).toBe(isoMinute(12));
    expect(page.sessions[0]?.recencyAt).toBe(isoMinute(12));
    expect(promptSpy.mock.calls.some(([id]) => id === liveId)).toBe(true);
    expect(recencySpy.mock.calls.some(([id]) => id === liveId)).toBe(true);
  });

  it('coalesces concurrent cross-request prompt-time reads for the same file and skips duplicate batch probes', async () => {
    const idA = makeId(10);
    const idB = makeId(11);
    await writeTranscript(idA, isoMinute(15), 'a');
    await writeTranscript(idB, isoMinute(10), 'b');

    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let startedCount = 0;
    let firstEntered!: () => void;
    const bothEntered = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });

    const orig = SessionService.prototype.getLastUserPromptAt;
    const promptSpy = vi
      .spyOn(SessionService.prototype, 'getLastUserPromptAt')
      .mockImplementation(async function (this: SessionService, ...args) {
        startedCount += 1;
        if (startedCount === 1) firstEntered();
        await gate;
        return orig.apply(this, args);
      });
    const candidateSpy = vi.spyOn(
      SessionService.prototype,
      'resolveColdPromptTimeScanCandidate',
    );
    const bridge = bridgeFor([]);

    const req1 = listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { view: 'organized', sortBy: 'lastUserPromptAt', size: 10 },
      { runtimeBaseDir },
    );
    await bothEntered;

    const req2 = listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { view: 'organized', sortBy: 'lastUserPromptAt', size: 10 },
      { runtimeBaseDir },
    );
    await new Promise((r) => setTimeout(r, 25));

    // Only req1 triggered candidate collection and single-flight getLastUserPromptAt.
    expect(candidateSpy).toHaveBeenCalledTimes(2);
    expect(promptSpy).toHaveBeenCalledTimes(2);

    releaseFirst();
    const [res1, res2] = await Promise.all([req1, req2]);
    expect(res1.sessions.map((s) => s.lastUserPromptAt)).toEqual([
      isoMinute(15),
      isoMinute(10),
    ]);
    expect(res2.sessions.map((s) => s.lastUserPromptAt)).toEqual([
      isoMinute(15),
      isoMinute(10),
    ]);
  });

  it('isolates waiter aborts, isolates read-only vs writable keys, and fences invalidation by reason', async () => {
    const scope = buildPromptTimeFlightScope(
      runtimeBaseDir,
      workspaceCwd,
      'active',
    );
    const id = makeId(20);
    let resolveRunner!: (value: string | undefined) => void;
    let runnerCalls = 0;
    let runnerAborted = false;

    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = runPromptTimeSingleFlight(
      scope,
      id,
      true,
      true,
      c1.signal,
      (flightSignal) => {
        runnerCalls += 1;
        flightSignal.addEventListener('abort', () => {
          runnerAborted = true;
        });
        return new Promise<string | undefined>((resolve) => {
          resolveRunner = resolve;
        });
      },
    );
    const p2 = runPromptTimeSingleFlight(
      scope,
      id,
      true,
      true,
      c2.signal,
      async () => 'should-not-run',
    );
    expect(hasActivePromptTimeFlight(scope, id, true, true)).toBe(true);
    // Read-only flight uses a distinct key and does not share writable flights.
    expect(hasActivePromptTimeFlight(scope, id, false, true)).toBe(false);

    // Sidecar self-write echo must NOT mark a writable flight stale.
    invalidatePromptTimeFlights(scope, id, 'sidecar');
    expect(hasActivePromptTimeFlight(scope, id, true, true)).toBe(true);

    // Aborting waiter 1 rejects only waiter 1; underlying runner stays alive for waiter 2.
    c1.abort(new Error('waiter-1-canceled'));
    await expect(p1).rejects.toThrow('waiter-1-canceled');
    expect(runnerAborted).toBe(false);

    // Transcript write marks the flight stale and detaches it so new reads start fresh.
    invalidatePromptTimeFlights(scope, id, 'transcript');
    expect(hasActivePromptTimeFlight(scope, id, true, true)).toBe(false);

    resolveRunner(isoMinute(30));
    expect(await p2).toEqual({ value: isoMinute(30), stale: true });
    expect(runnerCalls).toBe(1);
  });

  it('does not cache a prompt-time result that was invalidated while in flight', async () => {
    const idA = makeId(30);
    await writeTranscript(idA, isoMinute(10), 'a');

    let entered!: () => void;
    const enteredP = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const orig = SessionService.prototype.getLastUserPromptAt;
    const promptSpy = vi
      .spyOn(SessionService.prototype, 'getLastUserPromptAt')
      .mockImplementation(async function (this: SessionService, ...args) {
        entered();
        await gate;
        return orig.apply(this, args);
      });
    const bridge = bridgeFor([]);

    const p1 = listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { view: 'organized', sortBy: 'lastUserPromptAt', size: 10 },
      { runtimeBaseDir },
    );
    await enteredP;
    invalidatePromptTimeFlights(
      buildPromptTimeFlightScope(runtimeBaseDir, workspaceCwd, 'active'),
      idA,
    );
    release();

    const promptPathCalls = () =>
      promptSpy.mock.calls.filter(
        (call) =>
          (call[2] as { preferCache?: boolean } | undefined)?.preferCache ===
          true,
      ).length;

    const first = await p1;
    expect(first.sessions[0]?.lastUserPromptAt).toBe(isoMinute(10));
    expect(promptPathCalls()).toBe(1);

    // The stale in-flight result must not have been committed to the snapshot
    // cache, so a follow-up listing re-reads the prompt time from disk.
    const second = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { view: 'organized', sortBy: 'lastUserPromptAt', size: 10 },
      { runtimeBaseDir },
    );
    expect(second.sessions[0]?.lastUserPromptAt).toBe(isoMinute(10));
    expect(promptPathCalls()).toBe(2);
  });
});
