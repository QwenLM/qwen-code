/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { execFile } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  probeRuntimePresence,
  runtimePresenceEndpoint,
  RuntimePresenceLease,
  stopRuntimePresence,
  type RuntimePresenceProbeResult,
} from './personal-worker-runtime-presence.js';

const execFileAsync = promisify(execFile);
const PRESENCE_MODULE_PATH = fileURLToPath(
  new URL('./personal-worker-runtime-presence.ts', import.meta.url),
);

describe('personal worker runtime presence', () => {
  const tempDirs: string[] = [];
  const leases: RuntimePresenceLease[] = [];
  let originalTmpdir: string | undefined;

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return fs.realpath(dir);
  }

  afterEach(async () => {
    for (const lease of leases.splice(0)) {
      await lease.close();
    }
    if (originalTmpdir === undefined) {
      delete process.env['TMPDIR'];
    } else {
      process.env['TMPDIR'] = originalTmpdir;
    }
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function acquireLease(
    runtimeInstanceId: string,
    runtimeIncarnation: string,
  ): Promise<RuntimePresenceLease> {
    const lease = await RuntimePresenceLease.acquire({
      runtimeInstanceId,
      runtimeIncarnation,
      agentBootId: 'agent-boot-test',
      allowShell: false,
    });
    leases.push(lease);
    return lease;
  }

  async function probeInChild(
    runtimeInstanceId: string,
    tmpdir: string,
  ): Promise<RuntimePresenceProbeResult> {
    const moduleUrl = pathToFileURL(PRESENCE_MODULE_PATH).href;
    const script = `import { probeRuntimePresence } from ${JSON.stringify(moduleUrl)};\nconst result = await probeRuntimePresence(process.env.TEST_RUNTIME_ID);\nprocess.stdout.write(JSON.stringify(result));\n`;
    const { stdout } = await execFileAsync(
      process.execPath,
      ['--experimental-strip-types', '--input-type=module', '-e', script],
      {
        env: {
          ...process.env,
          TMPDIR: tmpdir,
          TEST_RUNTIME_ID: runtimeInstanceId,
        },
        timeout: 10_000,
      },
    );
    return JSON.parse(stdout) as RuntimePresenceProbeResult;
  }

  it('uses a short private endpoint independent of TMPDIR across processes', async () => {
    const base = await makeTempDir('pw-presence-tmp-');
    const runtimeInstanceId = `rt-presence-long-${randomUUID()}`;
    const runtimeIncarnation = 'inc-presence-long';
    originalTmpdir = process.env['TMPDIR'];
    const expectedEndpoint = runtimePresenceEndpoint(runtimeInstanceId);
    if (process.platform !== 'win32') {
      expect(Buffer.byteLength(expectedEndpoint, 'utf8')).toBeLessThanOrEqual(
        103,
      );
      process.env['TMPDIR'] = path.join(base, 'x'.repeat(140));
      expect(runtimePresenceEndpoint(runtimeInstanceId)).toBe(expectedEndpoint);
    }

    const lease = await acquireLease(runtimeInstanceId, runtimeIncarnation);
    lease.publishRuntimeUrl('http://127.0.0.1:43210');
    const observed = await probeInChild(
      runtimeInstanceId,
      path.join(base, 'different-tmpdir'),
    );
    expect(observed).toMatchObject({
      state: 'alive',
      runtimeIncarnation,
      runtimeUrl: 'http://127.0.0.1:43210',
      allowShell: false,
    });
  });

  it('does not delete a successor socket when an old lease closes', async () => {
    if (process.platform === 'win32') {
      return;
    }
    const runtimeInstanceId = `rt-presence-close-${randomUUID()}`;
    const leaseA = await acquireLease(runtimeInstanceId, 'inc-presence-a');
    const endpoint = runtimePresenceEndpoint(runtimeInstanceId);
    const heldConnection = net.connect({ path: endpoint, allowHalfOpen: true });
    heldConnection.resume();
    await new Promise<void>((resolve, reject) => {
      heldConnection.once('end', resolve);
      heldConnection.once('error', reject);
    });

    const closingA = leaseA.close();
    let leaseB: RuntimePresenceLease | undefined;
    const deadline = Date.now() + 3_000;
    while (!leaseB && Date.now() < deadline) {
      try {
        leaseB = await acquireLease(runtimeInstanceId, 'inc-presence-b');
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    expect(leaseB).toBeDefined();
    heldConnection.destroy();
    await closingA;
    await expect(
      probeRuntimePresence(runtimeInstanceId),
    ).resolves.toMatchObject({
      state: 'alive',
      runtimeIncarnation: 'inc-presence-b',
    });
  });

  it('returns unknown when the shared presence directory cannot be verified', async () => {
    if (process.platform === 'win32') {
      return;
    }
    const runtimeInstanceId = `rt-presence-dir-${randomUUID()}`;
    const fakeUid =
      (typeof process.getuid === 'function' ? process.getuid() : 0) + 1_000_000;
    const invalidDirectory = path.join('/tmp', `qwen-pw-${fakeUid}`);
    await fs.mkdir(invalidDirectory, { recursive: true, mode: 0o700 });
    try {
      const moduleUrl = pathToFileURL(PRESENCE_MODULE_PATH).href;
      const script = `const presence = await import(${JSON.stringify(moduleUrl)});\nObject.defineProperty(process, 'getuid', { value: () => ${fakeUid}, configurable: true });\nconst result = await presence.probeRuntimePresence(process.env.TEST_RUNTIME_ID);\nprocess.stdout.write(JSON.stringify(result));\n`;
      const { stdout } = await execFileAsync(
        process.execPath,
        ['--experimental-strip-types', '--input-type=module', '-e', script],
        {
          env: { ...process.env, TEST_RUNTIME_ID: runtimeInstanceId },
          timeout: 10_000,
        },
      );
      expect(JSON.parse(stdout)).toMatchObject({
        state: 'unknown',
        reason: 'presence_directory_unverified',
      });
    } finally {
      await fs.rm(invalidDirectory, { recursive: true, force: true });
    }
  });

  it('returns absent before the first lease when the shared directory is missing', async () => {
    if (process.platform === 'win32') {
      return;
    }
    const runtimeInstanceId = `rt-presence-missing-${randomUUID()}`;
    let fakeUid =
      (typeof process.getuid === 'function' ? process.getuid() : 0) + 2_000_000;
    for (;;) {
      try {
        await fs.lstat(path.join('/tmp', `qwen-pw-${fakeUid}`));
        fakeUid += 1;
      } catch {
        break;
      }
    }
    const moduleUrl = pathToFileURL(PRESENCE_MODULE_PATH).href;
    const script = `const presence = await import(${JSON.stringify(moduleUrl)});\nObject.defineProperty(process, 'getuid', { value: () => ${fakeUid}, configurable: true });\nconst result = await presence.probeRuntimePresence(process.env.TEST_RUNTIME_ID);\nprocess.stdout.write(JSON.stringify(result));\n`;
    const { stdout } = await execFileAsync(
      process.execPath,
      ['--experimental-strip-types', '--input-type=module', '-e', script],
      {
        env: { ...process.env, TEST_RUNTIME_ID: runtimeInstanceId },
        timeout: 10_000,
      },
    );
    expect(JSON.parse(stdout)).toMatchObject({ state: 'absent' });
  });

  it('returns unknown when the shared directory has group or world permissions', async () => {
    if (process.platform === 'win32') {
      return;
    }
    const runtimeInstanceId = `rt-presence-mode-${randomUUID()}`;
    const endpoint = runtimePresenceEndpoint(runtimeInstanceId);
    const directoryPath = path.dirname(endpoint);
    const realUid = typeof process.getuid === 'function' ? process.getuid() : 0;
    const moduleUrl = pathToFileURL(PRESENCE_MODULE_PATH).href;
    const script = `const fs = (await import('node:fs')).default;\nconst realLstat = fs.promises.lstat.bind(fs.promises);\nfs.promises.lstat = async (target, options) => {\n  if (String(target) === ${JSON.stringify(directoryPath)}) {\n    return { isDirectory: () => true, uid: ${realUid}, mode: 0o755 };\n  }\n  return realLstat(target, options);\n};\nconst presence = await import(${JSON.stringify(moduleUrl)});\nconst result = await presence.probeRuntimePresence(process.env.TEST_RUNTIME_ID);\nprocess.stdout.write(JSON.stringify(result));\n`;
    const { stdout } = await execFileAsync(
      process.execPath,
      ['--experimental-strip-types', '--input-type=module', '-e', script],
      {
        env: { ...process.env, TEST_RUNTIME_ID: runtimeInstanceId },
        timeout: 10_000,
      },
    );
    expect(JSON.parse(stdout)).toMatchObject({
      state: 'unknown',
      reason: 'presence_directory_unverified',
    });
  });

  it('forwards a stop command to the live owner and returns its receipt', async () => {
    const runtimeInstanceId = `rt-presence-stop-${randomUUID()}`;
    const lease = await acquireLease(runtimeInstanceId, 'inc-presence-stop');
    let stopCalls = 0;
    lease.setStopHandler(async () => {
      stopCalls += 1;
      return { stopped: true };
    });
    await expect(stopRuntimePresence(runtimeInstanceId)).resolves.toEqual({
      outcome: 'stopped',
    });
    expect(stopCalls).toBe(1);
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const observed = await probeRuntimePresence(runtimeInstanceId);
      if (observed.state === 'absent') {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await expect(probeRuntimePresence(runtimeInstanceId)).resolves.toEqual({
      state: 'absent',
    });
    await expect(stopRuntimePresence(runtimeInstanceId)).resolves.toEqual({
      outcome: 'absent',
    });
  });

  it('keeps the presence alive when the owner cannot confirm a stop', async () => {
    const runtimeInstanceId = `rt-presence-stop-busy-${randomUUID()}`;
    const lease = await acquireLease(runtimeInstanceId, 'inc-presence-busy');
    lease.setStopHandler(async () => ({
      stopped: false,
      reason: 'runtime_busy',
    }));
    await expect(stopRuntimePresence(runtimeInstanceId)).resolves.toEqual({
      outcome: 'failed',
      reason: 'runtime_busy',
    });
    await expect(
      probeRuntimePresence(runtimeInstanceId),
    ).resolves.toMatchObject({
      state: 'alive',
      runtimeIncarnation: 'inc-presence-busy',
    });
  });
});
