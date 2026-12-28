/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFile,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SshBootstrapError,
  executeSshBootstrap,
  type SshStorageIdentity,
  type SshStorageMarker,
} from './managed-runtime-bootstrap.js';
import * as engine from './workspace-git-read.js';
import { pinHostMachineId } from './managed-runtime-bootstrap.test-helper.js';
import { WORKSPACE_CAPABILITY_DIGEST } from './managed-workspace-activation.js';

const describePosix = process.platform === 'win32' ? describe.skip : describe;

describePosix('managed-runtime-bootstrap ensure readyWaitMs', () => {
  let root: string;
  let stateDirectory: string;
  let workspace: string;
  let identity: SshStorageIdentity;
  let marker: SshStorageMarker;
  let expectedQwenVersion: string;
  const pids = new Set<number>();

  async function writeFakeWorker(delayMs: number): Promise<string> {
    const scriptPath = path.join(root, `fake-worker-${randomUUID()}.mjs`);
    const script = `
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { setTimeout } from 'node:timers';

const directory = process.argv[3];
const intent = JSON.parse(readFileSync(path.join(directory, 'intent.json'), 'utf8'));
const ready = {
  type: 'ready',
  version: 2,
  managedContext: 'managed-context/1',
  runtimeInstanceId: intent.boot.runtimeInstanceId,
  runtimeIncarnation: intent.boot.runtimeIncarnation,
  leaseId: intent.boot.leaseId,
  epoch: intent.boot.epoch,
  url: 'http://127.0.0.1:43210',
};
setTimeout(() => {
  const tmp = path.join(directory, 'ready.json.tmp');
  writeFileSync(tmp, JSON.stringify(ready), { mode: 0o600 });
  renameSync(tmp, path.join(directory, 'ready.json'));
}, ${delayMs});
setInterval(() => {}, 1000);
`;
    await writeFile(scriptPath, script, { mode: 0o700 });
    return scriptPath;
  }

  function makeEnsureRequest(
    workerEntry: string,
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      protocolVersion: 1,
      operation: 'ensure',
      nodeId: 'node-a',
      stateDirectory,
      resourceId: randomUUID(),
      bindingId: 'binding-a',
      bindingGeneration: 1,
      identity,
      marker,
      workerEntry,
      expectedQwenVersion,
      launch: true,
      boot: {
        type: 'boot',
        version: 2,
        managedContext: 'managed-context/1',
        runtimeInstanceId: randomUUID(),
        runtimeIncarnation: randomUUID(),
        leaseId: randomUUID(),
        provisionRequestId: randomUUID(),
        token: randomUUID(),
        epoch: 1,
        capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
        isolationClass: 'session',
        tenantId: marker.tenantId,
        workspaceId: 'workspace-a',
        workspaceGeneration: '1',
        storageId: marker.storageId,
        mountRoot: workspace,
      },
      ...overrides,
    };
  }

  function trackPid(result: Record<string, unknown>): void {
    if (typeof result['pid'] === 'number') {
      pids.add(result['pid']);
    }
  }

  beforeEach(async () => {
    pinHostMachineId();
    root = await realpath(
      await mkdtemp(path.join(os.tmpdir(), 'qwen-ssh-ready-wait-')),
    );
    stateDirectory = path.join(root, 'state');
    workspace = path.join(root, 'workspace');
    await mkdir(workspace, { recursive: true });
    const probe = await executeSshBootstrap({
      protocolVersion: 1,
      operation: 'probe',
      nodeId: 'node-a',
      stateDirectory,
      root: workspace,
      allowedRoots: [root],
      create: true,
    });
    expectedQwenVersion = String(probe['qwenVersion']);
    identity = probe['identity'] as SshStorageIdentity;
    marker = {
      version: 2,
      tenantId: 'tenant-a',
      storageId: 'storage-a',
      ...identity,
      registrationId: randomUUID(),
    };
    await executeSshBootstrap({
      protocolVersion: 1,
      operation: 'register-storage',
      nodeId: 'node-a',
      stateDirectory,
      identity,
      marker,
    });
  });

  afterEach(async () => {
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Process already exited.
      }
    }
    pids.clear();
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  function gitProbe() {
    return {
      protocolVersion: 1,
      operation: 'probe',
      nodeId: 'node-a',
      stateDirectory,
      root: workspace,
      allowedRoots: [root],
      cwdRelative: '.',
      git: { protocolVersion: 1, operation: 'status' },
    };
  }

  async function sessionProbe() {
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: workspace, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    await writeFile(path.join(workspace, 'tracked.txt'), 'base\n');
    await writeFile(path.join(workspace, '.gitignore'), 'sub/\n');
    await mkdir(path.join(workspace, 'sub'));
    await writeFile(path.join(workspace, 'sub', 'a.txt'), 'base sub\n');
    git('add', 'tracked.txt', '.gitignore');
    git('add', '-f', 'sub/a.txt');
    git(
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.org',
      'commit',
      '-qm',
      'base',
    );
    const cwdRelative = '.qwen-managed-worktrees/one';
    git('worktree', 'add', '-q', '--detach', cwdRelative);
    const info = await stat(path.join(workspace, cwdRelative), {
      bigint: true,
    });
    return {
      protocolVersion: 1,
      operation: 'probe',
      nodeId: 'local-files',
      stateDirectory,
      root: workspace,
      allowedRoots: [workspace],
      cwdRelative,
      localRootIdentity: { device: identity.device, inode: identity.inode },
      sessionFileScope: {
        sessionId: 's',
        contextDigest: `sha256:${'c'.repeat(64)}`,
        worktreeId: 'one',
        worktreeRevision: 1,
        cwdRelative,
        worktreeRootIdentity: {
          device: String(info.dev),
          inode: String(info.ino),
        },
      },
      inspect: {
        protocolVersion: 1,
        operation: 'changes',
        baseCommit: git('rev-parse', 'HEAD'),
        scopeVersion: 'a'.repeat(64),
      },
    };
  }

  it('exports only the bound Session and rejects stale content or scope', async () => {
    const probe = await sessionProbe();
    await writeFile(path.join(workspace, 'outside'), 'outside');
    const cleanFirst = await executeSshBootstrap(probe);
    const cleanSecond = await executeSshBootstrap(probe);
    expect(cleanFirst).toEqual(cleanSecond);
    expect(cleanFirst).toMatchObject({
      inspect: { operation: 'changes', data: { files: [] } },
    });
    const file = path.join(workspace, probe.cwdRelative, 'change');
    await writeFile(file, 'session\n');
    const result = await executeSshBootstrap(probe);
    expect(result).toEqual({
      qwenVersion: expectedQwenVersion,
      inspect: {
        protocolVersion: 1,
        operation: 'changes',
        data: {
          v: 1,
          baseCommit: probe.inspect.baseCommit,
          head: probe.inspect.baseCommit,
          snapshot: expect.stringMatching(/^[a-f0-9]{64}$/),
          files: [{ path: 'change', status: 'A' }],
        },
      },
    });
    const { data } = result['inspect'] as { data: { snapshot: string } };
    const patch = (scopeVersion = probe.inspect.scopeVersion) =>
      executeSshBootstrap({
        ...probe,
        inspect: {
          ...probe.inspect,
          operation: 'patch',
          snapshot: data.snapshot,
          scopeVersion,
        },
      });
    expect(await patch()).toMatchObject({
      inspect: {
        operation: 'patch',
        data: { v: 1, patch: expect.stringContaining('+session') },
      },
    });
    const conflict = { inspect: { error: { code: 'workspace_git_conflict' } } };
    expect(await patch('b'.repeat(64))).toMatchObject(conflict);
    await writeFile(file, 'changed');
    expect(await patch()).toMatchObject(conflict);
  });

  it('rejects mixed messages, SSH, unbound worktrees and malformed inspect before running Git changes', async () => {
    const probe = await sessionProbe();
    const changes = await import('./managed-git/changes/changes.js');
    const run = vi.spyOn(changes, 'run');
    for (const key of ['files', 'github', 'git'])
      await expect(
        executeSshBootstrap({ ...probe, [key]: null }),
      ).rejects.toThrow('only one');
    await expect(
      executeSshBootstrap({ ...probe, operation: 'ensure' }),
    ).rejects.toThrow('requires a probe');
    for (const extra of [{ nodeId: 'ssh' }, { identity }, { marker }])
      expect(await executeSshBootstrap({ ...probe, ...extra })).toMatchObject({
        inspect: { error: { code: 'workspace_git_unsupported' } },
      });
    for (const extra of [
      { sessionFileScope: undefined },
      { localRootIdentity: { device: '0', inode: '0' } },
      {
        sessionFileScope: {
          ...probe.sessionFileScope,
          worktreeRootIdentity: { device: '0', inode: '0' },
        },
      },
    ])
      expect(await executeSshBootstrap({ ...probe, ...extra })).toMatchObject({
        inspect: { error: { code: 'workspace_git_scope_invalid' } },
      });
    for (const extra of [
      { protocolVersion: 2 },
      { baseCommit: '0'.repeat(40) },
      { baseCommit: 'HEAD' },
      { operation: 'status' },
      { operation: 'patch' },
      { operation: 'patch', snapshot: 'old' },
      { snapshot: 'a'.repeat(64) },
      { root: workspace },
      ...[
        undefined,
        1,
        'a'.repeat(63),
        'a'.repeat(65),
        'A'.repeat(64),
        'g'.repeat(64),
      ].map((scopeVersion) => ({ scopeVersion })),
    ])
      expect(
        await executeSshBootstrap({
          ...probe,
          inspect: { ...probe.inspect, ...extra },
        }),
      ).toMatchObject({ inspect: { error: { code: 'invalid_request' } } });
    for (const key of ['gitIndex', 'gitRefs', 'gitPlan', 'gitClone'])
      await expect(
        executeSshBootstrap({ ...probe, [key]: {} }),
      ).rejects.toThrow('only one');
    expect(await executeSshBootstrap({ ...probe, unknown: {} })).toMatchObject({
      inspect: { error: { code: 'invalid_request' } },
    });
    for (const extra of [
      { sessionFileScope: { ...probe.sessionFileScope, sessionId: '' } },
      { localRootIdentity: { ...probe.localRootIdentity, extra: '1' } },
      { localRootIdentity: { device: 1, inode: '2' } },
    ])
      expect(await executeSshBootstrap({ ...probe, ...extra })).toMatchObject({
        inspect: { error: { code: 'invalid_request' } },
      });
    execFileSync('git', ['config', 'core.excludesFile', '/dev/null'], {
      cwd: workspace,
    });
    expect(await executeSshBootstrap(probe)).toMatchObject({
      inspect: { error: { code: 'workspace_git_unavailable' } },
    });
    expect(run).not.toHaveBeenCalled();
  });

  it('binds ignored attributes into the snapshot and rejects old patches after attribute drift', async () => {
    const probe = await sessionProbe();
    const wt = path.join(workspace, probe.cwdRelative);
    await appendFile(
      path.join(workspace, '.git/info/exclude'),
      '.gitattributes\n',
    );
    await writeFile(path.join(wt, 'tracked.txt'), 'modified\n');
    const attr = path.join(wt, '.gitattributes');
    await writeFile(attr, 'tracked.txt -diff\n');
    const first = await executeSshBootstrap(probe);
    const snapshot = (first['inspect'] as { data: { snapshot: string } }).data
      .snapshot;
    expect(first).toMatchObject({
      inspect: { data: { files: [{ path: 'tracked.txt', status: 'binary' }] } },
    });
    await writeFile(attr, '\n');
    const second = await executeSshBootstrap(probe);
    const next = (second['inspect'] as { data: { snapshot: string } }).data
      .snapshot;
    expect(next).not.toBe(snapshot);
    expect(
      await executeSshBootstrap({
        ...probe,
        inspect: { ...probe.inspect, operation: 'patch', snapshot },
      }),
    ).toMatchObject({
      inspect: { error: { code: 'workspace_git_conflict' } },
    });
    expect(
      await executeSshBootstrap({
        ...probe,
        inspect: { ...probe.inspect, operation: 'patch', snapshot: next },
      }),
    ).toMatchObject({
      inspect: {
        operation: 'patch',
        data: { patch: expect.stringContaining('+modified') },
      },
    });
  });

  it('binds ignored attributes in directories without current paths into the snapshot', async () => {
    const probe = await sessionProbe();
    const wt = path.join(workspace, probe.cwdRelative);
    execFileSync('git', ['rm', '-q', 'sub/a.txt'], { cwd: wt });
    const attrDir = path.join(wt, 'sub');
    await mkdir(attrDir);
    const attr = path.join(attrDir, '.gitattributes');
    await writeFile(attr, '*.txt -diff\n');
    const first = await executeSshBootstrap(probe);
    expect(first).toMatchObject({
      inspect: {
        operation: 'changes',
        data: { files: [{ path: 'sub/a.txt', status: 'binary' }] },
      },
    });
    const snap = (first['inspect'] as { data: { snapshot: string } }).data
      .snapshot;
    await writeFile(attr, '\n');
    const second = await executeSshBootstrap(probe);
    expect(
      (second['inspect'] as { data: { snapshot: string } }).data.snapshot,
    ).not.toBe(snap);
    expect(
      await executeSshBootstrap({
        ...probe,
        inspect: { ...probe.inspect, operation: 'patch', snapshot: snap },
      }),
    ).toMatchObject({
      inspect: { error: { code: 'workspace_git_conflict' } },
    });
  });

  it('frames attribute hashes unambiguously when raw bytes contain NUL separators', async () => {
    const probe = await sessionProbe();
    const wt = path.join(workspace, probe.cwdRelative);
    await writeFile(path.join(wt, 'sub', 'a.txt'), 'changed sub\n');
    await appendFile(
      path.join(workspace, '.git/info/exclude'),
      '.gitattributes\n',
    );
    const d = '\0sub/.gitattributes\0';
    const rootAttr = path.join(wt, '.gitattributes');
    const subAttr = path.join(wt, 'sub', '.gitattributes');
    await writeFile(rootAttr, '# root\n' + d);
    await writeFile(subAttr, '*.txt -diff\n');
    const first = await executeSshBootstrap(probe);
    expect(first).toMatchObject({
      inspect: {
        data: {
          files: expect.arrayContaining([
            { path: 'sub/a.txt', status: 'binary' },
          ]),
        },
      },
    });
    const snap = (first['inspect'] as { data: { snapshot: string } }).data
      .snapshot;
    await writeFile(rootAttr, '# root\n');
    await writeFile(subAttr, d + '*.txt -diff\n');
    const second = await executeSshBootstrap(probe);
    expect(
      (second['inspect'] as { data: { snapshot: string } }).data.snapshot,
    ).not.toBe(snap);
    expect(
      await executeSshBootstrap({
        ...probe,
        inspect: { ...probe.inspect, operation: 'patch', snapshot: snap },
      }),
    ).toMatchObject({
      inspect: { error: { code: 'workspace_git_conflict' } },
    });
  });

  it('separates stale snapshots from engine failures and preserves original errors', async () => {
    const probe = await sessionProbe();
    const changes = await import('./managed-git/changes/changes.js');
    const run = vi.spyOn(changes, 'run');
    const call = (operation: 'changes' | 'patch') =>
      executeSshBootstrap({
        ...probe,
        inspect: {
          ...probe.inspect,
          ...(operation === 'patch'
            ? { operation, snapshot: 'd'.repeat(64) }
            : { operation }),
        },
      });
    const unavailable = {
      inspect: { error: { code: 'workspace_git_unavailable' } },
    };
    run.mockRejectedValueOnce(
      Object.assign(new Error('limit'), { status: 409 }),
    );
    expect(await call('changes')).toMatchObject(unavailable);
    run.mockRejectedValueOnce(new Error('engine failure'));
    expect(await call('patch')).toMatchObject(unavailable);
    run.mockRejectedValueOnce(new changes.StaleSnapshot());
    expect(await call('patch')).toMatchObject({
      inspect: { error: { code: 'workspace_git_conflict' } },
    });
    run.mockRejectedValueOnce(new changes.StaleSnapshot());
    expect(await call('changes')).toMatchObject(unavailable);
    run.mockImplementationOnce(async () => {
      await writeFile(
        path.join(workspace, '.git', 'worktrees', 'one', 'HEAD'),
        'changed',
      );
      throw new Error('failed after drift');
    });
    expect(await call('patch')).toMatchObject(unavailable);
  });

  it('counts escaped UTF-8, the envelope and LF, and rechecks the checkout after inspection', async () => {
    const probe = await sessionProbe();
    const request = {
      ...probe,
      inspect: {
        ...probe.inspect,
        operation: 'patch',
        snapshot: 'd'.repeat(64),
      },
    };
    const changes = await import('./managed-git/changes/changes.js');
    const output = {
      operation: 'patch' as const,
      data: { v: 1 as const, patch: '中"\n' },
    };
    const result = {
      qwenVersion: expectedQwenVersion,
      inspect: { protocolVersion: 1, ...output },
    };
    const size = Buffer.byteLength(
      JSON.stringify({ protocolVersion: 1, ok: true, result }) + '\n',
    );
    output.data.patch += 'x'.repeat(2 * 1024 * 1024 - size);
    const run = vi.spyOn(changes, 'run').mockResolvedValue(output);
    expect(await executeSshBootstrap(request)).toEqual(result);
    output.data.patch += 'x';
    const tooLarge = {
      qwenVersion: expectedQwenVersion,
      inspect: {
        protocolVersion: 1,
        error: { code: 'workspace_git_too_large' },
      },
    };
    expect(await executeSshBootstrap(request)).toEqual(tooLarge);
    run.mockRejectedValueOnce(new changes.PatchTooLarge());
    expect(await executeSshBootstrap(request)).toEqual(tooLarge);
    run.mockImplementationOnce(async () => {
      await writeFile(
        path.join(workspace, '.git', 'worktrees', 'one', 'HEAD'),
        'changed',
      );
      return { operation: 'patch', data: { v: 1, patch: 'discard' } };
    });
    expect(await executeSshBootstrap(request)).toMatchObject({
      inspect: { error: { code: 'workspace_git_scope_invalid' } },
    });
  });

  it('reads a real checkout through both local and SSH probes', async () => {
    execFileSync('git', ['init', '-q', '-b', 'managed-test'], {
      cwd: workspace,
    });
    for (const binding of [
      { localRootIdentity: identity },
      { identity, marker },
    ]) {
      const result = await executeSshBootstrap({ ...gitProbe(), ...binding });
      expect(result).toEqual({
        qwenVersion: expectedQwenVersion,
        git: {
          protocolVersion: 1,
          operation: 'status',
          data: expect.objectContaining({
            v: 2,
            branch: 'managed-test',
            hasHead: false,
            untracked: 0,
          }),
        },
      });
    }
  });

  it('keeps SSH Git discovery read-only without relaxing ordinary probes', async () => {
    await mkdir(path.join(workspace, 'src'), { mode: 0o555 });
    const probe = {
      ...gitProbe(),
      git: undefined,
      cwdRelative: 'src',
    };
    if (process.getuid?.() !== 0) {
      await expect(executeSshBootstrap(probe)).rejects.toMatchObject({
        code: 'EACCES',
      });
      for (const readOnlyCwd of [1, 'true', 'false']) {
        await expect(
          executeSshBootstrap({ ...probe, readOnlyCwd }),
        ).rejects.toMatchObject({ code: 'EACCES' });
      }
    }
    const discovery = { ...probe, readOnlyCwd: true };
    await expect(executeSshBootstrap(discovery)).resolves.toMatchObject({
      identity,
      marker,
      qwenVersion: expectedQwenVersion,
    });
    await expect(
      executeSshBootstrap({ ...discovery, cwdRelative: 'missing' }),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects invalid SSH identity instead of falling back to local', async () => {
    await expect(
      executeSshBootstrap({
        ...gitProbe(),
        identity: null,
        localRootIdentity: identity,
      }),
    ).rejects.toMatchObject({ code: 'ssh_runtime_identity_conflict' });
  });

  it('rejects mixed probe operations before dispatch', async () => {
    for (const extra of [{ files: {} }, { github: {} }]) {
      await expect(
        executeSshBootstrap({ ...gitProbe(), ...extra, identity, marker }),
      ).rejects.toThrow('only one');
    }
  });

  it('checks the SSH marker before and after the Git read', async () => {
    execFileSync('git', ['init', '-q'], { cwd: workspace });
    const read = engine.readWorkspaceGit;
    const spy = vi
      .spyOn(engine, 'readWorkspaceGit')
      .mockImplementationOnce(async (...args) => {
        const result = await read(...args);
        await writeFile(
          path.join(workspace, '.qwen-managed-storage.json'),
          '{}',
        );
        return result;
      });
    const probe = { ...gitProbe(), identity, marker };
    await expect(executeSshBootstrap(probe)).rejects.toThrow('marker changed');
    await expect(executeSshBootstrap(probe)).rejects.toThrow('marker changed');
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('returns READY directly in one ensure call when worker becomes ready within readyWaitMs', async () => {
    const workerEntry = await writeFakeWorker(35);
    const request = makeEnsureRequest(workerEntry, { readyWaitMs: 5_000 });

    const startedAt = Date.now();
    const result = await executeSshBootstrap(request);
    const elapsedMs = Date.now() - startedAt;
    trackPid(result);

    expect(result['state']).toBe('READY');
    expect(typeof result['pid']).toBe('number');
    expect(result['ready']).toMatchObject({ url: 'http://127.0.0.1:43210' });
    expect(elapsedMs).toBeLessThan(1_500);
  });

  it('returns READY directly without extra observe calls for a 2.2s cold-start worker under 5000ms budget', async () => {
    const workerEntry = await writeFakeWorker(2_200);
    const request = makeEnsureRequest(workerEntry, { readyWaitMs: 5_000 });

    const startedAt = Date.now();
    const result = await executeSshBootstrap(request);
    const elapsedMs = Date.now() - startedAt;
    trackPid(result);

    expect(result['state']).toBe('READY');
    expect(typeof result['pid']).toBe('number');
    expect(result['ready']).toMatchObject({ url: 'http://127.0.0.1:43210' });
    expect(elapsedMs).toBeGreaterThanOrEqual(2_050);
    expect(elapsedMs).toBeLessThan(4_500);
  });

  it('degrades to STARTING when readyWaitMs elapses and converges on the same worker without relaunching', async () => {
    const workerEntry = await writeFakeWorker(400);
    const request = makeEnsureRequest(workerEntry, { readyWaitMs: 60 });

    const first = await executeSshBootstrap(request);
    trackPid(first);
    expect(first['state']).toBe('STARTING');
    expect(typeof first['pid']).toBe('number');

    const second = await executeSshBootstrap({
      ...request,
      readyWaitMs: 1_500,
    });
    trackPid(second);
    expect(second['state']).toBe('READY');
    expect(second['pid']).toBe(first['pid']);
    expect(second['ready']).toMatchObject({ url: 'http://127.0.0.1:43210' });
  });

  it('returns STARTING immediately when readyWaitMs is 0 and observe later sees READY', async () => {
    const workerEntry = await writeFakeWorker(120);
    const request = makeEnsureRequest(workerEntry, { readyWaitMs: 0 });

    const first = await executeSshBootstrap(request);
    trackPid(first);
    expect(first['state']).toBe('STARTING');

    let observed = first;
    for (
      let attempt = 0;
      attempt < 40 && observed['state'] === 'STARTING';
      attempt++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      observed = await executeSshBootstrap({
        protocolVersion: 1,
        operation: 'observe',
        nodeId: 'node-a',
        stateDirectory,
        resourceId: request['resourceId'],
      });
    }
    trackPid(observed);
    expect(observed['state']).toBe('READY');
    expect(observed['pid']).toBe(first['pid']);
  });

  it('keeps default wait behavior when readyWaitMs is omitted and does not launch when launch=false', async () => {
    const workerEntry = await writeFakeWorker(30);
    const intentRequest = makeEnsureRequest(workerEntry, { launch: false });

    const intent = await executeSshBootstrap(intentRequest);
    expect(intent['state']).toBe('INTENT');
    expect(intent['pid']).toBeNull();

    const launched = await executeSshBootstrap({
      ...intentRequest,
      launch: true,
    });
    trackPid(launched);
    expect(launched['state']).toBe('READY');
  });

  it('rejects invalid readyWaitMs values', async () => {
    const workerEntry = await writeFakeWorker(10);
    for (const invalid of [-1, 1.5, '2000', 20_000, Number.NaN]) {
      const request = makeEnsureRequest(workerEntry, {
        launch: false,
        readyWaitMs: invalid,
      });
      await expect(executeSshBootstrap(request)).rejects.toBeInstanceOf(
        SshBootstrapError,
      );
    }
  });
});
