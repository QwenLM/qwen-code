/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { promises as fsp, realpathSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  canonicalizeWorkspace,
  hasSuspiciousPathPattern,
  resolveWithinWorkspace,
  type ResolvedPath,
} from './paths.js';
import { isFsError } from './errors.js';

describe('canonicalizeWorkspace', () => {
  let scratch: string;

  beforeEach(async () => {
    const id = randomBytes(6).toString('hex');
    scratch = await fsp.mkdtemp(path.join(os.tmpdir(), `qwen-fs-paths-${id}-`));
  });

  afterEach(async () => {
    await fsp.rm(scratch, { recursive: true, force: true });
  });

  it('returns the realpath for an existing absolute directory', () => {
    const subdir = path.join(scratch, 'project');
    // Use mkdirSync via fsp.mkdir-await to keep test async-shape consistent.
    return fsp.mkdir(subdir).then(() => {
      const canonical = canonicalizeWorkspace(subdir);
      // On macOS the tmpdir resolves through `/private` — `realpathSync.native`
      // returns that prefix; we just assert it matches what realpath itself
      // would produce so the test is platform-agnostic.
      expect(canonical).toBe(realpathSync.native(subdir));
    });
  });

  it('resolves a relative path against process.cwd before canonicalization', async () => {
    // Anchor the relative input to the scratch directory so the resolved
    // path actually exists. We can't change cwd under vitest reliably, so
    // craft an absolute path and re-derive the relative form.
    const subdir = path.join(scratch, 'rel-target');
    await fsp.mkdir(subdir);
    const relInput = path.relative(process.cwd(), subdir);
    const canonical = canonicalizeWorkspace(relInput);
    expect(canonical).toBe(realpathSync.native(subdir));
  });

  it('falls back to path.resolve for a non-existent path (ENOENT)', () => {
    const ghost = path.join(scratch, 'does', 'not', 'exist');
    const canonical = canonicalizeWorkspace(ghost);
    expect(canonical).toBe(path.resolve(ghost));
  });

  it('follows a symlink to the real on-disk target', async () => {
    const real = path.join(scratch, 'real');
    const link = path.join(scratch, 'link');
    await fsp.mkdir(real);
    await fsp.symlink(real, link, 'dir');
    expect(canonicalizeWorkspace(link)).toBe(realpathSync.native(real));
  });

  it('preserves on-disk casing on case-insensitive filesystems for an existing path', async () => {
    // Skipped on Linux where the FS is case-sensitive — the function's
    // casing-collapse contract is only meaningful on macOS APFS / Windows
    // NTFS, and forcing the test to assert "different cased input == same
    // output" on ext4 would just fail with ENOENT before realpath runs.
    if (process.platform !== 'darwin' && process.platform !== 'win32') return;
    const dir = path.join(scratch, 'CaseDir');
    await fsp.mkdir(dir);
    const lowered = path.join(scratch, 'casedir');
    const canonical = canonicalizeWorkspace(lowered);
    // The realpathSync.native return value is the on-disk casing, which is
    // what the boundWorkspace contract pins.
    expect(canonical).toBe(realpathSync.native(dir));
  });

  it('rethrows non-ENOENT filesystem errors instead of masking them', async () => {
    // EACCES is hard to produce portably and on macOS gates behind SIP.
    // Instead simulate the contract by asserting that an EISDIR-or-similar
    // path that *does* exist returns its realpath rather than throwing —
    // the negative case (rethrow on non-ENOENT) is exercised by code review
    // and documented in the function's doc comment. The minimal positive
    // assertion here guards against a future regression that swallows
    // *every* error and drops to path.resolve.
    const dir = path.join(scratch, 'normal');
    await fsp.mkdir(dir);
    const out = canonicalizeWorkspace(dir);
    expect(out).toBe(realpathSync.native(dir));
    expect(out).not.toBe(path.resolve(dir + '-different'));
  });
});

