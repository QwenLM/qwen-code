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
import {
  stepLeasePath,
  stepRecordPath,
  withWorktreeStepLease,
} from './ssh-worktree-step.js';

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

async function waitForFile(file: string, timeoutMs = 15_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const content = (await fs.readFile(file, 'utf8')).trim();
      if (content.length > 0) return content;
    } catch {
      // Not ready yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${file}`);
}

function spawnBootstrap(
  entry: string,
  request: unknown,
  env: Record<string, string> = {},
  preload?: string,
) {
  const child = spawn(
    process.execPath,
    preload ? ['--import', preload, entry] : [entry],
    { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  if (child.pid) cleanupPids.add(child.pid);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  const result = new Promise<{ stdout: string; stderr: string }>(
    (resolve, reject) => {
      child.on('error', reject);
      child.on('close', () => resolve({ stdout, stderr }));
    },
  );
  child.stdin.end(JSON.stringify(request));
  return { child, result };
}

async function runBootstrapChild(
  entry: string,
  request: unknown,
  env: Record<string, string> = {},
  preload?: string,
): Promise<{ stdout: string; stderr: string }> {
  return spawnBootstrap(entry, request, env, preload).result;
}

function parseBootstrapEnvelope(stdout: string): Record<string, unknown> {
  const lines = stdout.trim().split('\n');
  return JSON.parse(lines[lines.length - 1] ?? '') as Record<string, unknown>;
}

async function readJson(file: string): Promise<Record<string, unknown>> {
  return JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>;
}

async function expectAbsent(file: string): Promise<void> {
  await expect(fs.lstat(file)).rejects.toThrow();
}

async function createStepRepo(prefix: string, worktreeId: string) {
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
  const entry = path.join(base, 'bootstrap-entry.mjs');
  await fs.writeFile(
    entry,
    `${pinMachineIdSnippet}import {register} from ${JSON.stringify(tsxApi)};\nregister({tsconfig:${JSON.stringify(tsconfig)}});\nawait (await import(${JSON.stringify(bootstrapSource)})).runManagedRuntimeBootstrap();\n`,
  );
  return { base, rootsDir, baseRequest, plan, entry };
}

function readyPath(rootsDir: string, worktreeId: string): string {
  return path.join(rootsDir, '.qwen-managed-worktrees', `${worktreeId}.ready`);
}

function stopProof(
  baseRequest: Record<string, unknown>,
  plan: Record<string, unknown>,
  step: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return executeSshBootstrap({
    ...baseRequest,
    operation: 'worktree-stop-proof',
    plan,
    step,
  });
}

async function runPersistFailureScenario(options: {
  targetKind: 'record' | 'lease';
  blockSigkill: boolean;
  leaderWaits?: boolean;
}) {
  const worktreeId = `wt_p_${options.targetKind}_${options.blockSigkill ? '1' : '0'}`;
  const { base, rootsDir, baseRequest, plan, entry } = await createStepRepo(
    `qwen-ssh-persist-${options.targetKind}-${options.blockSigkill ? 'live' : 'kill'}-`,
    worktreeId,
  );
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
    `#!/bin/sh\nprev=""\nfor a in "$@"; do\n  if [ "$prev" = "worktree" ] && [ "$a" = "add" ]; then\n    echo "$$" > ${JSON.stringify(leaderPidFile)}\n    (\n      i=0; while [ ! -f ${JSON.stringify(releaseFile)} ] && [ "$i" -lt 1200 ]; do sleep 0.05; i=$((i + 1)); done\n      ${childAction}\n    ) </dev/null >/dev/null 2>&1 &\n    echo "$!" > ${JSON.stringify(childPidFile)}\n    ${leaderTail}\n  fi\n  prev="$a"\ndone\nexec ${JSON.stringify(realGit)} "$@"\n`,
    { mode: 0o755 },
  );
  await fs.writeFile(
    entry,
    `${pinMachineIdSnippet}import { createRequire, syncBuiltinESMExports } from 'node:module';\nconst req = createRequire(import.meta.url);\nconst cjsFs = req('node:fs');\nconst origRenameSync = cjsFs.renameSync;\nconst sab = new Int32Array(new SharedArrayBuffer(4));\nlet fired = false;\ncjsFs.renameSync = function(src, dst) {\n  if (!fired && String(dst) === ${JSON.stringify(targetFile)}) {\n    const content = cjsFs.readFileSync(src, 'utf8');\n    if (content.includes('"gitState":"running"')) {\n      const deadline = Date.now() + 10000;\n      while (Date.now() < deadline) {\n        try { if (cjsFs.readFileSync(${JSON.stringify(childPidFile)}, 'utf8').trim()) break; } catch {}\n        Atomics.wait(sab, 0, 0, 10);\n      }\n      fired = true;\n      cjsFs.writeFileSync(${JSON.stringify(faultFiredFile)}, '1');\n      throw Object.assign(new Error('injected EIO'), { code: 'EIO' });\n    }\n  }\n  return origRenameSync.call(cjsFs, src, dst);\n};\nsyncBuiltinESMExports();\n${options.blockSigkill ? `const origKill = process.kill.bind(process);\nprocess.kill = function(pid, sig) {\n  if (typeof pid === 'number' && pid < 0 && sig === 'SIGKILL') {\n    throw Object.assign(new Error('injected EPERM'), { code: 'EPERM' });\n  }\n  return origKill(pid, sig);\n};\n` : ''}import { register } from ${JSON.stringify(tsxApi)};\nregister({ tsconfig: ${JSON.stringify(tsconfig)} });\nawait (await import(${JSON.stringify(bootstrapSource)})).runManagedRuntimeBootstrap();\n`,
  );
  const response = await runBootstrapChild(
    entry,
    { ...baseRequest, operation: 'worktree-prepare', plan, step },
    { PATH: `${binDir}:${process.env['PATH'] ?? ''}` },
  );
  let leaderPid = 0;
  try {
    leaderPid = Number((await fs.readFile(leaderPidFile, 'utf8')).trim());
  } catch {
    // Checked below.
  }
  if (leaderPid > 0) cleanupPgid.add(leaderPid);
  const envelope = parseBootstrapEnvelope(response.stdout);
  expect(await fs.readFile(faultFiredFile, 'utf8')).toBe('1');
  expect(leaderPid).toBeGreaterThan(0);
  return {
    rootsDir,
    plan,
    step,
    baseRequest,
    recordFile,
    leaseFile,
    releaseFile,
    leaderPid,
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
        await expectAbsent(ctx.leaseFile);
        const savedRecord = await readJson(ctx.recordFile);
        expect(savedRecord['state']).toBe('completed');
        await fs.writeFile(ctx.releaseFile, '');
        await new Promise((resolve) => setTimeout(resolve, 150));
        await expectAbsent(path.join(ctx.rootsDir, ctx.plan.worktreeRoot));
        await expectAbsent(readyPath(ctx.rootsDir, ctx.plan.worktreeId));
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
      await expectAbsent(readyPath(ctx.rootsDir, ctx.plan.worktreeId));
      const savedRecord = await readJson(ctx.recordFile);
      expect(savedRecord['state']).toBe('active');
      expect(savedRecord['gitState']).toBe('spawning');
      const savedLease = await readJson(ctx.leaseFile);
      expect(savedLease['state']).toBe('active');
      expect(savedLease['gitState']).toBe('spawning');
      const proof = await stopProof(ctx.baseRequest, ctx.plan, ctx.step);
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
      await expectAbsent(readyPath(ctx.rootsDir, ctx.plan.worktreeId));
      const savedRecord = await readJson(ctx.recordFile);
      expect(savedRecord['state']).toBe('active');
      expect(savedRecord['gitState']).toBe('running');
      expect(savedRecord['gitPid']).toBe(ctx.leaderPid);
      expect(savedRecord['gitPgid']).toBe(ctx.leaderPid);
      const savedLease = await readJson(ctx.leaseFile);
      expect(savedLease['state']).toBe('active');
      expect(savedLease['gitState']).toBe('spawning');
      const whileLive = await stopProof(ctx.baseRequest, ctx.plan, ctx.step);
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
      const afterExit = await stopProof(ctx.baseRequest, ctx.plan, ctx.step);
      expect(afterExit['stopped']).toBe(true);
      expect(afterExit['reason']).toBe('process-gone');
      await expectAbsent(ctx.leaseFile);
    });
    it('keeps PGID and lease when re-reading the step record fails with EIO after parent exit', async () => {
      const worktreeId = 'wt_eio_reread_01';
      const { base, rootsDir, baseRequest, plan, entry } = await createStepRepo(
        'qwen-ssh-reread-',
        worktreeId,
      );
      const step = {
        operationId: worktreeId,
        generation: 1,
        execution: 'exec-reread',
      };
      const containerDir = path.join(rootsDir, '.qwen-managed-worktrees');
      const recordFile = stepRecordPath(containerDir, worktreeId, step);
      const leaseFile = stepLeasePath(containerDir, worktreeId);
      const binDir = path.join(base, 'bin');
      await fs.mkdir(binDir, { recursive: true });
      const realGit = execFileSync('which', ['git'], {
        encoding: 'utf8',
      }).trim();
      const configEntered = path.join(base, 'config.entered');
      const configRelease = path.join(base, 'config.release');
      const leaderPidFile = path.join(base, 'leader.pid');
      const worktreeRelease = path.join(base, 'worktree.release');
      await fs.writeFile(
        path.join(binDir, 'git'),
        `#!/bin/sh\nprev=""\nfor a in "$@"; do\n  if [ "$prev" = "worktree" ] && [ "$a" = "add" ]; then\n    echo "$$" > ${JSON.stringify(leaderPidFile)}\n    i=0; while [ ! -f ${JSON.stringify(worktreeRelease)} ] && [ "$i" -lt 1200 ]; do sleep 0.05; i=$((i + 1)); done\n    exec ${JSON.stringify(realGit)} "$@" >/dev/null 2>&1\n  fi\n  if [ "$a" = "config" ]; then\n    echo "$$" > ${JSON.stringify(configEntered)}\n    i=0; while [ ! -f ${JSON.stringify(configRelease)} ] && [ "$i" -lt 1200 ]; do sleep 0.05; i=$((i + 1)); done\n  fi\n  prev="$a"\ndone\nexec ${JSON.stringify(realGit)} "$@"\n`,
        { mode: 0o755 },
      );
      const prepare = spawnBootstrap(
        entry,
        { ...baseRequest, operation: 'worktree-prepare', plan, step },
        { PATH: `${binDir}:${process.env['PATH'] ?? ''}` },
      );
      await waitForFile(configEntered);
      const queryEntered = path.join(base, 'query.entered');
      const queryGate = path.join(base, 'query.gate');
      const faultFired = path.join(base, 'fault.fired');
      const preload = path.join(base, 'query-preload.mjs');
      await fs.writeFile(
        preload,
        `import { createRequire, syncBuiltinESMExports } from 'node:module';\nconst req = createRequire(import.meta.url);\nconst fsp = req('node:fs/promises');\nconst cjsFs = req('node:fs');\nconst origReadFile = fsp.readFile;\nconst origLstat = fsp.lstat;\nconst sab = new Int32Array(new SharedArrayBuffer(4));\nlet sawInitial = false;\nlet faultArmed = false;\nlet faultFired = false;\nfsp.readFile = async function(file, ...args) {\n  const data = await origReadFile(file, ...args);\n  if (!sawInitial && String(file) === ${JSON.stringify(recordFile)}) {\n    sawInitial = true;\n    cjsFs.writeFileSync(${JSON.stringify(queryEntered)}, '1');\n    const deadline = Date.now() + 15000;\n    while (!cjsFs.existsSync(${JSON.stringify(queryGate)}) && Date.now() < deadline) {\n      Atomics.wait(sab, 0, 0, 10);\n    }\n    faultArmed = true;\n  }\n  return data;\n};\nfsp.lstat = async function(file, ...args) {\n  if (faultArmed && !faultFired && String(file) === ${JSON.stringify(recordFile)}) {\n    faultFired = true;\n    cjsFs.writeFileSync(${JSON.stringify(faultFired)}, '1');\n    throw Object.assign(new Error('injected EIO'), { code: 'EIO' });\n  }\n  return origLstat(file, ...args);\n};\nsyncBuiltinESMExports();\n`,
      );
      const query = spawnBootstrap(
        entry,
        { ...baseRequest, operation: 'worktree-stop-proof', plan, step },
        {},
        pathToFileURL(preload).href,
      );
      await waitForFile(queryEntered);
      await fs.writeFile(configRelease, '');
      const leaderPid = Number((await waitForFile(leaderPidFile)).trim());
      expect(leaderPid).toBeGreaterThan(0);
      cleanupPgid.add(leaderPid);
      const deadline = Date.now() + 15_000;
      let bothRunning = false;
      while (Date.now() < deadline) {
        try {
          const record = await readJson(recordFile);
          const lease = await readJson(leaseFile);
          if (
            record['gitState'] === 'running' &&
            record['gitPgid'] === leaderPid &&
            lease['gitState'] === 'running' &&
            lease['gitPgid'] === leaderPid
          ) {
            bothRunning = true;
            break;
          }
        } catch {
          // Not ready yet.
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(bothRunning).toBe(true);
      prepare.child.kill('SIGKILL');
      await prepare.result;
      await fs.writeFile(queryGate, '');
      const queryEnvelope = parseBootstrapEnvelope((await query.result).stdout);
      expect(queryEnvelope['ok']).toBe(true);
      expect(queryEnvelope['result']).toMatchObject({
        stopped: false,
        reason: 'unreadable-lease',
      });
      expect(await fs.readFile(faultFired, 'utf8')).toBe('1');
      await expectAbsent(path.join(rootsDir, plan.worktreeRoot));
      expect(await readJson(recordFile)).toMatchObject({
        state: 'active',
        gitState: 'running',
        gitPgid: leaderPid,
      });
      expect(await readJson(leaseFile)).toMatchObject({
        state: 'active',
        gitPgid: leaderPid,
      });
      const stillLive = await stopProof(baseRequest, plan, step);
      expect(stillLive['stopped']).toBe(false);
      expect(stillLive['reason']).toBe('git-running');
      await fs.writeFile(worktreeRelease, '');
      await waitForProcessGroupDead(leaderPid);
      await expect(
        fs.lstat(path.join(rootsDir, plan.worktreeRoot)),
      ).resolves.toBeDefined();
      const stopped = await stopProof(baseRequest, plan, step);
      expect(stopped['stopped']).toBe(true);
      expect(stopped['reason']).toBe('process-gone');
      await expectAbsent(leaseFile);
    });
    it.each(['fenced', 'active'] as const)(
      'treats a lease-file lstat EIO during %s settlement as unreadable without modifying files',
      async (state) => {
        const worktreeId = `wt_eio_lease_${state}`;
        const { base, rootsDir, baseRequest, plan, entry } =
          await createStepRepo(`qwen-ssh-lease-eio-${state}-`, worktreeId);
        const step = {
          operationId: worktreeId,
          generation: 1,
          execution: `exec-lease-${state}`,
        };
        const containerDir = path.join(rootsDir, '.qwen-managed-worktrees');
        await fs.mkdir(containerDir, { recursive: true, mode: 0o700 });
        const recordFile = stepRecordPath(containerDir, worktreeId, step);
        const leaseFile = stepLeasePath(containerDir, worktreeId);
        const recordBase = {
          version: 1,
          worktreeId,
          operationId: worktreeId,
          generation: 1,
          execution: step.execution,
          bootId: null,
          processStart: null,
          gitPid: null,
          gitPgid: null,
          gitStart: null,
        };
        const recordText = JSON.stringify({
          ...recordBase,
          state,
          pid: state === 'fenced' ? 0 : 99999999,
          gitState: 'idle',
        });
        const leaseText = JSON.stringify({
          ...recordBase,
          state: 'active',
          pid: 99999999,
          gitState: 'spawning',
        });
        await fs.writeFile(recordFile, recordText);
        await fs.writeFile(leaseFile, leaseText);
        const preload = path.join(base, 'lease-preload.mjs');
        await fs.writeFile(
          preload,
          `import { createRequire, syncBuiltinESMExports } from 'node:module';\nconst fsp = createRequire(import.meta.url)('node:fs/promises');\nconst origLstat = fsp.lstat;\nfsp.lstat = async function(file, ...args) {\n  if (String(file) === ${JSON.stringify(leaseFile)}) {\n    throw Object.assign(new Error('injected EIO'), { code: 'EIO' });\n  }\n  return origLstat(file, ...args);\n};\nsyncBuiltinESMExports();\n`,
        );
        const response = await runBootstrapChild(
          entry,
          { ...baseRequest, operation: 'worktree-stop-proof', plan, step },
          {},
          pathToFileURL(preload).href,
        );
        const envelope = parseBootstrapEnvelope(response.stdout);
        expect(envelope['ok']).toBe(true);
        expect(envelope['result']).toMatchObject({
          stopped: false,
          reason: 'unreadable-lease',
        });
        expect(await fs.readFile(recordFile, 'utf8')).toBe(recordText);
        expect(await fs.readFile(leaseFile, 'utf8')).toBe(leaseText);
      },
    );
    it('keeps the next generation lease when concurrent stop proofs race to settle', async () => {
      const rawBase = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-ssh-lease-race-'),
      );
      const base = await fs.realpath(rawBase);
      tempDirs.push(base);
      const containerDir = path.join(base, '.qwen-managed-worktrees');
      await fs.mkdir(containerDir, { recursive: true, mode: 0o700 });
      const worktreeId = 'wt_lease_race_01';
      const step1 = {
        operationId: worktreeId,
        generation: 1,
        execution: 'exec-gen1',
      };
      const step2 = {
        operationId: worktreeId,
        generation: 2,
        execution: 'exec-gen2',
      };
      const record1 = stepRecordPath(containerDir, worktreeId, step1);
      const leaseFile = stepLeasePath(containerDir, worktreeId);
      const dead = {
        version: 1,
        state: 'active',
        worktreeId,
        operationId: worktreeId,
        generation: 1,
        execution: step1.execution,
        pid: 99999999,
        bootId: null,
        processStart: null,
        gitState: 'idle',
        gitPid: null,
        gitPgid: null,
        gitStart: null,
      };
      await fs.writeFile(record1, JSON.stringify(dead));
      await fs.writeFile(leaseFile, JSON.stringify(dead));
      const stepSource = new URL('./ssh-worktree-step.ts', import.meta.url)
        .href;
      const entry = path.join(base, 'step-entry.mjs');
      await fs.writeFile(
        entry,
        `import { readFileSync, writeFileSync, existsSync } from 'node:fs';\nimport { register } from ${JSON.stringify(tsxApi)};\nregister({tsconfig:${JSON.stringify(tsconfig)}});\nconst mod = await import(${JSON.stringify(stepSource)});\nconst req = JSON.parse(readFileSync(0,'utf8'));\nif (req.mode==='stop') { process.stdout.write(JSON.stringify(await mod.evaluateWorktreeStopProof(req.options))); }\nelse { try { await mod.withWorktreeStepLease(req.containerDir, req.worktreeId, req.step, (code, message) => Object.assign(new Error(message), { code }), async () => { writeFileSync(req.entered, '1'); const deadline = Date.now() + 15000; while (!existsSync(req.gate) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20)); return 'held'; }); writeFileSync(req.result, 'ok'); } catch (error) { writeFileSync(req.result, JSON.stringify({ code: error?.code ?? 'error' })); } }\n`,
      );
      const aEntered = path.join(base, 'a.entered');
      const aGate = path.join(base, 'a.gate');
      const preload = path.join(base, 'pause-a.mjs');
      await fs.writeFile(
        preload,
        `import { createRequire, syncBuiltinESMExports } from 'node:module';\nconst fs = createRequire(import.meta.url)('node:fs');\nconst orig = fs.renameSync; const sab = new Int32Array(new SharedArrayBuffer(4)); let paused = false;\nfs.renameSync = function(src, dst) { if (!paused && String(dst) === ${JSON.stringify(record1)}) { paused = true; fs.writeFileSync(${JSON.stringify(aEntered)}, '1'); const deadline = Date.now() + 15000; while (!fs.existsSync(${JSON.stringify(aGate)}) && Date.now() < deadline) Atomics.wait(sab, 0, 0, 10); } return orig(src, dst); };\nsyncBuiltinESMExports();\n`,
      );
      const stopOptions = {
        containerDir,
        worktreeId,
        step: step1,
        nodeId: 'n1',
        hostId: 'h1',
      };
      const queryA = spawnBootstrap(
        entry,
        { mode: 'stop', options: stopOptions },
        {},
        pathToFileURL(preload).href,
      );
      await waitForFile(aEntered);
      const queryB = spawnBootstrap(entry, {
        mode: 'stop',
        options: stopOptions,
      });
      const gen2Entered = path.join(base, 'gen2.entered');
      const gen2Gate = path.join(base, 'gen2.gate');
      const gen2Result = path.join(base, 'gen2.result');
      const gen2 = spawnBootstrap(entry, {
        mode: 'hold',
        containerDir,
        worktreeId,
        step: step2,
        entered: gen2Entered,
        gate: gen2Gate,
        result: gen2Result,
      });
      const earlyDeadline = Date.now() + 1500;
      while (Date.now() < earlyDeadline) {
        if (
          await fs.access(gen2Entered).then(
            () => true,
            () => false,
          )
        ) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await fs.writeFile(aGate, '');
      await Promise.all([queryA.result, queryB.result]);
      await waitForFile(gen2Entered);
      expect(await readJson(leaseFile)).toMatchObject({
        state: 'active',
        worktreeId,
        operationId: worktreeId,
        generation: 2,
        execution: step2.execution,
      });
      let gen3Entered = false;
      await expect(
        withWorktreeStepLease(
          containerDir,
          worktreeId,
          { operationId: worktreeId, generation: 3, execution: 'exec-gen3' },
          (code, message) => Object.assign(new Error(message), { code }),
          async () => {
            gen3Entered = true;
            return 'unexpected';
          },
        ),
      ).rejects.toMatchObject({ code: 'worktree_git_busy' });
      expect(gen3Entered).toBe(false);
      await fs.writeFile(gen2Gate, '');
      await gen2.result;
      expect(await fs.readFile(gen2Result, 'utf8')).toBe('ok');
    });
    it('keeps the lease exclusive while a stop proof is paused past the old lock expiry', async () => {
      const rawBase = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-ssh-lease-pause-'),
      );
      const base = await fs.realpath(rawBase);
      tempDirs.push(base);
      const containerDir = path.join(base, '.qwen-managed-worktrees');
      await fs.mkdir(containerDir, { recursive: true, mode: 0o700 });
      const worktreeId = 'wt_lease_pause_01';
      await fs.mkdir(
        path.join(containerDir, `${worktreeId}.lease-mutex.lock`),
        {
          recursive: true,
        },
      );
      const step1 = {
        operationId: worktreeId,
        generation: 1,
        execution: 'exec-gen1',
      };
      const step2 = {
        operationId: worktreeId,
        generation: 2,
        execution: 'exec-gen2',
      };
      const record1 = stepRecordPath(containerDir, worktreeId, step1);
      const leaseFile = stepLeasePath(containerDir, worktreeId);
      const dead = {
        version: 1,
        state: 'active',
        worktreeId,
        operationId: worktreeId,
        generation: 1,
        execution: step1.execution,
        pid: 99999999,
        bootId: null,
        processStart: null,
        gitState: 'idle',
        gitPid: null,
        gitPgid: null,
        gitStart: null,
      };
      await fs.writeFile(record1, JSON.stringify(dead));
      await fs.writeFile(leaseFile, JSON.stringify(dead));
      const stepSource = new URL('./ssh-worktree-step.ts', import.meta.url)
        .href;
      const entry = path.join(base, 'step-entry.mjs');
      await fs.writeFile(
        entry,
        `import { readFileSync, writeFileSync, existsSync } from 'node:fs';\nimport { register } from ${JSON.stringify(tsxApi)};\nregister({tsconfig:${JSON.stringify(tsconfig)}});\nconst mod = await import(${JSON.stringify(stepSource)});\nconst req = JSON.parse(readFileSync(0,'utf8'));\nif (req.mode==='stop') { process.stdout.write(JSON.stringify(await mod.evaluateWorktreeStopProof(req.options))); }\nelse { try { await mod.withWorktreeStepLease(req.containerDir, req.worktreeId, req.step, (code, message) => Object.assign(new Error(message), { code }), async () => { writeFileSync(req.entered, '1'); const deadline = Date.now() + 15000; while (!existsSync(req.gate) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20)); return 'held'; }); writeFileSync(req.result, 'ok'); } catch (error) { writeFileSync(req.result, JSON.stringify({ code: error?.code ?? 'error' })); } }\n`,
      );
      const pausedMarker = path.join(base, 'paused');
      const preload = path.join(base, 'pause-unlink.mjs');
      await fs.writeFile(
        preload,
        `import { createRequire, syncBuiltinESMExports } from 'node:module';\nconst req = createRequire(import.meta.url);\nconst fs = req('node:fs'); const fsp = req('node:fs/promises');\nconst orig = fsp.unlink; let paused = false;\nfsp.unlink = async function(file, ...args) { if (!paused && String(file) === ${JSON.stringify(leaseFile)}) { paused = true; fs.writeFileSync(${JSON.stringify(pausedMarker)}, '1'); process.kill(process.pid, 'SIGSTOP'); } return orig.call(fsp, file, ...args); };\nsyncBuiltinESMExports();\n`,
      );
      const clockPreload = path.join(base, 'clock.mjs');
      await fs.writeFile(
        clockPreload,
        `const realNow = Date.now; Date.now = () => realNow() + 60000;\n`,
      );
      const stopOptions = {
        containerDir,
        worktreeId,
        step: step1,
        nodeId: 'n1',
        hostId: 'h1',
      };
      const queryA = spawnBootstrap(
        entry,
        { mode: 'stop', options: stopOptions },
        {},
        pathToFileURL(preload).href,
      );
      await waitForFile(pausedMarker);
      const queryB = spawnBootstrap(
        entry,
        { mode: 'stop', options: stopOptions },
        {},
        pathToFileURL(clockPreload).href,
      );
      const gen2Entered = path.join(base, 'gen2.entered');
      const gen2Gate = path.join(base, 'gen2.gate');
      const gen2Result = path.join(base, 'gen2.result');
      const gen2 = spawnBootstrap(
        entry,
        {
          mode: 'hold',
          containerDir,
          worktreeId,
          step: step2,
          entered: gen2Entered,
          gate: gen2Gate,
          result: gen2Result,
        },
        {},
        pathToFileURL(clockPreload).href,
      );
      await new Promise((resolve) => setTimeout(resolve, 1000));
      await expectAbsent(gen2Entered);
      expect(await readJson(leaseFile)).toMatchObject({
        generation: 1,
        execution: step1.execution,
      });
      process.kill(queryA.child.pid!, 'SIGCONT');
      expect(
        JSON.parse((await queryA.result).stdout) as Record<string, unknown>,
      ).toMatchObject({ stopped: true });
      await waitForFile(gen2Entered);
      await queryB.result;
      expect(await readJson(leaseFile)).toMatchObject({
        state: 'active',
        worktreeId,
        operationId: worktreeId,
        generation: 2,
        execution: step2.execution,
      });
      let gen3Entered = false;
      await expect(
        withWorktreeStepLease(
          containerDir,
          worktreeId,
          { operationId: worktreeId, generation: 3, execution: 'exec-gen3' },
          (code, message) => Object.assign(new Error(message), { code }),
          async () => {
            gen3Entered = true;
            return 'unexpected';
          },
        ),
      ).rejects.toMatchObject({ code: 'worktree_git_busy' });
      expect(gen3Entered).toBe(false);
      expect(await readJson(leaseFile)).toMatchObject({
        generation: 2,
        execution: step2.execution,
      });
      await fs.writeFile(gen2Gate, '');
      await gen2.result;
      expect(await fs.readFile(gen2Result, 'utf8')).toBe('ok');
    });
    it.each(['unlink-failure', 'kill-after-fence'] as const)(
      'keeps retryable stop evidence across %s and lifts occupancy on a clean retry',
      async (interrupt) => {
        const worktreeId = `wt_stop_${interrupt === 'unlink-failure' ? 'unlink' : 'fence'}`;
        const { base, rootsDir, baseRequest, plan, entry } =
          await createStepRepo(`qwen-ssh-stop-${interrupt}-`, worktreeId);
        const step = {
          operationId: worktreeId,
          generation: 1,
          execution: 'exec-stop-1',
        };
        const containerDir = path.join(rootsDir, '.qwen-managed-worktrees');
        await fs.mkdir(containerDir, { recursive: true, mode: 0o700 });
        const recordFile = stepRecordPath(containerDir, worktreeId, step);
        const leaseFile = stepLeasePath(containerDir, worktreeId);
        const recordBase = {
          version: 1,
          worktreeId,
          operationId: worktreeId,
          generation: 1,
          execution: step.execution,
          pid: 99999999,
          bootId: null,
          processStart: null,
          gitStart: null,
        };
        const recordText = JSON.stringify({
          ...recordBase,
          state: 'active',
          gitState: 'running',
          gitPid: 99999999,
          gitPgid: 99999999,
        });
        const leaseText = JSON.stringify({
          ...recordBase,
          state: 'active',
          gitState: 'spawning',
          gitPid: null,
          gitPgid: null,
        });
        await fs.writeFile(recordFile, recordText);
        await fs.writeFile(leaseFile, leaseText);
        const marker = path.join(base, 'interrupted');
        const preload = path.join(base, 'interrupt.mjs');
        await fs.writeFile(
          preload,
          interrupt === 'unlink-failure'
            ? `import { createRequire, syncBuiltinESMExports } from 'node:module';\nconst req = createRequire(import.meta.url);\nconst fs = req('node:fs'); const fsp = req('node:fs/promises');\nconst orig = fsp.unlink; let fired = false;\nfsp.unlink = async function(file, ...args) { if (!fired && String(file) === ${JSON.stringify(leaseFile)}) { fired = true; fs.writeFileSync(${JSON.stringify(marker)}, '1'); throw Object.assign(new Error('injected EIO'), { code: 'EIO' }); } return orig.call(fsp, file, ...args); };\nsyncBuiltinESMExports();\n`
            : `import { createRequire, syncBuiltinESMExports } from 'node:module';\nconst req = createRequire(import.meta.url);\nconst fs = req('node:fs'); const orig = fs.renameSync; let killed = false;\nfs.renameSync = function(src, dst) { const out = orig.call(fs, src, dst); if (!killed && String(dst) === ${JSON.stringify(recordFile)} && fs.readFileSync(dst, 'utf8').includes('"state":"fenced"')) { killed = true; fs.writeFileSync(${JSON.stringify(marker)}, '1'); process.kill(process.pid, 'SIGKILL'); } return out; };\nsyncBuiltinESMExports();\n`,
        );
        const request = {
          ...baseRequest,
          operation: 'worktree-stop-proof',
          plan,
          step,
        };
        const child = spawnBootstrap(
          entry,
          request,
          {},
          pathToFileURL(preload).href,
        );
        await waitForFile(marker);
        const interrupted = parseBootstrapEnvelope(
          (await child.result).stdout || '{}',
        );
        if (interrupt === 'unlink-failure') {
          expect(interrupted['ok']).toBe(true);
          expect(interrupted['result']).toMatchObject({
            stopped: false,
            reason: 'unreadable-lease',
          });
          expect(await fs.readFile(recordFile, 'utf8')).toBe(recordText);
          expect(await fs.readFile(leaseFile, 'utf8')).toBe(leaseText);
        } else {
          await expectAbsent(leaseFile);
          expect(await readJson(recordFile)).toMatchObject({
            state: 'fenced',
            gitState: 'exited',
            gitPgid: null,
          });
        }
        const retried = await stopProof(baseRequest, plan, step);
        expect(retried).toMatchObject({
          stopped: true,
          reason: interrupt === 'unlink-failure' ? 'process-gone' : 'fenced',
        });
        await expectAbsent(leaseFile);
        expect(await readJson(recordFile)).toMatchObject({
          state: 'fenced',
          gitState: 'exited',
          gitPgid: null,
        });
        const step2 = {
          operationId: worktreeId,
          generation: 2,
          execution: 'exec-stop-2',
        };
        await expect(
          withWorktreeStepLease(
            containerDir,
            worktreeId,
            step2,
            (code, message) => Object.assign(new Error(message), { code }),
            async () => 'next-ok',
          ),
        ).resolves.toBe('next-ok');
        const lease2 = JSON.stringify({
          ...recordBase,
          generation: 2,
          execution: step2.execution,
          state: 'active',
          gitState: 'spawning',
          gitPid: null,
          gitPgid: null,
        });
        await fs.writeFile(leaseFile, lease2);
        const otherGeneration = await stopProof(baseRequest, plan, step);
        expect(otherGeneration).toMatchObject({
          stopped: false,
          reason: 'unbound-lease',
        });
        expect(await fs.readFile(leaseFile, 'utf8')).toBe(lease2);
        await fs.writeFile(recordFile, recordText);
        const activeOtherGeneration = await stopProof(baseRequest, plan, step);
        expect(activeOtherGeneration).toMatchObject({
          stopped: false,
          reason: 'unbound-lease',
        });
        expect(await fs.readFile(recordFile, 'utf8')).toBe(recordText);
        expect(await fs.readFile(leaseFile, 'utf8')).toBe(lease2);
        await fs.unlink(leaseFile);
        const released = await stopProof(baseRequest, plan, step);
        expect(released).toMatchObject({
          stopped: true,
          reason: 'process-gone',
        });
        await expectAbsent(leaseFile);
      },
    );
    it.each(['stop-proof', 'next-claim'] as const)(
      'recovers a completed step from a stale spawning lease via %s while protecting mismatched leases',
      async (mode) => {
        const worktreeId = `wt_stale_${mode === 'stop-proof' ? 'proof' : 'claim'}`;
        const { base, rootsDir, baseRequest, plan, entry } =
          await createStepRepo(`qwen-ssh-stale-${mode}-`, worktreeId);
        const containerDir = path.join(rootsDir, '.qwen-managed-worktrees');
        const prepStep = {
          operationId: worktreeId,
          generation: 1,
          execution: 'exec-prep',
        };
        const prepared = await executeSshBootstrap({
          ...baseRequest,
          operation: 'worktree-prepare',
          plan,
          step: prepStep,
        });
        const cleanStep = {
          operationId: worktreeId,
          generation: 2,
          execution: 'exec-clean-1',
        };
        const recordFile = stepRecordPath(containerDir, worktreeId, cleanStep);
        const leaseFile = stepLeasePath(containerDir, worktreeId);
        const preload = path.join(base, 'lease-eperm.mjs');
        await fs.writeFile(
          preload,
          `import { createRequire, syncBuiltinESMExports } from 'node:module';\nconst req = createRequire(import.meta.url);\nconst fs = req('node:fs'); const fsp = req('node:fs/promises');\nconst origRename = fs.renameSync; const origUnlink = fsp.unlink; let poisoned = false;\nfs.renameSync = function(src, dst) {\n  if (String(dst) === ${JSON.stringify(leaseFile)}) {\n    const content = fs.readFileSync(src, 'utf8');\n    if (poisoned || content.includes('"gitState":"running"')) { poisoned = true; throw Object.assign(new Error('injected EPERM'), { code: 'EPERM' }); }\n  }\n  return origRename.call(fs, src, dst);\n};\nfsp.unlink = async function(file, ...args) {\n  if (poisoned && String(file) === ${JSON.stringify(leaseFile)}) throw Object.assign(new Error('injected EPERM'), { code: 'EPERM' });\n  return origUnlink.call(fsp, file, ...args);\n};\nsyncBuiltinESMExports();\n`,
        );
        const failed = await runBootstrapChild(
          entry,
          {
            ...baseRequest,
            operation: 'worktree-cleanup',
            plan,
            step: cleanStep,
            savedIdentity: prepared,
          },
          {},
          pathToFileURL(preload).href,
        );
        const envelope = parseBootstrapEnvelope(failed.stdout);
        expect(envelope['ok']).toBe(false);
        expect((envelope['error'] as Record<string, unknown>)['code']).toBe(
          'ssh_runtime_state_unavailable',
        );
        const completedRecord = await readJson(recordFile);
        expect(completedRecord).toMatchObject({
          state: 'completed',
          gitState: 'exited',
          gitPgid: null,
        });
        const staleLeaseText = await fs.readFile(leaseFile, 'utf8');
        expect(JSON.parse(staleLeaseText)).toMatchObject({
          state: 'active',
          worktreeId,
          operationId: worktreeId,
          generation: 2,
          execution: cleanStep.execution,
          gitState: 'spawning',
        });
        const cleanNext = {
          operationId: worktreeId,
          generation: 3,
          execution: 'exec-clean-2',
        };
        if (mode === 'stop-proof') {
          const proof = await stopProof(baseRequest, plan, cleanStep);
          expect(proof).toMatchObject({ stopped: true, reason: 'completed' });
          await expectAbsent(leaseFile);
          const cleaned = await executeSshBootstrap({
            ...baseRequest,
            operation: 'worktree-cleanup',
            plan,
            step: cleanNext,
            savedIdentity: prepared,
          });
          expect(cleaned['removed']).toBe(true);
        } else {
          const cleaned = await executeSshBootstrap({
            ...baseRequest,
            operation: 'worktree-cleanup',
            plan,
            step: cleanNext,
            savedIdentity: prepared,
          });
          expect(cleaned['removed']).toBe(true);
          await expectAbsent(leaseFile);
          const proof = await stopProof(baseRequest, plan, cleanStep);
          expect(proof).toMatchObject({ stopped: true, reason: 'completed' });
        }
        const mismatched = JSON.stringify({
          ...JSON.parse(staleLeaseText),
          pid: 11111111,
        });
        await fs.writeFile(leaseFile, mismatched);
        const blockedProof = await stopProof(baseRequest, plan, cleanStep);
        expect(blockedProof).toMatchObject({
          stopped: false,
          reason: 'git-pid-unrecorded',
        });
        expect(await fs.readFile(leaseFile, 'utf8')).toBe(mismatched);
        let entered = false;
        await expect(
          withWorktreeStepLease(
            containerDir,
            worktreeId,
            {
              operationId: worktreeId,
              generation: 4,
              execution: 'exec-clean-3',
            },
            (code, message) => Object.assign(new Error(message), { code }),
            async () => {
              entered = true;
              return 'unexpected';
            },
          ),
        ).rejects.toMatchObject({ code: 'worktree_git_busy' });
        expect(entered).toBe(false);
        expect(await fs.readFile(leaseFile, 'utf8')).toBe(mismatched);
      },
    );
  },
);
