/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';
import { cleanupOldToolResults } from './toolResultCleanup.js';

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;

function sha256(seed: string): string {
  return crypto.createHash('sha256').update(seed).digest('hex');
}

describe('cleanupOldToolResults', () => {
  let globalTempDir: string;
  let externalDir: string;
  let oldDate: Date;
  let freshDate: Date;

  beforeEach(() => {
    const now = Date.now();
    oldDate = new Date(now - 3 * MS_PER_DAY);
    freshDate = new Date(now - 2 * MS_PER_HOUR);
    globalTempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-tool-cleanup-'),
    );
    externalDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-tool-cleanup-ext-'),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(globalTempDir, { recursive: true, force: true });
    fs.rmSync(externalDir, { recursive: true, force: true });
  });

  it('tracks bytesFreed and reclaims hash dirs emptied by expired tool-result and legacy output cleanup', async () => {
    // Real-write timeline: create tool-results/ via mkdir + writeFile, then
    // uniformly age the written file and its parent dirs past 24h as if 24h
    // elapsed with no further writes.
    const toolHash = sha256('expired-tool-result');
    const toolProjectDir = path.join(globalTempDir, toolHash);
    const toolResultsDir = path.join(toolProjectDir, 'tool-results');
    await fs.promises.mkdir(toolResultsDir, { recursive: true });
    const expiredToolFile = path.join(toolResultsDir, 'call_1.txt');
    await fs.promises.writeFile(expiredToolFile, 'a'.repeat(4096), 'utf8');
    await fs.promises.utimes(expiredToolFile, oldDate, oldDate);
    await fs.promises.utimes(toolResultsDir, oldDate, oldDate);
    await fs.promises.utimes(toolProjectDir, oldDate, oldDate);

    const legacyHash = sha256('expired-legacy-output');
    const legacyProjectDir = path.join(globalTempDir, legacyHash);
    await fs.promises.mkdir(legacyProjectDir, { recursive: true });
    const expiredLegacy = path.join(legacyProjectDir, 'cmd.output');
    await fs.promises.writeFile(expiredLegacy, 'b'.repeat(2048), 'utf8');
    await fs.promises.utimes(expiredLegacy, oldDate, oldDate);
    await fs.promises.utimes(legacyProjectDir, oldDate, oldDate);

    const result = await cleanupOldToolResults(globalTempDir, MS_PER_DAY);

    expect(result).toEqual({
      filesDeleted: 2,
      bytesFreed: 6144,
      dirsRemoved: 2,
      errors: 0,
    });
    expect(fs.existsSync(toolResultsDir)).toBe(false);
    expect(fs.existsSync(toolProjectDir)).toBe(false);
    expect(fs.existsSync(legacyProjectDir)).toBe(false);
  });

  it('reclaims pre-existing old empty 64-hex hash dirs while preserving fresh and non-hash dirs', async () => {
    const oldEmptyHash = sha256('old-empty-hash');
    const oldEmptyDir = path.join(globalTempDir, oldEmptyHash);
    const oldEmptyTr = path.join(oldEmptyDir, 'tool-results');
    fs.mkdirSync(oldEmptyTr, { recursive: true });
    fs.utimesSync(oldEmptyTr, oldDate, oldDate);
    fs.utimesSync(oldEmptyDir, oldDate, oldDate);

    const oldBareHash = sha256('old-bare-hash');
    const oldBareDir = path.join(globalTempDir, oldBareHash);
    fs.mkdirSync(oldBareDir, { recursive: true });
    fs.utimesSync(oldBareDir, oldDate, oldDate);

    const freshEmptyHash = sha256('fresh-empty-hash');
    const freshEmptyDir = path.join(globalTempDir, freshEmptyHash);
    fs.mkdirSync(freshEmptyDir, { recursive: true });
    fs.utimesSync(freshEmptyDir, freshDate, freshDate);

    // Old parent hash dir containing a fresh empty tool-results/ dir must be preserved.
    const oldParentFreshChildHash = sha256('old-parent-fresh-child');
    const oldParentFreshChildDir = path.join(
      globalTempDir,
      oldParentFreshChildHash,
    );
    const freshChildTr = path.join(oldParentFreshChildDir, 'tool-results');
    fs.mkdirSync(freshChildTr, { recursive: true });
    fs.utimesSync(freshChildTr, freshDate, freshDate);
    fs.utimesSync(oldParentFreshChildDir, oldDate, oldDate);

    // Non-hash dirs under ~/.qwen/tmp must never be removed even when old & empty.
    const clipboardDir = path.join(globalTempDir, 'clipboard');
    const watchDir = path.join(globalTempDir, 'gh-pr-watch');
    fs.mkdirSync(clipboardDir, { recursive: true });
    fs.mkdirSync(watchDir, { recursive: true });
    fs.utimesSync(clipboardDir, oldDate, oldDate);
    fs.utimesSync(watchDir, oldDate, oldDate);

    const result = await cleanupOldToolResults(globalTempDir, MS_PER_DAY);

    expect(result).toEqual({
      filesDeleted: 0,
      bytesFreed: 0,
      dirsRemoved: 2,
      errors: 0,
    });
    expect(fs.existsSync(oldEmptyDir)).toBe(false);
    expect(fs.existsSync(oldBareDir)).toBe(false);
    expect(fs.existsSync(freshEmptyDir)).toBe(true);
    expect(fs.existsSync(freshChildTr)).toBe(true);
    expect(fs.existsSync(clipboardDir)).toBe(true);
    expect(fs.existsSync(watchDir)).toBe(true);
  });

  it('preserves hash dirs that still hold checkpoints, shell_history, fresh files, or fresh parent mtime', async () => {
    const withCheckpointsHash = sha256('has-checkpoints');
    const withCheckpointsDir = path.join(globalTempDir, withCheckpointsHash);
    fs.mkdirSync(path.join(withCheckpointsDir, 'checkpoints'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(withCheckpointsDir, 'tool-results'), {
      recursive: true,
    });
    const expiredInCheckpoints = path.join(
      withCheckpointsDir,
      'tool-results',
      'old.txt',
    );
    fs.writeFileSync(expiredInCheckpoints, 'c'.repeat(512));
    fs.utimesSync(expiredInCheckpoints, oldDate, oldDate);
    fs.utimesSync(
      path.join(withCheckpointsDir, 'tool-results'),
      oldDate,
      oldDate,
    );
    fs.utimesSync(withCheckpointsDir, oldDate, oldDate);

    // Isolated <hash>/shell_history regular file must keep both file and dir.
    const withShellHistoryHash = sha256('has-shell-history');
    const withShellHistoryDir = path.join(globalTempDir, withShellHistoryHash);
    fs.mkdirSync(withShellHistoryDir, { recursive: true });
    const shellHistoryFile = path.join(withShellHistoryDir, 'shell_history');
    fs.writeFileSync(shellHistoryFile, 'ls -la\n');
    fs.utimesSync(shellHistoryFile, oldDate, oldDate);
    fs.utimesSync(withShellHistoryDir, oldDate, oldDate);

    const withFreshFileHash = sha256('has-fresh-file');
    const withFreshFileDir = path.join(globalTempDir, withFreshFileHash);
    fs.mkdirSync(path.join(withFreshFileDir, 'tool-results'), {
      recursive: true,
    });
    const freshFile = path.join(withFreshFileDir, 'tool-results', 'recent.txt');
    fs.writeFileSync(freshFile, 'keep-me');
    fs.utimesSync(freshFile, freshDate, freshDate);
    fs.utimesSync(withFreshFileDir, oldDate, oldDate);

    // Fresh hash dir containing a backdated expired file: delete the file,
    // track bytesFreed, and keep the fresh directory itself intact.
    const freshParentOldFileHash = sha256('fresh-parent-old-file');
    const freshParentDir = path.join(globalTempDir, freshParentOldFileHash);
    fs.mkdirSync(freshParentDir, { recursive: true });
    const backdatedOutput = path.join(freshParentDir, 'copied.output');
    fs.writeFileSync(backdatedOutput, 'd'.repeat(256));
    fs.utimesSync(backdatedOutput, oldDate, oldDate);
    fs.utimesSync(freshParentDir, freshDate, freshDate);

    const result = await cleanupOldToolResults(globalTempDir, MS_PER_DAY);

    expect(result).toEqual({
      filesDeleted: 2,
      bytesFreed: 768,
      dirsRemoved: 0,
      errors: 0,
    });
    expect(fs.existsSync(path.join(withCheckpointsDir, 'tool-results'))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(withCheckpointsDir, 'checkpoints'))).toBe(
      true,
    );
    expect(fs.existsSync(shellHistoryFile)).toBe(true);
    expect(fs.existsSync(withShellHistoryDir)).toBe(true);
    expect(fs.existsSync(freshFile)).toBe(true);
    expect(fs.existsSync(backdatedOutput)).toBe(false);
    expect(fs.existsSync(freshParentDir)).toBe(true);
  });

  it('never follows symlinked hash dirs or symlinked tool-results dirs and fails closed on invalid maxAgeMs', async () => {
    const targetDir = path.join(externalDir, 'victim');
    fs.mkdirSync(targetDir, { recursive: true });
    const victimFile = path.join(targetDir, 'precious.txt');
    fs.writeFileSync(victimFile, 'do-not-delete');
    fs.utimesSync(victimFile, oldDate, oldDate);
    fs.utimesSync(targetDir, oldDate, oldDate);

    const symlinkHashDir = path.join(globalTempDir, sha256('symlink-hash'));
    fs.mkdirSync(symlinkHashDir, { recursive: true });
    fs.symlinkSync(targetDir, path.join(symlinkHashDir, 'tool-results'));
    fs.utimesSync(symlinkHashDir, oldDate, oldDate);

    const topSymlink = path.join(globalTempDir, sha256('top-symlink'));
    fs.symlinkSync(targetDir, topSymlink);

    const res = await cleanupOldToolResults(globalTempDir, MS_PER_DAY);
    expect(res).toEqual({
      filesDeleted: 0,
      bytesFreed: 0,
      dirsRemoved: 0,
      errors: 0,
    });
    expect(fs.existsSync(victimFile)).toBe(true);
    expect(fs.lstatSync(topSymlink).isSymbolicLink()).toBe(true);

    // Plant a real expired regular file before invalid maxAgeMs calls so
    // removing the finite/non-negative guard would unlink it and turn red.
    const realHashDir = path.join(globalTempDir, sha256('invalid-max-age'));
    const realTrDir = path.join(realHashDir, 'tool-results');
    fs.mkdirSync(realTrDir, { recursive: true });
    const realExpiredFile = path.join(realTrDir, 'expired.txt');
    fs.writeFileSync(realExpiredFile, 'must-survive');
    fs.utimesSync(realExpiredFile, oldDate, oldDate);
    fs.utimesSync(realTrDir, oldDate, oldDate);
    fs.utimesSync(realHashDir, oldDate, oldDate);

    for (const invalidMaxAge of [Number.NaN, -1]) {
      const invalidRes = await cleanupOldToolResults(
        globalTempDir,
        invalidMaxAge,
      );
      expect(invalidRes).toEqual({
        filesDeleted: 0,
        bytesFreed: 0,
        dirsRemoved: 0,
        errors: 0,
      });
      expect(fs.existsSync(realExpiredFile)).toBe(true);
      expect(fs.existsSync(realHashDir)).toBe(true);
    }
  });

  it('aborts rmdir if the project hash directory is swapped for a symlink before tool-results removal', async () => {
    const externalParent = path.join(externalDir, 'external-hash');
    const externalToolResults = path.join(externalParent, 'tool-results');
    fs.mkdirSync(externalToolResults, { recursive: true });
    fs.utimesSync(externalToolResults, oldDate, oldDate);
    fs.utimesSync(externalParent, oldDate, oldDate);

    const hashDir = path.join(globalTempDir, sha256('swapped-hash-dir'));
    const toolResultsDir = path.join(hashDir, 'tool-results');
    fs.mkdirSync(toolResultsDir, { recursive: true });
    fs.utimesSync(toolResultsDir, oldDate, oldDate);
    fs.utimesSync(hashDir, oldDate, oldDate);

    // Swap hashDir for a symlink right after cleanupLegacyOutputFiles reads it,
    // immediately before tryRemoveEmptyDir(toolResultsDir) executes.
    const realReaddir = fs.promises.readdir.bind(fs.promises);
    let swapped = false;
    vi.spyOn(fs.promises, 'readdir').mockImplementation((async (
      target: fs.PathLike,
      options?: unknown,
    ) => {
      const entries = await realReaddir(target, options as never);
      if (!swapped && String(target) === hashDir) {
        swapped = true;
        fs.rmSync(hashDir, { recursive: true, force: true });
        fs.symlinkSync(externalParent, hashDir);
      }
      return entries;
    }) as typeof fs.promises.readdir);

    const res = await cleanupOldToolResults(globalTempDir, MS_PER_DAY);

    expect(swapped).toBe(true);
    expect(res).toEqual({
      filesDeleted: 0,
      bytesFreed: 0,
      dirsRemoved: 0,
      errors: 0,
    });
    expect(fs.existsSync(externalToolResults)).toBe(true);
    expect(fs.lstatSync(hashDir).isSymbolicLink()).toBe(true);
  });

  it('counts expired files, bytes, and empty hash dirs in dryRun mode without deleting them', async () => {
    const hashDir = path.join(globalTempDir, sha256('dryrun-hash-dir'));
    const toolResultsDir = path.join(hashDir, 'tool-results');
    fs.mkdirSync(toolResultsDir, { recursive: true });
    const oldFile = path.join(toolResultsDir, 'call-1.txt');
    fs.writeFileSync(oldFile, 'hello-world-bytes');
    fs.utimesSync(oldFile, oldDate, oldDate);
    fs.utimesSync(toolResultsDir, oldDate, oldDate);
    fs.utimesSync(hashDir, oldDate, oldDate);

    const preview = await cleanupOldToolResults(globalTempDir, MS_PER_DAY, {
      dryRun: true,
    });
    expect(preview).toEqual({
      filesDeleted: 1,
      bytesFreed: Buffer.byteLength('hello-world-bytes'),
      dirsRemoved: 1,
      errors: 0,
    });
    expect(fs.existsSync(oldFile)).toBe(true);
    expect(fs.existsSync(hashDir)).toBe(true);
  });

  it('reports an incomplete error when the temp root cannot be scanned (non-ENOENT)', async () => {
    const blockedRoot = path.join(externalDir, 'not-a-dir');
    fs.writeFileSync(blockedRoot, 'file');
    const res = await cleanupOldToolResults(blockedRoot, MS_PER_DAY);
    expect(res).toEqual({
      filesDeleted: 0,
      bytesFreed: 0,
      dirsRemoved: 0,
      errors: 1,
      completed: false,
    });
  });
});