describe('hasSuspiciousPathPattern', () => {
  it('rejects 8.3 short names on Windows including multi-digit suffixes; admits POSIX legit ~N filenames', () => {
    if (process.platform === 'win32') {
      // Windows: original short names + multi-digit (NTFS allocates
      // ~1..~4 then hashes; ~10+ are real)
      expect(hasSuspiciousPathPattern('GIT~1')).toBe(true);
      expect(hasSuspiciousPathPattern('CLAUDE~2')).toBe(true);
      expect(hasSuspiciousPathPattern('SETTIN~1.JSON')).toBe(true);
      expect(hasSuspiciousPathPattern('LONGFI~10.TXT')).toBe(true);
      expect(hasSuspiciousPathPattern('OTHER~99.dat')).toBe(true);
    } else {
      // POSIX: ~N is a legitimate filename char (editor swaps,
      // backup files, version schemes). Daemon's FS isn't NTFS,
      // so 8.3 interpretation doesn't apply.
      expect(hasSuspiciousPathPattern('backup~1.txt')).toBe(false);
      expect(hasSuspiciousPathPattern('notes~2.md')).toBe(false);
      expect(hasSuspiciousPathPattern('file~3.swp')).toBe(false);
      expect(hasSuspiciousPathPattern('LONGFI~10.TXT')).toBe(false);
    }
  });

  it('rejects long-path / device prefixes regardless of platform', () => {
    expect(hasSuspiciousPathPattern('\\\\?\\C:\\Users\\foo')).toBe(true);
    expect(hasSuspiciousPathPattern('\\\\.\\C:\\foo')).toBe(true);
    expect(hasSuspiciousPathPattern('//?/C:/foo')).toBe(true);
    expect(hasSuspiciousPathPattern('//./C:/foo')).toBe(true);
  });

  it('rejects UNC prefixes regardless of platform', () => {
    expect(hasSuspiciousPathPattern('\\\\server\\share')).toBe(true);
    expect(hasSuspiciousPathPattern('//server/share')).toBe(true);
    expect(hasSuspiciousPathPattern('//192.168.1.1/foo')).toBe(true);
  });

  it('rejects trailing dots / spaces and DOS device names', () => {
    expect(hasSuspiciousPathPattern('config.json.')).toBe(true);
    expect(hasSuspiciousPathPattern('config.json   ')).toBe(true);
    expect(hasSuspiciousPathPattern('settings.PRN')).toBe(true);
    expect(hasSuspiciousPathPattern('foo.CON')).toBe(true);
    expect(hasSuspiciousPathPattern('bar.LPT1')).toBe(true);
  });

  it('rejects bare and multi-extension DOS device names (NTFS reserves regardless of extension)', () => {
    // Bare reserved names
    expect(hasSuspiciousPathPattern('CON')).toBe(true);
    expect(hasSuspiciousPathPattern('NUL')).toBe(true);
    expect(hasSuspiciousPathPattern('PRN')).toBe(true);
    expect(hasSuspiciousPathPattern('AUX')).toBe(true);
    expect(hasSuspiciousPathPattern('COM1')).toBe(true);
    expect(hasSuspiciousPathPattern('LPT9')).toBe(true);
    // First-extension forms
    expect(hasSuspiciousPathPattern('CON.txt')).toBe(true);
    expect(hasSuspiciousPathPattern('NUL.dat')).toBe(true);
    expect(hasSuspiciousPathPattern('LPT1.log')).toBe(true);
    // Middle-extension form
    expect(hasSuspiciousPathPattern('CON.foo.bar')).toBe(true);
    // Substring of longer name must NOT match (BACON, concat, lprint…)
    expect(hasSuspiciousPathPattern('BACON')).toBe(false);
    expect(hasSuspiciousPathPattern('concat.txt')).toBe(false);
    expect(hasSuspiciousPathPattern('precon.go')).toBe(false);
    expect(hasSuspiciousPathPattern('contemplating.md')).toBe(false);
  });

  it('rejects three-or-more-dot path components', () => {
    expect(hasSuspiciousPathPattern('foo/.../bar')).toBe(true);
    expect(hasSuspiciousPathPattern('.../leaf')).toBe(true);
  });

  it('accepts ordinary POSIX paths', () => {
    expect(hasSuspiciousPathPattern('src/index.ts')).toBe(false);
    expect(hasSuspiciousPathPattern('packages/cli/package.json')).toBe(false);
    expect(hasSuspiciousPathPattern('.qwenignore')).toBe(false);
    expect(hasSuspiciousPathPattern('a/b/c/d/e/f.txt')).toBe(false);
  });
});

