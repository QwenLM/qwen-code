/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearChatsDirIndexCacheForTesting,
  lookupCachedSessionIdInChatsDirs,
  readChatsDirIndex,
} from './session-dir-index-cache.js';
import { SessionService } from './sessionService.js';
import { Storage } from '../config/storage.js';

const SESSION_A = '11111111-2222-4333-8444-555555555555';
const SESSION_B = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const MISSING_ID = '99999999-9999-4999-8999-999999999999';

function makeValidRecord(sessionId: string, cwd: string): string {
  return (
    JSON.stringify({
      uuid: 'rec-1',
      parentUuid: null,
      sessionId,
      timestamp: '2026-12-19T00:00:00.000Z',
      type: 'user',
      cwd,
      version: '0.30.6',
      message: { role: 'user', parts: [{ text: 'hello' }] },
    }) + '\n'
  );
}

describe('session-dir-index-cache', () => {
  const tempDirs: string[] = [];
  const prevRuntimeBaseDir = Storage.getRuntimeBaseDir();

  beforeEach(() => {
    clearChatsDirIndexCacheForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearChatsDirIndexCacheForTesting();
    Storage.setRuntimeBaseDir(prevRuntimeBaseDir);
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeSettledChatsLayout(): {
    root: string;
    activeDir: string;
    archivedDir: string;
  } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-dir-idx-'));
    tempDirs.push(root);
    const activeDir = path.join(root, 'chats');
    const archivedDir = path.join(activeDir, 'archive');
    fs.mkdirSync(archivedDir, { recursive: true });
    return { root, activeDir, archivedDir };
  }

  it('coalesces concurrent cold readdir calls on the same directory signature into a single scan', async () => {
    const { activeDir } = makeSettledChatsLayout();
    fs.writeFileSync(path.join(activeDir, `${SESSION_A}.jsonl`), '{}\n');
    const settledNow = () => Date.now() + 10_000;

    let releaseReaddir!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseReaddir = resolve;
    });
    const realReaddir = fs.promises.readdir.bind(fs.promises);
    const readdirSpy = vi
      .spyOn(fs.promises, 'readdir')
      .mockImplementation((async (target: fs.PathLike, options?: unknown) => {
        if (String(target) === activeDir) {
          await gate;
        }
        return realReaddir(target, options as never);
      }) as typeof fs.promises.readdir);

    const calls = Array.from({ length: 8 }, () =>
      readChatsDirIndex(activeDir, settledNow),
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(readdirSpy).toHaveBeenCalledTimes(1);

    releaseReaddir();
    const results = await Promise.all(calls);
    expect(readdirSpy).toHaveBeenCalledTimes(1);
    for (const res of results) {
      expect(res.kind).toBe('indexed');
      if (res.kind === 'indexed') {
        expect(res.filesByLower.get(`${SESSION_A}.jsonl`)).toEqual([SESSION_A]);
      }
    }
  });

  it('does not coalesce concurrent reads inside the 1s coarse-tick window', async () => {
    const { activeDir } = makeSettledChatsLayout();
    fs.writeFileSync(path.join(activeDir, `${SESSION_A}.jsonl`), '{}\n');
    const st = fs.statSync(activeDir);
    // 200ms past last change: past the 50ms racily-clean fence, still inside 1s coarse tick.
    const withinCoarseTickNow = () => Math.max(st.mtimeMs, st.ctimeMs) + 200;

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const realReaddir = fs.promises.readdir.bind(fs.promises);
    let callCount = 0;
    const readdirSpy = vi
      .spyOn(fs.promises, 'readdir')
      .mockImplementation((async (target: fs.PathLike, options?: unknown) => {
        if (String(target) === activeDir) {
          callCount += 1;
          if (callCount === 1) {
            await firstGate;
          }
        }
        return realReaddir(target, options as never);
      }) as typeof fs.promises.readdir);

    const p1 = readChatsDirIndex(activeDir, withinCoarseTickNow);
    await new Promise((r) => setTimeout(r, 10));
    const p2 = readChatsDirIndex(activeDir, withinCoarseTickNow);
    const r2 = await p2;
    expect(r2.kind).toBe('indexed');
    expect(readdirSpy).toHaveBeenCalledTimes(2);

    releaseFirst();
    await p1;
  });

  it('short-circuits settled misses in lookupCachedSessionIdInChatsDirs without re-reading disk', async () => {
    const { activeDir, archivedDir } = makeSettledChatsLayout();
    fs.writeFileSync(path.join(activeDir, `${SESSION_A}.jsonl`), '{}\n');
    const settledNow = () => Date.now() + 10_000;
    const readdirSpy = vi.spyOn(fs.promises, 'readdir');
    const getLocation = vi.fn(async () => 'active' as const);

    const first = await lookupCachedSessionIdInChatsDirs(
      activeDir,
      archivedDir,
      MISSING_ID,
      getLocation,
      settledNow,
    );
    expect(first).toEqual({ kind: 'resolved', sessionId: undefined });
    expect(readdirSpy).toHaveBeenCalledTimes(2);

    const second = await lookupCachedSessionIdInChatsDirs(
      activeDir,
      archivedDir,
      MISSING_ID,
      getLocation,
      settledNow,
    );
    expect(second).toEqual({ kind: 'resolved', sessionId: undefined });
    expect(readdirSpy).toHaveBeenCalledTimes(2);
    expect(getLocation).not.toHaveBeenCalled();
  });

  it('falls back when activeDir is missing so callers mocking readdir still run authoritative scan', async () => {
    const missingRoot = path.join(
      os.tmpdir(),
      `qwen-dir-idx-missing-${Date.now()}`,
    );
    const getLocation = vi.fn(async () => undefined);
    const result = await lookupCachedSessionIdInChatsDirs(
      path.join(missingRoot, 'chats'),
      path.join(missingRoot, 'chats', 'archive'),
      SESSION_A,
      getLocation,
    );
    expect(result).toEqual({ kind: 'fallback' });
  });

  it('accelerates SessionService.findSessionIdIgnoringCase across repeated hits and misses while preserving mtime invalidation and conflict checks', async () => {
    const workspaceRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-ss-cache-ws-'),
    );
    const runtimeRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-ss-cache-rt-'),
    );
    tempDirs.push(workspaceRoot, runtimeRoot);
    Storage.setRuntimeBaseDir(runtimeRoot);

    const service = new SessionService(workspaceRoot);
    const activeDir = service.getChatsDirForArchiveState('active');
    const archivedDir = service.getChatsDirForArchiveState('archived');
    fs.mkdirSync(archivedDir, { recursive: true });
    fs.writeFileSync(
      path.join(activeDir, `${SESSION_A}.jsonl`),
      makeValidRecord(SESSION_A, workspaceRoot),
    );
    const settledClock = Date.now() + 10_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(settledClock);

    const readdirSpy = vi.spyOn(fs.promises, 'readdir');

    // 1st lookup warms the shared cache (reads active + archived once).
    await expect(
      service.findSessionIdIgnoringCase(SESSION_A.toUpperCase()),
    ).resolves.toBe(SESSION_A);
    expect(readdirSpy).toHaveBeenCalledTimes(2);

    // 2nd hit and a miss both reuse the settled directory index (0 extra readdirs).
    await expect(service.findSessionIdIgnoringCase(SESSION_A)).resolves.toBe(
      SESSION_A,
    );
    await expect(
      service.findSessionIdIgnoringCase(MISSING_ID),
    ).resolves.toBeUndefined();
    expect(readdirSpy).toHaveBeenCalledTimes(2);

    // Invalid/agent-suffixed id returns undefined without touching readdir.
    await expect(
      service.findSessionIdIgnoringCase(`${SESSION_A}-agent-1`),
    ).resolves.toBeUndefined();
    expect(readdirSpy).toHaveBeenCalledTimes(2);

    // Adding a new file updates directory mtime/ctime; lookup immediately discovers it.
    nowSpy.mockRestore();
    fs.writeFileSync(
      path.join(activeDir, `${SESSION_B}.jsonl`),
      makeValidRecord(SESSION_B, workspaceRoot),
    );
    await expect(service.findSessionIdIgnoringCase(SESSION_B)).resolves.toBe(
      SESSION_B,
    );

    // Conflict (same id in both active and archive) still throws SessionIdCaseConflictError.
    fs.writeFileSync(
      path.join(archivedDir, `${SESSION_A}.jsonl`),
      makeValidRecord(SESSION_A, workspaceRoot),
    );
    await expect(
      service.findSessionIdIgnoringCase(SESSION_A),
    ).rejects.toMatchObject({
      name: 'SessionIdCaseConflictError',
      sessionId: SESSION_A,
    });
  });
});
