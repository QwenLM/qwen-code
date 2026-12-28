/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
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
