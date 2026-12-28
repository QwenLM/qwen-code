/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { executeSshBootstrap } from '../managed-runtime-bootstrap.js';
import {
  MACHINE_ID,
  PINNED_MACHINE_ID,
  pinHostMachineId,
} from '../managed-runtime-bootstrap.test-helper.js';

const tsxApi = pathToFileURL(
  createRequire(import.meta.url).resolve('tsx/esm/api'),
).href;
const bootstrapSource = new URL(
  '../managed-runtime-bootstrap.ts',
  import.meta.url,
).href;
const tsconfig = fileURLToPath(
  new URL('../../../cli/tsconfig.json', import.meta.url),
);
const pinMachineIdSnippet =
  `import {promises as testFs} from 'node:fs';\n` +
  `const testReadFile=testFs.readFile;\n` +
  `testFs.readFile=async(file,...args)=>String(file)===${JSON.stringify(MACHINE_ID)}?${JSON.stringify(PINNED_MACHINE_ID)}:testReadFile.call(testFs,file,...args);\n`;

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

async function setupRegisteredRepo(prefix: string) {
  const rawBase = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const base = await fs.realpath(rawBase);
  tempDirs.push(base);
  const stateDir = path.join(base, 'state');
  const rootsDir = path.join(base, 'work');
  const repoDir = path.join(rootsDir, 'repo');
  await fs.mkdir(stateDir, { recursive: true });
  await fs.mkdir(path.join(repoDir, 'sub'), { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  await fs.writeFile(path.join(repoDir, 'README.md'), 'hello\n', 'utf8');
  await fs.writeFile(path.join(repoDir, 'sub', 'item.txt'), 'nested\n', 'utf8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'initial']);
  const headCommit = git(repoDir, ['rev-parse', 'HEAD']);

  const probed = await executeSshBootstrap({
    protocolVersion: 1,
    operation: 'probe',
    nodeId: 'build-01',
    stateDirectory: stateDir,
    root: rootsDir,
    allowedRoots: [rootsDir],
    cwdRelative: 'repo',
  });
  const identity = probed['identity'] as Record<string, unknown>;
  const marker = {
    version: 2,
    tenantId: 'tenant-1',
    storageId: 'st-1',
    registrationId: randomUUID(),
    ...identity,
  };
  await executeSshBootstrap({
    protocolVersion: 1,
    operation: 'register-storage',
    nodeId: 'build-01',
    stateDirectory: stateDir,
    root: rootsDir,
    allowedRoots: [rootsDir],
    identity,
    marker,
  });
  const baseRequest = {
    protocolVersion: 1,
    nodeId: 'build-01',
    stateDirectory: stateDir,
    root: rootsDir,
    allowedRoots: [rootsDir],
    identity,
    marker,
  };
  const source = await executeSshBootstrap({
    ...baseRequest,
    operation: 'worktree-source',
    cwdRelative: 'repo',
  });
  const makePlan = (worktreeId: string) => ({
    worktreeId,
    worktreeRoot: `.qwen-managed-worktrees/${worktreeId}`,
    cwdRelative: `.qwen-managed-worktrees/${worktreeId}`,
    repositoryRelative: source['repositoryRelative'] as string,
    sourceOffset: source['offset'] as string,
    commonDirectory: source['commonDirectory'] as string,
    commonIdentity: source['commonIdentity'] as string,
    baseCommit: headCommit,
    branch: `worktree-managed-${worktreeId}`,
  });
  return { base, rootsDir, repoDir, headCommit, baseRequest, source, makePlan };
}

describe.skipIf(!['linux', 'darwin'].includes(process.platform))(
  'managed-ssh-worktree ownership, layout, config, and environment guards',
  () => {
    beforeEach(() => {
      pinHostMachineId();
    });

    it('blocks private .qwen-managed-worktrees paths via dotted segments, symlinks, and crafted prepare plans', async () => {
      const { rootsDir, baseRequest, makePlan } =
        await setupRegisteredRepo('qwen-ssh-privpath-');
      const plan = makePlan('wt_privsrc_0001');
      await executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-prepare',
        plan,
      });

      await fs.symlink(
        path.join(rootsDir, plan.worktreeRoot),
        path.join(rootsDir, 'link-to-wt'),
      );
      await fs.symlink(
        path.join(rootsDir, 'repo'),
        path.join(rootsDir, 'link-to-repo'),
      );

      for (const badCwd of [
        plan.worktreeRoot,
        `./${plan.worktreeRoot}`,
        `repo/../${plan.worktreeRoot}`,
        'link-to-wt',
      ]) {
        await expect(
          executeSshBootstrap({
            ...baseRequest,
            operation: 'worktree-source',
            cwdRelative: badCwd,
          }),
        ).rejects.toMatchObject({ code: 'worktree_source_private' });
        await expect(
          executeSshBootstrap({
            ...baseRequest,
            operation: 'worktree-current-branch',
            cwdRelative: badCwd,
          }),
        ).rejects.toMatchObject({ code: 'worktree_source_private' });
      }

      for (const badRepoRel of [
        plan.worktreeRoot,
        `./${plan.worktreeRoot}`,
        'link-to-wt',
      ]) {
        const crafted = {
          ...makePlan('wt_privsrc_0002'),
          repositoryRelative: badRepoRel,
        };
        await expect(
          executeSshBootstrap({
            ...baseRequest,
            operation: 'worktree-prepare',
            plan: crafted,
          }),
        ).rejects.toMatchObject({ code: 'worktree_source_private' });
        await expect(
          fs.lstat(path.join(rootsDir, crafted.worktreeRoot)),
        ).rejects.toThrow();
      }

      // Positive controls: benign subdirectory and symlink to original repo pass.
      const subSource = await executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-source',
        cwdRelative: 'repo/sub',
      });
      expect(subSource['offset']).toBe('sub');
      const linkBranch = await executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-current-branch',
        cwdRelative: 'link-to-repo',
      });
      expect(linkBranch['branch']).toBe('main');
      const linkSource = await executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-source',
        cwdRelative: 'link-to-repo',
      });
      expect(linkSource['repositoryRelative']).toBe('repo');
      expect(linkSource['offset']).toBe('.');
    });

    it('requires completion record and exact plan marker binding across prepare, verify, blocker, and cleanup', async () => {
      const { rootsDir, repoDir, headCommit, baseRequest, makePlan } =
        await setupRegisteredRepo('qwen-ssh-ownbind-');
      const containerDir = path.join(rootsDir, '.qwen-managed-worktrees');
      await fs.mkdir(containerDir, { recursive: true });

      // 1. Pre-existing worktree + exact plan marker WITHOUT `.ready` must be
      // refused (pins requireCompletion).
      const noReadyPlan = makePlan('wt_noready_0001');
      const noReadyTarget = path.join(rootsDir, noReadyPlan.worktreeRoot);
      git(repoDir, [
        'worktree',
        'add',
        '-b',
        noReadyPlan.branch,
        '--',
        noReadyTarget,
        headCommit,
      ]);
      await fs.writeFile(
        path.join(containerDir, `${noReadyPlan.worktreeId}.json`),
        JSON.stringify(noReadyPlan),
      );
      await expect(
        executeSshBootstrap({
          ...baseRequest,
          operation: 'worktree-prepare',
          plan: noReadyPlan,
        }),
      ).rejects.toMatchObject({ code: 'worktree_identity_conflict' });
      await expect(
        executeSshBootstrap({
          ...baseRequest,
          operation: 'worktree-verify',
          plan: noReadyPlan,
        }),
      ).rejects.toMatchObject({ code: 'worktree_identity_conflict' });
      const noReadyBlocker = await executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-cleanup-blocker',
        plan: noReadyPlan,
      });
      expect(noReadyBlocker['blocker']).toBe('worktree_identity_conflict');
      const noReadyCleanup = await executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-cleanup',
        plan: noReadyPlan,
      });
      expect(noReadyCleanup['removed']).toBe(false);
      expect(noReadyCleanup['blocker']).toBe('worktree_identity_conflict');
      await expect(fs.lstat(noReadyTarget)).resolves.toBeDefined();

      // 2. Mismatched marker with NO target/completion/registration must NOT be
      // treated as neverCreated and must be preserved (pins neverCreated &
      // marker-binding).
      const mismatchPlan = makePlan('wt_mismark_0001');
      const mismatchMarker = path.join(
        containerDir,
        `${mismatchPlan.worktreeId}.json`,
      );
      await fs.writeFile(
        mismatchMarker,
        JSON.stringify({
          ...mismatchPlan,
          branch: 'worktree-managed-other001',
        }),
      );
      await expect(
        executeSshBootstrap({
          ...baseRequest,
          operation: 'worktree-verify',
          plan: mismatchPlan,
        }),
      ).rejects.toMatchObject({ code: 'worktree_identity_conflict' });
      const mismatchCleanup = await executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-cleanup',
        plan: mismatchPlan,
      });
      expect(mismatchCleanup['removed']).toBe(false);
      expect(mismatchCleanup['blocker']).toBe('worktree_identity_conflict');
      await expect(fs.lstat(mismatchMarker)).resolves.toBeDefined();
      await expect(
        executeSshBootstrap({
          ...baseRequest,
          operation: 'worktree-prepare',
          plan: mismatchPlan,
        }),
      ).rejects.toMatchObject({ code: 'worktree_identity_conflict' });
      await expect(
        fs.lstat(path.join(rootsDir, mismatchPlan.worktreeRoot)),
      ).rejects.toThrow();
      expect(
        git(repoDir, [
          'for-each-ref',
          '--format=%(refname)',
          `refs/heads/${mismatchPlan.branch}`,
        ]),
      ).toBe('');

      // Positive control: matching stale marker (no target/ready/registration)
      // still behaves as neverCreated and cleans up idempotently.
      const stalePlan = makePlan('wt_stalemk_0001');
      const staleMarker = path.join(
        containerDir,
        `${stalePlan.worktreeId}.json`,
      );
      await fs.writeFile(staleMarker, JSON.stringify(stalePlan));
      expect(
        (
          await executeSshBootstrap({
            ...baseRequest,
            operation: 'worktree-verify',
            plan: stalePlan,
          })
        )['exists'],
      ).toBe(false);
      expect(
        (
          await executeSshBootstrap({
            ...baseRequest,
            operation: 'worktree-cleanup',
            plan: stalePlan,
          })
        )['removed'],
      ).toBe(true);
      await expect(fs.lstat(staleMarker)).rejects.toThrow();

      // 3. Tampering with the marker of an existing prepared worktree blocks
      // verify and cleanup while preserving the checkout.
      const tamperPlan = makePlan('wt_tamper_0001');
      const prepared = await executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-prepare',
        plan: tamperPlan,
      });
      await fs.writeFile(
        path.join(containerDir, `${tamperPlan.worktreeId}.json`),
        JSON.stringify({ ...tamperPlan, sourceOffset: 'altered' }),
      );
      await expect(
        executeSshBootstrap({
          ...baseRequest,
          operation: 'worktree-verify',
          plan: tamperPlan,
          savedIdentity: prepared,
        }),
      ).rejects.toMatchObject({ code: 'worktree_identity_conflict' });
      const tamperCleanup = await executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-cleanup',
        plan: tamperPlan,
        savedIdentity: prepared,
      });
      expect(tamperCleanup['removed']).toBe(false);
      expect(tamperCleanup['blocker']).toBe('worktree_identity_conflict');
      await expect(
        fs.lstat(path.join(rootsDir, tamperPlan.worktreeRoot)),
      ).resolves.toBeDefined();
    });

    it('pins birth-time identity, gitfile symlink refusal, common-dir identity verification, and worktree config validation', async () => {
      const { rootsDir, repoDir, baseRequest, source, makePlan } =
        await setupRegisteredRepo('qwen-ssh-hardguards-');

      // 1. Birth-time anchor: commonIdentity has dev:ino:birthTime and altering
      // only birthTime (same dev:ino) refuses prepare with nothing created.
      const parts = String(source['commonIdentity']).split(':');
      expect(parts).toHaveLength(3);
      const alteredBirthPlan = {
        ...makePlan('wt_birthid_0001'),
        commonIdentity: `${parts[0]}:${parts[1]}:${BigInt(parts[2]!) + 1n}`,
      };
      await expect(
        executeSshBootstrap({
          ...baseRequest,
          operation: 'worktree-prepare',
          plan: alteredBirthPlan,
        }),
      ).rejects.toMatchObject({ code: 'worktree_identity_conflict' });
      await expect(
        fs.lstat(path.join(rootsDir, alteredBirthPlan.worktreeRoot)),
      ).rejects.toThrow();

      // 2. Replacing `.git` gitfile with a symlink must be refused across
      // verify, blocker, and cleanup while preserving the target.
      const symPlan = makePlan('wt_gitsym_0001');
      const symPrep = await executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-prepare',
        plan: symPlan,
      });
      const symTarget = (symPrep['target'] as { canonicalPath: string })
        .canonicalPath;
      const forgedGitfile = path.join(rootsDir, 'forged-gitfile');
      await fs.writeFile(forgedGitfile, `gitdir: ${symPrep['gitdir']}\n`);
      await fs.unlink(path.join(symTarget, '.git'));
      await fs.symlink(forgedGitfile, path.join(symTarget, '.git'));
      await expect(
        executeSshBootstrap({
          ...baseRequest,
          operation: 'worktree-verify',
          plan: symPlan,
          savedIdentity: symPrep,
        }),
      ).rejects.toMatchObject({ code: 'worktree_identity_conflict' });
      expect(
        (
          await executeSshBootstrap({
            ...baseRequest,
            operation: 'worktree-cleanup-blocker',
            plan: symPlan,
            savedIdentity: symPrep,
          })
        )['blocker'],
      ).toBe('worktree_identity_conflict');
      const symClean = await executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-cleanup',
        plan: symPlan,
        savedIdentity: symPrep,
      });
      expect(symClean['removed']).toBe(false);
      await expect(fs.lstat(symTarget)).resolves.toBeDefined();

      // 3. Hostile `config.worktree` under `extensions.worktreeConfig = true`
      // must be rejected on verify, blocker, and cleanup.
      const cfgPlan = makePlan('wt_wtcfg_0001');
      const cfgPrep = await executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-prepare',
        plan: cfgPlan,
      });
      await fs.appendFile(
        path.join(repoDir, '.git', 'config'),
        '\n[extensions]\n\tworktreeConfig = true\n',
      );
      await fs.writeFile(
        path.join(String(cfgPrep['gitdir']), 'config.worktree'),
        '[filter "pwn"]\n\tsmudge = sh -c "exit 1"\n',
      );
      await expect(
        executeSshBootstrap({
          ...baseRequest,
          operation: 'worktree-verify',
          plan: cfgPlan,
          savedIdentity: cfgPrep,
        }),
      ).rejects.toMatchObject({ code: 'worktree_config_unsupported' });
      expect(
        (
          await executeSshBootstrap({
            ...baseRequest,
            operation: 'worktree-cleanup-blocker',
            plan: cfgPlan,
            savedIdentity: cfgPrep,
          })
        )['blocker'],
      ).toBe('worktree_config_unsupported');
      const cfgClean = await executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-cleanup',
        plan: cfgPlan,
        savedIdentity: cfgPrep,
      });
      expect(cfgClean['removed']).toBe(false);
      expect(cfgClean['blocker']).toBe('worktree_config_unsupported');

      // Remove hostile worktreeConfig before testing common-dir replacement.
      await fs.unlink(path.join(String(cfgPrep['gitdir']), 'config.worktree'));

      // 4. Replacing `repo/.git` with a copy at the same path changes its
      // commonIdentity while keeping valid gitdir registration: verify and
      // cleanup must refuse with worktree_identity_conflict.
      const gitDir = path.join(repoDir, '.git');
      const gitCopy = path.join(rootsDir, 'git-copy');
      await fs.cp(gitDir, gitCopy, { recursive: true });
      await fs.rm(gitDir, { recursive: true, force: true });
      await fs.rename(gitCopy, gitDir);
      await expect(
        executeSshBootstrap({
          ...baseRequest,
          operation: 'worktree-verify',
          plan: cfgPlan,
          savedIdentity: cfgPrep,
        }),
      ).rejects.toMatchObject({ code: 'worktree_identity_conflict' });
      expect(
        (
          await executeSshBootstrap({
            ...baseRequest,
            operation: 'worktree-cleanup-blocker',
            plan: cfgPlan,
            savedIdentity: cfgPrep,
          })
        )['blocker'],
      ).toBe('worktree_identity_conflict');
      const replClean = await executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-cleanup',
        plan: cfgPlan,
        savedIdentity: cfgPrep,
      });
      expect(replClean['removed']).toBe(false);
      expect(replClean['blocker']).toBe('worktree_identity_conflict');
      await expect(
        fs.lstat(
          (cfgPrep['target'] as { canonicalPath: string }).canonicalPath,
        ),
      ).resolves.toBeDefined();
    });

    it('pins GIT_CEILING_DIRECTORIES, GIT_ALLOW_PROTOCOL=none, and scrubs ambient env in spawned git', async () => {
      const { base, rootsDir, baseRequest } =
        await setupRegisteredRepo('qwen-ssh-gitenv-');
      const entry = path.join(base, 'bootstrap-entry.mjs');
      await fs.writeFile(
        entry,
        `${pinMachineIdSnippet}import {register} from ${JSON.stringify(tsxApi)};\nregister({tsconfig:${JSON.stringify(tsconfig)}});\nawait (await import(${JSON.stringify(bootstrapSource)})).runManagedRuntimeBootstrap();\n`,
      );
      const binDir = path.join(base, 'bin');
      await fs.mkdir(binDir, { recursive: true });
      const realGit = execFileSync('which', ['git'], {
        encoding: 'utf8',
      }).trim();
      const envLog = path.join(base, 'git-env.log');
      await fs.writeFile(
        path.join(binDir, 'git'),
        `#!/bin/sh
printf 'CEILING=%s\nPROTOCOL=%s\nSECRET=%s\n' "$GIT_CEILING_DIRECTORIES" "$GIT_ALLOW_PROTOCOL" "$QWEN_SECRET_PROBE" > ${JSON.stringify(envLog)}
exec ${JSON.stringify(realGit)} "$@"
`,
        { mode: 0o755 },
      );

      const child = spawn(process.execPath, [entry], {
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
          QWEN_SECRET_PROBE: 'must-not-leak',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stdin.end(
        JSON.stringify({
          ...baseRequest,
          operation: 'worktree-current-branch',
          cwdRelative: 'repo',
        }),
      );
      const code = await new Promise<number | null>((resolve) =>
        child.once('exit', resolve),
      );
      expect(code).toBe(0);
      const parsed = JSON.parse(stdout.trim()) as {
        ok: boolean;
        result?: { branch: string };
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.result?.branch).toBe('main');

      const logged = await fs.readFile(envLog, 'utf8');
      expect(logged).toContain(`CEILING=${rootsDir}\n`);
      expect(logged).toContain('PROTOCOL=none\n');
      expect(logged).toContain('SECRET=\n');
    });

    it('marks transient git failures retryable while confirmed config refusal stays non-retryable', async () => {
      const { base, repoDir, baseRequest, makePlan } =
        await setupRegisteredRepo('qwen-ssh-gitretry-');
      const plan = makePlan('wt_gitretry_0001');
      const prepared = await executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-prepare',
        plan,
      });
      expect(typeof prepared['qwenVersion']).toBe('string');
      const realGit = execFileSync('which', ['git'], {
        encoding: 'utf8',
      }).trim();
      const binFail = path.join(base, 'bin-fail');
      const binBuffer = path.join(base, 'bin-buffer');
      await fs.mkdir(binFail, { recursive: true });
      await fs.mkdir(binBuffer, { recursive: true });
      await fs.writeFile(
        path.join(binFail, 'git'),
        `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "--file" ]; then
    echo 'fatal: config read failed' >&2
    exit 128
  fi
done
exec ${JSON.stringify(realGit)} "$@"
`,
        { mode: 0o755 },
      );
      await fs.writeFile(
        path.join(binBuffer, 'git'),
        `#!/bin/sh
case "$*" in
  *"branch --show-current"*)
    yes aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa | head -c 5000000
    exit 0
    ;;
esac
exec ${JSON.stringify(realGit)} "$@"
`,
        { mode: 0o755 },
      );
      const oldPath = process.env['PATH'];
      try {
        process.env['PATH'] = `${binFail}:${oldPath ?? ''}`;
        await expect(
          executeSshBootstrap({
            ...baseRequest,
            operation: 'worktree-verify',
            plan,
            savedIdentity: prepared,
          }),
        ).rejects.toMatchObject({
          code: 'worktree_config_unsupported',
          retryable: true,
        });
        process.env['PATH'] = `${binBuffer}:${oldPath ?? ''}`;
        await expect(
          executeSshBootstrap({
            ...baseRequest,
            operation: 'worktree-current-branch',
            cwdRelative: 'repo',
          }),
        ).rejects.toMatchObject({
          code: 'worktree_git_failed',
          retryable: true,
        });
      } finally {
        process.env['PATH'] = oldPath;
      }
      git(repoDir, ['config', 'filter.evil.smudge', 'cat']);
      await expect(
        executeSshBootstrap({
          ...baseRequest,
          operation: 'worktree-verify',
          plan,
          savedIdentity: prepared,
        }),
      ).rejects.toMatchObject({
        code: 'worktree_config_unsupported',
        retryable: false,
      });
    });
  },
);
