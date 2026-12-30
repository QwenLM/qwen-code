/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  writeFile,
  readFile,
  rm,
  symlink,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import {
  diffPrCommits,
  dockerPrIsolation,
  fetchPrCommits,
  materializePrHead,
} from './github-pr-isolation.js';

it.skipIf(process.platform === 'win32')(
  'pins diff prefixes and keeps quoted paths for review',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'pr-diff-'));
    try {
      const git = (...args: string[]) =>
        execFileSync(
          'git',
          [
            '-c',
            'user.name=test',
            '-c',
            'user.email=test@example.invalid',
            ...args,
          ],
          { cwd: root, encoding: 'utf8' },
        ).trim();
      git('init', '--template=', '-q');
      await writeFile(join(root, 'quote"file.txt'), 'old\n');
      git('add', '-A');
      git('commit', '--no-gpg-sign', '-qm', 'base');
      const base = git('rev-parse', 'HEAD');
      await writeFile(join(root, 'quote"file.txt'), 'new\n');
      git('add', '-A');
      git('commit', '--no-gpg-sign', '-qm', 'head');
      const head = git('rev-parse', 'HEAD');
      git('config', 'diff.noprefix', 'true');
      git('config', 'diff.srcPrefix', 'x/');
      git('config', 'diff.dstPrefix', 'y/');
      const patch = await diffPrCommits(
        root,
        base,
        head,
        new AbortController().signal,
      );
      expect(patch).toContain('+++ "b/quote\\"file.txt"');
      expect(patch).not.toContain('+++ "quote');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('rejects verify-pr before route lookup or fetch', async () => {
  const isolation = dockerPrIsolation({
    image: '',
    bundleDir: '',
    usageDir: '',
    maxRequests: 1,
    maxTokens: 10,
    flashCatalog: new Map(),
    budgetError: (code) => new Error(code),
    readRevision: async () => {
      throw new Error('unexpected lookup');
    },
    verifyAction: async () => {
      throw new Error('unexpected review');
    },
  });
  await expect(
    isolation.prepareIsolation(
      { workspaceCwd: '/work' },
      {
        action: 'verify-pr',
        publish: false,
        repository: 'example.invalid/team/repo',
        prNumber: 42,
        headSha: 'a'.repeat(40),
        sessionId: 'test',
        modelServiceId: 'missing',
      },
      new AbortController().signal,
    ),
  ).rejects.toThrow('verify-pr is unavailable');
});

it.skipIf(process.platform === 'win32')(
  'compares only PR changes after divergence on a non-main target',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'pr-base-'));
    try {
      const git = (...args: string[]) =>
        execFileSync(
          'git',
          [
            '-c',
            'user.name=test',
            '-c',
            'user.email=test@example.invalid',
            ...args,
          ],
          { cwd: root, encoding: 'utf8' },
        ).trim();
      git('init', '--template=', '-q', '-b', 'release/1');
      const commit = async (file: string) => {
        await writeFile(join(root, file), file);
        git('add', file);
        git('commit', '--no-gpg-sign', '-qm', file);
        return git('rev-parse', 'HEAD');
      };
      const older = await commit('older');
      const fork = await commit('shared');
      const tree = git('rev-parse', 'HEAD^{tree}');
      let tip = fork;
      for (let i = 0; i < 35; i++)
        tip = git('commit-tree', tree, '-p', tip, '-m', 'advance');
      // At depth 32 only the shortcut to older is visible, hiding the true fork.
      tip = git('commit-tree', tree, '-p', tip, '-p', older, '-m', 'shortcut');
      git('update-ref', 'refs/heads/release/1', tip);
      const baseRefOid = await commit('target-only');
      git('switch', '-qc', 'main', fork);
      await commit('main-only');
      git('switch', '-qc', 'topic', fork);
      const head = await commit('pr-only');
      git('update-ref', 'refs/pull/42/head', head);
      const bare = join(root, 'objects.git');
      await mkdir(bare);
      const target = { baseRefName: 'release/1', baseRefOid };
      const fetch = () =>
        fetchPrCommits(
          bare,
          `file://${root}`,
          42,
          head,
          new AbortController().signal,
          target,
        );
      const { base } = await fetch();
      expect(git('-C', bare, 'diff', '--name-only', base, head)).toBe(
        'pr-only',
      );
      expect(base).toBe(fork);
      target.baseRefOid = fork;
      await expect(fetch()).rejects.toThrow('PR target changed');
      target.baseRefName = 'unrelated';
      target.baseRefOid = git('commit-tree', tree, '-m', 'root');
      git('update-ref', 'refs/heads/unrelated', target.baseRefOid);
      await expect(
        fetchPrCommits(
          await mkdtemp(join(root, 'other-')),
          `file://${root}`,
          42,
          head,
          new AbortController().signal,
          target,
        ),
      ).rejects.toThrow('unique PR merge-base');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform === 'win32')(
  'reads a pinned commit, excludes PR configuration and rejects links',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'pr-snapshot-'));
    try {
      const git = (...args: string[]) =>
        execFileSync(
          'git',
          [
            '-c',
            'user.name=test',
            '-c',
            'user.email=test@example.invalid',
            ...args,
          ],
          { cwd: root, encoding: 'utf8' },
        ).trim();
      git('init', '--template=', '-q');
      await mkdir(join(root, '.qwen'));
      await writeFile(join(root, '.qwen/settings.json'), '{}');
      await writeFile(join(root, 'code'), 'pinned');
      git('add', '-f', '.qwen', 'code');
      git('commit', '--no-gpg-sign', '-qm', 'pinned');
      const head = git('rev-parse', 'HEAD');
      await writeFile(join(root, 'code'), 'new');
      await symlink('code', join(root, 'link'));
      git('add', '-f', 'link', 'code');
      git('commit', '--no-gpg-sign', '-qm', 'new');
      const signal = new AbortController().signal;
      git('update-ref', 'refs/heads/main', git('rev-parse', 'HEAD'));
      git('update-ref', 'refs/pull/42/head', head);
      const bare = join(root, 'objects.git');
      await mkdir(bare);
      const target = {
        baseRefName: 'main',
        baseRefOid: git('rev-parse', 'HEAD'),
      };
      expect(
        await fetchPrCommits(bare, `file://${root}`, 42, head, signal, target),
      ).toEqual({ head, base: head });
      await expect(
        fetchPrCommits(
          bare,
          `file://${root}`,
          42,
          'f'.repeat(40),
          signal,
          target,
        ),
      ).rejects.toThrow('PR head changed');
      await materializePrHead(bare, head, join(root, 'snapshot'), signal);
      expect(await readFile(join(root, 'snapshot/code'), 'utf8')).toBe(
        'pinned',
      );
      await expect(
        readFile(join(root, 'snapshot/.qwen/settings.json')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(
        materializePrHead(
          root,
          git('rev-parse', 'HEAD'),
          join(root, 'bad'),
          signal,
        ),
      ).rejects.toThrow('Unsupported PR tree entry');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