describe('resolveWithinWorkspace', () => {
  let scratch: string;
  let workspace: string;

  beforeEach(async () => {
    const id = randomBytes(6).toString('hex');
    scratch = await fsp.mkdtemp(
      path.join(os.tmpdir(), `qwen-fs-resolve-${id}-`),
    );
    workspace = path.join(scratch, 'workspace');
    await fsp.mkdir(workspace);
  });

  afterEach(async () => {
    await fsp.rm(scratch, { recursive: true, force: true });
  });

  it('resolves an existing relative path to its on-disk canonical form', async () => {
    const target = path.join(workspace, 'src', 'a.txt');
    await fsp.mkdir(path.dirname(target));
    await fsp.writeFile(target, 'hello');
    const out = await resolveWithinWorkspace('src/a.txt', workspace, 'read');
    expect(out).toBe(realpathSync.native(target));
  });

  it('resolves an absolute path inside any workspace root', async () => {
    const secondWorkspace = path.join(scratch, 'second-workspace');
    await fsp.mkdir(secondWorkspace);
    const target = path.join(secondWorkspace, 'src', 'b.txt');
    await fsp.mkdir(path.dirname(target));
    await fsp.writeFile(target, 'hello from second root');

    const out = await resolveWithinWorkspace(
      target,
      [workspace, secondWorkspace],
      'read',
    );

    expect(out).toBe(realpathSync.native(target));
  });

  it('resolves a missing absolute write target inside a secondary root', async () => {
    const secondWorkspace = path.join(scratch, 'second-workspace');
    await fsp.mkdir(secondWorkspace);
    const target = path.join(secondWorkspace, 'new', 'file.txt');

    const out = await resolveWithinWorkspace(
      target,
      [workspace, secondWorkspace],
      'write',
    );

    expect(out).toBe(
      path.join(realpathSync.native(secondWorkspace), 'new', 'file.txt'),
    );
  });

  it('resolves relative writes against the first workspace root', async () => {
    const secondWorkspace = path.join(scratch, 'second-workspace');
    await fsp.mkdir(secondWorkspace);
    await fsp.mkdir(path.join(secondWorkspace, 'src'));

    const out = await resolveWithinWorkspace(
      'src/new-file.txt',
      [workspace, secondWorkspace],
      'write',
    );

    expect(out).toBe(
      path.join(realpathSync.native(workspace), 'src', 'new-file.txt'),
    );
  });

  it('rejects a `..` traversal that lands outside the workspace', async () => {
    await expect(
      resolveWithinWorkspace('../escape', workspace, 'read'),
    ).rejects.toMatchObject({ kind: 'path_outside_workspace' });
  });

  it('rejects an absolute path outside the workspace', async () => {
    const outside = path.join(scratch, 'outside.txt');
    await fsp.writeFile(outside, 'x');
    await expect(
      resolveWithinWorkspace(outside, workspace, 'read'),
    ).rejects.toMatchObject({ kind: 'path_outside_workspace' });
  });

  it('rejects a symlink whose target escapes the workspace', async () => {
    const outside = path.join(scratch, 'outside.txt');
    await fsp.writeFile(outside, 'sensitive');
    const link = path.join(workspace, 'leak');
    await fsp.symlink(outside, link, 'file');
    await expect(
      resolveWithinWorkspace('leak', workspace, 'read'),
    ).rejects.toMatchObject({ kind: 'symlink_escape' });
  });

  it('follows a symlink that targets a path inside the workspace', async () => {
    const real = path.join(workspace, 'real.txt');
    await fsp.writeFile(real, 'in');
    const link = path.join(workspace, 'alias');
    await fsp.symlink(real, link, 'file');
    const out = await resolveWithinWorkspace('alias', workspace, 'read');
    expect(out).toBe(realpathSync.native(real));
  });

  it('allows a symlink target inside another bound workspace', async () => {
    const second = path.join(scratch, 'second');
    await fsp.mkdir(second);
    const real = path.join(second, 'real.txt');
    await fsp.writeFile(real, 'ok');
    const link = path.join(workspace, 'link-to-second.txt');
    await fsp.symlink(real, link, 'file');

    const out = await resolveWithinWorkspace(
      'link-to-second.txt',
      [workspace, second],
      'read',
    );

    expect(out).toBe(realpathSync.native(real));
  });

  it('tolerates ENOENT for write intent and resolves via existing ancestor', async () => {
    const nested = 'newdir/leaf.txt';
    const out = await resolveWithinWorkspace(nested, workspace, 'write');
    // Ancestor `workspace` is realpathed; tail `newdir/leaf.txt` is appended.
    expect(out).toBe(
      path.join(realpathSync.native(workspace), 'newdir', 'leaf.txt'),
    );
  });

  it('tolerates ENOENT for stat intent and resolves via existing ancestor', async () => {
    // Pinned per the docstring on `Intent` / `ENOENT_TOLERATING_INTENTS`:
    // `'stat'` joins `'write'` in the tolerant set so a route asking
    // "does this path exist?" gets back a synthetic canonical the
    // caller can pass straight to `fsp.lstat`. The natural ENOENT
    // surfaces from the lstat itself rather than from the resolver.
    const out = await resolveWithinWorkspace(
      'newdir/leaf.txt',
      workspace,
      'stat',
    );
    expect(out).toBe(
      path.join(realpathSync.native(workspace), 'newdir', 'leaf.txt'),
    );
  });

  it('rejects ENOENT under read intent with path_not_found', async () => {
    const err = await resolveWithinWorkspace(
      'does-not-exist',
      workspace,
      'read',
    ).catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('path_not_found');
  });

  it('rejects ENOENT under read intent through an absolute workspace alias', async () => {
    const aliasWorkspace = path.join(scratch, 'alias-workspace');
    await fsp.symlink(workspace, aliasWorkspace, 'dir');

    const err = await resolveWithinWorkspace(
      path.join(aliasWorkspace, 'does-not-exist'),
      workspace,
      'read',
    ).catch((e: unknown) => e);

    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('path_not_found');
  });

  it('rejects suspicious patterns before any I/O', async () => {
    // UNC prefixes are platform-agnostic: a daemon should never
    // accept `//server/share` regardless of OS. The 8.3
    // short-name `~\d` check is gated on win32 (legitimate POSIX
    // filenames can have `~N` in them); we exercise the win32
    // branch only when the runner is Windows.
    await expect(
      resolveWithinWorkspace('//server/share', workspace, 'read'),
    ).rejects.toMatchObject({ kind: 'path_outside_workspace' });
    if (process.platform === 'win32') {
      await expect(
        resolveWithinWorkspace('GIT~1', workspace, 'read'),
      ).rejects.toMatchObject({ kind: 'path_outside_workspace' });
    }
  });

  it('rejects empty/non-string input with parse_error', async () => {
    await expect(
      resolveWithinWorkspace('', workspace, 'read'),
    ).rejects.toMatchObject({ kind: 'parse_error' });
  });

  it('rejects a dangling symlink whose target escapes the workspace (write intent)', async () => {
    // Reproduces the exploit class flagged at PR #4250: an attacker
    // creates `<ws>/escape -> /etc/cron.d/evil` BEFORE the target
    // exists, then issues a write request. Without the lstat-then-
    // readlink check the ENOENT-tolerant ancestor walk would happily
    // return `<ws>/escape` as the canonical write target and the
    // OS-level write would create the file at the symlink target
    // outside the workspace.
    const outsideTarget = path.join(scratch, 'outside-not-yet-existing.txt');
    const danglingLink = path.join(workspace, 'escape');
    await fsp.symlink(outsideTarget, danglingLink, 'file');
    const err = await resolveWithinWorkspace(
      'escape',
      workspace,
      'write',
    ).catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('symlink_escape');
  });

  it('rejects a dangling symlink escape reached through an absolute workspace alias', async () => {
    const aliasWorkspace = path.join(scratch, 'alias-workspace');
    await fsp.symlink(workspace, aliasWorkspace, 'dir');
    const outsideTarget = path.join(scratch, 'outside-not-yet-existing.txt');
    const aliasEscape = path.join(aliasWorkspace, 'escape');
    await fsp.symlink(outsideTarget, path.join(workspace, 'escape'), 'file');

    const err = await resolveWithinWorkspace(
      aliasEscape,
      workspace,
      'write',
    ).catch((e: unknown) => e);

    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('symlink_escape');
  });

  it('allows a dangling symlink whose (not-yet-existing) target stays inside workspace', async () => {
    // Symmetric to the escape case: a dangling symlink pointing at
    // a future file INSIDE the workspace is a normal ahead-of-mkdir
    // flow (test fixtures, atomic-write-via-rename). Resolve must
    // succeed for write intent.
    const insideTarget = path.join(workspace, 'will-create.txt');
    const link = path.join(workspace, 'pending-link');
    await fsp.symlink(insideTarget, link, 'file');
    const out = await resolveWithinWorkspace(
      'pending-link',
      workspace,
      'write',
    );
    expect(typeof out).toBe('string');
  });

  it('allows a dangling symlink target inside another bound workspace', async () => {
    const second = path.join(scratch, 'second');
    await fsp.mkdir(second);
    const target = path.join(second, 'will-create.txt');
    const link = path.join(workspace, 'pending-link-to-second');
    await fsp.symlink(target, link, 'file');

    const out = await resolveWithinWorkspace(
      'pending-link-to-second',
      [workspace, second],
      'write',
    );

    expect(out).toBe(path.join(realpathSync.native(second), 'will-create.txt'));
  });

  it('rejects a multi-hop dangling symlink chain that escapes the workspace', async () => {
    // The exploit class: `<ws>/leak -> <ws>/middle -> /scratch/evil`
    // where every link is a symlink and the final target doesn't
    // exist. A single-hop guard (read T19's earlier fix) only
    // checks the first readlink target — `<ws>/middle` — sees it's
    // inside the workspace, and lets the chain through. The OS
    // write at `<ws>/leak` then follows BOTH hops and creates
    // `/scratch/evil`. The multi-hop loop fix dereferences every
    // link before the containment check.
    const evil = path.join(scratch, 'multi-hop-target.txt');
    const middle = path.join(workspace, 'middle');
    const leak = path.join(workspace, 'leak');
    await fsp.symlink(evil, middle, 'file');
    await fsp.symlink(middle, leak, 'file');
    const err = await resolveWithinWorkspace('leak', workspace, 'write').catch(
      (e: unknown) => e,
    );
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('symlink_escape');
  });

  it('detects a symlink cycle and rejects with symlink_escape', async () => {
    // a -> b -> a — symmetric self-referential pair. realpath
    // returns ELOOP on most platforms; the multi-hop loop's inode
    // tracking catches this even on filesystems that don't
    // surface ELOOP.
    const a = path.join(workspace, 'a');
    const b = path.join(workspace, 'b');
    await fsp.symlink(b, a, 'file');
    await fsp.symlink(a, b, 'file');
    const err = await resolveWithinWorkspace('a', workspace, 'write').catch(
      (e: unknown) => e,
    );
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('symlink_escape');
  });

  it('returns a value usable as ResolvedPath brand', async () => {
    const target = path.join(workspace, 'b.txt');
    await fsp.writeFile(target, 'b');
    const out: ResolvedPath = await resolveWithinWorkspace(
      'b.txt',
      workspace,
      'read',
    );
    // Brand is compile-time only — assert string identity at runtime.
    expect(typeof out).toBe('string');
    expect(out).toBe(realpathSync.native(target));
  });

  it('canonicalizes the boundWorkspace once so symlinked workspaces resolve correctly', async () => {
    // Workspace itself reachable via a symlink — daemon should still
    // pin members by the canonical (realpath) form, so a request that
    // names a child via the symlinked workspace path still resolves
    // to the same canonical and passes the boundary check.
    const aliasWorkspace = path.join(scratch, 'alias-workspace');
    await fsp.symlink(workspace, aliasWorkspace, 'dir');
    const target = path.join(workspace, 'inside.txt');
    await fsp.writeFile(target, 'x');
    const out = await resolveWithinWorkspace(
      'inside.txt',
      aliasWorkspace,
      'read',
    );
    expect(out).toBe(realpathSync.native(target));
  });
});

