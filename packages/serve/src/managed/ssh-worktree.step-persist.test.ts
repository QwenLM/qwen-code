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

function isProcessGroupDead(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

async function waitForProcessGroupDead(
  pgid: number,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isProcessGroupDead(pgid)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Process group ${pgid} did not exit`);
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

function isPidDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

async function runPersistFailureScenario(options: {
  targetKind: 'record' | 'lease';
  blockSigkill: boolean;
  leaderWaits?: boolean;
}) {
  const rawBase = await fs.mkdtemp(
    path.join(
      os.tmpdir(),
      `qwen-ssh-persist-${options.targetKind}-${options.blockSigkill ? 'live' : 'kill'}-`,
    ),
  );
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
  const worktreeId = `wt_p_${options.targetKind}_${options.blockSigkill ? '1' : '0'}`;
  const plan = {
    worktreeId,
    worktreeRoot: `.qwen-managed-worktrees/${worktreeId}`,
    cwdRelative: `.qwen-managed-worktrees/${worktreeId}`,
    repositoryRelative: source['repositoryRelative'],
    sourceOffset: source['offset'],
    commonDirectory: source['commonDirectory'],
    commonIdentity: source['commonIdentity'],
    baseCommit: headCommit,
    branch: `worktree-managed-${worktreeId}`,
  };
  const step = {
    operationId: worktreeId,
    generation: 1,
    execution: `exec-persist-${options.targetKind}-${options.blockSigkill ? 'live' : 'kill'}`,
  };
  const containerDir = path.join(rootsDir, '.qwen-managed-worktrees');
  const recordFile = stepRecordPath(containerDir, worktreeId, step);
  const leaseFile = stepLeasePath(containerDir, worktreeId);
  const targetFile = options.targetKind === 'record' ? recordFile : leaseFile;

  const binDir = path.join(base, 'bin');
  await fs.mkdir(binDir, { recursive: true });
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const leaderPidFile = path.join(base, 'leader.pid');
  const childPidFile = path.join(base, 'child.pid');
  const releaseFile = path.join(base, 'release');
  const faultFiredFile = path.join(base, 'fault.fired');
  const childAction = options.blockSigkill
    ? 'exit 0'
    : `exec ${JSON.stringify(realGit)} "$@"`;
  const leaderTail = options.leaderWaits ? 'wait\n    exit 0' : 'exit 0';
  await fs.writeFile(
    path.join(binDir, 'git'),
    `#!/bin/sh
prev=""
for a in "$@"; do
  if [ "$prev" = "worktree" ] && [ "$a" = "add" ]; then
    echo "$$" > ${JSON.stringify(leaderPidFile)}
    (
      i=0
      while [ ! -f ${JSON.stringify(releaseFile)} ] && [ "$i" -lt 1200 ]; do
        sleep 0.05
        i=$((i + 1))
      done
      ${childAction}
    ) </dev/null >/dev/null 2>&1 &
    echo "$!" > ${JSON.stringify(childPidFile)}
    ${leaderTail}
  fi
  prev="$a"
done
exec ${JSON.stringify(realGit)} "$@"
`,
    { mode: 0o755 },
  );

  // Intercept the first atomic replace that persists `gitState: "running"` to
  // the selected target file after the Git wrapper has spawned its same-group
  // waiting child. Optionally block SIGKILL to exercise the unverified-exit
  // fallback path without adding test hooks to production code.
  const entry = path.join(base, 'bootstrap-entry.mjs');
  await fs.writeFile(
    entry,
    `${pinMachineIdSnippet}` +
      `import { createRequire, syncBuiltinESMExports } from 'node:module';\n` +
      `const req = createRequire(import.meta.url);\n` +
      `const cjsFs = req('node:fs');\n` +
      `const origRenameSync = cjsFs.renameSync;\n` +
      `const sab = new Int32Array(new SharedArrayBuffer(4));\n` +
      `let fired = false;\n` +
      `cjsFs.renameSync = function(src, dst) {\n` +
      `  if (!fired && String(dst) === ${JSON.stringify(targetFile)}) {\n` +
      `    const content = cjsFs.readFileSync(src, 'utf8');\n` +
      `    if (content.includes('"gitState":"running"')) {\n` +
      `      const deadline = Date.now() + 10000;\n` +
      `      while (Date.now() < deadline) {\n` +
      `        try { if (cjsFs.readFileSync(${JSON.stringify(childPidFile)}, 'utf8').trim()) break; } catch {}\n` +
      `        Atomics.wait(sab, 0, 0, 10);\n` +
      `      }\n` +
      `      fired = true;\n` +
      `      cjsFs.writeFileSync(${JSON.stringify(faultFiredFile)}, '1');\n` +
      `      throw Object.assign(new Error('injected EIO'), { code: 'EIO' });\n` +
      `    }\n` +
      `  }\n` +
      `  return origRenameSync.call(cjsFs, src, dst);\n` +
      `};\n` +
      `syncBuiltinESMExports();\n` +
      (options.blockSigkill
        ? `const origKill = process.kill.bind(process);\n` +
          `process.kill = function(pid, sig) {\n` +
          `  if (typeof pid === 'number' && pid < 0 && sig === 'SIGKILL') {\n` +
          `    throw Object.assign(new Error('injected EPERM'), { code: 'EPERM' });\n` +
          `  }\n` +
          `  return origKill(pid, sig);\n` +
          `};\n`
        : '') +
      `import { register } from ${JSON.stringify(tsxApi)};\n` +
      `register({ tsconfig: ${JSON.stringify(tsconfig)} });\n` +
      `await (await import(${JSON.stringify(bootstrapSource)})).runManagedRuntimeBootstrap();\n`,
  );

  const response = await runBootstrapChild(
    entry,
    { ...baseRequest, operation: 'worktree-prepare', plan, step },
    { PATH: `${binDir}:${process.env['PATH'] ?? ''}` },
  );
  let leaderPid = 0;
  try {
    leaderPid = Number((await fs.readFile(leaderPidFile, 'utf8')).trim());
    if (leaderPid > 0) cleanupPgid.add(leaderPid);
  } catch {
    // Checked below.
  }
  const envelope = parseBootstrapEnvelope(response.stdout);
  expect(await fs.readFile(faultFiredFile, 'utf8')).toBe('1');
  const childPid = Number((await fs.readFile(childPidFile, 'utf8')).trim());
  expect(leaderPid).toBeGreaterThan(0);
  expect(childPid).toBeGreaterThan(0);

  return {
    rootsDir,
    plan,
    step,
    baseRequest,
    recordFile,
    leaseFile,
    releaseFile,
    leaderPid,
    childPid,
    envelope,
  };
}

describe.skipIf(process.platform === 'win32')(
  'managed-ssh-worktree Git process persistence failures',
  () => {
    beforeEach(() => {
      pinHostMachineId();
    });

    it.each(['record', 'lease'] as const)(
      'terminates the live Git process group when %s persistence fails',
      async (targetKind) => {
        const ctx = await runPersistFailureScenario({
          targetKind,
          blockSigkill: false,
        });
        expect(ctx.envelope['ok']).toBe(false);
        expect((ctx.envelope['error'] as Record<string, unknown>)['code']).toBe(
          'ssh_runtime_state_unavailable',
        );
        expect(isProcessGroupDead(ctx.leaderPid)).toBe(true);
        expect(isPidDead(ctx.childPid)).toBe(true);
        await expect(fs.lstat(ctx.leaseFile)).rejects.toThrow();
        const savedRecord = JSON.parse(
          await fs.readFile(ctx.recordFile, 'utf8'),
        ) as Record<string, unknown>;
        expect(savedRecord['state']).toBe('completed');
        await fs.writeFile(ctx.releaseFile, '');
        await new Promise((resolve) => setTimeout(resolve, 150));
        await expect(
          fs.lstat(path.join(ctx.rootsDir, ctx.plan.worktreeRoot)),
        ).rejects.toThrow();
        await expect(
          fs.lstat(
            path.join(
              ctx.rootsDir,
              '.qwen-managed-worktrees',
              `${ctx.plan.worktreeId}.ready`,
            ),
          ),
        ).rejects.toThrow();
      },
    );

    it('preserves spawning state and returns ssh_runtime_outcome_unknown when step-record write fails and group exit cannot be confirmed', async () => {
      const ctx = await runPersistFailureScenario({
        targetKind: 'record',
        blockSigkill: true,
      });
      expect(ctx.envelope['ok']).toBe(false);
      expect((ctx.envelope['error'] as Record<string, unknown>)['code']).toBe(
        'ssh_runtime_outcome_unknown',
      );
      expect(isProcessGroupDead(ctx.leaderPid)).toBe(false);
      await expect(
        fs.lstat(
          path.join(
            ctx.rootsDir,
            '.qwen-managed-worktrees',
            `${ctx.plan.worktreeId}.ready`,
          ),
        ),
      ).rejects.toThrow();

      const savedRecord = JSON.parse(
        await fs.readFile(ctx.recordFile, 'utf8'),
      ) as Record<string, unknown>;
      expect(savedRecord['state']).toBe('active');
      expect(savedRecord['gitState']).toBe('spawning');

      const savedLease = JSON.parse(
        await fs.readFile(ctx.leaseFile, 'utf8'),
      ) as Record<string, unknown>;
      expect(savedLease['state']).toBe('active');
      expect(savedLease['gitState']).toBe('spawning');

      const proof = await executeSshBootstrap({
        ...ctx.baseRequest,
        operation: 'worktree-stop-proof',
        plan: ctx.plan,
        step: ctx.step,
      });
      expect(proof['stopped']).toBe(false);
      expect(proof['reason']).toBe('git-pid-unrecorded');

      await expect(
        executeSshBootstrap({
          ...ctx.baseRequest,
          operation: 'worktree-prepare',
          plan: ctx.plan,
          step: {
            operationId: ctx.plan.worktreeId,
            generation: 2,
            execution: 'exec-concurrent-record',
          },
        }),
      ).rejects.toMatchObject({ code: 'worktree_git_busy' });
    });

    it('preserves written PGID and returns ssh_runtime_outcome_unknown when lease write fails and group exit cannot be confirmed', async () => {
      const ctx = await runPersistFailureScenario({
        targetKind: 'lease',
        blockSigkill: true,
        leaderWaits: true,
      });
      expect(ctx.envelope['ok']).toBe(false);
      expect((ctx.envelope['error'] as Record<string, unknown>)['code']).toBe(
        'ssh_runtime_outcome_unknown',
      );
      expect(isProcessGroupDead(ctx.leaderPid)).toBe(false);
      await expect(
        fs.lstat(
          path.join(
            ctx.rootsDir,
            '.qwen-managed-worktrees',
            `${ctx.plan.worktreeId}.ready`,
          ),
        ),
      ).rejects.toThrow();

      const savedRecord = JSON.parse(
        await fs.readFile(ctx.recordFile, 'utf8'),
      ) as Record<string, unknown>;
      expect(savedRecord['state']).toBe('active');
      expect(savedRecord['gitState']).toBe('running');
      expect(savedRecord['gitPid']).toBe(ctx.leaderPid);
      expect(savedRecord['gitPgid']).toBe(ctx.leaderPid);

      const savedLease = JSON.parse(
        await fs.readFile(ctx.leaseFile, 'utf8'),
      ) as Record<string, unknown>;
      expect(savedLease['state']).toBe('active');
      expect(savedLease['gitState']).toBe('spawning');

      const whileLive = await executeSshBootstrap({
        ...ctx.baseRequest,
        operation: 'worktree-stop-proof',
        plan: ctx.plan,
        step: ctx.step,
      });
      expect(whileLive['stopped']).toBe(false);
      expect(whileLive['reason']).toBe('git-running');

      await expect(
        executeSshBootstrap({
          ...ctx.baseRequest,
          operation: 'worktree-prepare',
          plan: ctx.plan,
          step: {
            operationId: ctx.plan.worktreeId,
            generation: 2,
            execution: 'exec-concurrent-lease',
          },
        }),
      ).rejects.toMatchObject({ code: 'worktree_git_busy' });

      await fs.writeFile(ctx.releaseFile, '');
      await waitForProcessGroupDead(ctx.leaderPid);
      const afterExit = await executeSshBootstrap({
        ...ctx.baseRequest,
        operation: 'worktree-stop-proof',
        plan: ctx.plan,
        step: ctx.step,
      });
      expect(afterExit['stopped']).toBe(true);
      expect(afterExit['reason']).toBe('process-gone');
      await expect(fs.lstat(ctx.leaseFile)).rejects.toThrow();
    });
  },
);
