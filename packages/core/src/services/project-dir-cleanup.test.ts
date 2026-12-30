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
import {
  getSessionRegistryDir,
  registerSession,
  resetRegisteredRecordPathForTest,
  unregisterSession,
} from './session-registry.js';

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
  let oldDate: Date;
  let recentDate: Date;

  beforeEach(() => {
    const now = Date.now();
    oldDate = new Date(now - 3 * MS_PER_DAY);
    recentDate = new Date(now - 2 * MS_PER_HOUR);
    qwenHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-proj-cleanup-'));
    projectsDir = path.join(qwenHome, 'projects');
    externalDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-proj-cleanup-ext-'),
    );
    fs.mkdirSync(projectsDir, { recursive: true });
    vi.stubEnv('QWEN_HOME', qwenHome);
    vi.stubEnv('QWEN_RUNTIME_DIR', qwenHome);
    resetRegisteredRecordPathForTest();
  });

  afterEach(() => {
    resetRegisteredRecordPathForTest();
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

    const result = await cleanupEmptyProjectDirs({ projectsDir });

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

    const result = await cleanupEmptyProjectDirs({ projectsDir });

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

    const result = await cleanupEmptyProjectDirs({ projectsDir });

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

  it('blocks a Dirent-says-directory to lstat-says-symlink swap before descending into external dirs', async () => {
    const externalTree = path.join(externalDir, 'external-tree');
    const externalNestedEmpty = path.join(externalTree, 'victim-empty');
    fs.mkdirSync(externalNestedEmpty, { recursive: true });
    setDirMtimeRecursive(externalTree, oldDate);

    const swapped = mkProjectTree(
      projectsDir,
      '-tmp-swapped-symlink',
      [],
      oldDate,
    );
    const swappedLink = path.join(swapped, 'chats');
    fs.symlinkSync(externalTree, swappedLink);
    // Age the symlink's own lstat mtime so only the isSymbolicLink() guard
    // (not the freshness check) blocks descending into externalTree.
    fs.lutimesSync(swappedLink, oldDate, oldDate);
    fs.utimesSync(swapped, oldDate, oldDate);

    const realReaddir = fs.promises.readdir.bind(fs.promises);
    vi.spyOn(fs.promises, 'readdir').mockImplementation(((
      target: fs.PathLike,
      options?: unknown,
    ) => {
      if (String(target) === swapped) {
        const fakeDirDirent = {
          name: 'chats',
          isDirectory: () => true,
          isSymbolicLink: () => false,
        } as unknown as fs.Dirent;
        return Promise.resolve([fakeDirDirent]);
      }
      return realReaddir(target, options as never);
    }) as typeof fs.promises.readdir);

    const result = await cleanupEmptyProjectDirs({ projectsDir });

    expect(result).toEqual({
      scanned: 1,
      removed: 0,
      skipped: 1,
      errors: 0,
      completed: true,
    });
    expect(fs.existsSync(externalNestedEmpty)).toBe(true);
    expect(fs.lstatSync(path.join(swapped, 'chats')).isSymbolicLink()).toBe(
      true,
    );
  });

  it('preserves a project directory when any nested empty subdirectory has a recent mtime', async () => {
    const projectDir = mkProjectTree(
      projectsDir,
      '-home-user-recent-child',
      ['chats', 'workflows'],
      oldDate,
    );
    fs.utimesSync(path.join(projectDir, 'chats'), recentDate, recentDate);
    fs.utimesSync(projectDir, oldDate, oldDate);

    const result = await cleanupEmptyProjectDirs({ projectsDir });

    expect(result.removed).toBe(0);
    expect(result.skipped).toBe(1);
    expect(fs.existsSync(path.join(projectDir, 'workflows'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, 'chats'))).toBe(true);
  });

  it('clamps cutoffDate to the 1-hour minimum safety floor', async () => {
    const now = Date.now();
    const tooFresh = mkProjectTree(
      projectsDir,
      '-tmp-30m-old',
      ['chats'],
      new Date(now - 30 * MS_PER_MINUTE),
    );
    const pastFloor = mkProjectTree(
      projectsDir,
      '-tmp-2h-old',
      ['chats'],
      new Date(now - 2 * MS_PER_HOUR),
    );

    const result = await cleanupEmptyProjectDirs({
      projectsDir,
      cutoffDate: new Date(now + MS_PER_HOUR),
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

  it('protects live registered sessions including worktree storage anchors (projectRoot) and releases them after unregister', async () => {
    const worktreeCwd = path.join(externalDir, 'wt-branch');
    const storageAnchor = path.join(externalDir, 'main-repo');
    fs.mkdirSync(worktreeCwd, { recursive: true });
    fs.mkdirSync(storageAnchor, { recursive: true });

    const wtSanitized = mkProjectTree(
      projectsDir,
      sanitizeCwd(worktreeCwd),
      ['chats'],
      oldDate,
    );
    const anchorSanitized = mkProjectTree(
      projectsDir,
      sanitizeCwd(storageAnchor),
      ['chats'],
      oldDate,
    );
    const anchorMemory = mkProjectTree(
      projectsDir,
      getProjectKey(storageAnchor),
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
      sessionId: 'live-worktree-19600',
      cwd: worktreeCwd,
      projectRoot: storageAnchor,
      kind: 'tui',
      slot: 'own',
    });
    expect(registration.registered).toBe(true);
    try {
      const protectedRun = await cleanupEmptyProjectDirs({ projectsDir });
      expect(protectedRun.removed).toBe(1);
      expect(fs.existsSync(deadDir)).toBe(false);
      expect(fs.existsSync(wtSanitized)).toBe(true);
      expect(fs.existsSync(anchorSanitized)).toBe(true);
      expect(fs.existsSync(anchorMemory)).toBe(true);
    } finally {
      await unregisterSession(registration.slot);
    }

    const afterUnregister = await cleanupEmptyProjectDirs({ projectsDir });
    expect(afterUnregister.removed).toBe(3);
    expect(fs.existsSync(wtSanitized)).toBe(false);
    expect(fs.existsSync(anchorSanitized)).toBe(false);
    expect(fs.existsSync(anchorMemory)).toBe(false);
  });

  it('protects foreign pidNs and foreign bootId registry records while ignoring provably dead local records', async () => {
    const regDir = getSessionRegistryDir();
    fs.mkdirSync(regDir, { recursive: true });

    const foreignNsAnchor = path.join(externalDir, 'foreign-ns-repo');
    const foreignBootAnchor = path.join(externalDir, 'foreign-boot-repo');
    const deadLocalAnchor = path.join(externalDir, 'dead-local-repo');

    const foreignNsDir = mkProjectTree(
      projectsDir,
      sanitizeCwd(foreignNsAnchor),
      ['chats'],
      oldDate,
    );
    const foreignBootDir = mkProjectTree(
      projectsDir,
      sanitizeCwd(foreignBootAnchor),
      ['chats'],
      oldDate,
    );
    const deadLocalDir = mkProjectTree(
      projectsDir,
      sanitizeCwd(deadLocalAnchor),
      ['chats'],
      oldDate,
    );

    // Register a real record briefly to learn the host's own pidNs and bootId
    // so our synthetic dead-local record matches our namespace+boot while the
    // foreign records deliberately differ.
    const probe = await registerSession({
      sessionId: 'probe-19600',
      cwd: externalDir,
      kind: 'tui',
      slot: 'own',
    });
    expect(probe.registered).toBe(true);
    const probeFile = path.join(regDir, `${process.pid}-${probe.slot}.json`);
    const probeRecord = JSON.parse(fs.readFileSync(probeFile, 'utf8')) as {
      pidNs: number | null;
      procStart: string | null;
    };
    await unregisterSession(probe.slot);

    const deadPid = 999_999_999;
    // Foreign PID namespace record (e.g. sibling container sharing $HOME).
    fs.writeFileSync(
      path.join(regDir, `${deadPid}-aaaaaaaa.json`),
      JSON.stringify({
        schemaVersion: 1,
        pid: deadPid,
        procStart: probeRecord.procStart,
        pidNs: (probeRecord.pidNs ?? 1000) + 98765,
        sessionId: 'foreign-ns',
        cwd: '/container/wt',
        projectRoot: foreignNsAnchor,
        name: 'foreign-ns',
        startedAt: Date.now(),
        qwenVersion: null,
      }),
    );
    // Foreign boot record (e.g. another machine sharing $HOME over NFS).
    fs.writeFileSync(
      path.join(regDir, `${deadPid}-bbbbbbbb.json`),
      JSON.stringify({
        schemaVersion: 1,
        pid: deadPid,
        procStart: '00000000-0000-0000-0000-000000000000:1',
        pidNs: probeRecord.pidNs,
        sessionId: 'foreign-boot',
        cwd: '/other-host/wt',
        projectRoot: foreignBootAnchor,
        name: 'foreign-boot',
        startedAt: Date.now(),
        qwenVersion: null,
      }),
    );
    // Provably dead local record (same pidNs + same bootId, non-existent PID).
    fs.writeFileSync(
      path.join(regDir, `${deadPid}-cccccccc.json`),
      JSON.stringify({
        schemaVersion: 1,
        pid: deadPid,
        procStart: probeRecord.procStart,
        pidNs: probeRecord.pidNs,
        sessionId: 'dead-local',
        cwd: deadLocalAnchor,
        projectRoot: deadLocalAnchor,
        name: 'dead-local',
        startedAt: Date.now(),
        qwenVersion: null,
      }),
    );

    const result = await cleanupEmptyProjectDirs({ projectsDir });
    expect(result).toEqual({
      scanned: 3,
      removed: 1,
      skipped: 2,
      errors: 0,
      completed: true,
    });
    expect(fs.existsSync(foreignNsDir)).toBe(true);
    expect(fs.existsSync(foreignBootDir)).toBe(true);
    expect(fs.existsSync(deadLocalDir)).toBe(false);
  });

  it('fails closed when the session registry is unreadable or holds an unsupported schema version', async () => {
    const victim = mkProjectTree(
      projectsDir,
      '-tmp-victim',
      ['chats'],
      oldDate,
    );
    const regDir = getSessionRegistryDir();

    // Non-directory registry path triggers a real kernel ENOTDIR on every OS.
    fs.writeFileSync(regDir, 'not-a-directory');
    const enotdirResult = await cleanupEmptyProjectDirs({ projectsDir });
    expect(enotdirResult).toEqual({
      scanned: 0,
      removed: 0,
      skipped: 0,
      errors: 1,
      completed: false,
    });
    expect(fs.existsSync(victim)).toBe(true);
    fs.unlinkSync(regDir);

    // Real kernel EACCES on non-root POSIX hosts (registry dir + per-record file).
    fs.mkdirSync(regDir, { recursive: true });
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      fs.chmodSync(regDir, 0o000);
      try {
        const eaccesResult = await cleanupEmptyProjectDirs({ projectsDir });
        expect(eaccesResult).toEqual({
          scanned: 0,
          removed: 0,
          skipped: 0,
          errors: 1,
          completed: false,
        });
        expect(fs.existsSync(victim)).toBe(true);
      } finally {
        fs.chmodSync(regDir, 0o700);
      }

      // Per-record read-error: an intact live-looking record file chmod'd 000
      // must fail closed rather than silently dropping the session's exclusion.
      const unreadableRecord = path.join(
        regDir,
        `${process.pid}-deadbeef.json`,
      );
      fs.writeFileSync(
        unreadableRecord,
        JSON.stringify({
          schemaVersion: 1,
          pid: process.pid,
          procStart: null,
          pidNs: null,
          sessionId: 'unreadable-live',
          cwd: '/some/live/repo',
          projectRoot: '/some/live/repo',
          name: 'unreadable-live',
          startedAt: Date.now(),
          qwenVersion: null,
        }),
      );
      fs.chmodSync(unreadableRecord, 0o000);
      try {
        const recordReadErrResult = await cleanupEmptyProjectDirs({
          projectsDir,
        });
        expect(recordReadErrResult).toEqual({
          scanned: 0,
          removed: 0,
          skipped: 0,
          errors: 1,
          completed: false,
        });
        expect(fs.existsSync(victim)).toBe(true);
      } finally {
        fs.chmodSync(unreadableRecord, 0o600);
        fs.unlinkSync(unreadableRecord);
      }
    }

    // Present-but-corrupt record (torn JSON) also fails closed.
    const corruptRecord = path.join(regDir, '555555.json');
    fs.writeFileSync(corruptRecord, '{"schemaVersion":1,"pid":');
    const corruptResult = await cleanupEmptyProjectDirs({ projectsDir });
    expect(corruptResult).toEqual({
      scanned: 0,
      removed: 0,
      skipped: 0,
      errors: 1,
      completed: false,
    });
    expect(fs.existsSync(victim)).toBe(true);
    fs.unlinkSync(corruptRecord);

    // Unsupported newer schema record also fails closed.
    fs.writeFileSync(
      path.join(regDir, '424242.json'),
      JSON.stringify({ schemaVersion: 999, pid: 424242 }),
    );
    const newerSchemaResult = await cleanupEmptyProjectDirs({ projectsDir });
    expect(newerSchemaResult).toEqual({
      scanned: 0,
      removed: 0,
      skipped: 0,
      errors: 1,
      completed: false,
    });
    expect(fs.existsSync(victim)).toBe(true);
  });

  it('aborts bottom-up rmdir if an intermediate directory is swapped for a symlink after scan', async () => {
    const externalTree = path.join(externalDir, 'external-parent');
    const externalVictim = path.join(externalTree, 'archive');
    fs.mkdirSync(externalVictim, { recursive: true });
    setDirMtimeRecursive(externalTree, oldDate);

    const projectDir = mkProjectTree(
      projectsDir,
      '-tmp-intermediate-swap',
      ['chats/archive'],
      oldDate,
    );
    const chatsDir = path.join(projectDir, 'chats');
    const archiveDir = path.join(chatsDir, 'archive');

    // Immediately after readdir(chats/archive) finishes inside the scan,
    // replace the intermediate chats/ dir with a symlink to externalTree so
    // removeEmptyDirsBottomUp sees postOrderDirs=['.../chats/archive', ...].
    const realReaddir = fs.promises.readdir.bind(fs.promises);
    let swapped = false;
    vi.spyOn(fs.promises, 'readdir').mockImplementation((async (
      target: fs.PathLike,
      options?: unknown,
    ) => {
      const entries = await realReaddir(target, options as never);
      if (!swapped && String(target) === archiveDir) {
        swapped = true;
        fs.rmSync(chatsDir, { recursive: true, force: true });
        fs.symlinkSync(externalTree, chatsDir);
      }
      return entries;
    }) as typeof fs.promises.readdir);

    const result = await cleanupEmptyProjectDirs({ projectsDir });

    expect(swapped).toBe(true);
    expect(result).toEqual({
      scanned: 1,
      removed: 0,
      skipped: 1,
      errors: 0,
      completed: true,
    });
    expect(fs.existsSync(externalVictim)).toBe(true);
    expect(fs.lstatSync(chatsDir).isSymbolicLink()).toBe(true);
  });

  it('rejects an intermediate symlink that stays inside projectsDir, where realpath containment still passes', async () => {
    // Decoy lives INSIDE the managed root and holds a file, so it is preserved
    // as non-empty and its empty archive/ subdir must survive too. Because the
    // swap target resolves inside projectsDir, the realpath parent-containment
    // clause passes and only the per-component symlink check can reject it.
    const decoy = mkProjectTree(
      projectsDir,
      '-home-decoy-with-file',
      ['archive'],
      oldDate,
    );
    fs.writeFileSync(path.join(decoy, 'keep.jsonl'), '{"type":"user"}\n');
    setDirMtimeRecursive(decoy, oldDate);
    const decoyArchive = path.join(decoy, 'archive');

    const projectDir = mkProjectTree(
      projectsDir,
      '-tmp-inside-root-swap',
      ['chats/archive'],
      oldDate,
    );
    const chatsDir = path.join(projectDir, 'chats');
    const archiveDir = path.join(chatsDir, 'archive');

    const realReaddir = fs.promises.readdir.bind(fs.promises);
    let swapped = false;
    vi.spyOn(fs.promises, 'readdir').mockImplementation((async (
      target: fs.PathLike,
      options?: unknown,
    ) => {
      const entries = await realReaddir(target, options as never);
      if (!swapped && String(target) === archiveDir) {
        swapped = true;
        fs.rmSync(chatsDir, { recursive: true, force: true });
        fs.symlinkSync(decoy, chatsDir);
      }
      return entries;
    }) as typeof fs.promises.readdir);

    const result = await cleanupEmptyProjectDirs({ projectsDir });

    expect(swapped).toBe(true);
    expect(result).toEqual({
      scanned: 2,
      removed: 0,
      skipped: 2,
      errors: 0,
      completed: true,
    });
    expect(fs.existsSync(decoyArchive)).toBe(true);
    expect(fs.existsSync(path.join(decoy, 'keep.jsonl'))).toBe(true);
    expect(fs.lstatSync(chatsDir).isSymbolicLink()).toBe(true);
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

    const result = await cleanupEmptyProjectDirs({ projectsDir });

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

  it('handles missing dir, non-directory root, and invalid cutoffDate fail-closed', async () => {
    const empty = mkProjectTree(projectsDir, '-tmp-keep', ['chats'], oldDate);

    const missing = await cleanupEmptyProjectDirs({
      projectsDir: path.join(qwenHome, 'does-not-exist'),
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
    const notADir = await cleanupEmptyProjectDirs({ projectsDir: filePath });
    expect(notADir.completed).toBe(false);
    expect(notADir.errors).toBe(1);

    const badDate = await cleanupEmptyProjectDirs({
      projectsDir,
      cutoffDate: new Date(Number.NaN),
    });
    expect(badDate.completed).toBe(false);
    expect(badDate.errors).toBe(1);
    expect(fs.existsSync(empty)).toBe(true);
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

    const result = await cleanupEmptyProjectDirs({ projectsDir });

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

  it('keeps an unreadable per-entry subdir, reclaims healthy siblings, and still completes the pass', async () => {
    const unreadable = mkProjectTree(
      projectsDir,
      '-tmp-unreadable',
      ['chats'],
      oldDate,
    );
    const unreadableChats = path.join(unreadable, 'chats');
    const healthy = mkProjectTree(
      projectsDir,
      '-tmp-healthy',
      ['chats'],
      oldDate,
    );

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

    const result = await cleanupEmptyProjectDirs({ projectsDir });

    expect(result).toEqual({
      scanned: 2,
      removed: 1,
      skipped: 0,
      errors: 1,
      completed: true,
    });
    expect(fs.existsSync(unreadableChats)).toBe(true);
    expect(fs.existsSync(healthy)).toBe(false);
  });

  it('stops before inspecting or removing anything after an AbortSignal is raised', async () => {
    const oldEmpty = mkProjectTree(projectsDir, 'old-empty', [], oldDate);
    const abort = new AbortController();
    abort.abort();

    const result = await cleanupEmptyProjectDirs({
      projectsDir,
      cutoffDate: oldDate,
      signal: abort.signal,
    });

    expect(result).toEqual({
      scanned: 0,
      removed: 0,
      skipped: 0,
      errors: 0,
      completed: false,
    });
    expect(fs.existsSync(oldEmpty)).toBe(true);
  });

  it('stops mid-sweep when the signal is raised while a project subtree is being inspected', async () => {
    // A single entry keeps the sweep single-worker, so the abort lands inside
    // that entry's inspection and the post-inspect guard is the only thing
    // standing between the completed inspection and the removal.
    const tree = mkProjectTree(projectsDir, 'old-empty', [], oldDate);
    const abort = new AbortController();
    const realLstat = fs.promises.lstat;
    vi.spyOn(fs.promises, 'lstat').mockImplementation((async (
      p: string,
      opts: unknown,
    ) => {
      if (p !== projectsDir && p.startsWith(`${projectsDir}${path.sep}`)) {
        abort.abort();
      }
      return realLstat(p, opts as never);
    }) as never);

    const result = await cleanupEmptyProjectDirs({
      projectsDir,
      // Newer than the tree's mtime: an equal cutoff makes inspect return
      // 'skip', which would hide the post-inspect guard entirely.
      cutoffDate: new Date(oldDate.getTime() + MS_PER_HOUR),
      signal: abort.signal,
    });

    expect(result.completed).toBe(false);
    expect(result.scanned).toBe(1);
    expect(result.removed).toBe(0);
    expect(fs.existsSync(tree)).toBe(true);
  });

  it('returns completed=false when aborted while opendir reports ENOENT', async () => {
    const missingDir = path.join(path.dirname(projectsDir), 'missing-projects');
    const abort = new AbortController();
    const realOpendir = fs.promises.opendir;
    vi.spyOn(fs.promises, 'opendir').mockImplementationOnce(async (p, opts) => {
      abort.abort();
      return realOpendir(p, opts);
    });

    const result = await cleanupEmptyProjectDirs({
      projectsDir: missingDir,
      cutoffDate: oldDate,
      signal: abort.signal,
    });

    expect(result).toEqual({
      scanned: 0,
      removed: 0,
      skipped: 0,
      errors: 0,
      completed: false,
    });
  });

  it('fails closed with zero removals when the managed root cannot be resolved', async () => {
    const victim = mkProjectTree(
      projectsDir,
      '-tmp-unresolvable-root',
      ['chats'],
      oldDate,
    );
    const realRealpath = fs.promises.realpath.bind(fs.promises);
    vi.spyOn(fs.promises, 'realpath').mockImplementation((async (
      target: fs.PathLike,
      ...rest: unknown[]
    ) => {
      if (String(target) === projectsDir) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return realRealpath(target, ...(rest as []));
    }) as typeof fs.promises.realpath);

    const result = await cleanupEmptyProjectDirs({ projectsDir });

    expect(result.removed).toBe(0);
    expect(result.errors).toBeGreaterThan(0);
    expect(result.completed).toBe(false);
    expect(fs.existsSync(victim)).toBe(true);
  });
});
