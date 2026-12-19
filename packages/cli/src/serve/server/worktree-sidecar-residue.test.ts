/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A crash between `createWorktreeSession`'s link and unlink leaves a complete,
 * fsync'd sidecar at nlink === 2. Every daemon decision that reads a sidecar
 * must treat that residue as the valid record it is, while still refusing
 * symlinks, non-regular files and genuinely corrupt content.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { arePermissionBitsEnforced } from '@qwen-code/serve/support/test-utils/permission-bits.js';
import {
  makeRetainedSession,
  makeRetentionRepo,
  type RetentionTestRuntime,
} from '../../test-utils/worktree-session-retention-fixtures.js';
import {
  buildWorktreeSidecarIndex,
  readSidecarForDaemonDecision,
} from './worktree-sidecar-index.js';
import {
  executeWorktreeCleanup,
  preclassifyWorktreeCleanup,
  verifyWorktreeCleanupOwnership,
  withWorktreeArchiveMove,
} from './worktree-orphan-cleanup.js';

function linkResidue(sidecarPath: string): string {
  const staged = `${sidecarPath}.deadbeef.tmp`;
  fs.linkSync(sidecarPath, staged);
  expect(fs.statSync(sidecarPath).nlink).toBe(2);
  return staged;
}

describe('benign sidecar crash residue', () => {
  let root: string;
  let base: RetentionTestRuntime;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-sidecar-residue-'));
    base = makeRetentionRepo(root, 'residue');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('reads the residue as the valid record it is', async () => {
    const retained = await makeRetainedSession(base, { slug: 'helper' });
    linkResidue(retained.sidecarPath);
    const record = await readSidecarForDaemonDecision(retained.sidecarPath);
    expect(record.state).toBe('valid');
    expect(record.state === 'valid' && record.session).toEqual(
      retained.sidecar,
    );
  });

  it('still refuses symlinks, directories and corrupt content at nlink 2', async () => {
    const retained = await makeRetainedSession(base, { slug: 'unsafe' });
    const dir = path.dirname(retained.sidecarPath);

    const symlink = path.join(dir, 'symlink.worktree.json');
    fs.symlinkSync(retained.sidecarPath, symlink);
    await expect(readSidecarForDaemonDecision(symlink)).resolves.toEqual({
      state: 'invalid',
      reason: 'unsafe sidecar file type',
    });

    const directory = path.join(dir, 'directory.worktree.json');
    fs.mkdirSync(directory);
    await expect(readSidecarForDaemonDecision(directory)).resolves.toEqual({
      state: 'invalid',
      reason: 'unsafe sidecar file type',
    });

    const corrupt = path.join(dir, 'corrupt.worktree.json');
    fs.writeFileSync(corrupt, '{not-json');
    linkResidue(corrupt);
    // The strict nlink gate fires before any parse, so the named reason stays
    // the unsafe-type one; the lenient fallback must still refuse the content
    // rather than report the record as missing or valid.
    await expect(readSidecarForDaemonDecision(corrupt)).resolves.toMatchObject({
      state: 'invalid',
    });
  });

  it.skipIf(!arePermissionBitsEnforced())(
    'contains an unreadable residue as a named invalid record instead of throwing',
    async () => {
      const retained = await makeRetainedSession(base, { slug: 'unreadable' });
      linkResidue(retained.sidecarPath);
      fs.chmodSync(retained.sidecarPath, 0o000);
      try {
        const record = await readSidecarForDaemonDecision(retained.sidecarPath);
        expect(record.state).toBe('invalid');
        expect(record.state === 'invalid' && record.reason).toMatch(/EACCES/);
      } finally {
        fs.chmodSync(retained.sidecarPath, 0o600);
      }
    },
  );

  it('reports a vanished sidecar as missing', async () => {
    const retained = await makeRetainedSession(base, { slug: 'missing' });
    fs.rmSync(retained.sidecarPath);
    await expect(
      readSidecarForDaemonDecision(retained.sidecarPath),
    ).resolves.toEqual({ state: 'missing' });
  });

  it('reclaims a checkout whose sidecar is a residue, and preserves a symlink', async () => {
    const retained = await makeRetainedSession(base, {
      slug: 'reclaim',
      dirty: true,
    });
    linkResidue(retained.sidecarPath);
    const plan = await preclassifyWorktreeCleanup(
      base.service,
      retained.id,
      base.repo,
    );
    expect(plan).toBeDefined();
    await expect(
      verifyWorktreeCleanupOwnership(plan!, () => false),
    ).resolves.toEqual({ ok: true });
    const outcome = await executeWorktreeCleanup(plan!);
    expect(outcome.removed).toBe(true);
    expect(fs.existsSync(retained.worktreePath)).toBe(false);

    const symlinked = await makeRetainedSession(base, {
      slug: 'symlinked',
      dirty: true,
    });
    fs.rmSync(symlinked.sidecarPath);
    fs.symlinkSync(retained.sidecarPath, symlinked.sidecarPath);
    await expect(
      preclassifyWorktreeCleanup(base.service, symlinked.id, base.repo),
    ).resolves.toBeUndefined();
    expect(fs.existsSync(symlinked.worktreePath)).toBe(true);
  });

  it('keeps the archive lock fail-closed on a residue and on a symlink', async () => {
    // The archive lock is a record mutation, not a reclamation decision: its
    // committed contract refuses an unsafe sidecar instead of proceeding, so
    // it deliberately does not share the residue tolerance.
    const retained = await makeRetainedSession(base, { slug: 'move' });
    linkResidue(retained.sidecarPath);
    let moved = 0;
    const move = async () => {
      moved += 1;
    };
    await expect(
      withWorktreeArchiveMove(base.service, retained.id, 'active', move),
    ).rejects.toThrow(
      'Could not read worktree sidecar for archive lock: unsafe sidecar file type',
    );
    expect(moved).toBe(0);

    const symlinked = await makeRetainedSession(base, { slug: 'move-symlink' });
    fs.rmSync(symlinked.sidecarPath);
    fs.symlinkSync(retained.sidecarPath, symlinked.sidecarPath);
    await expect(
      withWorktreeArchiveMove(base.service, symlinked.id, 'active', move),
    ).rejects.toThrow(
      'Could not read worktree sidecar for archive lock: unsafe sidecar file type',
    );
    expect(moved).toBe(0);
  });

  it('indexes a residue as a readable sibling rather than an invalid file', async () => {
    const retained = await makeRetainedSession(base, { slug: 'index' });
    linkResidue(retained.sidecarPath);
    const dir = path.dirname(retained.sidecarPath);
    const index = await buildWorktreeSidecarIndex([dir]);
    expect(index.invalidFiles.size).toBe(0);
    expect(index.scanErrors.size).toBe(0);
    expect(
      index.byLockKey.get(fs.realpathSync(retained.worktreePath)),
    ).toHaveLength(1);
  });

  it('keeps the post-delete refusal reason faithful to a reappeared residue (R9-3)', async () => {
    const retained = await makeRetainedSession(base, {
      slug: 'post-delete-residue',
      dirty: true,
    });
    const plan = await preclassifyWorktreeCleanup(
      base.service,
      retained.id,
      base.repo,
    );
    expect(plan).toBeDefined();
    // The caller unlinked its own sidecar; a racing publish leaves a complete
    // record at nlink === 2 behind. Both readers refuse it, but only the
    // strict one names the unsafe shape instead of calling it a reappearance.
    const staged = `${retained.sidecarPath}.deadbeef.tmp`;
    fs.linkSync(retained.sidecarPath, staged);
    fs.rmSync(retained.sidecarPath);
    fs.linkSync(staged, retained.sidecarPath);
    expect(fs.statSync(retained.sidecarPath).nlink).toBe(2);
    await expect(
      verifyWorktreeCleanupOwnership(
        plan!,
        () => false,
        undefined,
        undefined,
        undefined,
        true,
      ),
    ).resolves.toEqual({
      ok: false,
      reason: 'unreadable sidecar (unsafe sidecar file type)',
    });
    expect(fs.existsSync(retained.worktreePath)).toBe(true);
  });
});
