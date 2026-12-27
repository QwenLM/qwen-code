/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { savePersonalWorkerConfig } from './personal-worker-policy.js';
import {
  getPersonalWorkerServiceStatus,
  getPersonalWorkerServiceTarget,
  installPersonalWorkerService,
  readPersonalWorkerServiceLogs,
  restartPersonalWorkerService,
  type CommandRunner,
  type PersonalWorkerServiceEnv,
} from './personal-worker-service.js';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), prefix)),
  );
  tempDirs.push(dir);
  return dir;
}

async function writeValidConfig(home: string): Promise<string> {
  const configPath = path.join(home, '.qwen', 'personal-worker.json');
  const root = path.join(home, 'workspace');
  await fs.mkdir(root, { recursive: true });
  await savePersonalWorkerConfig(
    {
      version: 1,
      serverUrl: 'https://gateway.example.com',
      nodeId: 'pw_guard',
      deviceToken: 'tok_guard',
      displayName: 'Guard',
      allowedRoots: [root],
      allowShell: false,
    },
    configPath,
  );
  return configPath;
}

describe('personal-worker-service install, status, and log guards', () => {
  it.skipIf(process.platform === 'win32')(
    'enforces 0700 on an existing log dir and trims oversized logs on install and restart',
    async () => {
      const home = await makeTempDir('qwen-svc-mac-logs-');
      await writeValidConfig(home);
      const baseEnv: PersonalWorkerServiceEnv = {
        platform: 'darwin',
        homedir: home,
        uid: 501,
        execPath: '/usr/bin/node',
        cliEntry: '/opt/qwen/dist/cli.js',
        isCompiledBun: false,
        env: {},
        sleep: async () => {},
      };
      const target = getPersonalWorkerServiceTarget(baseEnv);
      await fs.mkdir(target.logDir!, { recursive: true, mode: 0o755 });
      await fs.chmod(target.logDir!, 0o755);
      const tailMarker = 'LATEST-CRASH-LINE';
      const filler = `${'x'.repeat(399)}\n`.repeat(6000);
      await fs.writeFile(target.stderrLogPath!, filler + tailMarker + '\n');
      let bootstrapped = false;
      const runCommand: CommandRunner = (_cmd, args) => {
        if (args[0] === 'bootstrap') {
          bootstrapped = true;
          return { status: 0, stdout: '', stderr: '' };
        }
        if (args[0] === 'print') {
          return !bootstrapped
            ? { status: 113, stdout: '', stderr: 'Could not find service' }
            : {
                status: 0,
                stdout: 'state = exited\nlast exit code = 1\n',
                stderr: '',
              };
        }
        return { status: 0, stdout: '', stderr: '' };
      };
      const env = { ...baseEnv, runCommand };

      const installed = await installPersonalWorkerService({ env });
      expect((await fs.stat(target.logDir!)).mode & 0o777).toBe(0o700);
      expect(installed.running).toBe(false);
      const afterInstall = await fs.readFile(target.stderrLogPath!, 'utf8');
      expect(Buffer.byteLength(afterInstall)).toBeLessThanOrEqual(
        2 * 1024 * 1024,
      );
      expect(afterInstall.trimEnd().endsWith(tailMarker)).toBe(true);

      await fs.appendFile(
        target.stderrLogPath!,
        `${'y'.repeat(399)}\n`.repeat(6000),
      );
      await restartPersonalWorkerService({ env });
      const afterRestart = await fs.readFile(target.stderrLogPath!, 'utf8');
      expect(Buffer.byteLength(afterRestart)).toBeLessThanOrEqual(
        2 * 1024 * 1024,
      );
      expect(afterRestart).toContain('yyy');
    },
  );

  it('keeps polling install bootout when print fails with a non-not-found error', async () => {
    const home = await makeTempDir('qwen-svc-mac-poll-');
    await writeValidConfig(home);
    const events: string[] = [];
    const runCommand: CommandRunner = (_cmd, args) => {
      if (args[0] === 'print') {
        events.push('print');
        return events.filter((e) => e === 'print').length === 1
          ? { status: 1, stdout: '', stderr: 'Operation not permitted' }
          : { status: 113, stdout: '', stderr: 'Could not find service' };
      }
      if (args[0] === 'bootstrap') {
        events.push('bootstrap');
        return { status: 0, stdout: '', stderr: 'state = running\n' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    await installPersonalWorkerService({
      env: {
        platform: 'darwin',
        homedir: home,
        uid: 501,
        execPath: '/usr/bin/node',
        cliEntry: '/opt/qwen/dist/cli.js',
        isCompiledBun: false,
        env: {},
        runCommand,
        sleep: async () => {},
      },
    });
    expect(events).toEqual(['print', 'print', 'bootstrap', 'print']);
  });

  it('reports managerError and unknown state when darwin status print fails unexpectedly', async () => {
    const home = await makeTempDir('qwen-svc-mac-st-');
    await writeValidConfig(home);
    const baseEnv: PersonalWorkerServiceEnv = {
      platform: 'darwin',
      homedir: home,
      uid: 501,
    };
    const target = getPersonalWorkerServiceTarget(baseEnv);
    await fs.mkdir(path.dirname(target.servicePath), { recursive: true });
    await fs.writeFile(target.servicePath, '<plist/>', 'utf8');
    const status = await getPersonalWorkerServiceStatus({
      env: {
        ...baseEnv,
        runCommand: () => ({
          status: 1,
          stdout: '',
          stderr: 'Operation not permitted',
        }),
      },
    });
    expect(status.state).toBe('unknown');
    expect(status.managerError).toContain('Operation not permitted');
  });

  it('adds a truncation notice when non-follow --lines exceeds the 2 MiB window', async () => {
    const home = await makeTempDir('qwen-svc-mac-tail-');
    const target = getPersonalWorkerServiceTarget({
      platform: 'darwin',
      homedir: home,
    });
    await fs.mkdir(target.logDir!, { recursive: true });
    const line = `${'l'.repeat(394)}\n`;
    await fs.writeFile(target.stderrLogPath!, line.repeat(8000));
    const result = await readPersonalWorkerServiceLogs({
      lines: 10000,
      env: {
        platform: 'darwin',
        homedir: home,
        runCommand: () => ({ status: 0, stdout: '', stderr: '' }),
      },
    });
    expect(result.streamed).toBe(false);
    expect(result.output).toContain('[Log truncated to the last 2 MiB]');
  });
});