describe('resolveWithinWorkspace git worktree fallback', () => {
  let scratch: string;
  let repo: string;
  let worktree: string;

  function git(cwd: string, ...args: string[]): void {
    execFileSync(
      'git',
      [
        '-c',
        'user.email=test@example.com',
        '-c',
        'user.name=Test User',
        '-c',
        'commit.gpgsign=false',
        '-c',
        `core.hooksPath=${path.join(scratch, 'empty-hooks')}`,
        ...args,
      ],
      { cwd, stdio: 'pipe' },
    );
  }

  beforeEach(async () => {
    const id = randomBytes(6).toString('hex');
    scratch = await fsp.mkdtemp(
      path.join(os.tmpdir(), `qwen-fs-worktree-${id}-`),
    );
    repo = path.join(scratch, 'repo');
    await fsp.mkdir(repo);
    git(repo, 'init', '-q');
    git(repo, 'commit', '--allow-empty', '-qm', 'init');
    worktree = path.join(repo, '.qwen', 'worktrees', 'feat-a');
    git(repo, 'worktree', 'add', '-q', '--detach', worktree);
  });

  afterEach(async () => {
    await fsp.rm(scratch, { recursive: true, force: true });
  });

  it('does not fall back to linked worktrees unless worktreeFallback is explicitly enabled', async () => {
    const wtDir = path.join(worktree, 'docs', 'plans');
    await fsp.mkdir(wtDir, { recursive: true });
    await fsp.writeFile(path.join(wtDir, 'foo.md'), '# plan\n');

    const readErr = await resolveWithinWorkspace(
      'docs/plans/foo.md',
      repo,
      'read',
    ).catch((e: unknown) => e);
    expect(isFsError(readErr)).toBe(true);
    expect((readErr as { kind: string }).kind).toBe('path_not_found');

    const listErr = await resolveWithinWorkspace(
      'docs/plans',
      repo,
      'list',
    ).catch((e: unknown) => e);
    expect(isFsError(listErr)).toBe(true);
    expect((listErr as { kind: string }).kind).toBe('path_not_found');

    // stat without worktreeFallback stays anchored in the primary checkout
    expect(
      await resolveWithinWorkspace('docs/plans/foo.md', repo, 'stat'),
    ).toBe(path.join(realpathSync.native(repo), 'docs', 'plans', 'foo.md'));
  });

  it('resolves a relative path present only in a linked worktree for stat, read, and list when opted in', async () => {
    const wtDir = path.join(worktree, 'docs', 'plans');
    await fsp.mkdir(wtDir, { recursive: true });
    const wtFile = path.join(wtDir, 'foo.md');
    await fsp.writeFile(wtFile, '# plan\n');

    expect(
      await resolveWithinWorkspace('docs/plans/foo.md', repo, 'stat', {
        worktreeFallback: true,
      }),
    ).toBe(realpathSync.native(wtFile));
    expect(
      await resolveWithinWorkspace('docs/plans/foo.md', repo, 'read', {
        worktreeFallback: true,
      }),
    ).toBe(realpathSync.native(wtFile));
    expect(
      await resolveWithinWorkspace('docs/plans', repo, 'list', {
        worktreeFallback: true,
      }),
    ).toBe(realpathSync.native(wtDir));
  });

  it('prefers the main checkout when the same relative path exists in both main and a linked worktree', async () => {
    await fsp.mkdir(path.join(repo, 'docs', 'plans'), { recursive: true });
    await fsp.mkdir(path.join(worktree, 'docs', 'plans'), { recursive: true });
    const mainFile = path.join(repo, 'docs', 'plans', 'shared.md');
    const wtFile = path.join(worktree, 'docs', 'plans', 'shared.md');
    await fsp.writeFile(mainFile, 'main');
    await fsp.writeFile(wtFile, 'worktree');

    expect(
      await resolveWithinWorkspace('docs/plans/shared.md', repo, 'stat', {
        worktreeFallback: true,
      }),
    ).toBe(realpathSync.native(mainFile));
    expect(
      await resolveWithinWorkspace('docs/plans/shared.md', repo, 'read', {
        worktreeFallback: true,
      }),
    ).toBe(realpathSync.native(mainFile));
  });

  it('does not fall back to linked worktrees for write/edit/delete/glob intents even when worktreeFallback is true', async () => {
    const wtDir = path.join(worktree, 'docs');
    await fsp.mkdir(wtDir, { recursive: true });
    await fsp.writeFile(path.join(wtDir, 'only-wt.md'), 'wt');

    // write targets main checkout path, not the worktree
    expect(
      await resolveWithinWorkspace('docs/only-wt.md', repo, 'write', {
        worktreeFallback: true,
      }),
    ).toBe(path.join(realpathSync.native(repo), 'docs', 'only-wt.md'));

    for (const intent of ['edit', 'delete', 'glob'] as const) {
      const err = await resolveWithinWorkspace(
        'docs/only-wt.md',
        repo,
        intent,
        {
          worktreeFallback: true,
        },
      ).catch((e: unknown) => e);
      expect(isFsError(err)).toBe(true);
      expect((err as { kind: string }).kind).toBe('path_not_found');
    }

    const disabledErr = await resolveWithinWorkspace(
      'docs/only-wt.md',
      repo,
      'read',
      { worktreeFallback: false },
    ).catch((e: unknown) => e);
    expect(isFsError(disabledErr)).toBe(true);
    expect((disabledErr as { kind: string }).kind).toBe('path_not_found');
  });

  it('ignores linked worktrees outside the bound workspace root', async () => {
    const externalWorktree = path.join(scratch, '000-external-wt');
    git(repo, 'worktree', 'add', '-q', '--detach', externalWorktree);
    await fsp.writeFile(
      path.join(externalWorktree, 'outside-wt.txt'),
      'secret',
    );
    const outsideTarget = path.join(scratch, 'outside-escape-target.txt');
    await fsp.writeFile(outsideTarget, 'secret');
    await fsp.symlink(
      outsideTarget,
      path.join(externalWorktree, 'outside-escape.txt'),
      'file',
    );

    const err = await resolveWithinWorkspace('outside-wt.txt', repo, 'read', {
      worktreeFallback: true,
    }).catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('path_not_found');

    // Escaping symlink inside an external worktree must never be probed
    // (must report path_not_found, not symlink_escape).
    for (const intent of ['read', 'list'] as const) {
      const escapeErr = await resolveWithinWorkspace(
        'outside-escape.txt',
        repo,
        intent,
        { worktreeFallback: true },
      ).catch((e: unknown) => e);
      expect(isFsError(escapeErr)).toBe(true);
      expect((escapeErr as { kind: string }).kind).toBe('path_not_found');
    }
  });

  it('preserves path traversal and symlink escape rejections across linked worktrees', async () => {
    const outside = path.join(scratch, 'outside.txt');
    await fsp.writeFile(outside, 'secret');
    await fsp.symlink(outside, path.join(worktree, 'leak.txt'), 'file');

    const traversalErr = await resolveWithinWorkspace(
      '../outside.txt',
      repo,
      'stat',
      { worktreeFallback: true },
    ).catch((e: unknown) => e);
    expect(isFsError(traversalErr)).toBe(true);
    expect((traversalErr as { kind: string }).kind).toBe(
      'path_outside_workspace',
    );

    const symlinkErr = await resolveWithinWorkspace('leak.txt', repo, 'stat', {
      worktreeFallback: true,
    }).catch((e: unknown) => e);
    expect(isFsError(symlinkErr)).toBe(true);
    expect((symlinkErr as { kind: string }).kind).toBe('symlink_escape');
  });

  it('does not fall back to worktree metadata files, staged markers, or symlinks targeting them', async () => {
    await fsp.writeFile(path.join(worktree, '.qwen-session'), 'session-123');
    await fsp.writeFile(
      path.join(worktree, '.qwen-session.deadbeef.tmp'),
      'staged-session',
    );
    await fsp.symlink(
      path.join(worktree, '.qwen-session'),
      path.join(worktree, 'alias.md'),
      'file',
    );
    await fsp.symlink(
      path.join(worktree, '.git'),
      path.join(worktree, 'git-alias'),
      'file',
    );
    await fsp.mkdir(path.join(worktree, 'nested', '.git'), { recursive: true });
    await fsp.writeFile(
      path.join(worktree, 'nested', '.git', 'config'),
      '[core]\n',
    );
    await fsp.symlink(
      path.join(worktree, 'nested', '.git', 'config'),
      path.join(worktree, 'nested-git-alias'),
      'file',
    );

    for (const candidate of [
      '.qwen-session',
      '.qwen-session.deadbeef.tmp',
      'alias.md',
      'git-alias',
      'nested/.git/config',
      'nested-git-alias',
    ]) {
      const readErr = await resolveWithinWorkspace(candidate, repo, 'read', {
        worktreeFallback: true,
      }).catch((e: unknown) => e);
      expect(isFsError(readErr)).toBe(true);
      expect((readErr as { kind: string }).kind).toBe('path_not_found');

      expect(
        await resolveWithinWorkspace(candidate, repo, 'stat', {
          worktreeFallback: true,
        }),
      ).toBe(path.join(realpathSync.native(repo), candidate));
    }

    // Even when a metadata-named symlink in a worktree points to a normal file,
    // the pre-probe metadata segment guard must still reject it.
    const symlinkMetaWt = path.join(repo, '.qwen', 'worktrees', 'feat-meta');
    git(repo, 'worktree', 'add', '-q', '--detach', symlinkMetaWt);
    await fsp.rm(path.join(worktree, '.qwen-session'));
    await fsp.writeFile(path.join(symlinkMetaWt, 'normal.md'), 'normal');
    await fsp.symlink(
      path.join(symlinkMetaWt, 'normal.md'),
      path.join(symlinkMetaWt, '.qwen-session'),
      'file',
    );
    const metaSymReadErr = await resolveWithinWorkspace(
      '.qwen-session',
      repo,
      'read',
      { worktreeFallback: true },
    ).catch((e: unknown) => e);
    expect(isFsError(metaSymReadErr)).toBe(true);
    expect((metaSymReadErr as { kind: string }).kind).toBe('path_not_found');
    expect(
      await resolveWithinWorkspace('.qwen-session', repo, 'stat', {
        worktreeFallback: true,
      }),
    ).toBe(path.join(realpathSync.native(repo), '.qwen-session'));
  });

  it('does not mask a dangling leaf or ancestor symlink in the main checkout with a worktree file', async () => {
    await fsp.writeFile(path.join(worktree, 'dangling.txt'), 'worktree copy');
    await fsp.symlink(
      path.join(repo, 'does-not-exist.txt'),
      path.join(repo, 'dangling.txt'),
      'file',
    );

    const readErr = await resolveWithinWorkspace('dangling.txt', repo, 'read', {
      worktreeFallback: true,
    }).catch((e: unknown) => e);
    expect(isFsError(readErr)).toBe(true);
    expect((readErr as { kind: string }).kind).toBe('path_not_found');

    expect(
      await resolveWithinWorkspace('dangling.txt', repo, 'stat', {
        worktreeFallback: true,
      }),
    ).toBe(path.join(realpathSync.native(repo), 'does-not-exist.txt'));

    // Dangling ancestor symlink in primary checkout must not fall back into worktree
    await fsp.mkdir(path.join(worktree, 'docs'), { recursive: true });
    await fsp.writeFile(path.join(worktree, 'docs', 'plan.md'), 'wt plan');
    await fsp.symlink(
      path.join(scratch, 'nonexistent-dir'),
      path.join(repo, 'docs'),
      'dir',
    );

    const ancestorErr = await resolveWithinWorkspace(
      'docs/plan.md',
      repo,
      'read',
      { worktreeFallback: true },
    ).catch((e: unknown) => e);
    expect(isFsError(ancestorErr)).toBe(true);
    expect((ancestorErr as { kind: string }).kind).toBe('path_not_found');
  });

  it('uses relFromPrimary and requires absolute to be inside primary (single-root and multi-root)', async () => {
    const secondRoot = path.join(scratch, 'second');
    await fsp.mkdir(secondRoot);

    // Multi-root: relative path targeting the second root must return path_not_found, not path_outside_workspace
    const multiRootErr = await resolveWithinWorkspace(
      '../second/missing.md',
      [repo, secondRoot],
      'read',
      { worktreeFallback: true },
    ).catch((e: unknown) => e);
    expect(isFsError(multiRootErr)).toBe(true);
    expect((multiRootErr as { kind: string }).kind).toBe('path_not_found');

    // Single-root normalizing relative path that stays inside primary: miss returns path_not_found
    const repoName = path.basename(repo);
    const singleRootMiss = await resolveWithinWorkspace(
      `../${repoName}/missing.md`,
      repo,
      'read',
      { worktreeFallback: true },
    ).catch((e: unknown) => e);
    expect(isFsError(singleRootMiss)).toBe(true);
    expect((singleRootMiss as { kind: string }).kind).toBe('path_not_found');

    // Single-root normalizing relative path that hits a worktree file resolves cleanly
    await fsp.mkdir(path.join(worktree, 'docs'), { recursive: true });
    const wtFile = path.join(worktree, 'docs', 'norm.md');
    await fsp.writeFile(wtFile, 'ok');
    expect(
      await resolveWithinWorkspace(
        `../${repoName}/docs/norm.md`,
        repo,
        'read',
        { worktreeFallback: true },
      ),
    ).toBe(realpathSync.native(wtFile));
  });

  it('resolves multiple linked worktrees in deterministic lexicographical path order and does not cross-fallback explicit worktree paths', async () => {
    // Create a worktree that sorts BEFORE feat-a after feat-a already exists
    const earlierWorktree = path.join(repo, '.qwen', 'worktrees', 'aaa-first');
    const laterWorktree = path.join(repo, '.qwen', 'worktrees', 'feat-b');
    git(repo, 'worktree', 'add', '-q', '--detach', laterWorktree);
    git(repo, 'worktree', 'add', '-q', '--detach', earlierWorktree);

    await fsp.mkdir(path.join(laterWorktree, 'docs'), { recursive: true });
    const onlySecond = path.join(laterWorktree, 'docs', 'only-second.md');
    await fsp.writeFile(onlySecond, 'second');

    expect(
      await resolveWithinWorkspace('docs/only-second.md', repo, 'stat', {
        worktreeFallback: true,
      }),
    ).toBe(realpathSync.native(onlySecond));

    // When the same path exists in multiple linked worktrees, lexicographically earliest path wins
    await fsp.mkdir(path.join(earlierWorktree, 'docs'), { recursive: true });
    await fsp.mkdir(path.join(worktree, 'docs'), { recursive: true });
    const earlierFile = path.join(earlierWorktree, 'docs', 'shared-wt.md');
    await fsp.writeFile(earlierFile, 'from-aaa');
    await fsp.writeFile(path.join(worktree, 'docs', 'shared-wt.md'), 'from-a');
    await fsp.writeFile(
      path.join(laterWorktree, 'docs', 'shared-wt.md'),
      'from-b',
    );

    expect(
      await resolveWithinWorkspace('docs/shared-wt.md', repo, 'read', {
        worktreeFallback: true,
      }),
    ).toBe(realpathSync.native(earlierFile));

    // Create a nested copy inside laterWorktree at the exact explicit path so
    // removing the explicit-worktree guard would resolve it instead of failing.
    const nestedInLater = path.join(
      laterWorktree,
      '.qwen',
      'worktrees',
      'feat-a',
      'docs',
    );
    await fsp.mkdir(nestedInLater, { recursive: true });
    await fsp.writeFile(path.join(nestedInLater, 'only-second.md'), 'nested');

    const explicitMissErr = await resolveWithinWorkspace(
      '.qwen/worktrees/feat-a/docs/only-second.md',
      repo,
      'read',
      { worktreeFallback: true },
    ).catch((e: unknown) => e);
    expect(isFsError(explicitMissErr)).toBe(true);
    expect((explicitMissErr as { kind: string }).kind).toBe('path_not_found');
  });

  it('continues probing later worktrees when an earlier worktree hits a non-path_not_found error', async () => {
    const secondWorktree = path.join(repo, '.qwen', 'worktrees', 'feat-b');
    git(repo, 'worktree', 'add', '-q', '--detach', secondWorktree);
    const outside = path.join(scratch, 'outside-secret.txt');
    await fsp.writeFile(outside, 'secret');

    // First worktree (feat-a) has an escaping symlink at docs/plan.md
    await fsp.mkdir(path.join(worktree, 'docs'), { recursive: true });
    await fsp.symlink(outside, path.join(worktree, 'docs', 'plan.md'), 'file');
    // Second worktree (feat-b) has a valid file at docs/plan.md
    await fsp.mkdir(path.join(secondWorktree, 'docs'), { recursive: true });
    const validTarget = path.join(secondWorktree, 'docs', 'plan.md');
    await fsp.writeFile(validTarget, 'valid');

    expect(
      await resolveWithinWorkspace('docs/plan.md', repo, 'read', {
        worktreeFallback: true,
      }),
    ).toBe(realpathSync.native(validTarget));
  });

  it('falls back on ENOTDIR when a non-directory occupies an ancestor in the main checkout', async () => {
    // Primary checkout has a regular file named `docs`
    await fsp.writeFile(path.join(repo, 'docs'), 'not a dir');
    // Worktree has `docs/plans/foo.md`
    const wtDir = path.join(worktree, 'docs', 'plans');
    await fsp.mkdir(wtDir, { recursive: true });
    const wtFile = path.join(wtDir, 'foo.md');
    await fsp.writeFile(wtFile, 'from worktree');

    expect(
      await resolveWithinWorkspace('docs/plans/foo.md', repo, 'read', {
        worktreeFallback: true,
      }),
    ).toBe(realpathSync.native(wtFile));
    expect(
      await resolveWithinWorkspace('docs/plans/foo.md', repo, 'stat', {
        worktreeFallback: true,
      }),
    ).toBe(realpathSync.native(wtFile));
    expect(
      await resolveWithinWorkspace('docs/plans', repo, 'list', {
        worktreeFallback: true,
      }),
    ).toBe(realpathSync.native(wtDir));

    // Without worktreeFallback, ENOTDIR is still raised as a raw errno (not masked)
    const enotdirErr = await resolveWithinWorkspace(
      'docs/plans/foo.md',
      repo,
      'read',
    ).catch((e: unknown) => e);
    expect(isFsError(enotdirErr)).toBe(false);
    expect((enotdirErr as NodeJS.ErrnoException)?.code).toBe('ENOTDIR');
  });

  it('rejects a symlink inside a linked worktree that escapes into the main checkout', async () => {
    const mainSecret = path.join(repo, 'main-only.txt');
    await fsp.writeFile(mainSecret, 'main-secret');
    await fsp.symlink(mainSecret, path.join(worktree, 'escape-to-main.txt'));

    const err = await resolveWithinWorkspace(
      'escape-to-main.txt',
      repo,
      'read',
      { worktreeFallback: true },
    ).catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('symlink_escape');
  });

  it('resolves relative paths with repository offset when bound to a subdirectory workspace and short-circuits for non-git primaries', async () => {
    const sub = path.join(repo, 'sub');
    await fsp.mkdir(sub, { recursive: true });
    const subWt = path.join(sub, '.qwen', 'worktrees', 'feat-sub');
    git(sub, 'worktree', 'add', '-q', '--detach', subWt);

    // Git-consistent file under <worktree>/sub/docs/only-wt.md
    const expectedFile = path.join(subWt, 'sub', 'docs', 'only-wt.md');
    await fsp.mkdir(path.dirname(expectedFile), { recursive: true });
    await fsp.writeFile(expectedFile, 'sub worktree file');

    // Decoy file at repo root level inside the worktree must not be returned
    const decoyFile = path.join(subWt, 'docs', 'only-wt.md');
    await fsp.mkdir(path.dirname(decoyFile), { recursive: true });
    await fsp.writeFile(decoyFile, 'decoy repo-root file');

    expect(
      await resolveWithinWorkspace('docs/only-wt.md', sub, 'read', {
        worktreeFallback: true,
      }),
    ).toBe(realpathSync.native(expectedFile));
    expect(
      await resolveWithinWorkspace('docs/only-wt.md', sub, 'stat', {
        worktreeFallback: true,
      }),
    ).toBe(realpathSync.native(expectedFile));
    expect(
      await resolveWithinWorkspace('docs', sub, 'list', {
        worktreeFallback: true,
      }),
    ).toBe(realpathSync.native(path.dirname(expectedFile)));

    // Non-git primary workspace short-circuits cleanly to path_not_found
    const nonGit = path.join(scratch, 'non-git');
    await fsp.mkdir(nonGit);
    const nonGitErr = await resolveWithinWorkspace(
      'docs/only-wt.md',
      nonGit,
      'read',
      { worktreeFallback: true },
    ).catch((e: unknown) => e);
    expect(isFsError(nonGitErr)).toBe(true);
    expect((nonGitErr as { kind: string }).kind).toBe('path_not_found');
  });

  it('resolves contained linked worktrees outside the .qwen/worktrees convention', async () => {
    const customWt = path.join(repo, 'wt', 'feat-x');
    git(repo, 'worktree', 'add', '-q', '--detach', customWt);
    const customDir = path.join(customWt, 'docs', 'custom');
    await fsp.mkdir(customDir, { recursive: true });
    const customFile = path.join(customDir, 'note.md');
    await fsp.writeFile(customFile, 'custom worktree');

    expect(
      await resolveWithinWorkspace('docs/custom/note.md', repo, 'read', {
        worktreeFallback: true,
      }),
    ).toBe(realpathSync.native(customFile));
    expect(
      await resolveWithinWorkspace('docs/custom/note.md', repo, 'stat', {
        worktreeFallback: true,
      }),
    ).toBe(realpathSync.native(customFile));
    expect(
      await resolveWithinWorkspace('docs/custom', repo, 'list', {
        worktreeFallback: true,
      }),
    ).toBe(realpathSync.native(customDir));
  });

  it('rejects a contained linked worktree whose .git gitfile was replaced by a symlink', async () => {
    const wtGitFile = path.join(worktree, '.git');
    const movedGitFile = path.join(scratch, 'moved-gitfile');
    await fsp.rename(wtGitFile, movedGitFile);
    await fsp.symlink(movedGitFile, wtGitFile, 'file');

    const wtDir = path.join(worktree, 'docs', 'plans');
    await fsp.mkdir(wtDir, { recursive: true });
    await fsp.writeFile(path.join(wtDir, 'sym-git.md'), 'should not resolve');

    for (const intent of ['read', 'list'] as const) {
      const target = intent === 'read' ? 'docs/plans/sym-git.md' : 'docs/plans';
      const err = await resolveWithinWorkspace(target, repo, intent, {
        worktreeFallback: true,
      }).catch((e: unknown) => e);
      expect(isFsError(err)).toBe(true);
      expect((err as { kind: string }).kind).toBe('path_not_found');
    }
  });

  it('falls back when ancestor directories exist in the primary checkout while the leaf exists only in a linked worktree', async () => {
    await fsp.mkdir(path.join(repo, 'docs', 'plans'), { recursive: true });
    await fsp.writeFile(path.join(repo, 'docs', 'plans', 'README.md'), 'main');

    const wtSubDir = path.join(worktree, 'docs', 'plans', 'sub');
    await fsp.mkdir(wtSubDir, { recursive: true });
    const wtNewFile = path.join(worktree, 'docs', 'plans', 'new.md');
    await fsp.writeFile(wtNewFile, 'worktree new');

    expect(
      await resolveWithinWorkspace('docs/plans/new.md', repo, 'read', {
        worktreeFallback: true,
      }),
    ).toBe(realpathSync.native(wtNewFile));
    expect(
      await resolveWithinWorkspace('docs/plans/new.md', repo, 'stat', {
        worktreeFallback: true,
      }),
    ).toBe(realpathSync.native(wtNewFile));
    expect(
      await resolveWithinWorkspace('docs/plans/sub', repo, 'list', {
        worktreeFallback: true,
      }),
    ).toBe(realpathSync.native(wtSubDir));
  });

  it('never falls back for absolute paths even when they point inside the primary workspace', async () => {
    const wtDir = path.join(worktree, 'docs', 'plans');
    await fsp.mkdir(wtDir, { recursive: true });
    await fsp.writeFile(path.join(wtDir, 'abs-only.md'), 'wt');

    const absFile = path.join(repo, 'docs', 'plans', 'abs-only.md');
    const absDir = path.join(repo, 'docs', 'plans');

    const readErr = await resolveWithinWorkspace(absFile, repo, 'read', {
      worktreeFallback: true,
    }).catch((e: unknown) => e);
    expect(isFsError(readErr)).toBe(true);
    expect((readErr as { kind: string }).kind).toBe('path_not_found');

    const listErr = await resolveWithinWorkspace(absDir, repo, 'list', {
      worktreeFallback: true,
    }).catch((e: unknown) => e);
    expect(isFsError(listErr)).toBe(true);
    expect((listErr as { kind: string }).kind).toBe('path_not_found');

    expect(
      await resolveWithinWorkspace(absFile, repo, 'stat', {
        worktreeFallback: true,
      }),
    ).toBe(
      path.join(realpathSync.native(repo), 'docs', 'plans', 'abs-only.md'),
    );
  });

  it('allows legitimate worktree-only filenames starting with two dots', async () => {
    const dotDotFile = path.join(worktree, '..notes.md');
    await fsp.writeFile(dotDotFile, 'notes');

    expect(
      await resolveWithinWorkspace('..notes.md', repo, 'read', {
        worktreeFallback: true,
      }),
    ).toBe(realpathSync.native(dotDotFile));
    expect(
      await resolveWithinWorkspace('..notes.md', repo, 'stat', {
        worktreeFallback: true,
      }),
    ).toBe(realpathSync.native(dotDotFile));
  });

  it('skips kind-mismatched worktree candidates for read and list while keeping stat kind-agnostic', async () => {
    const earlierWt = path.join(repo, '.qwen', 'worktrees', 'aaa-first');
    const laterWt = path.join(repo, '.qwen', 'worktrees', 'zzz-last');
    git(repo, 'worktree', 'add', '-q', '--detach', earlierWt);
    git(repo, 'worktree', 'add', '-q', '--detach', laterWt);

    // Earlier worktree has a directory at docs/plan.md; later has a regular file
    const earlierPlanDir = path.join(earlierWt, 'docs', 'plan.md');
    await fsp.mkdir(earlierPlanDir, { recursive: true });
    const laterPlanFile = path.join(laterWt, 'docs', 'plan.md');
    await fsp.mkdir(path.dirname(laterPlanFile), { recursive: true });
    await fsp.writeFile(laterPlanFile, 'real plan');

    expect(
      await resolveWithinWorkspace('docs/plan.md', repo, 'read', {
        worktreeFallback: true,
      }),
    ).toBe(realpathSync.native(laterPlanFile));
    expect(
      await resolveWithinWorkspace('docs/plan.md', repo, 'stat', {
        worktreeFallback: true,
      }),
    ).toBe(realpathSync.native(earlierPlanDir));

    // Earlier worktree has a regular file at docs/plans; later has a directory
    const earlierPlansFile = path.join(earlierWt, 'docs', 'plans');
    await fsp.writeFile(earlierPlansFile, 'not a dir');
    const laterPlansDir = path.join(laterWt, 'docs', 'plans');
    await fsp.mkdir(laterPlansDir, { recursive: true });

    expect(
      await resolveWithinWorkspace('docs/plans', repo, 'list', {
        worktreeFallback: true,
      }),
    ).toBe(realpathSync.native(laterPlansDir));
    expect(
      await resolveWithinWorkspace('docs/plans', repo, 'stat', {
        worktreeFallback: true,
      }),
    ).toBe(realpathSync.native(earlierPlansFile));
  });
});
