/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HookRunner } from '../hooks/hookRunner.js';
import { HookEventName, HookType } from '../hooks/types.js';
import { loadServerHierarchicalMemory } from '../memory/memoryDiscovery.js';
import { FileDiscoveryService } from './fileDiscoveryService.js';
import { GitWorktreeService, worktreeHasWork } from './gitWorktreeService.js';
import { lazyWorktreePendingPath } from '../utils/lazy-worktree-paths.js';
import {
  hasDeferredLazyPath,
  initializeLazyCheckout,
  isLazyWorktree,
  materializeLazyWorktree,
  planLazyCheckout,
  type LazyPlan,
} from './lazy-worktree.js';
function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}
describe.runIf(process.platform === 'linux')('lazy worktree', () => {
  let root: string;
  let base: string;
  beforeEach(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(tmpdir(), 'qwen-lazy-')),
    );
    vi.stubEnv('HOME', root);
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'core.hooksPath', path.join(root, '.git/hooks'));
    git(root, 'config', 'user.name', 'Test');
    git(root, 'config', 'user.email', 'test@example.invalid');
    await fs.writeFile(path.join(root, 'AGENTS.md'), 'Use local tools');
    await fs.mkdir(path.join(root, 'src'));
    await fs.writeFile(path.join(root, 'src/a'), 'original');
    await fs.writeFile(path.join(root, 'space\nand newline'), 'other');
    git(root, 'add', '.');
    git(root, 'commit', '-qm', 'initial');
    base = git(root, 'rev-parse', 'HEAD');
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });
  async function create() {
    const result = await new GitWorktreeService(root).createUserWorktree(
      'test',
      base,
      { detached: true, carryDirtyState: true, lazy: true },
    );
    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
    return result.worktree!.path;
  }
  it.each([
    ['true', false],
    ['yes', false],
    ['false', true],
    ['off', true],
  ] as const)(
    'uses the effective worktree.useRelativePaths=%s',
    async (value, lazy) => {
      git(root, 'config', 'worktree.useRelativePaths', String(lazy));
      git(root, 'config', '--add', 'worktree.useRelativePaths', value);
      const cwd = await create();
      expect(await isLazyWorktree(cwd)).toBe(lazy);
      expect((await fs.readdir(cwd)).includes('src')).toBe(!lazy);
      expect(git(cwd, 'rev-parse', 'HEAD')).toBe(base);
      expect(git(cwd, 'status', '--porcelain')).toBe('');
    },
  );
  it('treats a valueless worktree.useRelativePaths key as configured', async () => {
    await fs.mkdir(path.join(root, '.qwen/worktrees'), { recursive: true });
    await fs.appendFile(
      path.join(root, '.git/config'),
      '\n[worktree]\n\tuseRelativePaths\n',
    );
    expect(await planLazyCheckout(root, base)).toBe('git-config');
  });
  it('reports deferred and eager creation decisions', async () => {
    const service = new GitWorktreeService(root);
    const deferred = await service.createUserWorktree('deferred', base, {
      detached: true,
      lazy: true,
    });
    expect(deferred.checkoutDecision).toBe('deferred:eligible');
    const explicit = await service.createUserWorktree('explicit', base, {
      detached: true,
    });
    expect(explicit.checkoutDecision).toBeUndefined();
    expect((await fs.readdir(explicit.worktree!.path)).includes('src')).toBe(
      true,
    );
    const named = await service.createUserWorktree('named', base, {
      lazy: true,
    });
    expect(named.checkoutDecision).toBe('eager:unsupported-options');
    expect((await fs.readdir(named.worktree!.path)).includes('src')).toBe(true);
  });
  it.each(['evil', '', 'a=b', 'a\u2028b', 'unspecified', 'unset'])(
    'does not run repository filter %j during lazy materialization',
    async (driver) => {
      const cwd = await create();
      const markers = ['smudge', 'clean', 'fsmonitor'].map((name) =>
        path.join(root, `${name}-ran`),
      );
      const [smudgeMarker, cleanMarker, fsmonitorMarker] = markers;
      const script = async (name: string, marker: string, tail = '') => {
        const file = path.join(root, `${name}.sh`);
        await fs.writeFile(
          file,
          `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n${tail}`,
          { mode: 0o700 },
        );
        return file;
      };
      git(
        root,
        'config',
        `filter.${driver}.smudge`,
        await script('smudge', smudgeMarker!, 'cat\n'),
      );
      git(
        root,
        'config',
        `filter.${driver}.clean`,
        await script('clean', cleanMarker!, 'cat\n'),
      );
      git(
        root,
        'config',
        'core.fsmonitor',
        await script('fsmonitor', fsmonitorMarker!),
      );
      const infoDir = path.join(root, '.git', 'info');
      await fs.mkdir(infoDir, { recursive: true });
      await fs.writeFile(
        path.join(infoDir, 'attributes'),
        `* filter=${driver}\n`,
      );
      expect(await hasDeferredLazyPath(cwd, path.join(cwd, 'src'))).toBe(true);
      await expect(materializeLazyWorktree(cwd)).rejects.toThrow(
        'repository filter attributes are not allowed',
      );
      expect(await worktreeHasWork(cwd)).toBe(true);
      expect(await isLazyWorktree(cwd)).toBe(true);
      await expect(
        fs.readFile(path.join(cwd, 'src/a'), 'utf8'),
      ).rejects.toMatchObject({
        code: 'ENOENT',
      });
      for (const marker of markers) {
        await expect(fs.stat(marker)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      }
    },
  );
  it('does not run repository hooks during lazy initialization or materialization', async () => {
    const hookMarker = path.join(root, 'hook-ran');
    const hook = path.join(root, '.git', 'hooks', 'post-index-change');
    await fs.mkdir(path.dirname(hook), { recursive: true });
    const installHook = () =>
      fs.writeFile(hook, `#!/bin/sh\ntouch ${JSON.stringify(hookMarker)}\n`, {
        mode: 0o700,
      });
    const worktree = path.join(root, '.qwen/worktrees/hooked-init');
    await fs.mkdir(path.dirname(worktree), { recursive: true });
    await fs.appendFile(
      path.join(root, '.git/info/exclude'),
      '\n.qwen/worktrees/\n',
    );
    git(
      root,
      'worktree',
      'add',
      '-q',
      '--detach',
      '--no-checkout',
      worktree,
      base,
    );
    const plan = await planLazyCheckout(root, base);
    expect(typeof plan).toBe('object');
    await installHook();
    await initializeLazyCheckout(worktree, base, plan as LazyPlan);
    expect(await isLazyWorktree(worktree)).toBe(true);
    await expect(fs.stat(hookMarker)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await fs.unlink(hook);
    const cwd = await create();
    await installHook();
    await materializeLazyWorktree(cwd);
    expect(await fs.readFile(path.join(cwd, 'src/a'), 'utf8')).toBe('original');
    await expect(fs.stat(hookMarker)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
  it('falls back to eager when the default worktree root is a symlink', async () => {
    const target = path.join(root, 'real-worktrees');
    await fs.mkdir(path.join(root, '.qwen'), { recursive: true });
    await fs.mkdir(target);
    await fs.symlink(target, path.join(root, '.qwen/worktrees'));
    const result = await new GitWorktreeService(root).createUserWorktree(
      'linked-root',
      base,
      { detached: true, lazy: true },
    );
    expect(result.success).toBe(true);
    expect(result.checkoutDecision).toBe('eager:unsupported-root');
    expect(await isLazyWorktree(result.worktree!.path)).toBe(false);
    expect(
      await fs.readFile(path.join(result.worktree!.path, 'src/a'), 'utf8'),
    ).toBe('original');
  });
  it('materializes from a subdirectory and recognizes its lazy root', async () => {
    await fs.writeFile(path.join(root, 'src/AGENTS.md'), 'nested');
    git(root, 'add', '.');
    git(root, 'commit', '-qm', 'nested startup');
    base = git(root, 'rev-parse', 'HEAD');
    const cwd = await create();
    const subdir = path.join(cwd, 'src');
    expect(await isLazyWorktree(subdir)).toBe(true);
    await materializeLazyWorktree(subdir);
    expect(await isLazyWorktree(cwd)).toBe(false);
    expect(await isLazyWorktree(subdir)).toBe(false);
    expect(await fs.readFile(path.join(cwd, 'src/a'), 'utf8')).toBe('original');
  });
  it('blocks initial materialization when a startup file was modified', async () => {
    const cwd = await create();
    await fs.writeFile(path.join(cwd, 'AGENTS.md'), 'changed');
    await expect(materializeLazyWorktree(cwd)).rejects.toThrow(/conflicts/);
    expect(await fs.readdir(cwd)).not.toContain('src');
    expect(await isLazyWorktree(cwd)).toBe(true);
  });
  it('blocks initial materialization when a startup file is missing', async () => {
    const cwd = await create();
    await fs.unlink(path.join(cwd, 'AGENTS.md'));
    await expect(materializeLazyWorktree(cwd)).rejects.toThrow(
      /Missing lazy worktree startup file/,
    );
    expect(await fs.readdir(cwd)).not.toContain('src');
    expect(await isLazyWorktree(cwd)).toBe(true);
  });
  it.each(['update-index', 'checkout-index'] as const)(
    'resumes an interrupted initialization before the index %s step',
    async (stage) => {
      const worktree = path.join(root, '.qwen/worktrees/interrupted');
      await fs.mkdir(path.dirname(worktree), { recursive: true });
      await fs.appendFile(
        path.join(root, '.git/info/exclude'),
        '\n.qwen/worktrees/\n',
      );
      git(
        root,
        'worktree',
        'add',
        '-q',
        '--detach',
        '--no-checkout',
        worktree,
        base,
      );
      const plan = await planLazyCheckout(root, base);
      expect(typeof plan).toBe('object');
      const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
      const bin = path.join(root, '.git/bin-init');
      await fs.mkdir(bin);
      const pattern =
        stage === 'update-index'
          ? "*'update-index --skip-worktree'*"
          : "*'checkout-index --all'*";
      await fs.writeFile(
        path.join(bin, 'git'),
        `#!/bin/sh
case "$*" in
  ${pattern}) exit 71;;
esac
exec "${real}" "$@"\n`,
        { mode: 0o755 },
      );
      const originalPath = process.env['PATH'];
      vi.stubEnv('PATH', `${bin}:${originalPath}`);
      try {
        await expect(
          initializeLazyCheckout(worktree, base, plan as LazyPlan),
        ).rejects.toMatchObject({ code: 71 });
      } finally {
        vi.stubEnv('PATH', originalPath);
      }
      expect(await isLazyWorktree(worktree)).toBe(true);
      expect(await worktreeHasWork(worktree)).toBe(true);
      await materializeLazyWorktree(worktree);
      expect(await isLazyWorktree(worktree)).toBe(false);
      expect(await fs.readFile(path.join(worktree, 'src/a'), 'utf8')).toBe(
        'original',
      );
    },
  );
  it('serializes materialization behind initialization while the init marker exists', async () => {
    const worktree = path.join(root, '.qwen/worktrees/blocked-init');
    await fs.mkdir(path.dirname(worktree), { recursive: true });
    await fs.appendFile(
      path.join(root, '.git/info/exclude'),
      '\n.qwen/worktrees/\n',
    );
    git(
      root,
      'worktree',
      'add',
      '-q',
      '--detach',
      '--no-checkout',
      worktree,
      base,
    );
    const plan = await planLazyCheckout(root, base);
    expect(typeof plan).toBe('object');
    const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const bin = path.join(root, '.git/bin-block');
    const started = path.join(root, '.git/init-started');
    const release = path.join(root, '.git/init-release');
    await fs.mkdir(bin);
    await fs.writeFile(
      path.join(bin, 'git'),
      `#!/bin/sh
case "$*" in
  *'read-tree'*)
    touch '${started}'
    while [ ! -f '${release}' ]; do sleep 0.02; done
    ;;
esac
exec "${real}" "$@"\n`,
      { mode: 0o755 },
    );
    const originalPath = process.env['PATH'];
    vi.stubEnv('PATH', `${bin}:${originalPath}`);
    try {
      const init = initializeLazyCheckout(worktree, base, plan as LazyPlan);
      await vi.waitFor(
        async () => {
          await fs.access(started);
        },
        { timeout: 5_000 },
      );
      expect(await isLazyWorktree(worktree)).toBe(true);
      let materialized = false;
      const materialize = materializeLazyWorktree(worktree).then(() => {
        materialized = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(materialized).toBe(false);
      await fs.writeFile(release, 'go');
      await Promise.all([init, materialize]);
      expect(materialized).toBe(true);
      expect(await fs.readFile(path.join(worktree, 'src/a'), 'utf8')).toBe(
        'original',
      );
      expect(await isLazyWorktree(worktree)).toBe(false);
    } finally {
      await fs.writeFile(release, 'go').catch(() => {});
      vi.stubEnv('PATH', originalPath);
    }
  });
  async function interrupt(
    stage: 'partial' | 'checkout' | 'index' | 'committed',
  ) {
    await fs.writeFile(
      path.join(root, '.gitattributes'),
      'src/a text eol=crlf\n',
    );
    await fs.writeFile(path.join(root, 'src/a'), 'original\n');
    await fs.chmod(path.join(root, 'src/a'), 0o755);
    git(root, 'add', '.');
    git(root, 'commit', '-qm', 'attributes');
    base = git(root, 'rev-parse', 'HEAD');
    const cwd = await create();
    const admin = git(cwd, 'rev-parse', '--absolute-git-dir');
    const bin = path.join(admin, 'bin');
    await fs.mkdir(bin);
    const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    await fs.writeFile(
      path.join(bin, 'git'),
      `#!/bin/sh
case "$*" in
  *'checkout-index --ignore-skip-worktree-bits'*)
    case ${stage} in
      partial) cat >/dev/null; "${real}" checkout-index --ignore-skip-worktree-bits src/a && exit 71;;
      checkout) "${real}" "$@" && exit 71;;
    esac;;
  *'update-index --no-skip-worktree'*)
    case ${stage} in
      index) exit 71;;
      committed) "${real}" "$@" && exit 71;;
    esac;;
esac
exec "${real}" "$@"\n`,
      { mode: 0o755 },
    );
    const originalPath = process.env['PATH'];
    vi.stubEnv('PATH', `${bin}:${originalPath}`);
    try {
      await expect(materializeLazyWorktree(cwd)).rejects.toMatchObject({
        code: 71,
      });
    } finally {
      vi.stubEnv('PATH', originalPath);
    }
    expect(await isLazyWorktree(cwd)).toBe(true);
    expect(git(cwd, 'ls-files', '-v', 'src/a')).toBe(
      stage === 'committed' ? 'H src/a' : 'S src/a',
    );
    return cwd;
  }
  it.each(['partial', 'checkout', 'index', 'committed'] as const)(
    'resumes %s without rewriting existing files',
    async (stage) => {
      const cwd = await interrupt(stage);
      const file = path.join(cwd, 'src/a');
      const before = await fs.stat(file, { bigint: true });
      expect(await fs.readFile(file, 'utf8')).toBe('original\r\n');
      expect((await fs.readdir(cwd)).includes('space\nand newline')).toBe(
        stage !== 'partial',
      );
      await fs.writeFile(path.join(root, 'src/a'), 'moved');
      git(root, 'commit', '-qam', 'advance');
      await Promise.all([
        materializeLazyWorktree(cwd),
        materializeLazyWorktree(cwd),
      ]);
      expect(await fs.stat(file, { bigint: true })).toMatchObject({
        ino: before.ino,
        ctimeNs: before.ctimeNs,
        mode: before.mode,
      });
      expect(
        await fs.readFile(path.join(cwd, 'space\nand newline'), 'utf8'),
      ).toBe('other');
      expect(git(cwd, 'rev-parse', 'HEAD')).toBe(base);
      expect(git(cwd, 'ls-files', '-v')).not.toMatch(/^S /m);
      expect(git(cwd, 'status', '--porcelain')).toBe('');
      expect(
        (await fs.readdir(git(cwd, 'rev-parse', '--absolute-git-dir'))).filter(
          (name) => /^qwen-(lazy|verify)/.test(name),
        ),
      ).toEqual([]);
    },
  );
  it.each([
    'edit',
    'mode',
    'eol',
    'symlink',
    'hardlink',
    'startup',
    'extra',
    'unexpected sibling',
    'head',
    'index',
    'flag',
    'directory',
  ])('blocks retry after %s drift', async (kind) => {
    const cwd = await interrupt('partial');
    const a = path.join(cwd, 'src/a');
    const missing = path.join(cwd, 'space\nand newline');
    if (kind === 'edit') await fs.writeFile(a, 'user edit');
    if (kind === 'mode') {
      git(root, 'config', 'core.fileMode', 'false');
      await fs.chmod(a, 0o644);
    }
    if (kind === 'eol') await fs.writeFile(a, 'original\n');
    if (kind === 'symlink') {
      await fs.rename(path.join(cwd, 'src'), path.join(root, 'saved'));
      await fs.symlink(path.join(root, 'saved'), path.join(cwd, 'src'));
    }
    if (kind === 'hardlink') await fs.link(a, path.join(root, 'saved'));
    if (kind === 'startup')
      await fs.writeFile(path.join(cwd, 'AGENTS.md'), 'changed');
    if (kind === 'extra') await fs.writeFile(missing, 'user file');
    if (kind === 'unexpected sibling')
      await fs.writeFile(path.join(cwd, 'src/other'), 'not tracked');
    if (kind === 'head') {
      git(root, 'commit', '--allow-empty', '-qm', 'advance');
      git(cwd, 'update-ref', 'HEAD', git(root, 'rev-parse', 'HEAD'));
    }
    if (kind === 'index') git(cwd, 'update-index', '--force-remove', 'src/a');
    if (kind === 'flag')
      git(cwd, 'update-index', '--no-skip-worktree', 'src/a');
    if (kind === 'directory') {
      await fs.rename(cwd, `${cwd}-old`);
      await fs.cp(`${cwd}-old`, cwd, { recursive: true });
    }
    const original = await fs.readFile(a);
    await expect(materializeLazyWorktree(cwd)).rejects.toThrow();
    expect(await fs.readFile(a)).toEqual(original);
    expect(await isLazyWorktree(cwd)).toBe(true);
    if (kind === 'extra')
      expect(await fs.readFile(missing, 'utf8')).toBe('user file');
    else expect(await fs.readdir(cwd)).not.toContain('space\nand newline');
  });
  it.each(['staged', 'deleted'])(
    'does not finalize when a file is %s during recovery',
    async (kind) => {
      const cwd = await interrupt('partial');
      const bin = path.join(git(cwd, 'rev-parse', '--absolute-git-dir'), 'bin');
      const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
      await fs.writeFile(
        path.join(bin, 'git'),
        `#!/bin/sh
case "$*" in
  *'update-index --no-skip-worktree'*)
    "${real}" "$@" || exit 1
    ${kind === 'staged' ? 'echo edit > src/a && "' + real + '" add src/a' : 'rm src/a'}
    exit $?;;
esac
exec "${real}" "$@"\n`,
      );
      vi.stubEnv('PATH', `${bin}:${process.env['PATH']}`);
      await expect(materializeLazyWorktree(cwd)).rejects.toThrow();
      expect(await isLazyWorktree(cwd)).toBe(true);
      if (kind === 'staged') expect(git(cwd, 'show', ':src/a')).toBe('edit');
      else expect(await fs.readdir(path.join(cwd, 'src'))).toEqual([]);
    },
  );
  it('does not repair a user deletion after the index committed', async () => {
    const cwd = await interrupt('committed');
    await fs.unlink(path.join(cwd, 'src/a'));
    await expect(materializeLazyWorktree(cwd)).rejects.toThrow();
    expect(await fs.readdir(path.join(cwd, 'src'))).toEqual([]);
  });
  it('still refuses an identical file before the first successful preflight', async () => {
    const cwd = await create();
    await fs.mkdir(path.join(cwd, 'src'));
    await fs.writeFile(path.join(cwd, 'src/a'), 'original');
    for (let i = 0; i < 2; i++)
      await expect(materializeLazyWorktree(cwd)).rejects.toThrow(/conflicts/);
  });
  it('checks out before running a newly registered command that needs files', async () => {
    const cwd = await create();
    const runner = new HookRunner();
    for (const requiresCheckout of [false, true]) {
      const result = await runner.executeHook(
        {
          type: HookType.Command,
          command: requiresCheckout ? 'test -f src/a' : 'test ! -e src/a',
          requiresCheckout,
        },
        HookEventName.SessionStart,
        {
          cwd,
          session_id: 'test',
          transcript_path: '',
          hook_event_name: HookEventName.SessionStart,
          timestamp: new Date().toISOString(),
        },
      );
      expect(result.success).toBe(true);
      expect(await isLazyWorktree(cwd)).toBe(!requiresCheckout);
    }
  });
  it.each([
    [{ type: HookType.Command, command: 'test -f src/a' }, true],
    [{ type: HookType.Prompt, prompt: 'review' }, false],
  ] as const)(
    'materializes for a hot-reloaded hook %j',
    async (hook, success) => {
      const cwd = await create();
      const runner = new HookRunner();
      const result = await runner.executeHook(
        hook,
        HookEventName.UserPromptSubmit,
        {
          cwd,
          session_id: 'test',
          transcript_path: '',
          hook_event_name: HookEventName.UserPromptSubmit,
          timestamp: new Date().toISOString(),
        },
      );
      expect(result.success).toBe(success);
      expect(await isLazyWorktree(cwd)).toBe(hook.type !== HookType.Command);
    },
  );
  it('accepts startup files created under a different umask', async () => {
    await fs.mkdir(path.join(root, '.qwen'));
    await fs.writeFile(path.join(root, '.qwen/run.sh'), '#!/bin/sh\nexit 0\n', {
      mode: 0o755,
    });
    git(root, 'add', '.');
    git(root, 'commit', '-qm', 'executable startup file');
    base = git(root, 'rev-parse', 'HEAD');
    const original = process.umask(0o077);
    let cwd: string;
    try {
      cwd = await create();
    } finally {
      process.umask(original);
    }
    const previous = process.umask(0o002);
    try {
      await materializeLazyWorktree(cwd);
    } finally {
      process.umask(previous);
    }
    expect(await isLazyWorktree(cwd)).toBe(false);
    expect(await fs.readFile(path.join(cwd, 'src/a'), 'utf8')).toBe('original');
    expect(
      (await fs.stat(path.join(cwd, '.qwen/run.sh'))).mode & 0o111,
    ).not.toBe(0);
  });
  it('classifies an abort during lazy materialization as cancelled', async () => {
    const cwd = await create();
    const controller = new AbortController();
    const promise = new HookRunner().executeHook(
      { type: HookType.Command, command: 'true' },
      HookEventName.SessionStart,
      {
        cwd,
        session_id: 'test',
        transcript_path: '',
        hook_event_name: HookEventName.SessionStart,
        timestamp: new Date().toISOString(),
      },
      controller.signal,
    );
    controller.abort();
    const result = await promise;
    expect(result.outcome).toBe('cancelled');
    expect(await isLazyWorktree(cwd)).toBe(false);
  });
  it('ignores global includeIf and fsmonitor but rejects local checkout config', async () => {
    const globalConfig = path.join(root, '.git/test-global.gitconfig');
    await fs.writeFile(
      globalConfig,
      '[includeIf "gitdir:/nonexistent/"]\n\tpath = missing\n[core]\n\tfsmonitor = false\n',
    );
    vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);
    const cwd = await create();
    expect(await isLazyWorktree(cwd)).toBe(true);
    git(root, 'config', 'core.fsmonitor', 'false');
    const blocked = await new GitWorktreeService(root).createUserWorktree(
      'blocked',
      base,
      { detached: true, lazy: true },
    );
    expect(blocked.checkoutDecision).toBe('eager:git-config');
  });
  it('keeps instructions, clean status and a pinned checkout across concurrent readers', async () => {
    const cwd = await create();
    expect((await fs.readdir(cwd)).sort()).toEqual(['.git', 'AGENTS.md']);
    expect(await fs.readFile(path.join(cwd, 'AGENTS.md'), 'utf8')).toBe(
      'Use local tools',
    );
    expect(git(cwd, 'status', '--porcelain')).toBe('');
    expect(await worktreeHasWork(cwd)).toBe(false);
    await fs.writeFile(path.join(root, 'src/a'), 'main changed');
    git(root, 'commit', '-qam', 'advance');
    await Promise.all([
      materializeLazyWorktree(cwd),
      materializeLazyWorktree(cwd),
    ]);
    expect(await isLazyWorktree(cwd)).toBe(false);
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(base);
    expect(git(cwd, 'ls-files', '-v')).not.toMatch(/^S /m);
    expect(await fs.readFile(path.join(cwd, 'src/a'), 'utf8')).toBe('original');
    expect(git(cwd, 'status', '--porcelain')).toBe('');
    await fs.writeFile(path.join(cwd, 'src/a'), 'session edit');
    await materializeLazyWorktree(cwd);
    expect(await fs.readFile(path.join(cwd, 'src/a'), 'utf8')).toBe(
      'session edit',
    );
    expect(await fs.readFile(path.join(root, 'src/a'), 'utf8')).toBe(
      'main changed',
    );
  });
  it('aborts while waiting for a live lazy lock', async () => {
    const cwd = await create();
    const lockDir = `${lazyWorktreePendingPath(cwd)!}.lock`;
    await fs.mkdir(lockDir);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    await expect(
      materializeLazyWorktree(cwd, controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
  it('refuses a collision without replacing the user file', async () => {
    const cwd = await create();
    await fs.mkdir(path.join(cwd, 'src'));
    await fs.writeFile(path.join(cwd, 'src/a'), 'user');
    expect(await worktreeHasWork(cwd)).toBe(true);
    await expect(materializeLazyWorktree(cwd)).rejects.toThrow();
    expect(await isLazyWorktree(cwd)).toBe(true);
    expect(await fs.readFile(path.join(cwd, 'src/a'), 'utf8')).toBe('user');
  });
  it('runs post-checkout hooks through the existing eager path', async () => {
    await fs.writeFile(
      path.join(root, '.git/hooks/post-checkout'),
      '#!/bin/sh\ntest -f src/a && touch hook-ran\n',
      { mode: 0o755 },
    );
    const cwd = await create();
    expect(await isLazyWorktree(cwd)).toBe(false);
    expect(await fs.readFile(path.join(cwd, 'hook-ran'), 'utf8')).toBe('');
  });
  it('does not write through a replaced directory', async () => {
    const cwd = await create();
    const elsewhere = path.join(root, 'elsewhere');
    await fs.mkdir(elsewhere);
    await fs.symlink(elsewhere, path.join(cwd, 'src'));
    await expect(materializeLazyWorktree(cwd)).rejects.toThrow();
    expect(await fs.readdir(elsewhere)).toEqual([]);
    expect((await fs.lstat(path.join(cwd, 'src'))).isSymbolicLink()).toBe(true);
  });
  it('refuses a replaced HEAD before touching files', async () => {
    const cwd = await create();
    await fs.writeFile(path.join(root, 'src/a'), 'advanced');
    git(root, 'commit', '-qam', 'advance');
    git(cwd, 'update-ref', 'HEAD', git(root, 'rev-parse', 'HEAD'));
    await expect(materializeLazyWorktree(cwd)).rejects.toThrow(
      /identity or base/,
    );
    expect(await fs.readdir(cwd)).not.toContain('src');
  });
  it('refuses index drift', async () => {
    const cwd = await create();
    git(cwd, 'update-index', '--force-remove', 'AGENTS.md');
    expect(await worktreeHasWork(cwd)).toBe(true);
    await expect(materializeLazyWorktree(cwd)).rejects.toThrow();
    expect(await isLazyWorktree(cwd)).toBe(true);
  });
  it('carries dirty files through the original checkout', async () => {
    await fs.writeFile(path.join(root, 'src/a'), 'dirty');
    const cwd = await create();
    expect(await isLazyWorktree(cwd)).toBe(false);
    expect(await fs.readFile(path.join(cwd, 'src/a'), 'utf8')).toBe('dirty');
  });
  it('keeps nested startup files and uses Git attributes for deferred siblings', async () => {
    git(root, 'config', 'extensions.worktreeConfig', 'true');
    git(root, 'config', 'core.hooksPath', '.hooks/_');
    await fs.mkdir(path.join(root, '.hooks'));
    await fs.mkdir(path.join(root, '.qwen/skills/test'), { recursive: true });
    const inputs = {
      'AGENTS.md': 'Use `@scope/project`',
      'src/AGENTS.md': 'nested only',
      'src/.gitignore': 'build/',
      'src/.gitattributes': 'a text eol=crlf\n*.bin binary\n',
      '.hooks/pre-commit': '#!/bin/sh\n',
      '.qwen/skills/test/SKILL.md': 'skill',
    };
    for (const [name, text] of Object.entries(inputs))
      await fs.writeFile(path.join(root, name), text);
    await fs.writeFile(path.join(root, 'src/a'), 'line\n');
    const binary = Buffer.from([0, 10, 13, 10, 255]);
    await fs.writeFile(path.join(root, 'src/x.bin'), binary);
    git(root, 'add', '.');
    git(root, 'commit', '-qm', 'nested');
    base = git(root, 'rev-parse', 'HEAD');
    const cwd = await create();
    expect(await isLazyWorktree(cwd)).toBe(true);
    expect(git(cwd, 'config', 'core.hooksPath')).toBe('.hooks/_');
    for (const [name, text] of Object.entries(inputs))
      if (!name.startsWith('.hooks'))
        expect(await fs.readFile(path.join(cwd, name), 'utf8')).toBe(text);
    for (const dir of [cwd, path.join(cwd, 'src')]) {
      const { memoryContent } = await loadServerHierarchicalMemory(
        dir,
        [],
        new FileDiscoveryService(dir),
        [],
        true,
      );
      expect(memoryContent).toContain('Use `@scope/project`');
      expect(memoryContent.includes('nested only')).toBe(dir !== cwd);
    }
    expect(await fs.readdir(path.join(cwd, 'src'))).not.toContain('a');
    expect(await worktreeHasWork(cwd)).toBe(false);
    await materializeLazyWorktree(cwd);
    expect(await fs.readFile(path.join(cwd, 'src/a'), 'utf8')).toBe('line\r\n');
    expect(await fs.readFile(path.join(cwd, 'src/x.bin'))).toEqual(binary);
    expect(git(cwd, 'status', '--porcelain')).toBe('');
  });
  it('rejects a changed nested attribute file before writing siblings', async () => {
    await fs.writeFile(
      path.join(root, 'src/.gitattributes'),
      'a text eol=lf\n',
    );
    git(root, 'add', '.');
    git(root, 'commit', '-qm', 'attributes');
    base = git(root, 'rev-parse', 'HEAD');
    const cwd = await create();
    await fs.writeFile(
      path.join(cwd, 'src/.gitattributes'),
      'a text eol=crlf\n',
    );
    await expect(materializeLazyWorktree(cwd)).rejects.toThrow();
    expect(await fs.readdir(path.join(cwd, 'src'))).toEqual(['.gitattributes']);
    expect(await isLazyWorktree(cwd)).toBe(true);
  });
  it('refuses a user file beside nested instructions before writing any source', async () => {
    await fs.writeFile(path.join(root, 'src/AGENTS.md'), 'local');
    git(root, 'add', '.');
    git(root, 'commit', '-qm', 'instructions');
    base = git(root, 'rev-parse', 'HEAD');
    const cwd = await create();
    await fs.writeFile(path.join(cwd, 'src/a'), 'user');
    await expect(materializeLazyWorktree(cwd)).rejects.toThrow(/conflicts/);
    expect(await fs.readFile(path.join(cwd, 'src/a'), 'utf8')).toBe('user');
    expect(await fs.readdir(cwd)).not.toContain('space\nand newline');
  });
  async function installHusky() {
    const cli = fileURLToPath(
      new URL('../../../../node_modules/husky/bin.js', import.meta.url),
    );
    execFileSync(process.execPath, [cli], {
      cwd: root,
      env: { PATH: process.env['PATH'], HOME: root, HUSKY: '1' },
    });
    expect(git(root, 'config', 'core.hooksPath')).toBe('.husky/_');
    return path.join(root, '.husky');
  }
  it('invokes the exact idle Husky wrapper once like native worktree add', async () => {
    const dir = await installHusky();
    const log = path.join(root, '.git/probe');
    vi.stubEnv('HUSKY', '1');
    const bin = path.join(root, '.git/bin');
    await fs.mkdir(bin);
    await fs.writeFile(
      path.join(bin, 'sh'),
      `#!/bin/sh
case "$1" in */.husky/_/post-checkout)
  printf '%s\\n' "$1|$2|$3|$4|$(pwd -P)|$(readlink /proc/self/fd/0)|$(env | sort | sed '/^PWD=/d' | sha256sum)" >> '${log}' ;;
esac
exec /bin/sh "$@"\n`,
      { mode: 0o755 },
    );
    vi.stubEnv('PATH', `${bin}:${process.env['PATH']}`);
    const service = new GitWorktreeService(root);
    const native = await service.createUserWorktree('native', base, {
      detached: true,
    });
    expect(native.success).toBe(true);
    const cwd = await create();
    expect(await isLazyWorktree(cwd)).toBe(true);
    await materializeLazyWorktree(cwd);
    const records = (await fs.readFile(log, 'utf8')).trim().split('\n');
    expect(records).toHaveLength(2);
    expect(records[0]).toContain(
      `${dir}/_/post-checkout|${'0'.repeat(40)}|${base}|1|${native.worktree!.path}|`,
    );
    expect(records[1]).toBe(records[0].replace(native.worktree!.path, cwd));
  });
  it('does not repeat an idle Husky hook when recovery resumes after the hook stage', async () => {
    await installHusky();
    const log = path.join(root, '.git/probe');
    vi.stubEnv('HUSKY', '1');
    const bin = path.join(root, '.git/bin');
    await fs.mkdir(bin);
    await fs.writeFile(
      path.join(bin, 'sh'),
      `#!/bin/sh
case "$1" in */.husky/_/post-checkout)
  printf 'ran\\n' >> '${log}' ;;
esac
exec /bin/sh "$@"\n`,
      { mode: 0o755 },
    );
    const originalPath = process.env['PATH'];
    vi.stubEnv('PATH', `${bin}:${originalPath}`);
    try {
      const cwd = await create();
      const gitFile = (
        await fs.readFile(path.join(cwd, '.git'), 'utf8')
      ).trim();
      const admin = path.resolve(cwd, gitFile.replace(/^gitdir:\s*/, ''));
      const pending = path.join(admin, 'qwen-lazy');
      const [worktreeStat, adminStat] = await Promise.all([
        fs.lstat(cwd, { bigint: true }),
        fs.lstat(admin, { bigint: true }),
      ]);
      await fs.writeFile(
        pending,
        `${base} init ${worktreeStat.dev}:${worktreeStat.ino}:${adminStat.dev}:${adminStat.ino}`,
      );
      await materializeLazyWorktree(cwd);
      expect(await isLazyWorktree(cwd)).toBe(false);
      expect((await fs.readFile(log, 'utf8')).trim().split('\n')).toHaveLength(
        1,
      );
    } finally {
      vi.stubEnv('PATH', originalPath);
    }
  });
  it('does not treat a linked Husky helper as an idle local wrapper', async () => {
    const dir = await installHusky();
    const helper = path.join(dir, '_/h');
    const outside = path.join(root, '.git/helper');
    await fs.rename(helper, outside);
    await fs.symlink(outside, helper);
    const cwd = await create();
    expect(await isLazyWorktree(cwd)).toBe(false);
    expect(await fs.readFile(path.join(cwd, 'src/a'), 'utf8')).toBe('original');
  });
  it.each(['post-checkout', '_/h', '_/post-checkout'])(
    'keeps Husky eager when %s has custom behavior',
    async (name) => {
      const dir = await installHusky();
      await fs.appendFile(path.join(root, '.git/info/exclude'), '\n.husky/\n');
      await fs.appendFile(
        path.join(dir, name),
        '\ntest -f src/a && pwd > hook-ran\n',
      );
      const cwd = await create();
      expect(await isLazyWorktree(cwd)).toBe(false);
      expect(await fs.readFile(path.join(cwd, 'src/a'), 'utf8')).toBe(
        'original',
      );
      if (name === 'post-checkout')
        expect(
          (await fs.readFile(path.join(cwd, 'hook-ran'), 'utf8')).trim(),
        ).toBe(cwd);
    },
  );
  it('honors a source-only executable relative post-checkout in the target cwd', async () => {
    git(root, 'config', 'core.hooksPath', '.hooks/_');
    await fs.appendFile(path.join(root, '.git/info/exclude'), '\n.hooks/\n');
    await fs.mkdir(path.join(root, '.hooks/_'), { recursive: true });
    await fs.writeFile(
      path.join(root, '.hooks/_/post-checkout'),
      '#!/bin/sh\ntest -f src/a && pwd > hook-ran\n',
      { mode: 0o755 },
    );
    const cwd = await create();
    expect(await isLazyWorktree(cwd)).toBe(false);
    expect((await fs.readFile(path.join(cwd, 'hook-ran'), 'utf8')).trim()).toBe(
      cwd,
    );
  });
  it('does not treat non-ASCII-whitespace-prefixed attribute lines as comments', async () => {
    await fs.writeFile(
      path.join(root, '.gitattributes'),
      '* -text\n\uFEFF#* filter=a\u2028b\n',
    );
    await fs.mkdir(path.join(root, '.qwen'), { recursive: true });
    await fs.writeFile(path.join(root, '.qwen', '\uFEFF#pwn.txt'), 'x');
    git(root, 'add', '.gitattributes', '.qwen');
    git(root, 'commit', '-qm', 'non-ascii attributes');
    base = git(root, 'rev-parse', 'HEAD');
    const result = await new GitWorktreeService(root).createUserWorktree(
      'attrs',
      base,
      { detached: true, lazy: true },
    );
    expect(result.checkoutDecision).not.toBe('deferred:eligible');
    expect(await isLazyWorktree(result.worktree!.path)).toBe(false);
  });
  it.each([
    ['.mcp.json', '{}'],
    ['src/AGENTS.md', '@./a'],
    ['.gitattributes', '* filter=custom'],
    ['.qwen/settings.json', '{}'],
    ['.qwen/QWEN.local.md', '@./src/a'],
    ['.gitattributes', '[attr]custom filter=smudge\n* custom'],
    ['.gitattributes', '*.txt working-tree-encoding=UTF-16'],
  ])('uses full checkout for %s', async (name, text) => {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), text);
    git(root, 'add', name);
    git(root, 'commit', '-qm', 'startup');
    base = git(root, 'rev-parse', 'HEAD');
    const cwd = await create();
    expect(await isLazyWorktree(cwd)).toBe(false);
    expect(await fs.readFile(path.join(cwd, 'src/a'), 'utf8')).toBe('original');
  });
});
