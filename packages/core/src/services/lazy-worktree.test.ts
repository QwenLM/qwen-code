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
import { isLazyWorktree, materializeLazyWorktree } from './lazy-worktree.js';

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
  it('leaves ordinary nested linked worktrees alone', async () => {
    const parent = await create();
    await materializeLazyWorktree(parent);
    const child = path.join(parent, '.qwen/worktrees/child');
    git(parent, 'worktree', 'add', '-q', '--detach', child, base);
    await materializeLazyWorktree(child);
    expect(await isLazyWorktree(child)).toBe(false);
    expect(await fs.readFile(path.join(child, 'src/a'), 'utf8')).toBe(
      'original',
    );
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
