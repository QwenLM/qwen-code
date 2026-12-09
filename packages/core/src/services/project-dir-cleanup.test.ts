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
  cleanupEmptyProjectDirs,
  DEFAULT_EMPTY_PROJECT_DIR_MAX_AGE_MS,
  MIN_EMPTY_PROJECT_DIR_AGE_MS,
} from './project-dir-cleanup.js';
import { getProjectKey, sanitizeCwd } from '../utils/paths.js';
import { registerSession, unregisterSession } from './session-registry.js';

const MS_PER_MINUTE = 60 * 1000;
const MS_PER_HOUR = 60 * MS_PER_MINUTE;
const MS_PER_DAY = 24 * MS_PER_HOUR;

function setDirMtimeRecursive(dir: string, mtime: Date): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      setDirMtimeRecursive(path.join(dir, entry.name), mtime);
    }
  }
  fs.utimesSync(dir, mtime, mtime);
}

function mkProjectTree(
  projectsDir: string,
  name: string,
  subDirs: string[],
  mtime: Date,
): string {
  const projectDir = path.join(projectsDir, name);
  fs.mkdirSync(projectDir, { recursive: true });
  for (const sub of subDirs) {
    fs.mkdirSync(path.join(projectDir, sub), { recursive: true });
  }
  setDirMtimeRecursive(projectDir, mtime);
  return projectDir;
}