describe('cleanupOldToolResults subtree enumeration failures', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-tool-subtree-')),
    );
  });

  afterEach(() => {
    for (const entry of fs.readdirSync(tempDir)) {
      const project = path.join(tempDir, entry);
      try {
        fs.chmodSync(project, 0o700);
        const results = path.join(project, 'tool-results');
        if (fs.existsSync(results)) fs.chmodSync(results, 0o700);
      } catch {
        // Best-effort restore so the temp tree can be removed.
      }
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it.skipIf(!arePermissionBitsEnforced())(
    'reports an unreadable tool-results subtree instead of certifying zero',
    async () => {
      const project = path.join(tempDir, sha256('unreadable-results'));
      const results = path.join(project, 'tool-results');
      fs.mkdirSync(results, { recursive: true });
      fs.writeFileSync(path.join(results, 'call_1.txt'), 'x');
      fs.chmodSync(results, 0o000);
      const res = await cleanupOldToolResults(tempDir, MS_PER_DAY);
      expect(res.filesDeleted).toBe(0);
      expect(res.errors).toBeGreaterThan(0);
      expect(res.completed).toBe(false);
      fs.chmodSync(results, 0o700);
      const after = await cleanupOldToolResults(tempDir, MS_PER_DAY);
      expect(after.completed).toBeUndefined();
    },
  );

  it.skipIf(!arePermissionBitsEnforced())(
    'reports an unreadable project directory (legacy-output door) as an error',
    async () => {
      const project = path.join(tempDir, sha256('unreadable-project'));
      fs.mkdirSync(path.join(project, 'tool-results'), { recursive: true });
      fs.chmodSync(project, 0o000);
      const res = await cleanupOldToolResults(tempDir, MS_PER_DAY);
      expect(res.filesDeleted).toBe(0);
      expect(res.errors).toBeGreaterThan(0);
      fs.chmodSync(project, 0o700);
    },
  );

  it('fails closed with zero deletions when the temp root cannot be resolved', async () => {
    const project = path.join(tempDir, sha256('unresolvable-temp-root'));
    const toolResults = path.join(project, 'tool-results');
    fs.mkdirSync(toolResults, { recursive: true });
    const expired = path.join(toolResults, 'expired.txt');
    fs.writeFileSync(expired, 'x'.repeat(512));
    const old = new Date(Date.now() - 5 * MS_PER_DAY);
    fs.utimesSync(expired, old, old);
    fs.utimesSync(toolResults, old, old);
    fs.utimesSync(project, old, old);

    const realRealpath = fs.promises.realpath.bind(fs.promises);
    vi.spyOn(fs.promises, 'realpath').mockImplementation((async (
      target: fs.PathLike,
      ...rest: unknown[]
    ) => {
      if (String(target) === tempDir) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return realRealpath(target, ...(rest as []));
    }) as typeof fs.promises.realpath);

    const res = await cleanupOldToolResults(tempDir, MS_PER_DAY);

    expect(res.filesDeleted).toBe(0);
    expect(res.dirsRemoved).toBe(0);
    expect(res.errors).toBeGreaterThan(0);
    expect(res.completed).toBe(false);
    expect(fs.existsSync(expired)).toBe(true);
    expect(fs.existsSync(project)).toBe(true);
  });
});
