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
import {
  GitWorktreeService,
  writeWorktreeSessionMarker,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { readWorktreeSnapshotMeta } from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import { type WorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import {
  checkoutChangeDigestForTesting,
  executeWorktreeCleanup,
  verifyWorktreeCleanupOwnership,
  type WorktreeCleanupPlan,
} from './worktree-orphan-cleanup.js';
import {
  git,
  setupOrphanCleanupFixture,
} from './__tests__/worktree-orphan-cleanup-fixture.js';

describe('executeWorktreeCleanup — capture races, sparse checkout and ownership (#12758)', () => {
  vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });
  let repoParent: string;
  let repoRoot: string;
  let caseSensitiveFilesystem: boolean;
  const { archives, archiveMetas, planFor, editAtCaptureStart } =
    setupOrphanCleanupFixture({
      onState: (state) => {
        repoParent = state.repoParent;
        repoRoot = state.repoRoot;
        caseSensitiveFilesystem = state.caseSensitiveFilesystem;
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

  it('ignores rebuilt bundles but detects report edits in the cleanup digest', async () => {
    const { lockKey } = await planFor('build-drift');
    fs.appendFileSync(path.join(lockKey, '.gitignore'), '\ndist/*.js\n*.csv\n');
    fs.mkdirSync(path.join(lockKey, 'dist'));
    const bundle = path.join(lockKey, 'dist/bundle.js');
    const report = path.join(lockKey, 'dist/report.csv');
    fs.writeFileSync(bundle, 'build');
    fs.writeFileSync(report, 'report');
    const before = await checkoutChangeDigestForTesting(lockKey);
    expect(before).not.toBeNull();
    fs.writeFileSync(bundle, 'rebuilt');
    expect(await checkoutChangeDigestForTesting(lockKey)).toBe(before);
    fs.writeFileSync(report, 'changed');
    expect(await checkoutChangeDigestForTesting(lockKey)).not.toBe(before);
  });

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

  it.skipIf(process.platform === 'win32')(
    'preserves a hidden sparse deletion with non-UTF-8 directory bytes',
    async (ctx) => {
      const badName = Buffer.from('c\xffne', 'latin1');
      const sourceDir = Buffer.concat([
        Buffer.from(`${repoRoot}${path.sep}`),
        badName,
      ]);
      const sourceFile = Buffer.concat([sourceDir, Buffer.from('/victim.txt')]);
      try {
        fs.mkdirSync(sourceDir);
        fs.writeFileSync(sourceFile, 'original\n');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EILSEQ' || code === 'EINVAL' || code === 'ENOTSUP') {
          ctx.skip();
        }
        throw error;
      }
      git(repoRoot, 'add', '-A');
      git(repoRoot, 'commit', '-qm', 'non-UTF-8 sparse fixture', '--no-verify');
      const plan = await planFor('sparse-nonutf8-deletion');
      git(plan.lockKey, 'sparse-checkout', 'init', '--cone');
      execFileSync('git', ['sparse-checkout', 'set', '--stdin'], {
        cwd: plan.lockKey,
        input: Buffer.concat([badName, Buffer.from('\n')]),
        stdio: 'pipe',
      });
      const relative = Buffer.concat([badName, Buffer.from('/victim.txt')]);
      const victim = Buffer.concat([
        Buffer.from(`${plan.lockKey}${path.sep}`),
        relative,
      ]);
      fs.unlinkSync(victim);
      execFileSync(
        'git',
        ['update-index', '--skip-worktree', '-z', '--stdin'],
        {
          cwd: plan.lockKey,
          input: Buffer.concat([relative, Buffer.from('\0')]),
          stdio: 'pipe',
        },
      );
      expect(
        execFileSync('git', ['ls-files', '-v', '-z', '--', 'c*'], {
          cwd: plan.lockKey,
          stdio: 'pipe',
        }).equals(
          Buffer.concat([Buffer.from('S '), relative, Buffer.from('\0')]),
        ),
      ).toBe(true);
      let rules: Buffer;
      try {
        rules = execFileSync('git', ['sparse-checkout', 'check-rules', '-z'], {
          cwd: plan.lockKey,
          input: Buffer.from(`${relative.toString('utf8')}\0`, 'utf8'),
        });
      } catch (error) {
        if (
          String((error as { stderr?: unknown }).stderr).includes(
            "unknown subcommand: `check-rules'",
          )
        ) {
          ctx.skip();
        }
        throw error;
      }
      expect(rules).toHaveLength(0);
      expect(
        execFileSync('git', ['status', '--porcelain'], {
          cwd: plan.lockKey,
          encoding: 'utf8',
        }),
      ).toBe('');
      const before = await checkoutChangeDigestForTesting(plan.lockKey);
      await executeWorktreeCleanup(plan);
      expect(fs.existsSync(plan.lockKey)).toBe(true);
      expect(fs.existsSync(victim)).toBe(false);
      expect(await checkoutChangeDigestForTesting(plan.lockKey)).toBe(before);
      expect(archives(plan.sessionId)).toHaveLength(0);
    },
  );

  it('preserves a tracked deletion hidden by skip-worktree in sparse checkout', async () => {
    fs.writeFileSync(path.join(repoRoot, 'victim.txt'), 'delete-intent\n');
    git(repoRoot, 'add', 'victim.txt');
    git(repoRoot, 'commit', '-qm', 'hidden deletion fixture', '--no-verify');
    const plan = await planFor('sparse-hidden-deletion');
    git(plan.lockKey, 'sparse-checkout', 'init', '--cone');
    git(plan.lockKey, 'sparse-checkout', 'set', '.');
    git(plan.lockKey, 'update-index', '--skip-worktree', '--', 'victim.txt');
    fs.unlinkSync(path.join(plan.lockKey, 'victim.txt'));
    expect(
      execFileSync('git', ['ls-files', '-v', '--', 'victim.txt'], {
        cwd: plan.lockKey,
        encoding: 'utf8',
      }).startsWith('S '),
    ).toBe(true);
    expect(
      execFileSync('git', ['status', '--porcelain'], {
        cwd: plan.lockKey,
        encoding: 'utf8',
      }),
    ).toBe('');
    const before = await checkoutChangeDigestForTesting(plan.lockKey);
    await executeWorktreeCleanup(plan);
    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(fs.existsSync(path.join(plan.lockKey, 'victim.txt'))).toBe(false);
    expect(await checkoutChangeDigestForTesting(plan.lockKey)).toBe(before);
    expect(archives(plan.sessionId)).toHaveLength(0);
  });

  it.skipIf(process.platform === 'win32')(
    'keeps legacy Git hidden deletions but collects ordinary sparse omissions',
    async () => {
      fs.mkdirSync(path.join(repoRoot, 'cone'));
      fs.writeFileSync(path.join(repoRoot, 'cone', 'a.txt'), 'a\n');
      fs.mkdirSync(path.join(repoRoot, 'other'));
      fs.writeFileSync(path.join(repoRoot, 'other', 'b.txt'), 'b\n');
      fs.writeFileSync(path.join(repoRoot, 'victim.txt'), 'delete-intent\n');
      git(repoRoot, 'add', '.');
      git(repoRoot, 'commit', '-qm', 'legacy sparse fixtures', '--no-verify');
      const hidden = await planFor('legacy-sparse-hidden-deletion');
      const ordinary = await planFor('legacy-ordinary-sparse');
      for (const plan of [hidden, ordinary]) {
        git(plan.lockKey, 'sparse-checkout', 'init', '--cone');
        git(plan.lockKey, 'sparse-checkout', 'set', 'cone');
        expect(fs.existsSync(path.join(plan.lockKey, 'other', 'b.txt'))).toBe(
          false,
        );
      }
      git(
        hidden.lockKey,
        'update-index',
        '--skip-worktree',
        '--',
        'victim.txt',
      );
      fs.unlinkSync(path.join(hidden.lockKey, 'victim.txt'));
      expect(
        execFileSync('git', ['status', '--porcelain'], {
          cwd: hidden.lockKey,
          encoding: 'utf8',
        }),
      ).toBe('');

      const bin = fs.mkdtempSync(path.join(repoParent, 'legacy-git-'));
      fs.writeFileSync(
        path.join(bin, 'git'),
        `#!${process.execPath}\nconst { spawnSync } = require('node:child_process');\nif (process.argv.includes('check-rules')) {\n  process.stderr.write("error: unknown subcommand: \`check-rules'\\n");\n  process.exit(129);\n}\nconst child = spawnSync('git', process.argv.slice(2), {\n  env: { ...process.env, PATH: process.env.QWEN_R15_REAL_PATH },\n  stdio: 'inherit',\n});\nif (child.error) process.exit(127);\nprocess.exit(child.status ?? 1);\n`,
        { mode: 0o755 },
      );
      const originalPath = process.env['PATH'];
      const before = await checkoutChangeDigestForTesting(hidden.lockKey);
      try {
        process.env['QWEN_R15_REAL_PATH'] = originalPath;
        process.env['PATH'] = `${bin}${path.delimiter}${originalPath ?? ''}`;
        await executeWorktreeCleanup(hidden);
        expect(fs.existsSync(hidden.lockKey)).toBe(true);
        expect(fs.existsSync(path.join(hidden.lockKey, 'victim.txt'))).toBe(
          false,
        );
        expect(await checkoutChangeDigestForTesting(hidden.lockKey)).toBe(
          before,
        );
        expect(archives(hidden.sessionId)).toHaveLength(0);

        await executeWorktreeCleanup(ordinary);
        expect(fs.existsSync(ordinary.lockKey)).toBe(false);
        expect(archives(ordinary.sessionId)).toHaveLength(0);
      } finally {
        delete process.env['QWEN_R15_REAL_PATH'];
        if (originalPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = originalPath;
      }
      expect(
        execFileSync(
          'git',
          ['ls-files', '-v', '--', 'victim.txt', 'other/b.txt'],
          { cwd: hidden.lockKey, encoding: 'utf8' },
        ),
      ).toBe('S other/b.txt\nS victim.txt\n');
    },
  );

  it('preserves an edited out-of-cone S path that became materialized (R11-2)', async () => {
    fs.mkdirSync(path.join(repoRoot, 'cone'));
    fs.writeFileSync(path.join(repoRoot, 'cone', 'a.txt'), 'a\n');
    fs.mkdirSync(path.join(repoRoot, 'other'));
    fs.writeFileSync(path.join(repoRoot, 'other', 'b.txt'), 'HEAD\n');
    git(repoRoot, 'add', '.');
    git(repoRoot, 'commit', '-qm', 'materialized sparse edit', '--no-verify');
    const plan = await planFor('materialized-sparse-edit');
    git(plan.lockKey, 'sparse-checkout', 'init', '--cone');
    git(plan.lockKey, 'sparse-checkout', 'set', 'cone');
    git(plan.lockKey, 'config', 'sparse.expectFilesOutsideOfPatterns', 'true');
    const victim = path.join(plan.lockKey, 'other', 'b.txt');
    fs.mkdirSync(path.dirname(victim), { recursive: true });
    fs.writeFileSync(victim, 'session-only-edit\n');
    const tag = execFileSync('git', ['ls-files', '-v', '--', 'other/b.txt'], {
      cwd: plan.lockKey,
      encoding: 'utf8',
    }).trim();
    const status = execFileSync(
      'git',
      [
        'status',
        '--porcelain',
        '--untracked-files=all',
        '--ignored=matching',
        '--',
        'other/b.txt',
      ],
      { cwd: plan.lockKey, encoding: 'utf8' },
    ).trim();
    expect(tag.startsWith('S ')).toBe(true);
    expect(status).toBe('');
    const before = await checkoutChangeDigestForTesting(plan.lockKey);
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
      stderrSpy.mockRestore();
    }
    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(fs.readFileSync(victim, 'utf8')).toBe('session-only-edit\n');
    expect(await checkoutChangeDigestForTesting(plan.lockKey)).toBe(before);
    expect(archives(plan.sessionId)).toHaveLength(0);
    expect(incidentLog).toContain('an index flag hides a file version');
  });

  it('preserves a clean tracked protected case-variant (audit capture)', async (ctx) => {
    if (!caseSensitiveFilesystem) ctx.skip();
    fs.writeFileSync(path.join(repoRoot, '.QWEN-SESSION'), 'tracked variant\n');
    git(repoRoot, 'add', '.QWEN-SESSION');
    git(repoRoot, 'commit', '-qm', 'track marker variant', '--no-verify');
    const plan = await planFor('tracked-case-variant');
    fs.writeFileSync(path.join(plan.lockKey, 'unique-work.txt'), 'unique\n');
    expect(
      execFileSync('git', ['status', '--porcelain', '--', '.QWEN-SESSION'], {
        cwd: plan.lockKey,
        encoding: 'utf8',
      }),
    ).toBe('');
    await executeWorktreeCleanup(plan);
    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(fs.existsSync(path.join(plan.lockKey, 'unique-work.txt'))).toBe(
      true,
    );
    expect(archives(plan.sessionId)).toHaveLength(0);
  });

  it('snapshots rather than deleting when the source is an unrelated repository (S6-1)', async () => {
    fs.writeFileSync(path.join(repoRoot, 'carry.txt'), 'carried-untracked\n');
    fs.appendFileSync(path.join(repoRoot, '.gitignore'), 'extra-rule\n');
    const outer = path.join(repoParent, 'outer');
    fs.mkdirSync(outer);
    git(outer, 'init', '-q');
    git(outer, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    git(outer, 'config', 'user.email', 't@e.com');
    git(outer, 'config', 'user.name', 't');
    git(outer, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(outer, 'README.md'), 'readme-base\n');
    git(outer, 'add', '.');
    git(outer, 'commit', '-qm', 'init', '--no-verify');
    const checkout = path.join(outer, 'sub');
    git(outer, 'worktree', 'add', '--detach', checkout, 'HEAD');
    // The decoy source carries the overlay content byte-for-byte, so without
    // the same-repository check the waiver would be wrongly granted.
    fs.writeFileSync(path.join(checkout, 'carry.txt'), 'carried-untracked\n');
    fs.writeFileSync(
      path.join(checkout, '.gitignore'),
      'secret.env\nnode_modules/\nextra-rule\n',
    );
    const service = new GitWorktreeService(repoRoot);
    const result = await service.createUserWorktree('unrelated-decoy', 'main', {
      detached: true,
      carryDirtyState: true,
      dirtyStateSource: checkout,
    });
    expect(result.success).toBe(true);
    const worktreePath = fs.realpathSync(result.worktree!.path);
    // Premise of the decoy: the overlay really came from this different
    // checkout, not from originalCwd. Without this assertion the test could
    // pass by never exercising the sibling-source branch at all (S6-1).
    expect(fs.realpathSync(checkout)).not.toBe(fs.realpathSync(repoRoot));
    expect(fs.readFileSync(path.join(worktreePath, 'carry.txt'), 'utf8')).toBe(
      'carried-untracked\n',
    );
    expect(
      result.carriedEntries?.some((entry) => entry.path === 'carry.txt'),
    ).toBe(true);
    const sessionId = 'session-unrelated-decoy';
    await writeWorktreeSessionMarker(worktreePath, sessionId);
    const plan: WorktreeCleanupPlan = {
      sessionId,
      sidecar: {
        slug: 'unrelated-decoy',
        worktreePath,
        worktreeBranch: '',
        originalCwd: repoRoot,
        originalBranch: 'main',
        originalHeadCommit: execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: repoRoot,
          encoding: 'utf8',
        }).trim(),
        carriedFrom: checkout,
        carriedEntries: result.carriedEntries!,
      },
      sidecarPath: path.join(repoParent, `${sessionId}.worktree.json`),
      lockKey: worktreePath,
    };
    await executeWorktreeCleanup(plan);
    expect(fs.existsSync(plan.lockKey)).toBe(false);
    expect(archives(sessionId).length).toBeGreaterThan(0);
  });

  it('publishes the locked sidecar re-read to plan.sidecar and persisted snapshot metadata (R4-1)', async () => {
    const firstBase = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim();
    const service = new GitWorktreeService(repoRoot);
    const created = await service.createUserWorktree('locked-reread', 'main', {
      detached: true,
    });
    expect(created.success).toBe(true);
    const worktreePath = fs.realpathSync(created.worktree!.path);
    fs.writeFileSync(path.join(worktreePath, 'dirty.txt'), 'dirty-content\n');

    fs.writeFileSync(path.join(repoRoot, 'next.txt'), 'second-commit\n');
    git(repoRoot, 'add', 'next.txt');
    git(repoRoot, 'commit', '-qm', 'second base commit', '--no-verify');
    const secondBase = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim();
    expect(secondBase).not.toBe(firstBase);

    const sessionId = 'session-locked-reread';
    await writeWorktreeSessionMarker(worktreePath, sessionId);
    const sidecarPath = path.join(repoParent, `${sessionId}.worktree.json`);
    const advisorySidecar: WorktreeSession = {
      slug: 'locked-reread',
      worktreePath,
      worktreeBranch: '',
      originalCwd: repoRoot,
      workspaceCwd: repoRoot,
      originalBranch: 'main',
      originalHeadCommit: firstBase,
      worktreeBase: firstBase,
    };
    const updatedOnDisk: WorktreeSession = {
      ...advisorySidecar,
      worktreeBase: secondBase,
    };
    fs.writeFileSync(sidecarPath, JSON.stringify(updatedOnDisk));

    const plan: WorktreeCleanupPlan = {
      sessionId,
      sidecar: advisorySidecar,
      sidecarPath,
      lockKey: worktreePath,
    };
    const verified = await verifyWorktreeCleanupOwnership(plan, () => false);
    expect(verified).toEqual({ ok: true });
    expect(plan.sidecar.worktreeBase).toBe(secondBase);

    const outcome = await executeWorktreeCleanup(plan);
    expect(outcome.removed).toBe(true);
    expect(fs.existsSync(worktreePath)).toBe(false);
    expect(outcome.snapshot).toBeDefined();
    const meta = await readWorktreeSnapshotMeta(outcome.snapshot!.metaPath);
    expect(meta.baseCommit).toBe(secondBase);
  });
});