describe('cleanupEmptyProjectDirs', () => {
  let qwenHome: string;
  let projectsDir: string;
  let externalDir: string;
  const fixedNow = Date.UTC(2026, 11, 9, 12, 0, 0);
  const oldDate = new Date(fixedNow - 3 * MS_PER_DAY);
  const recentDate = new Date(fixedNow - 2 * MS_PER_HOUR);

  beforeEach(() => {
    qwenHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-proj-cleanup-'));
    projectsDir = path.join(qwenHome, 'projects');
    externalDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-proj-cleanup-ext-'),
    );
    fs.mkdirSync(projectsDir, { recursive: true });
    vi.stubEnv('QWEN_HOME', qwenHome);
    vi.stubEnv('QWEN_RUNTIME_DIR', qwenHome);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(qwenHome, { recursive: true, force: true });
    fs.rmSync(externalDir, { recursive: true, force: true });
  });

  it('reclaims empty project directories and nested empty subdirs uniformly regardless of prefix', async () => {
    const bare = mkProjectTree(projectsDir, '-home-alice-empty', [], oldDate);
    const emptyChats = mkProjectTree(
      projectsDir,
      '-tmp-probe-123',
      ['chats'],
      oldDate,
    );
    const emptyNested = mkProjectTree(
      projectsDir,
      '-Users-bob-app',
      ['chats/archive', 'workflows/generated'],
      oldDate,
    );
    const freshEmpty = mkProjectTree(
      projectsDir,
      '-tmp-fresh-probe',
      ['chats'],
      recentDate,
    );

    const result = await cleanupEmptyProjectDirs({
      projectsDir,
      now: fixedNow,
    });

    expect(result).toEqual({
      scanned: 4,
      removed: 3,
      skipped: 1,
      errors: 0,
      completed: true,
    });
    expect(fs.existsSync(bare)).toBe(false);
    expect(fs.existsSync(emptyChats)).toBe(false);
    expect(fs.existsSync(emptyNested)).toBe(false);
    expect(fs.existsSync(freshEmpty)).toBe(true);
    expect(fs.existsSync(projectsDir)).toBe(true);
  });

  it('preserves project directories containing any file, metadata, dotfile, or empty file (and keeps sibling empty subdirs intact)', async () => {
    const withTranscript = mkProjectTree(
      projectsDir,
      '-tmp-has-chat',
      ['chats', 'workflows'],
      oldDate,
    );
    fs.writeFileSync(
      path.join(withTranscript, 'chats', 's1.jsonl'),
      '{"type":"user"}\n',
    );
    setDirMtimeRecursive(withTranscript, oldDate);

    const withMeta = mkProjectTree(
      projectsDir,
      '-home-user-meta-abcdef0123456789',
      ['memory'],
      oldDate,
    );
    fs.writeFileSync(path.join(withMeta, 'meta.json'), '{"version":1}');
    setDirMtimeRecursive(withMeta, oldDate);

    const withCursor = mkProjectTree(
      projectsDir,
      '-tmp-cursor-only',
      ['chats'],
      oldDate,
    );
    fs.writeFileSync(
      path.join(withCursor, 'session-transcript-cursor-key'),
      'k',
    );
    setDirMtimeRecursive(withCursor, oldDate);

    const withDotfile = mkProjectTree(
      projectsDir,
      '-tmp-dotfile',
      ['chats'],
      oldDate,
    );
    fs.writeFileSync(path.join(withDotfile, 'chats', '.keep'), '');
    setDirMtimeRecursive(withDotfile, oldDate);

    const strayFile = path.join(projectsDir, 'stray.txt');
    fs.writeFileSync(strayFile, 'keep');

    const result = await cleanupEmptyProjectDirs({
      projectsDir,
      now: fixedNow,
    });

    expect(result).toEqual({
      scanned: 5,
      removed: 0,
      skipped: 5,
      errors: 0,
      completed: true,
    });
    expect(fs.existsSync(path.join(withTranscript, 'workflows'))).toBe(true);
    expect(fs.existsSync(path.join(withMeta, 'memory'))).toBe(true);
    expect(fs.existsSync(path.join(withCursor, 'chats'))).toBe(true);
    expect(fs.existsSync(path.join(withDotfile, 'chats', '.keep'))).toBe(true);
    expect(fs.existsSync(strayFile)).toBe(true);
  });

  it('never follows or deletes top-level or nested symlinks', async () => {
    const externalEmpty = path.join(externalDir, 'empty-target');
    fs.mkdirSync(externalEmpty, { recursive: true });
    fs.utimesSync(externalEmpty, oldDate, oldDate);

    const topSymlink = path.join(projectsDir, '-tmp-symlink-root');
    fs.symlinkSync(externalEmpty, topSymlink);

    const withNestedSymlink = mkProjectTree(
      projectsDir,
      '-tmp-nested-symlink',
      [],
      oldDate,
    );
    fs.symlinkSync(externalEmpty, path.join(withNestedSymlink, 'chats'));
    fs.utimesSync(withNestedSymlink, oldDate, oldDate);

    const result = await cleanupEmptyProjectDirs({
      projectsDir,
      now: fixedNow,
    });

    expect(result).toEqual({
      scanned: 2,
      removed: 0,
      skipped: 2,
      errors: 0,
      completed: true,
    });
    expect(fs.lstatSync(topSymlink).isSymbolicLink()).toBe(true);
    expect(
      fs.lstatSync(path.join(withNestedSymlink, 'chats')).isSymbolicLink(),
    ).toBe(true);
    expect(fs.existsSync(externalEmpty)).toBe(true);
  });

  it('preserves a project directory when any nested empty subdirectory has a recent mtime', async () => {
    const projectDir = mkProjectTree(
      projectsDir,
      '-home-user-recent-child',
      ['chats', 'workflows'],
      oldDate,
    );
    // Keep projectDir and workflows old, but touch chats recently.
    fs.utimesSync(path.join(projectDir, 'chats'), recentDate, recentDate);
    fs.utimesSync(projectDir, oldDate, oldDate);

    const result = await cleanupEmptyProjectDirs({
      projectsDir,
      now: fixedNow,
    });

    expect(result.removed).toBe(0);
    expect(result.skipped).toBe(1);
    expect(fs.existsSync(path.join(projectDir, 'workflows'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, 'chats'))).toBe(true);
  });

  it('clamps cutoffDate to the 1-hour minimum safety floor', async () => {
    const tooFresh = mkProjectTree(
      projectsDir,
      '-tmp-30m-old',
      ['chats'],
      new Date(fixedNow - 30 * MS_PER_MINUTE),
    );
    const pastFloor = mkProjectTree(
      projectsDir,
      '-tmp-2h-old',
      ['chats'],
      new Date(fixedNow - 2 * MS_PER_HOUR),
    );

    // Caller asks for a future cutoff; hard floor must still protect < 1h dirs.
    const result = await cleanupEmptyProjectDirs({
      projectsDir,
      cutoffDate: new Date(fixedNow + MS_PER_HOUR),
      now: fixedNow,
    });

    expect(MIN_EMPTY_PROJECT_DIR_AGE_MS).toBe(MS_PER_HOUR);
    expect(DEFAULT_EMPTY_PROJECT_DIR_MAX_AGE_MS).toBe(MS_PER_DAY);
    expect(result.removed).toBe(1);
    expect(result.skipped).toBe(1);
    expect(fs.existsSync(tooFresh)).toBe(true);
    expect(fs.existsSync(pastFloor)).toBe(false);
  });

  it('protects excludeProjectDirs (including nested paths and ..-prefixed names) and excludeProjectRoots', async () => {
    const directExcluded = mkProjectTree(
      projectsDir,
      '-home-user-direct',
      ['chats'],
      oldDate,
    );
    const nestedExcluded = mkProjectTree(
      projectsDir,
      '-home-user-nested',
      ['chats'],
      oldDate,
    );
    const dotDotNamed = mkProjectTree(
      projectsDir,
      '..legit-dotdot-project',
      ['chats'],
      oldDate,
    );

    const workspaceRoot = path.join(externalDir, 'real-workspace');
    fs.mkdirSync(workspaceRoot, { recursive: true });
    const bySanitized = mkProjectTree(
      projectsDir,
      sanitizeCwd(workspaceRoot),
      ['chats'],
      oldDate,
    );
    const byProjectKey = mkProjectTree(
      projectsDir,
      getProjectKey(workspaceRoot),
      ['memory'],
      oldDate,
    );
    const reclaimable = mkProjectTree(
      projectsDir,
      '-home-user-stale',
      ['chats'],
      oldDate,
    );

    const result = await cleanupEmptyProjectDirs({
      projectsDir,
      excludeProjectDirs: [
        directExcluded,
        path.join(nestedExcluded, 'chats'),
        dotDotNamed,
      ],
      excludeProjectRoots: [workspaceRoot],
      now: fixedNow,
    });

    expect(result).toEqual({
      scanned: 6,
      removed: 1,
      skipped: 5,
      errors: 0,
      completed: true,
    });
    expect(fs.existsSync(directExcluded)).toBe(true);
    expect(fs.existsSync(nestedExcluded)).toBe(true);
    expect(fs.existsSync(dotDotNamed)).toBe(true);
    expect(fs.existsSync(bySanitized)).toBe(true);
    expect(fs.existsSync(byProjectKey)).toBe(true);
    expect(fs.existsSync(reclaimable)).toBe(false);
  });

  it('protects live sessions from session-registry by default', async () => {
    const liveWorkspace = path.join(externalDir, 'live-workspace');
    fs.mkdirSync(liveWorkspace, { recursive: true });

    const liveSanitized = mkProjectTree(
      projectsDir,
      sanitizeCwd(liveWorkspace),
      ['chats'],
      oldDate,
    );
    const liveMemory = mkProjectTree(
      projectsDir,
      getProjectKey(liveWorkspace),
      ['memory'],
      oldDate,
    );
    const deadDir = mkProjectTree(
      projectsDir,
      '-home-user-dead',
      ['chats'],
      oldDate,
    );

    const registration = await registerSession({
      sessionId: 'live-session-19600',
      cwd: liveWorkspace,
      kind: 'tui',
      slot: 'own',
    });
    expect(registration.registered).toBe(true);
    try {
      const protectedRun = await cleanupEmptyProjectDirs({
        projectsDir,
        now: fixedNow,
      });
      expect(protectedRun.removed).toBe(1);
      expect(fs.existsSync(deadDir)).toBe(false);
      expect(fs.existsSync(liveSanitized)).toBe(true);
      expect(fs.existsSync(liveMemory)).toBe(true);

      // With excludeLiveSessions: false, the same empty directories can be swept.
      const unprotectedRun = await cleanupEmptyProjectDirs({
        projectsDir,
        excludeLiveSessions: false,
        now: fixedNow,
      });
      expect(unprotectedRun.removed).toBe(2);
      expect(fs.existsSync(liveSanitized)).toBe(false);
      expect(fs.existsSync(liveMemory)).toBe(false);
    } finally {
      await unregisterSession(registration.slot);
    }
  });

  it('fails closed on subtrees deeper than the depth cap or wider than the dir cap', async () => {
    const deep = mkProjectTree(
      projectsDir,
      '-tmp-too-deep',
      ['a/b/c/d/e'],
      oldDate,
    );
    const wideSubdirs = Array.from({ length: 35 }, (_, i) => `d${i}`);
    const wide = mkProjectTree(
      projectsDir,
      '-tmp-too-wide',
      wideSubdirs,
      oldDate,
    );
    const allowedDepth = mkProjectTree(
      projectsDir,
      '-tmp-depth-4',
      ['a/b/c/d'],
      oldDate,
    );

    const result = await cleanupEmptyProjectDirs({
      projectsDir,
      now: fixedNow,
    });

    expect(result).toEqual({
      scanned: 3,
      removed: 1,
      skipped: 2,
      errors: 0,
      completed: true,
    });
    expect(fs.existsSync(deep)).toBe(true);
    expect(fs.existsSync(wide)).toBe(true);
    expect(fs.existsSync(allowedDepth)).toBe(false);
  });

  it('bounds scans with maxEntries and reports completed accurately', async () => {
    for (let i = 0; i < 5; i++) {
      mkProjectTree(projectsDir, `-tmp-batch-${i}`, ['chats'], oldDate);
    }

    const first = await cleanupEmptyProjectDirs({
      projectsDir,
      maxEntries: 3,
      now: fixedNow,
    });
    expect(first).toEqual({
      scanned: 3,
      removed: 3,
      skipped: 0,
      errors: 0,
      completed: false,
    });

    // Exact boundary: 2 remaining entries with maxEntries: 2 -> completed: true.
    const second = await cleanupEmptyProjectDirs({
      projectsDir,
      maxEntries: 2,
      now: fixedNow,
    });
    expect(second).toEqual({
      scanned: 2,
      removed: 2,
      skipped: 0,
      errors: 0,
      completed: true,
    });
    expect(fs.readdirSync(projectsDir)).toEqual([]);
  });

  it('handles AbortSignal, missing dir, non-directory root, and invalid inputs fail-closed', async () => {
    const empty = mkProjectTree(projectsDir, '-tmp-abort', ['chats'], oldDate);
    const controller = new AbortController();
    controller.abort();

    const aborted = await cleanupEmptyProjectDirs({
      projectsDir,
      signal: controller.signal,
      now: fixedNow,
    });
    expect(aborted).toEqual({
      scanned: 0,
      removed: 0,
      skipped: 0,
      errors: 0,
      completed: false,
    });
    expect(fs.existsSync(empty)).toBe(true);

    const missing = await cleanupEmptyProjectDirs({
      projectsDir: path.join(qwenHome, 'does-not-exist'),
      now: fixedNow,
    });
    expect(missing).toEqual({
      scanned: 0,
      removed: 0,
      skipped: 0,
      errors: 0,
      completed: true,
    });

    const filePath = path.join(qwenHome, 'not-a-dir');
    fs.writeFileSync(filePath, 'x');
    const notADir = await cleanupEmptyProjectDirs({
      projectsDir: filePath,
      now: fixedNow,
    });
    expect(notADir.completed).toBe(false);
    expect(notADir.errors).toBe(1);

    const badDate = await cleanupEmptyProjectDirs({
      projectsDir,
      cutoffDate: new Date(Number.NaN),
      now: fixedNow,
    });
    expect(badDate.completed).toBe(false);
    expect(badDate.errors).toBe(1);
    expect(fs.existsSync(empty)).toBe(true);

    const badLimit = await cleanupEmptyProjectDirs({
      projectsDir,
      maxEntries: 0,
      now: fixedNow,
    });
    expect(badLimit.completed).toBe(false);
    expect(badLimit.errors).toBe(1);
  });

  it('aborts removal atomically without deleting data when a concurrent writer populates the directory before rmdir', async () => {
    const raced = mkProjectTree(projectsDir, '-tmp-raced', ['chats'], oldDate);
    const racedChats = path.join(raced, 'chats');
    const racedFile = path.join(racedChats, 'concurrent.jsonl');

    const racedParent = mkProjectTree(
      projectsDir,
      '-tmp-raced-parent',
      ['chats'],
      oldDate,
    );
    const racedMeta = path.join(racedParent, 'meta.json');

    const realRmdir = fs.promises.rmdir.bind(fs.promises);
    vi.spyOn(fs.promises, 'rmdir').mockImplementation(async (target) => {
      if (String(target) === racedChats && !fs.existsSync(racedFile)) {
        fs.writeFileSync(racedFile, '{"type":"user"}\n');
      }
      if (String(target) === racedParent && !fs.existsSync(racedMeta)) {
        fs.writeFileSync(racedMeta, '{"version":1}');
      }
      return realRmdir(target);
    });

    const result = await cleanupEmptyProjectDirs({
      projectsDir,
      now: fixedNow,
    });

    expect(result).toEqual({
      scanned: 2,
      removed: 0,
      skipped: 2,
      errors: 0,
      completed: true,
    });
    expect(fs.readFileSync(racedFile, 'utf8')).toBe('{"type":"user"}\n');
    expect(fs.readFileSync(racedMeta, 'utf8')).toBe('{"version":1}');
  });

  it('fails closed and marks completed=false on non-ENOENT directory read errors', async () => {
    const unreadable = mkProjectTree(
      projectsDir,
      '-tmp-unreadable',
      ['chats'],
      oldDate,
    );
    const unreadableChats = path.join(unreadable, 'chats');

    const realReaddir = fs.promises.readdir.bind(fs.promises);
    vi.spyOn(fs.promises, 'readdir').mockImplementation(((
      target: fs.PathLike,
      options?: unknown,
    ) => {
      if (String(target) === unreadableChats) {
        const err = new Error('permission denied') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        return Promise.reject(err);
      }
      return realReaddir(target, options as never);
    }) as typeof fs.promises.readdir);

    const result = await cleanupEmptyProjectDirs({
      projectsDir,
      now: fixedNow,
    });

    expect(result).toEqual({
      scanned: 1,
      removed: 0,
      skipped: 0,
      errors: 1,
      completed: false,
    });
    expect(fs.existsSync(unreadableChats)).toBe(true);
  });
});
