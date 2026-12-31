/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ExecFileException,
  ExecFileOptionsWithStringEncoding,
} from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import yargs from 'yargs';
import { savePersonalWorkerConfig } from '../worker/personal-worker-policy.js';
import { workerCommand } from './worker.js';

// Redirect only the executable. Keep the real async child, callback and
// signal delivery without ever falling back to the host's user manager.
const manager = vi.hoisted(() => ({ path: '' }));
vi.mock('node:child_process', async (original) => {
  const child = await original<typeof import('node:child_process')>();
  return {
    ...child,
    execFile(
      command: string,
      args: readonly string[],
      options: ExecFileOptionsWithStringEncoding,
      done: (
        error: ExecFileException | null,
        stdout: string,
        stderr: string,
      ) => void,
    ) {
      expect(command).toBe('systemctl');
      expect(options.env?.['PATH']).toBe('/usr/bin:/bin');
      return child.execFile(manager.path, args, options, done);
    },
  };
});

const tempDirs: string[] = [];

afterEach(async () => {
  manager.path = '';
  process.exitCode = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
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

// Point the real manager command at a slow real child: a fake `systemctl`
// records each invocation and sleeps. Signals can only land
// mid-command because defaultRunCommand uses async execFile; a spawnSync
// regression would block the event loop until the install already finished.
async function setupSlowManager(): Promise<{
  configPath: string;
  marker: string;
}> {
  const base = await makeTempDir('qwen-worker-signal-');
  const home = path.join(base, 'home');
  const bin = path.join(base, 'bin');
  const repo = path.join(base, 'repo');
  const systemctl = path.join(bin, 'systemctl');
  await fs.mkdir(bin, { recursive: true });
  await fs.mkdir(repo, { recursive: true });
  await fs.writeFile(
    systemctl,
    '#!/bin/sh\nprintf "%s\\n" "$*" >> "$0.log"\nexec /bin/sleep 0.7\n',
    { mode: 0o755 },
  );
  const configPath = path.join(base, 'worker.json');
  await savePersonalWorkerConfig(
    {
      version: 1,
      serverUrl: 'http://127.0.0.1:8780',
      nodeId: 'pw_node_signal',
      deviceToken: 'qpw_signal_secret',
      displayName: 'Signal Box',
      allowedRoots: [repo],
      allowShell: false,
    },
    configPath,
  );
  vi.stubEnv('HOME', home);
  vi.stubEnv('XDG_CONFIG_HOME', path.join(base, 'xdg'));
  vi.stubEnv('QWEN_PERSONAL_WORKER_CONFIG', '');
  vi.stubEnv('QWEN_CODE_CLI', '');
  manager.path = systemctl;
  vi.stubEnv('PATH', bin);
  return { configPath, marker: `${systemctl}.log` };
}

// The fixture exercises the Linux systemd installation sequence.
describe('worker service install real signal delivery', () => {
  it.skipIf(process.platform !== 'linux').each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)(
    'handles real %s during a slow manager command with exit %i and no install summary',
    async (signal, exitCode) => {
      const { configPath, marker } = await setupSlowManager();
      const stdoutChunks: string[] = [];
      const stdoutSpy = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation((chunk) => {
          stdoutChunks.push(String(chunk));
          return true;
        });
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      let inFlight = true;
      let pending: Promise<unknown> | undefined;
      try {
        pending = yargs([
          'worker',
          'service',
          'install',
          '--config',
          configPath,
        ])
          .command(workerCommand)
          .exitProcess(false)
          .fail((message, error) => {
            throw error ?? new Error(message);
          })
          .parseAsync()
          .finally(() => {
            inFlight = false;
          });
        // The install may reject while the test is still polling the marker.
        // The await below reports the original failure.
        void pending.catch(() => {});
        const deadline = Date.now() + 10_000;
        let calls = '';
        for (;;) {
          calls = await fs.readFile(marker, 'utf8').catch(() => '');
          if (calls.trim() || !inFlight) break;
          if (Date.now() > deadline) {
            throw new Error('manager command never started');
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        if (!inFlight) {
          await pending;
        }
        expect(calls).toContain('daemon-reload');
        expect(inFlight).toBe(true);
        process.kill(process.pid, signal);
        await pending;
        expect(process.exitCode).toBe(exitCode);
        expect(stdoutChunks.join('')).not.toContain(
          'Installed personal worker service',
        );
      } finally {
        await pending?.catch(() => {});
        stdoutSpy.mockRestore();
        stderrSpy.mockRestore();
      }
    },
  );
});
