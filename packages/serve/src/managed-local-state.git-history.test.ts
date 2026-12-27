/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, execFileSync, spawnSync } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openManagedLocalState } from './managed-local-state.js';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
    env: {
      PATH: process.env['PATH'],
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
    },
  });
  return stdout;
}

function runGitWithInput(cwd: string, args: string[], input: string): string {
  const result = spawnSync('git', ['-C', cwd, ...args], {
    env: {
      PATH: process.env['PATH'],
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
    },
    input,
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  }
  return result.stdout;
}

async function configureGitIdentity(cwd: string): Promise<void> {
  await runGit(cwd, ['config', 'user.name', 'Test']);
  await runGit(cwd, ['config', 'user.email', 'test@example.com']);
}

const LARGE_TRACKED_PATHS = Array.from(
  { length: 750 },
  (_, index) =>
    `.qwen/managed-local/overflow-${String(index).padStart(4, '0')}-${'x'.repeat(90)}`,
);

async function stageManyManagedPaths(fakeHome: string): Promise<void> {
  const emptyFile = path.join(fakeHome, 'empty-blob');
  await writeFile(emptyFile, '');
  const blob = (
    await runGit(fakeHome, ['hash-object', '-w', emptyFile])
  ).trim();
  const indexInfo = `${LARGE_TRACKED_PATHS.map((entry) => `100644 ${blob}\t${entry}`).join('\n')}\n`;
  runGitWithInput(fakeHome, ['update-index', '--index-info'], indexInfo);
}

describe.skipIf(process.platform === 'win32')(
  'Managed local ambient Git history guard',
  () => {
    let temporary: string;
    beforeEach(async () => {
      temporary = await mkdtemp(
        path.join(os.tmpdir(), 'managed-local-git-history-'),
      );
    });
    afterEach(async () => {
      vi.unstubAllEnvs();
      await rm(temporary, { recursive: true, force: true });
    });

    async function openAmbientHome(name: string): Promise<string> {
      const fakeHome = path.join(temporary, name);
      await mkdir(fakeHome, { recursive: true });
      await runGit(fakeHome, ['init', '-q', '-b', 'main']);
      await configureGitIdentity(fakeHome);
      await writeFile(path.join(fakeHome, 'README.md'), 'home\n');
      await runGit(fakeHome, ['add', 'README.md']);
      await runGit(fakeHome, ['commit', '-q', '-m', 'Base']);
      vi.stubEnv('HOME', fakeHome);
      vi.stubEnv('QWEN_HOME', '');
      const opened = await openManagedLocalState(undefined, {
        cliVersion: '0.30.5',
      });
      await opened.release();
      return fakeHome;
    }

    async function openManagedLocalStateError(): Promise<Error | undefined> {
      try {
        const handle = await openManagedLocalState(undefined, {
          cliVersion: '0.30.5',
        });
        await handle.release();
        return undefined;
      } catch (error) {
        return error as Error;
      }
    }

    async function commitTrackedOnSideBranch(
      fakeHome: string,
    ): Promise<{ commit: string; tree: string }> {
      await runGit(fakeHome, ['checkout', '-q', '-b', 'side']);
      await runGit(fakeHome, ['add', '-f', '.qwen/managed-local/state.json']);
      await runGit(fakeHome, ['commit', '-q', '-m', 'Track managed data']);
      const commit = (await runGit(fakeHome, ['rev-parse', 'HEAD'])).trim();
      const tree = (
        await runGit(fakeHome, ['rev-parse', 'HEAD^{tree}'])
      ).trim();
      await runGit(fakeHome, ['checkout', '-q', 'main']);
      await runGit(fakeHome, ['branch', '-D', 'side']);
      return { commit, tree };
    }

    async function installGitShim(
      name: string,
      options: { failForEachRef?: boolean } = {},
    ): Promise<{ logPath: string }> {
      const binDir = path.join(temporary, name);
      await mkdir(binDir, { recursive: true });
      const logPath = path.join(temporary, `${name}-calls.log`);
      const realGit = execFileSync('which', ['git'], {
        encoding: 'utf8',
      }).trim();
      const failure = options.failForEachRef
        ? `for arg in "$@"; do if [ "$arg" = "for-each-ref" ]; then printf 'fatal: simulated failure\\n' >&2; exit 128; fi; done\n`
        : '';
      const shimPath = path.join(binDir, 'git');
      await writeFile(
        shimPath,
        `#!/bin/sh\nprintf '%s\\n' "$*" >> '${logPath}'\n${failure}exec '${realGit}' "$@"\n`,
      );
      await chmod(shimPath, 0o755);
      vi.stubEnv('PATH', `${binDir}${path.delimiter}${process.env['PATH']}`);
      return { logPath };
    }

    it('rejects data tracked only in a merge side branch after reflogs expire', async () => {
      const mergeHome = await openAmbientHome('home-merge-ours');
      await runGit(mergeHome, ['checkout', '-q', '-b', 'side']);
      await runGit(mergeHome, ['add', '-f', '.qwen/managed-local/state.json']);
      await runGit(mergeHome, ['commit', '-q', '-m', 'Track managed data']);
      await runGit(mergeHome, ['checkout', '-q', 'main']);
      await runGit(mergeHome, [
        'merge',
        '-q',
        '-s',
        'ours',
        '--no-edit',
        'side',
      ]);
      await runGit(mergeHome, ['branch', '-D', 'side']);
      await runGit(mergeHome, ['reflog', 'expire', '--expire=now', '--all']);
      expect(
        await runGit(mergeHome, [
          'rev-list',
          '--all',
          '--reflog',
          '--',
          '.qwen',
        ]),
      ).toBe('');
      await expect(
        openManagedLocalState(undefined, { cliVersion: '0.30.5' }),
      ).rejects.toThrow('in reachable Git history');

      const resolutionHome = await openAmbientHome('home-merge-resolution');
      await runGit(resolutionHome, ['checkout', '-q', '-b', 'side']);
      await runGit(resolutionHome, [
        'add',
        '-f',
        '.qwen/managed-local/state.json',
      ]);
      await runGit(resolutionHome, [
        'commit',
        '-q',
        '-m',
        'Track managed data',
      ]);
      const trackedSide = (
        await runGit(resolutionHome, ['rev-parse', 'HEAD'])
      ).trim();
      await runGit(resolutionHome, ['checkout', '-q', 'main']);
      await runGit(resolutionHome, ['branch', '-D', 'side']);
      const mainCommit = (
        await runGit(resolutionHome, ['rev-parse', 'HEAD'])
      ).trim();
      const mainTree = (
        await runGit(resolutionHome, ['rev-parse', 'HEAD^{tree}'])
      ).trim();
      const mergeCommit = (
        await runGit(resolutionHome, [
          'commit-tree',
          mainTree,
          '-p',
          mainCommit,
          '-p',
          trackedSide,
          '-m',
          'Merge side dropping path',
        ])
      ).trim();
      await runGit(resolutionHome, [
        'update-ref',
        'refs/heads/main',
        mergeCommit,
      ]);
      await runGit(resolutionHome, [
        'reflog',
        'expire',
        '--expire=now',
        '--all',
      ]);
      expect(
        await runGit(resolutionHome, [
          'ls-tree',
          '-r',
          '--name-only',
          'HEAD',
          '--',
          '.qwen',
        ]),
      ).toBe('');
      expect(
        await runGit(resolutionHome, [
          'rev-list',
          '--all',
          '--reflog',
          '--',
          '.qwen',
        ]),
      ).toBe('');
      await expect(
        openManagedLocalState(undefined, { cliVersion: '0.30.5' }),
      ).rejects.toThrow('in reachable Git history');
    });

    it('rejects data tracked in a commit reachable only through the reflog', async () => {
      const fakeHome = await openAmbientHome('home-reflog-only');
      await commitTrackedOnSideBranch(fakeHome);
      expect(await runGit(fakeHome, ['for-each-ref'])).not.toContain('side');
      expect(
        await runGit(fakeHome, ['ls-tree', '-r', '--name-only', 'HEAD']),
      ).not.toContain('.qwen');
      await expect(
        openManagedLocalState(undefined, { cliVersion: '0.30.5' }),
      ).rejects.toThrow('in reachable Git history');
    });

    it('rejects tracked data reachable only through pseudo-ref ancestors', async () => {
      const origHeadHome = await openAmbientHome('home-orig-head-ancestor');
      await runGit(origHeadHome, ['checkout', '-q', '-b', 'side']);
      await runGit(origHeadHome, [
        'add',
        '-f',
        '.qwen/managed-local/state.json',
      ]);
      await runGit(origHeadHome, ['commit', '-q', '-m', 'Track managed data']);
      await runGit(origHeadHome, [
        'rm',
        '-r',
        '--cached',
        '--',
        '.qwen/managed-local',
      ]);
      await runGit(origHeadHome, [
        'commit',
        '-q',
        '-m',
        'Untrack managed data',
      ]);
      const cleanTip = (
        await runGit(origHeadHome, ['rev-parse', 'HEAD'])
      ).trim();
      await runGit(origHeadHome, ['checkout', '-q', 'main']);
      await runGit(origHeadHome, ['branch', '-D', 'side']);
      await runGit(origHeadHome, ['reflog', 'expire', '--expire=now', '--all']);
      await runGit(origHeadHome, ['update-ref', 'ORIG_HEAD', cleanTip]);
      await expect(
        openManagedLocalState(undefined, { cliVersion: '0.30.5' }),
      ).rejects.toThrow('in reachable Git history');

      const fetchHeadHome = await openAmbientHome('home-fetch-head-ancestor');
      const sourceRepo = path.join(temporary, 'fetch-ancestor-source');
      await mkdir(path.join(sourceRepo, '.qwen', 'managed-local'), {
        recursive: true,
      });
      await writeFile(
        path.join(sourceRepo, '.qwen', 'managed-local', 'state.json'),
        'tracked source state\n',
      );
      await runGit(sourceRepo, ['init', '-q', '-b', 'main']);
      await configureGitIdentity(sourceRepo);
      await writeFile(path.join(sourceRepo, 'README.md'), 'source\n');
      await runGit(sourceRepo, ['add', 'README.md']);
      await runGit(sourceRepo, ['commit', '-q', '-m', 'Base']);
      await runGit(sourceRepo, ['add', '-f', '.qwen/managed-local/state.json']);
      await runGit(sourceRepo, ['commit', '-q', '-m', 'Tracked source']);
      await runGit(sourceRepo, [
        'rm',
        '-r',
        '--cached',
        '--',
        '.qwen/managed-local',
      ]);
      await runGit(sourceRepo, ['commit', '-q', '-m', 'Untrack source']);
      await runGit(fetchHeadHome, [
        'fetch',
        '-q',
        '--no-tags',
        sourceRepo,
        'HEAD',
      ]);
      await expect(
        openManagedLocalState(undefined, { cliVersion: '0.30.5' }),
      ).rejects.toThrow('in reachable Git history');

      const taggedHome = await openAmbientHome('home-tagged-pseudo-ref');
      await runGit(taggedHome, ['checkout', '-q', '-b', 'side']);
      await runGit(taggedHome, ['add', '-f', '.qwen/managed-local/state.json']);
      await runGit(taggedHome, ['commit', '-q', '-m', 'Track managed data']);
      await runGit(taggedHome, [
        'rm',
        '-r',
        '--cached',
        '--',
        '.qwen/managed-local',
      ]);
      await runGit(taggedHome, ['commit', '-q', '-m', 'Untrack managed data']);
      const untrackedTip = (
        await runGit(taggedHome, ['rev-parse', 'HEAD'])
      ).trim();
      await runGit(taggedHome, [
        'tag',
        '-a',
        'untracked-tip',
        untrackedTip,
        '-m',
        'untracked tip',
      ]);
      const tagObject = (
        await runGit(taggedHome, ['rev-parse', 'refs/tags/untracked-tip'])
      ).trim();
      await runGit(taggedHome, ['update-ref', '-d', 'refs/tags/untracked-tip']);
      await runGit(taggedHome, ['checkout', '-q', 'main']);
      await runGit(taggedHome, ['branch', '-D', 'side']);
      await runGit(taggedHome, ['reflog', 'expire', '--expire=now', '--all']);
      await writeFile(
        path.join(taggedHome, '.git', 'ORIG_HEAD'),
        `${tagObject}\n`,
      );
      await expect(
        openManagedLocalState(undefined, { cliVersion: '0.30.5' }),
      ).rejects.toThrow('in reachable Git history');
    });

    it('rejects data tracked in a tag pointing at a tree', async () => {
      const fakeHome = await openAmbientHome('home-tree-tag');
      const { tree } = await commitTrackedOnSideBranch(fakeHome);
      await runGit(fakeHome, ['reflog', 'expire', '--expire=now', '--all']);
      await runGit(fakeHome, ['tag', '-a', 'tree-tag', tree, '-m', 'tree tag']);
      expect(
        await runGit(fakeHome, [
          'rev-list',
          '--all',
          '--reflog',
          '--full-history',
          '--',
          '.qwen',
        ]),
      ).toBe('');
      await expect(
        openManagedLocalState(undefined, { cliVersion: '0.30.5' }),
      ).rejects.toThrow('in refs/tags/tree-tag');
    });

    it('allows an ambient home repository with more refs than the legacy 64 KiB buffer', async () => {
      const fakeHome = await openAmbientHome('home-many-refs');
      const baseCommit = (await runGit(fakeHome, ['rev-parse', 'HEAD'])).trim();
      const packedRefs = ['# pack-refs with: peeled fully-peeled sorted'];
      for (let index = 0; index < 1500; index += 1) {
        packedRefs.push(
          `${baseCommit} refs/tags/overflow-${String(index).padStart(4, '0')}`,
        );
      }
      await writeFile(
        path.join(fakeHome, '.git', 'packed-refs'),
        `${packedRefs.join('\n')}\n`,
      );
      expect((await runGit(fakeHome, ['for-each-ref'])).length).toBeGreaterThan(
        64 * 1024,
      );
      const opened = await openManagedLocalState(undefined, {
        cliVersion: '0.30.5',
      });
      await opened.release();
    });

    it('rejects a tracked tree referenced by the last annotated tag beyond the 64 KiB ref boundary', async () => {
      const fakeHome = await openAmbientHome('home-oversized-tracked-ref');
      const baseCommit = (await runGit(fakeHome, ['rev-parse', 'HEAD'])).trim();
      const { tree } = await commitTrackedOnSideBranch(fakeHome);
      await runGit(fakeHome, ['reflog', 'expire', '--expire=now', '--all']);
      await runGit(fakeHome, [
        'tag',
        '-a',
        'zzzz-tracked-tree',
        tree,
        '-m',
        'tracked tree',
      ]);
      const packedRefs = ['# pack-refs with: peeled fully-peeled sorted'];
      for (let index = 0; index < 1500; index += 1) {
        packedRefs.push(
          `${baseCommit} refs/tags/overflow-${String(index).padStart(4, '0')}`,
        );
      }
      await writeFile(
        path.join(fakeHome, '.git', 'packed-refs'),
        `${packedRefs.join('\n')}\n`,
      );
      const listing = await runGit(fakeHome, ['for-each-ref']);
      expect(listing.length).toBeGreaterThan(64 * 1024);
      expect(listing.trim().split('\n').at(-1)).toContain(
        'refs/tags/zzzz-tracked-tree',
      );
      const error = await openManagedLocalStateError();
      expect(error?.message ?? '').toContain('in refs/tags/zzzz-tracked-tree');
    });

    it('fails closed when for-each-ref exits non-zero', async () => {
      await openAmbientHome('home-ref-listing-failure');
      await installGitShim('fail-ref-listing', { failForEachRef: true });
      const error = await openManagedLocalStateError();
      const message = error?.message ?? '';
      expect(message).toContain('could not be verified as untracked');
      expect(message).toContain('simulated failure');
    });

    it('deduplicates non-history tree ref probes for refs resolving to the same tree', async () => {
      const fakeHome = await openAmbientHome('home-duplicate-tree-refs');
      const cleanTree = (
        await runGit(fakeHome, ['rev-parse', 'HEAD^{tree}'])
      ).trim();
      await runGit(fakeHome, ['update-ref', 'refs/tags/clean-a', cleanTree]);
      await runGit(fakeHome, ['update-ref', 'refs/tags/clean-b', cleanTree]);
      const { logPath } = await installGitShim('dedup-tree-refs');
      const opened = await openManagedLocalState(undefined, {
        cliVersion: '0.30.5',
      });
      await opened.release();
      const calls = (await readFile(logPath, 'utf8')).trim().split('\n');
      expect(calls.filter((line) => line.includes('ls-tree'))).toHaveLength(1);
    });

    it('rejects an ORIG_HEAD annotated tag peeling to a tracked tree', async () => {
      const fakeHome = await openAmbientHome('home-orig-tag-tree');
      const { tree } = await commitTrackedOnSideBranch(fakeHome);
      await runGit(fakeHome, ['reflog', 'expire', '--expire=now', '--all']);
      await runGit(fakeHome, [
        'tag',
        '-a',
        'orig-tree-tag',
        tree,
        '-m',
        'orig tree',
      ]);
      const tagObject = (
        await runGit(fakeHome, ['rev-parse', 'refs/tags/orig-tree-tag'])
      ).trim();
      await runGit(fakeHome, ['update-ref', '-d', 'refs/tags/orig-tree-tag']);
      await writeFile(
        path.join(fakeHome, '.git', 'ORIG_HEAD'),
        `${tagObject}\n`,
      );
      const error = await openManagedLocalStateError();
      expect(error?.message ?? '').toContain('in ORIG_HEAD');
    });

    it('rejects an ORIG_HEAD annotated tag peeling to a directly tracking commit', async () => {
      const fakeHome = await openAmbientHome('home-orig-tag-commit');
      const { commit } = await commitTrackedOnSideBranch(fakeHome);
      await runGit(fakeHome, ['reflog', 'expire', '--expire=now', '--all']);
      await runGit(fakeHome, [
        'tag',
        '-a',
        'orig-commit-tag',
        commit,
        '-m',
        'orig commit',
      ]);
      const tagObject = (
        await runGit(fakeHome, ['rev-parse', 'refs/tags/orig-commit-tag'])
      ).trim();
      await runGit(fakeHome, ['update-ref', '-d', 'refs/tags/orig-commit-tag']);
      await writeFile(
        path.join(fakeHome, '.git', 'ORIG_HEAD'),
        `${tagObject}\n`,
      );
      const error = await openManagedLocalStateError();
      expect(error?.message ?? '').toContain('in ORIG_HEAD');
    });

    it.each([
      ['REBASE_HEAD', 'commit'],
      ['BISECT_HEAD', 'commit'],
      ['AUTO_MERGE', 'tree'],
      ['MERGE_AUTOSTASH', 'commit'],
      ['BISECT_EXPECTED_REV', 'commit'],
      ['NOTES_MERGE_PARTIAL', 'commit'],
    ] as const)(
      'rejects tracked data referenced only by %s',
      async (pseudoRef, objectKind) => {
        const fakeHome = await openAmbientHome(`home-${pseudoRef}`);
        const { commit, tree } = await commitTrackedOnSideBranch(fakeHome);
        await runGit(fakeHome, ['reflog', 'expire', '--expire=now', '--all']);
        const objectName = objectKind === 'tree' ? tree : commit;
        await writeFile(
          path.join(fakeHome, '.git', pseudoRef),
          `${objectName}\n`,
        );
        await expect(
          openManagedLocalState(undefined, { cliVersion: '0.30.5' }),
        ).rejects.toThrow(`in ${pseudoRef}`);
      },
    );

    it('allows benign pseudo-refs pointing at non-tree objects, clean trees, or clean commits', async () => {
      const fakeHome = await openAmbientHome('home-benign-pseudo-refs');
      await writeFile(path.join(fakeHome, 'blob-source.txt'), 'blob content\n');
      const blob = (
        await runGit(fakeHome, ['hash-object', '-w', 'blob-source.txt'])
      ).trim();
      await runGit(fakeHome, ['tag', '-a', 'blobtag', blob, '-m', 'blob tag']);
      const tagObject = (
        await runGit(fakeHome, ['rev-parse', 'refs/tags/blobtag'])
      ).trim();
      await writeFile(
        path.join(fakeHome, '.git', 'ORIG_HEAD'),
        `${tagObject}\n`,
      );
      const cleanTree = (
        await runGit(fakeHome, ['rev-parse', 'HEAD^{tree}'])
      ).trim();
      await writeFile(
        path.join(fakeHome, '.git', 'AUTO_MERGE'),
        `${cleanTree}\n`,
      );
      const baseCommit = (await runGit(fakeHome, ['rev-parse', 'HEAD'])).trim();
      await writeFile(
        path.join(fakeHome, '.git', 'FETCH_HEAD'),
        `${baseCommit}\t\tbranch 'main' of /tmp/example\n`,
      );
      const opened = await openManagedLocalState(undefined, {
        cliVersion: '0.30.5',
      });
      await opened.release();
    });

    it('uses only the fast-path Git probes on a clean startup with many tag tips', async () => {
      const fakeHome = await openAmbientHome('home-probe-census');
      for (let index = 0; index < 24; index += 1) {
        await runGit(fakeHome, [
          'commit',
          '-q',
          '--allow-empty',
          '-m',
          `tip-${index}`,
        ]);
        await runGit(fakeHome, [
          'tag',
          '-a',
          `tip-${index}`,
          '-m',
          `tip-${index}`,
        ]);
      }
      const { logPath } = await installGitShim('probe-census');
      const opened = await openManagedLocalState(undefined, {
        cliVersion: '0.30.5',
      });
      await opened.release();
      const calls = (await readFile(logPath, 'utf8')).trim().split('\n');
      expect(calls).toHaveLength(4);
      expect(calls.some((line) => line.includes('ls-files'))).toBe(true);
      expect(calls.some((line) => line.includes('--absolute-git-dir'))).toBe(
        true,
      );
      expect(calls.some((line) => line.includes('for-each-ref'))).toBe(true);
      expect(calls.some((line) => line.includes('rev-list'))).toBe(true);
      expect(calls.some((line) => line.includes('ls-tree'))).toBe(false);
      expect(calls.some((line) => line.includes('--git-path'))).toBe(false);
    });

    it('reports index-only remediation when ls-files output exceeds its buffer and HEAD is clean', async () => {
      const fakeHome = await openAmbientHome('home-index-overflow');
      await stageManyManagedPaths(fakeHome);
      expect(
        (
          await runGit(fakeHome, [
            'ls-files',
            '-z',
            '--',
            '.qwen/managed-local',
          ])
        ).length,
      ).toBeGreaterThan(64 * 1024);
      const error = await openManagedLocalStateError();
      const message = error?.message ?? '';
      expect(message).toContain('Remove them from the Git index');
      expect(message).not.toContain('commit -m "Untrack managed local data"');
    });

    it('classifies HEAD tree overflow as HEAD-tracked when the index listing is clean', async () => {
      const fakeHome = await openAmbientHome('home-head-overflow');
      const baseCommit = (await runGit(fakeHome, ['rev-parse', 'HEAD'])).trim();
      await stageManyManagedPaths(fakeHome);
      const tree = (await runGit(fakeHome, ['write-tree'])).trim();
      const commit = (
        await runGit(fakeHome, [
          'commit-tree',
          tree,
          '-p',
          baseCommit,
          '-m',
          'Track many managed paths',
        ])
      ).trim();
      await runGit(fakeHome, ['update-ref', 'refs/heads/main', commit]);
      await runGit(fakeHome, ['read-tree', '--empty']);
      expect(
        (
          await runGit(fakeHome, [
            'ls-files',
            '-z',
            '--',
            '.qwen/managed-local',
          ])
        ).length,
      ).toBe(0);
      expect(
        (
          await runGit(fakeHome, [
            'ls-tree',
            '-r',
            '--name-only',
            '-z',
            'HEAD',
            '--',
            '.qwen/managed-local',
          ])
        ).length,
      ).toBeGreaterThan(64 * 1024);
      const error = await openManagedLocalStateError();
      const message = error?.message ?? '';
      expect(message).toContain('in HEAD. Remove them from Git tracking');
    });
  },
);
