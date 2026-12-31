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
import { stepLeasePath, stepRecordPath } from './ssh-worktree-step.js';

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
const cleanupPids = new Set<number>();
const cleanupPgid = new Set<number>();

afterEach(async () => {
  vi.restoreAllMocks();
  for (const pgid of cleanupPgid) {
    try {
      process.kill(-pgid, 'SIGCONT');
      process.kill(-pgid, 'SIGKILL');
    } catch {
      // Already stopped.
    }
  }
  cleanupPgid.clear();
  for (const pid of cleanupPids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already stopped.
    }
  }
  cleanupPids.clear();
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

async function waitForFile(file: string, timeoutMs = 15_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const content = await fs.readFile(file, 'utf8');
      if (content.length > 0) return content;
    } catch {
      // Not ready yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${file}`);
}

async function waitForStepRecordState(
  file: string,
  ready: (record: Record<string, unknown>) => boolean,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const record = JSON.parse(await fs.readFile(file, 'utf8')) as Record<
        string,
        unknown
      >;
      if (ready(record)) return;
    } catch {
      // Not ready yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for step record state in ${file}`);
}

async function waitForProcessDead(
  pid: number,
  pgid = false,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pgid ? -pid : pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
        return;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${pgid ? 'pgid' : 'pid'} ${pid}`);
}

function runBootstrapChild(
  entry: string,
  request: unknown,
  env: Record<string, string> = {},
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (child.pid) cleanupPids.add(child.pid);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', () => resolve({ stdout, stderr }));
    child.stdin.end(JSON.stringify(request));
  });
}

function parseBootstrapEnvelope(stdout: string): Record<string, unknown> {
  const lines = stdout.trim().split('\n');
  return JSON.parse(lines[lines.length - 1] ?? '') as Record<string, unknown>;
}

async function verifyLeaderGroupStillLive(exitCode: 0 | 1): Promise<void> {
  const { base, rootsDir, entry, baseRequest, makePlan } =
    await setupRegisteredRepo(`qwen-ssh-leader-${exitCode}-`);
  const worktreeId = exitCode === 0 ? 'wt_leader0_0001' : 'wt_leader1_0001';
  const plan = makePlan(worktreeId);
  const step = {
    operationId: plan.worktreeId,
    generation: 1,
    execution: `exec-leader-${exitCode}`,
  };

  const binDir = path.join(base, 'bin');
  await fs.mkdir(binDir, { recursive: true });
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const leaderPidFile = path.join(base, 'leader.pid');
  const childPidFile = path.join(base, 'child.pid');
  const releaseFile = path.join(base, 'release');
  const gitWrapper = path.join(binDir, 'git');
  const leaderExit =
    exitCode === 0 ? `exec ${JSON.stringify(realGit)} "$@"` : 'exit 1';
  await fs.writeFile(
    gitWrapper,
    `#!/bin/sh
prev=""
for a in "$@"; do
  if [ "$prev" = "worktree" ] && [ "$a" = "add" ]; then
    echo "$$" > ${JSON.stringify(leaderPidFile)}
    (
      i=0
      while [ ! -f ${JSON.stringify(releaseFile)} ] && [ "$i" -lt 400 ]; do
        sleep 0.05
        i=$((i + 1))
      done
    ) </dev/null >/dev/null 2>&1 &
    echo "$!" > ${JSON.stringify(childPidFile)}
    ${leaderExit}
  fi
  prev="$a"
done
exec ${JSON.stringify(realGit)} "$@"
`,
    { mode: 0o755 },
  );

  const response = await runBootstrapChild(
    entry,
    { ...baseRequest, operation: 'worktree-prepare', plan, step },
    { PATH: `${binDir}:${process.env['PATH'] ?? ''}` },
  );
  const envelope = parseBootstrapEnvelope(response.stdout);
  expect(envelope['ok']).toBe(false);
  expect((envelope['error'] as Record<string, unknown>)['code']).toBe(
    'ssh_runtime_outcome_unknown',
  );

  const leaderPid = Number((await waitForFile(leaderPidFile)).trim());
  expect(leaderPid).toBeGreaterThan(0);
  cleanupPgid.add(leaderPid);
  const childPid = Number((await waitForFile(childPidFile)).trim());
  expect(childPid).toBeGreaterThan(0);

  const running = await executeSshBootstrap({
    ...baseRequest,
    operation: 'worktree-stop-proof',
    plan,
    step,
  });
  expect(running['stopped']).toBe(false);
  expect(running['reason']).toBe('git-running');

  await expect(
    fs.lstat(
      path.join(
        rootsDir,
        '.qwen-managed-worktrees',
        `${plan.worktreeId}.ready`,
      ),
    ),
  ).rejects.toThrow();
  if (exitCode === 1) {
    await expect(
      fs.lstat(path.join(rootsDir, plan.worktreeRoot)),
    ).rejects.toThrow();
  }

  await fs.writeFile(releaseFile, '');
  await waitForProcessDead(leaderPid, true);
  const stopped = await executeSshBootstrap({
    ...baseRequest,
    operation: 'worktree-stop-proof',
    plan,
    step,
  });
  expect(stopped['stopped']).toBe(true);
  expect(stopped['reason']).toBe('process-gone');
  await expect(
    fs.lstat(
      stepLeasePath(
        path.join(rootsDir, '.qwen-managed-worktrees'),
        plan.worktreeId,
      ),
    ),
  ).rejects.toThrow();
}

async function setupRegisteredRepo(prefix: string) {
  const rawBase = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const base = await fs.realpath(rawBase);
  tempDirs.push(base);
  const stateDir = path.join(base, 'state');
  const rootsDir = path.join(base, 'work');
  const repoDir = path.join(rootsDir, 'repo');
  await fs.mkdir(stateDir, { recursive: true });
  await fs.mkdir(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  await fs.writeFile(path.join(repoDir, 'README.md'), 'hello\n', 'utf8');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '-m', 'initial']);
  const headCommit = git(repoDir, ['rev-parse', 'HEAD']);

  const entry = path.join(base, 'bootstrap-entry.mjs');
  await fs.writeFile(
    entry,
    `${pinMachineIdSnippet}import {register} from ${JSON.stringify(tsxApi)};\nregister({tsconfig:${JSON.stringify(tsconfig)}});\nawait (await import(${JSON.stringify(bootstrapSource)})).runManagedRuntimeBootstrap();\n`,
  );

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
    repositoryRelative: source['repositoryRelative'],
    sourceOffset: source['offset'],
    commonDirectory: source['commonDirectory'],
    commonIdentity: source['commonIdentity'],
    baseCommit: headCommit,
    branch: `worktree-managed-${worktreeId}`,
  });
  return { base, rootsDir, repoDir, entry, headCommit, baseRequest, makePlan };
}

describe.skipIf(!['linux', 'darwin'].includes(process.platform))(
  'managed-ssh-worktree stop proof and fencing',
  () => {
    beforeEach(() => {
      pinHostMachineId();
    });

    it('fences unstarted steps against late prepare/cleanup and tracks bound records', async () => {
      const { rootsDir, repoDir, baseRequest, makePlan } =
        await setupRegisteredRepo('qwen-ssh-fence-');
      const containerDir = path.join(rootsDir, '.qwen-managed-worktrees');
      const plan = makePlan('wt_fence_0001');
      const prepStep = {
        operationId: plan.worktreeId,
        generation: 1,
        execution: 'exec-prep-fenced',
      };

      // Stop proof runs before the prepare request arrives: it fences the step
      // atomically so a delayed prepare cannot write anything later.
      const fenced = await executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-stop-proof',
        plan,
        step: prepStep,
      });
      expect(fenced['stopped']).toBe(true);
      expect(fenced['reason']).toBe('fenced');
      expect(fenced['worktreeId']).toBe(plan.worktreeId);
      expect(fenced['operationId']).toBe(plan.worktreeId);
      expect(fenced['generation']).toBe(1);
      expect(fenced['execution']).toBe('exec-prep-fenced');
      expect(fenced['lease']).toBeNull();

      // A second stop-proof for the same fenced step must accept the persisted
      // `pid: 0` sentinel and return the same fenced proof instead of treating
      // the record as unreadable.
      const fencedAgain = await executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-stop-proof',
        plan,
        step: prepStep,
      });
      expect(fencedAgain['stopped']).toBe(true);
      expect(fencedAgain['reason']).toBe('fenced');
      expect(fencedAgain['worktreeId']).toBe(plan.worktreeId);
      expect(fencedAgain['operationId']).toBe(plan.worktreeId);
      expect(fencedAgain['generation']).toBe(1);
      expect(fencedAgain['execution']).toBe('exec-prep-fenced');
      expect(fencedAgain['bootId']).toBe(fenced['bootId']);
      expect(fencedAgain['lease']).toMatchObject({
        state: 'fenced',
        pid: 0,
        worktreeId: plan.worktreeId,
        operationId: plan.worktreeId,
        generation: 1,
        execution: 'exec-prep-fenced',
      });

      await expect(
        executeSshBootstrap({
          ...baseRequest,
          operation: 'worktree-prepare',
          plan,
          step: prepStep,
        }),
      ).rejects.toMatchObject({ code: 'worktree_step_fenced' });
      await expect(
        fs.lstat(path.join(rootsDir, plan.worktreeRoot)),
      ).rejects.toThrow();
      await expect(
        fs.lstat(path.join(containerDir, `${plan.worktreeId}.json`)),
      ).rejects.toThrow();
      expect(
        git(repoDir, [
          'for-each-ref',
          '--format=%(refname)',
          `refs/heads/${plan.branch}`,
        ]),
      ).toBe('');

      // A new execution succeeds and records a completed step; active mutex gone.
      const retryStep = {
        operationId: plan.worktreeId,
        generation: 2,
        execution: 'exec-prep-retry',
      };
      const prepared = await executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-prepare',
        plan,
        step: retryStep,
      });
      await expect(
        fs.lstat(stepLeasePath(containerDir, plan.worktreeId)),
      ).rejects.toThrow();
      const completed = await executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-stop-proof',
        plan,
        step: retryStep,
      });
      expect(completed['stopped']).toBe(true);
      expect(completed['reason']).toBe('completed');

      // Pre-fencing a cleanup step (distinct operationId) prevents late removal.
      const cleanupStep = {
        operationId: 'op_cleanup_fenced_01',
        generation: 1,
        execution: 'exec-clean-fenced',
      };
      const cleanFenced = await executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-stop-proof',
        plan,
        step: cleanupStep,
      });
      expect(cleanFenced['stopped']).toBe(true);
      expect(cleanFenced['reason']).toBe('fenced');
      expect(cleanFenced['operationId']).toBe('op_cleanup_fenced_01');
      await expect(
        executeSshBootstrap({
          ...baseRequest,
          operation: 'worktree-cleanup',
          plan,
          savedIdentity: prepared,
          step: cleanupStep,
        }),
      ).rejects.toMatchObject({ code: 'worktree_step_fenced' });
      await expect(
        fs.lstat(path.join(rootsDir, plan.worktreeRoot)),
      ).resolves.toBeDefined();

      // A spawning record whose parent died on the same boot fails closed until
      // bootId changes.
      const spawnStep = {
        operationId: 'op_spawn_01',
        generation: 3,
        execution: 'exec-spawn-01',
      };
      const spawnFile = stepRecordPath(
        containerDir,
        plan.worktreeId,
        spawnStep,
      );
      const currentBoot = fenced['bootId'];
      await fs.writeFile(
        spawnFile,
        JSON.stringify({
          version: 1,
          state: 'active',
          worktreeId: plan.worktreeId,
          operationId: spawnStep.operationId,
          generation: spawnStep.generation,
          execution: spawnStep.execution,
          pid: 99999999,
          bootId: currentBoot,
          processStart: null,
          gitState: 'spawning',
          gitPid: null,
          gitPgid: null,
          gitStart: null,
        }),
      );
      const spawning = await executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-stop-proof',
        plan,
        step: spawnStep,
      });
      expect(spawning['stopped']).toBe(false);
      expect(spawning['reason']).toBe('git-pid-unrecorded');

      await fs.writeFile(
        spawnFile,
        JSON.stringify({
          version: 1,
          state: 'active',
          worktreeId: plan.worktreeId,
          operationId: spawnStep.operationId,
          generation: spawnStep.generation,
          execution: spawnStep.execution,
          pid: 99999999,
          bootId: 'previous-boot-id',
          processStart: null,
          gitState: 'spawning',
          gitPid: null,
          gitPgid: null,
          gitStart: null,
        }),
      );
      const rebooted = await executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-stop-proof',
        plan,
        step: spawnStep,
      });
      expect(rebooted['stopped']).toBe(true);
      expect(rebooted['reason']).toBe('host-rebooted');

      // Zero, negative, fractional, and out-of-range int32 PIDs/PGIDs (e.g.
      // gitPgid: 0 where kill(-0, 0) would probe the caller's own process
      // group, or 2**32 which libuv truncates to 0) must be rejected as
      // unreadable rather than passed to process.kill. Cases that set only
      // gitPid or only gitPgid keep the two read checks independently pinned.
      const badRecords: Array<{
        pid: number;
        gitPid?: number;
        gitPgid: number | null;
      }> = [
        { pid: 2 ** 32, gitPgid: null },
        { pid: 99999999, gitPgid: 2 ** 32 },
        { pid: 2 ** 32 - 1, gitPgid: null },
        { pid: 99999999, gitPgid: 0 },
        { pid: 99999999, gitPgid: -1 },
        { pid: -1, gitPgid: null },
        { pid: 1.5, gitPgid: null },
        { pid: 99999999, gitPgid: 1.5 },
        { pid: 99999999, gitPid: 1.5, gitPgid: 99999999 },
        { pid: 99999999, gitPid: 99999999, gitPgid: 1.5 },
      ];
      for (const badRecord of badRecords) {
        const overflowStep = {
          operationId: 'op_pid_overflow_01',
          generation: 4,
          execution: `exec-overflow-${badRecord.pid}-${badRecord.gitPgid}`,
        };
        const overflowFile = stepRecordPath(
          containerDir,
          plan.worktreeId,
          overflowStep,
        );
        await fs.writeFile(
          overflowFile,
          JSON.stringify({
            version: 1,
            state: 'active',
            worktreeId: plan.worktreeId,
            operationId: overflowStep.operationId,
            generation: overflowStep.generation,
            execution: overflowStep.execution,
            pid: badRecord.pid,
            bootId: currentBoot,
            processStart: null,
            gitState: badRecord.gitPgid !== null ? 'running' : 'idle',
            gitPid: badRecord.gitPid ?? badRecord.gitPgid,
            gitPgid: badRecord.gitPgid,
            gitStart: null,
          }),
        );
        const overflow = await executeSshBootstrap({
          ...baseRequest,
          operation: 'worktree-stop-proof',
          plan,
          step: overflowStep,
        });
        expect(overflow['stopped']).toBe(false);
        expect(overflow['reason']).toBe('unreadable-lease');
      }
    });

    it('reports running when prepare is delayed in read-only git config and blocks late replay after kill', async () => {
      const { base, rootsDir, entry, baseRequest, makePlan } =
        await setupRegisteredRepo('qwen-ssh-delay-cfg-');
      const plan = makePlan('wt_delaycfg_0001');
      const step = {
        operationId: plan.worktreeId,
        generation: 1,
        execution: 'exec-delay-cfg',
      };

      const binDir = path.join(base, 'bin');
      await fs.mkdir(binDir, { recursive: true });
      const realGit = execFileSync('which', ['git'], {
        encoding: 'utf8',
      }).trim();
      const enteredFile = path.join(base, 'config-entered');
      const releaseFile = path.join(base, 'config-release');
      const gitWrapper = path.join(binDir, 'git');
      await fs.writeFile(
        gitWrapper,
        `#!/bin/sh
for a in "$@"; do
  if [ "$a" = "config" ]; then
    echo "$$" > ${JSON.stringify(enteredFile)}
    i=0
    while [ ! -f ${JSON.stringify(releaseFile)} ] && [ "$i" -lt 200 ]; do
      sleep 0.05
      i=$((i + 1))
    done
    break
  fi
done
exec ${JSON.stringify(realGit)} "$@"
`,
        { mode: 0o755 },
      );

      const child = spawn(process.execPath, [entry], {
        env: { ...process.env, PATH: `${binDir}:${process.env['PATH'] ?? ''}` },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      if (child.pid) cleanupPids.add(child.pid);
      child.stdin.end(
        JSON.stringify({
          ...baseRequest,
          operation: 'worktree-prepare',
          plan,
          step,
        }),
      );

      const wrapperPid = Number((await waitForFile(enteredFile)).trim());
      expect(wrapperPid).toBeGreaterThan(0);
      cleanupPids.add(wrapperPid);

      // While prepare is delayed inside `git config`, stop-proof must NOT
      // report no-lease / stopped: the step record was claimed first.
      const duringDelay = await executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-stop-proof',
        plan,
        step,
      });
      expect(duringDelay['stopped']).toBe(false);
      expect(duringDelay['reason']).toBe('running');

      // Kill both the delayed bootstrap and its orphaned config wrapper before
      // temp cleanup so no spinning shell process leaks after the test exits.
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => child.once('exit', () => resolve()));
      try {
        process.kill(wrapperPid, 'SIGKILL');
      } catch {
        // Already exited.
      }
      await waitForProcessDead(wrapperPid, false);

      const afterKill = await executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-stop-proof',
        plan,
        step,
      });
      expect(afterKill['stopped']).toBe(true);
      expect(afterKill['reason']).toBe('process-gone');

      await expect(
        executeSshBootstrap({
          ...baseRequest,
          operation: 'worktree-prepare',
          plan,
          step,
        }),
      ).rejects.toMatchObject({ code: 'worktree_step_fenced' });
      await expect(
        executeSshBootstrap({
          ...baseRequest,
          operation: 'worktree-prepare',
          plan,
        }),
      ).rejects.toMatchObject({ code: 'worktree_step_fenced' });
      await expect(
        fs.lstat(path.join(rootsDir, plan.worktreeRoot)),
      ).rejects.toThrow();
    });

    it('tracks the detached Git child process group after parent bootstrap exits', async () => {
      const { base, rootsDir, repoDir, entry, baseRequest, makePlan } =
        await setupRegisteredRepo('qwen-ssh-gitpgid-');
      for (let i = 0; i < 20; i++) {
        await fs.writeFile(path.join(repoDir, `file-${i}.txt`), `v${i}\n`);
      }
      git(repoDir, ['add', '.']);
      git(repoDir, ['commit', '-m', 'add files']);
      const headCommit = git(repoDir, ['rev-parse', 'HEAD']);
      const plan = { ...makePlan('wt_gitpgid_0001'), baseCommit: headCommit };
      const step = {
        operationId: plan.worktreeId,
        generation: 1,
        execution: 'exec-git-pgid',
      };
      const containerDir = path.join(rootsDir, '.qwen-managed-worktrees');

      const binDir = path.join(base, 'bin');
      await fs.mkdir(binDir, { recursive: true });
      const realGit = execFileSync('which', ['git'], {
        encoding: 'utf8',
      }).trim();
      const gitPidFile = path.join(base, 'git-add.pid');
      const gitWrapper = path.join(binDir, 'git');
      // When `git worktree add` launches (detached in its own PGID), record
      // its PID and pause itself with SIGSTOP right before exec'ing real git.
      // Redirect stdio to /dev/null on the add branch so git writes files to
      // disk even after the parent bootstrap's pipe closes on SIGKILL.
      await fs.writeFile(
        gitWrapper,
        `#!/bin/sh
prev=""
for a in "$@"; do
  if [ "$prev" = "worktree" ] && [ "$a" = "add" ]; then
    echo "$$" > ${JSON.stringify(gitPidFile)}
    kill -STOP "$$"
    exec ${JSON.stringify(realGit)} "$@" >/dev/null 2>&1
  fi
  prev="$a"
done
exec ${JSON.stringify(realGit)} "$@"
`,
        { mode: 0o755 },
      );

      const child = spawn(process.execPath, [entry], {
        env: { ...process.env, PATH: `${binDir}:${process.env['PATH'] ?? ''}` },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      if (child.pid) cleanupPids.add(child.pid);
      child.stdin.end(
        JSON.stringify({
          ...baseRequest,
          operation: 'worktree-prepare',
          plan,
          step,
        }),
      );

      const gitPid = Number((await waitForFile(gitPidFile)).trim());
      expect(gitPid).toBeGreaterThan(0);
      cleanupPgid.add(gitPid);

      // Wait until the parent has persisted the spawned Git process group,
      // then SIGKILL ONLY the parent bootstrap Node process.
      await waitForStepRecordState(
        stepRecordPath(containerDir, plan.worktreeId, step),
        (record) =>
          record['state'] === 'active' &&
          record['gitState'] === 'running' &&
          record['gitPid'] === gitPid &&
          record['gitPgid'] === gitPid,
      );
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => child.once('exit', () => resolve()));
      if (child.pid) {
        await waitForProcessDead(child.pid, false);
      }

      // Parent Node is dead, but the detached Git process group is still alive:
      // stop-proof MUST fail closed and a retry step must see worktree_git_busy.
      const whileGitAlive = await executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-stop-proof',
        plan,
        step,
      });
      expect(whileGitAlive['stopped']).toBe(false);
      expect(whileGitAlive['reason']).toBe('git-running');

      await expect(
        executeSshBootstrap({
          ...baseRequest,
          operation: 'worktree-prepare',
          plan,
          step: {
            operationId: plan.worktreeId,
            generation: 2,
            execution: 'exec-git-retry',
          },
        }),
      ).rejects.toMatchObject({ code: 'worktree_git_busy' });

      // Resume the Git child group: real `git worktree add` writes all files
      // and exits; only then does stop-proof report stopped:true.
      process.kill(-gitPid, 'SIGCONT');
      await waitForProcessDead(gitPid, true);
      expect(
        await fs.readFile(
          path.join(rootsDir, plan.worktreeRoot, 'file-19.txt'),
          'utf8',
        ),
      ).toBe('v19\n');

      const afterGitExit = await executeSshBootstrap({
        ...baseRequest,
        operation: 'worktree-stop-proof',
        plan,
        step,
      });
      expect(afterGitExit['stopped']).toBe(true);
      expect(afterGitExit['reason']).toBe('process-gone');
    });

    it('aborts as outcome-unknown when the leader exits non-zero with a live group member', async () => {
      await verifyLeaderGroupStillLive(1);
    });

    it('aborts as outcome-unknown when the leader exits zero with a live group member', async () => {
      await verifyLeaderGroupStillLive(0);
    });

    it('keeps a live step running when queried from a different timezone', async () => {
      const { base, entry, baseRequest, makePlan } =
        await setupRegisteredRepo('qwen-ssh-tz-');
      const plan = makePlan('wt_tz_0001');
      const step = {
        operationId: plan.worktreeId,
        generation: 1,
        execution: 'exec-tz',
      };

      const binDir = path.join(base, 'bin');
      await fs.mkdir(binDir, { recursive: true });
      const realGit = execFileSync('which', ['git'], {
        encoding: 'utf8',
      }).trim();
      const enteredFile = path.join(base, 'config-entered');
      const releaseFile = path.join(base, 'config-release');
      const gitWrapper = path.join(binDir, 'git');
      await fs.writeFile(
        gitWrapper,
        `#!/bin/sh
for a in "$@"; do
  if [ "$a" = "config" ]; then
    echo "$$" > ${JSON.stringify(enteredFile)}
    i=0
    while [ ! -f ${JSON.stringify(releaseFile)} ] && [ "$i" -lt 1200 ]; do
      sleep 0.05
      i=$((i + 1))
    done
    break
  fi
done
exec ${JSON.stringify(realGit)} "$@"
`,
        { mode: 0o755 },
      );

      const prepare = spawn(process.execPath, [entry], {
        env: {
          ...process.env,
          TZ: 'Asia/Shanghai',
          PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      if (prepare.pid) cleanupPids.add(prepare.pid);
      prepare.stdin.end(
        JSON.stringify({
          ...baseRequest,
          operation: 'worktree-prepare',
          plan,
          step,
        }),
      );

      const wrapperPid = Number((await waitForFile(enteredFile)).trim());
      expect(wrapperPid).toBeGreaterThan(0);
      cleanupPids.add(wrapperPid);

      const query = await runBootstrapChild(
        entry,
        { ...baseRequest, operation: 'worktree-stop-proof', plan, step },
        { TZ: 'UTC' },
      );
      const envelope = parseBootstrapEnvelope(query.stdout);
      expect(envelope['ok']).toBe(true);
      const result = envelope['result'] as Record<string, unknown>;
      expect(result['stopped']).toBe(false);
      expect(result['reason']).toBe('running');

      prepare.kill('SIGKILL');
      if (prepare.exitCode === null && prepare.signalCode === null) {
        await new Promise<void>((resolve) =>
          prepare.once('exit', () => resolve()),
        );
      }
      try {
        process.kill(wrapperPid, 'SIGKILL');
      } catch {
        // Already exited.
      }
      await waitForProcessDead(wrapperPid, false);
    });
  },
);
