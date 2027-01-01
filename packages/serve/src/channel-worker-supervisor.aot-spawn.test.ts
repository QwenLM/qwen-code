/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Sibling of channel-worker-supervisor.test.ts (that file is over the
// repository's test-file size limit) covering which mechanism relaunches a
// channel worker: an AOT install spawns the compiled application, an
// interpreted install keeps Node's fork() of the CLI entry.

import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createChannelWorkerSupervisor,
  type ChannelWorkerChild,
} from './channel-worker-supervisor.js';

const forkMock = vi.hoisted(() => vi.fn());
const spawnMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, fork: forkMock, spawn: spawnMock };
});

class FakeChild extends EventEmitter implements ChannelWorkerChild {
  pid: number | undefined = 12345;
  killed = false;
  stdout?: EventEmitter;
  stderr?: EventEmitter;
  kill = vi.fn((signal?: NodeJS.Signals | number) => {
    this.killed = true;
    this.emit('exit', null, signal === 'SIGKILL' ? 'SIGKILL' : 'SIGTERM');
    return true;
  });
  send = vi.fn(
    (_message: unknown, _callback?: (err: Error | null) => void) => true,
  );
}

const WORKER_STDIO = ['ignore', 'pipe', 'pipe', 'ipc'];

describe('channel worker relaunch mechanism', () => {
  let tempRoot: string;
  let realExecPath: string;
  let realBunVersion: string | undefined;

  beforeEach(() => {
    tempRoot = mkdtempSync(path.join(tmpdir(), 'aot-worker-spawn-'));
    realExecPath = process.execPath;
    realBunVersion = process.versions['bun'];
    forkMock.mockReset();
    spawnMock.mockReset();
  });

  afterEach(() => {
    process.execPath = realExecPath;
    if (realBunVersion === undefined) {
      delete process.versions['bun'];
    } else {
      process.versions['bun'] = realBunVersion;
    }
    vi.unstubAllGlobals();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  /** Start a worker through the supervisor's own default spawn path. */
  async function startWorker(cliEntryPath: string): Promise<void> {
    const child = new FakeChild();
    forkMock.mockReturnValue(child as unknown as ChildProcess);
    spawnMock.mockReturnValue(child as unknown as ChildProcess);
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath,
      daemonUrl: 'http://127.0.0.1:4170',
      workspace: '/workspace',
      selection: { mode: 'names', names: ['telegram'] },
    });
    const started = supervisor.start();
    child.emit('message', {
      type: 'ready',
      pid: child.pid,
      channels: ['telegram'],
    });
    await started;
    await supervisor.stop();
  }

  it.each([
    ['an AOT install', 'lib/qwen-aot'],
    ['a single-file executable', 'bin/qwen'],
  ])('spawns the compiled application over IPC in %s', async (_name, file) => {
    const application = path.join(tempRoot, file);
    mkdirSync(path.dirname(application), { recursive: true });
    process.execPath = application;
    process.versions['bun'] = '1.5.0';
    vi.stubGlobal('Bun', { isStandaloneExecutable: true });

    await startWorker('/$bunfs/root/entry.js');

    // fork() re-enters the runtime through BUN_BE_BUN, which the compiled
    // application does not carry, so it must not be the launch mechanism.
    expect(forkMock).not.toHaveBeenCalled();
    expect(spawnMock).toHaveBeenCalledWith(
      application,
      ['channel', 'daemon-worker', '--channel=telegram'],
      expect.objectContaining({ cwd: '/workspace', stdio: WORKER_STDIO }),
    );
  });

  it('keeps fork() of the CLI entry for an interpreted install', async () => {
    const cliEntryPath = path.join(tempRoot, 'dist', 'index.js');

    await startWorker(cliEntryPath);

    expect(spawnMock).not.toHaveBeenCalled();
    expect(forkMock).toHaveBeenCalledWith(
      cliEntryPath,
      ['channel', 'daemon-worker', '--channel=telegram'],
      expect.objectContaining({
        execPath: process.execPath,
        stdio: WORKER_STDIO,
      }),
    );
  });
});
