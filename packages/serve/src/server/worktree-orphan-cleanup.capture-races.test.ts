/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readWorktreeSnapshotMeta } from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import {
  checkoutChangeDigestForTesting,
  executeWorktreeCleanup,
} from './worktree-orphan-cleanup.js';
import {
  git,
  useOrphanCleanupFixture,
} from './__tests__/worktree-orphan-cleanup-fixture.js';

describe('executeWorktreeCleanup — concurrent capture races (#12758)', () => {
  vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });
  let repoParent: string;
  let repoRoot: string;
  const { archives, archiveMetas, planFor, editAtCaptureStart } =
    useOrphanCleanupFixture({
      onState: (state) => {
        repoParent = state.repoParent;
        repoRoot = state.repoRoot;
      },
    });
  it('preserves edits inside a collapsed ignored directory during capture (R8-1)', async () => {
    const plan = await planFor('late-ignored-directory');
    fs.appendFileSync(path.join(plan.lockKey, '.gitignore'), 'private/\n');
    fs.mkdirSync(path.join(plan.lockKey, 'private'));
    fs.writeFileSync(
      path.join(plan.lockKey, 'private', 'late.txt'),
      'before\n',
    );
    expect(
      execFileSync(
        'git',
        [
          'status',
          '--porcelain',
          '--untracked-files=all',
          '--ignored=matching',
        ],
        { cwd: plan.lockKey, encoding: 'utf8' },
      ),
    ).toContain('!! private/');
    fs.writeFileSync(
      path.join(plan.lockKey, 'payload.bin'),
      randomBytes(256 * 1024 * 1024),
    );
    const lateEdit = editAtCaptureStart(plan.sessionId, () => {
      fs.writeFileSync(
        path.join(plan.lockKey, 'private', 'late.txt'),
        'after-ignored-directory\n',
      );
    });
    try {
      await executeWorktreeCleanup(plan);
    } finally {
      lateEdit.stop();
    }
    expect(lateEdit.edited()).toBe(true);
    expect(archives(plan.sessionId)).toHaveLength(1);
    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(
      fs.readFileSync(path.join(plan.lockKey, 'private', 'late.txt'), 'utf8'),
    ).toBe('after-ignored-directory\n');
  }, 60_000);

  it.skipIf(process.platform === 'win32')(
    'preserves a symlink retargeted while the archive is being written (R8-1)',
    async () => {
      const plan = await planFor('late-symlink');
      fs.symlinkSync('before-target', path.join(plan.lockKey, 'late-link'));
      fs.writeFileSync(
        path.join(plan.lockKey, 'payload.bin'),
        randomBytes(256 * 1024 * 1024),
      );
      const link = path.join(plan.lockKey, 'late-link');
      const lateEdit = editAtCaptureStart(plan.sessionId, () => {
        fs.rmSync(link);
        fs.symlinkSync('after-target', link);
      });
      try {
        await executeWorktreeCleanup(plan);
      } finally {
        lateEdit.stop();
      }
      expect(lateEdit.edited()).toBe(true);
      expect(archives(plan.sessionId)).toHaveLength(1);
      expect(fs.existsSync(plan.lockKey)).toBe(true);
      expect(fs.readlinkSync(link)).toBe('after-target');
    },
    60_000,
  );

  it.each(['delete', 'rename'] as const)(
    'archives and deletes after a tracked %s (audit digest)',
    async (kind) => {
      const plan = await planFor(`tracked-${kind}`);
      if (kind === 'delete') {
        fs.rmSync(path.join(plan.lockKey, '.gitignore'));
      } else {
        git(plan.lockKey, 'mv', '.gitignore', 'renamed.txt');
      }
      const digest = await checkoutChangeDigestForTesting(plan.lockKey);
      expect(digest).not.toBeNull();
      if (kind === 'delete') {
        expect(digest?.includes('.gitignore\0 D\0\0')).toBe(true);
        expect(digest?.includes('\0absent')).toBe(true);
      } else {
        // The source-path NUL record is not a status row and must not turn
        // into a phantom path losing its first three characters.
        expect(digest?.includes('tignore\0')).toBe(false);
        expect(digest?.includes('renamed.txt\0R \0')).toBe(true);
      }
      await executeWorktreeCleanup(plan);
      expect(archives(plan.sessionId)).toHaveLength(1);
      expect(fs.existsSync(plan.lockKey)).toBe(false);
      const meta = await readWorktreeSnapshotMeta(
        archiveMetas(plan.sessionId)[0],
      );
      expect(meta.dirty.deleted).toContain('.gitignore');
    },
  );

  it.each([
    'nested-disposable',
    'nested-tmp',
    'nested-repository',
    'hidden-index',
    'bisect',
  ] as const)(
    'preserves late audit state during capture: %s',
    async (kind) => {
      if (kind === 'hidden-index') {
        fs.writeFileSync(path.join(repoRoot, 'victim.txt'), 'clean-at-gate\n');
        git(repoRoot, 'add', 'victim.txt');
        git(
          repoRoot,
          'commit',
          '-qm',
          'clean hidden-index fixture',
          '--no-verify',
        );
      }
      const plan = await planFor(`late-${kind}`);
      if (kind === 'nested-disposable') {
        fs.appendFileSync(path.join(plan.lockKey, '.gitignore'), 'private/\n');
        fs.mkdirSync(path.join(plan.lockKey, 'private', 'node_modules'), {
          recursive: true,
        });
        fs.writeFileSync(
          path.join(plan.lockKey, 'private', 'node_modules', 'result.txt'),
          'before\n',
        );
      } else if (kind === 'nested-tmp') {
        fs.mkdirSync(path.join(plan.lockKey, '.qwen-session.notes'));
        fs.writeFileSync(
          path.join(plan.lockKey, '.qwen-session.notes', 'draft.tmp'),
          'before\n',
        );
      } else if (kind === 'nested-repository') {
        const embedded = path.join(plan.lockKey, 'embedded');
        fs.mkdirSync(embedded);
        git(embedded, 'init', '-q');
        fs.writeFileSync(path.join(embedded, 'draft.txt'), 'before\n');
        expect(
          execFileSync(
            'git',
            [
              'status',
              '--porcelain',
              '--untracked-files=all',
              '--ignored=matching',
            ],
            { cwd: plan.lockKey, encoding: 'utf8' },
          ),
        ).toContain('?? embedded/');
      }
      fs.writeFileSync(
        path.join(plan.lockKey, 'payload.bin'),
        randomBytes(256 * 1024 * 1024),
      );
      const late = editAtCaptureStart(plan.sessionId, () => {
        if (kind === 'nested-disposable') {
          fs.writeFileSync(
            path.join(plan.lockKey, 'private', 'node_modules', 'result.txt'),
            'after\n',
          );
        } else if (kind === 'nested-tmp') {
          fs.writeFileSync(
            path.join(plan.lockKey, '.qwen-session.notes', 'draft.tmp'),
            'after\n',
          );
        } else if (kind === 'nested-repository') {
          fs.writeFileSync(
            path.join(plan.lockKey, 'embedded', 'draft.txt'),
            'after\n',
          );
        } else if (kind === 'hidden-index') {
          git(
            plan.lockKey,
            'update-index',
            '--assume-unchanged',
            '--',
            'victim.txt',
          );
          fs.writeFileSync(
            path.join(plan.lockKey, 'victim.txt'),
            'MID-CAPTURE-EDIT\n',
          );
        } else {
          git(plan.lockKey, 'bisect', 'start');
        }
      });
      const beforeHiddenIndexDigest =
        kind === 'hidden-index'
          ? await checkoutChangeDigestForTesting(plan.lockKey)
          : null;
      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      let incidentLog = '';
      try {
        await executeWorktreeCleanup(plan);
      } finally {
        incidentLog = stderrSpy.mock.calls
          .map((call) => String(call[0]))
          .join('');
        late.stop();
        stderrSpy.mockRestore();
      }
      expect(late.edited()).toBe(true);
      expect(archives(plan.sessionId)).toHaveLength(1);
      expect(fs.existsSync(plan.lockKey)).toBe(true);
      if (kind === 'nested-disposable') {
        expect(
          fs.readFileSync(
            path.join(plan.lockKey, 'private', 'node_modules', 'result.txt'),
            'utf8',
          ),
        ).toBe('after\n');
      } else if (kind === 'nested-tmp') {
        expect(
          fs.readFileSync(
            path.join(plan.lockKey, '.qwen-session.notes', 'draft.tmp'),
            'utf8',
          ),
        ).toBe('after\n');
      } else if (kind === 'nested-repository') {
        expect(
          fs.readFileSync(
            path.join(plan.lockKey, 'embedded', 'draft.txt'),
            'utf8',
          ),
        ).toBe('after\n');
      } else if (kind === 'hidden-index') {
        expect(
          execFileSync('git', ['ls-files', '-v', '--', 'victim.txt'], {
            cwd: plan.lockKey,
            encoding: 'utf8',
          }).startsWith('h '),
        ).toBe(true);
        expect(incidentLog).toContain(
          'hidden index bit appeared during cleanup',
        );
        expect(await checkoutChangeDigestForTesting(plan.lockKey)).toBe(
          beforeHiddenIndexDigest,
        );
        expect(
          fs.readFileSync(path.join(plan.lockKey, 'victim.txt'), 'utf8'),
        ).toBe('MID-CAPTURE-EDIT\n');
      } else {
        const gitDir = execFileSync('git', ['rev-parse', '--git-dir'], {
          cwd: plan.lockKey,
          encoding: 'utf8',
        }).trim();
        expect(
          fs.existsSync(path.resolve(plan.lockKey, gitDir, 'BISECT_START')),
        ).toBe(true);
      }
    },
    60_000,
  );

  it('preserves a submodule initialized during capture (R13-1)', async () => {
    const subRoot = path.join(repoParent, 'subrepo');
    fs.mkdirSync(subRoot);
    git(subRoot, 'init', '-q');
    git(subRoot, 'config', 'user.email', 't@e.com');
    git(subRoot, 'config', 'user.name', 't');
    git(subRoot, 'config', 'commit.gpgsign', 'false');
    git(subRoot, 'commit', '-qm', 'sub', '--allow-empty', '--no-verify');
    execFileSync(
      'git',
      [
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'add',
        '-q',
        subRoot,
        'lib',
      ],
      { cwd: repoRoot, stdio: 'pipe' },
    );
    git(repoRoot, 'commit', '-qm', 'add submodule', '--no-verify');
    const plan = await planFor('late-submodule');
    fs.writeFileSync(
      path.join(plan.lockKey, 'payload.bin'),
      randomBytes(256 * 1024 * 1024),
    );
    const before = await checkoutChangeDigestForTesting(plan.lockKey);
    const statusBefore = execFileSync('git', ['status', '--porcelain'], {
      cwd: plan.lockKey,
      encoding: 'utf8',
    });
    let moduleStore = '';
    const late = editAtCaptureStart(plan.sessionId, () => {
      execFileSync(
        'git',
        [
          '-c',
          'protocol.file.allow=always',
          'submodule',
          'update',
          '--init',
          '-q',
          'lib',
        ],
        { cwd: plan.lockKey, stdio: 'pipe' },
      );
      moduleStore = execFileSync(
        'git',
        ['-C', 'lib', 'rev-parse', '--absolute-git-dir'],
        { cwd: plan.lockKey, encoding: 'utf8' },
      ).trim();
      expect(
        execFileSync('git', ['status', '--porcelain'], {
          cwd: plan.lockKey,
          encoding: 'utf8',
        }),
      ).toBe(statusBefore);
    });
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    let incidentLog = '';
    try {
      await executeWorktreeCleanup(plan);
    } finally {
      incidentLog = stderrSpy.mock.calls
        .map((call) => String(call[0]))
        .join('');
      late.stop();
      stderrSpy.mockRestore();
    }
    expect(late.edited()).toBe(true);
    expect(
      moduleStore.startsWith(
        path.join(repoRoot, '.git', 'worktrees') + path.sep,
      ),
    ).toBe(true);
    expect(path.relative(plan.lockKey, moduleStore).startsWith('..')).toBe(
      true,
    );
    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(fs.existsSync(moduleStore)).toBe(true);
    expect(incidentLog).toContain(
      'initialized submodule appeared during cleanup',
    );
    expect(await checkoutChangeDigestForTesting(plan.lockKey)).toBe(before);
  }, 60_000);
});
