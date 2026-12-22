/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatManagedChannelReadyLine } from '@qwen-code/serve/support/commands/channel/managed-channel-ready.js';

const mocks = vi.hoisted(() => ({
  stderr: vi.fn(),
  statInterceptor: null as
    | ((
        filePath: string,
        original: typeof import('node:fs/promises').stat,
      ) => ReturnType<typeof import('node:fs/promises').stat>)
    | null,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    stat: ((...args: Parameters<typeof actual.stat>) => {
      const target = String(args[0]);
      if (mocks.statInterceptor) {
        return mocks.statInterceptor(target, actual.stat);
      }
      return actual.stat(...args);
    }) as typeof actual.stat,
  };
});

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStderrLine: mocks.stderr,
}));

import {
  channelChildLogName,
  startManagedLocalChannelChildren,
  type StartManagedLocalChannelsInput,
} from './managed-local-channels.js';

const tempDirs: string[] = [];

function createFakeChild(): EventEmitter & ChildProcess {
  return new EventEmitter() as EventEmitter & ChildProcess;
}

function makeSupervisorInput(
  names: readonly string[],
  logsDirectory: string,
  shutdownSignal: AbortSignal,
  overrides: Partial<StartManagedLocalChannelsInput> = {},
): StartManagedLocalChannelsInput {
  return {
    channels: names.map((name) => ({
      name,
      type: 'feishu',
      cwd: '/repo',
      explicitCwd: false,
    })),
    bindings: new Map(
      names.map((name) => [name, { workspaceId: 'ws-1', cwdRelative: '.' }]),
    ),
    cliEntry: '/pkg/cli.js',
    internalUrl: 'http://127.0.0.1:42001',
    tenantId: 'tenant-1',
    actorId: 'local-user',
    configCwd: '/repo',
    baseEnv: {},
    database: { engine: 'h2' },
    logsDirectory,
    shutdownSignal,
    spawnLoggedChild: (logName) => ({
      child: createFakeChild(),
      logPath: path.join(logsDirectory, `${logName}.log`),
    }),
    stopChild: vi.fn(async () => undefined),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.statInterceptor = null;
});

afterEach(async () => {
  mocks.statInterceptor = null;
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe('managed channel supervision races, restart budget, and log I/O diagnostics', () => {
  it('prevents a restart suspended in captureLogSize from spawning after sibling startup failure runs stopAll', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-ml-race-'));
    tempDirs.push(dir);
    const logsDirectory = path.join(dir, 'logs');
    mkdirSync(logsDirectory, { recursive: true });
    const controller = new AbortController();

    const aLogPath = path.join(
      logsDirectory,
      `${channelChildLogName('chanA')}.log`,
    );
    const spawned: Array<{
      logName: string;
      child: EventEmitter & ChildProcess;
    }> = [];
    let aSpawnCount = 0;
    let releaseSuspendedStat!: () => void;
    let statSuspendedResolve!: () => void;
    const statSuspended = new Promise<void>((resolve) => {
      statSuspendedResolve = resolve;
    });
    let interceptNextAStat = false;

    mocks.statInterceptor = (target, original) => {
      if (interceptNextAStat && target === aLogPath) {
        interceptNextAStat = false;
        statSuspendedResolve();
        return new Promise((resolve, reject) => {
          releaseSuspendedStat = () => {
            void original(target).then(resolve, reject);
          };
        });
      }
      return original(target);
    };

    const startupPromise = startManagedLocalChannelChildren(
      makeSupervisorInput(
        ['chanA', 'chanB'],
        logsDirectory,
        controller.signal,
        {
          readyTimeoutMs: 5_000,
          restartBackoffMs: [5, 5, 5],
          spawnLoggedChild: (logName) => {
            const child = createFakeChild();
            const logPath = path.join(logsDirectory, `${logName}.log`);
            spawned.push({ logName, child });
            if (logPath === aLogPath) {
              aSpawnCount += 1;
              writeFileSync(
                logPath,
                `${formatManagedChannelReadyLine('Feishu', 'chanA', 1)}\n`,
              );
            } else {
              interceptNextAStat = true;
              const chanAChild = spawned[0]!.child;
              setTimeout(() => {
                chanAChild.emit('exit', 1, null);
              }, 5);
              void statSuspended.then(() => {
                child.emit('exit', 1, null);
              });
            }
            return { child, logPath };
          },
        },
      ),
    );

    let startupSettled = false;
    const settledPromise = startupPromise.then(
      () => {
        startupSettled = true;
      },
      (error) => {
        startupSettled = true;
        throw error;
      },
    );
    settledPromise.catch(() => undefined);

    await statSuspended;
    await delay(120);
    expect(startupSettled).toBe(false);

    releaseSuspendedStat();
    await expect(settledPromise).rejects.toThrow(
      /Managed channel "chanB" failed during startup/u,
    );
    await delay(40);
    expect(aSpawnCount).toBe(1);
    expect(spawned).toHaveLength(2);
  });

  it('stops a child spawned concurrently with abort and throws if aborted before initial launch', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-ml-abort-'));
    tempDirs.push(dir);
    const logsDirectory = path.join(dir, 'logs');
    mkdirSync(logsDirectory, { recursive: true });

    const preAborted = new AbortController();
    preAborted.abort();
    const preSpawn = vi.fn();
    await expect(
      startManagedLocalChannelChildren(
        makeSupervisorInput(['lark'], logsDirectory, preAborted.signal, {
          spawnLoggedChild: preSpawn,
        }),
      ),
    ).rejects.toThrow(/Managed channel startup interrupted/u);
    expect(preSpawn).not.toHaveBeenCalled();

    const midAbort = new AbortController();
    const stopChild = vi.fn(async () => undefined);
    const midChild = createFakeChild();
    await expect(
      startManagedLocalChannelChildren(
        makeSupervisorInput(['lark'], logsDirectory, midAbort.signal, {
          spawnLoggedChild: (logName) => {
            midAbort.abort();
            return {
              child: midChild,
              logPath: path.join(logsDirectory, `${logName}.log`),
            };
          },
          stopChild,
        }),
      ),
    ).rejects.toThrow(/Managed channel startup interrupted/u);
    expect(stopChild).toHaveBeenCalledWith(midChild, true);

    // On a restart attempt, aborting during spawnLoggedChild must stop the newly
    // spawned child immediately without waiting for an explicit stopAll() call.
    const restartAbort = new AbortController();
    const restartStopChild = vi.fn(async () => undefined);
    const firstChild = createFakeChild();
    const restartedChild = createFakeChild();
    let restartSpawns = 0;
    await startManagedLocalChannelChildren(
      makeSupervisorInput(['lark-r'], logsDirectory, restartAbort.signal, {
        readyTimeoutMs: 2_000,
        restartBackoffMs: [5],
        spawnLoggedChild: (logName) => {
          restartSpawns += 1;
          const logPath = path.join(logsDirectory, `${logName}.log`);
          if (restartSpawns === 1) {
            writeFileSync(
              logPath,
              `${formatManagedChannelReadyLine('Feishu', 'lark-r', 1)}\n`,
            );
            return { child: firstChild, logPath };
          }
          restartAbort.abort();
          return { child: restartedChild, logPath };
        },
        stopChild: restartStopChild,
      }),
    );
    firstChild.emit('exit', 1, null);
    for (
      let w = 0;
      w < 40 && restartStopChild.mock.calls.length === 0;
      w += 1
    ) {
      await delay(10);
    }
    expect(restartStopChild).toHaveBeenCalledWith(restartedChild, true);
  });

  it('enforces the 3-restart budget within 60s and resumes after the 60s window expires', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-ml-budget-'));
    tempDirs.push(dir);
    const logsDirectory = path.join(dir, 'logs');
    mkdirSync(logsDirectory, { recursive: true });
    const controller = new AbortController();

    let fakeNow = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    const driveThreeCrashes = async (
      name: string,
    ): Promise<{
      spawned: Array<EventEmitter & ChildProcess>;
      handle: Awaited<ReturnType<typeof startManagedLocalChannelChildren>>;
    }> => {
      const spawned: Array<EventEmitter & ChildProcess> = [];
      const handle = await startManagedLocalChannelChildren(
        makeSupervisorInput([name], logsDirectory, controller.signal, {
          readyTimeoutMs: 2_000,
          restartBackoffMs: [5, 5, 5],
          spawnLoggedChild: (logName) => {
            const child = createFakeChild();
            spawned.push(child);
            const logPath = path.join(logsDirectory, `${logName}.log`);
            const line = `${formatManagedChannelReadyLine('Feishu', name, spawned.length)}\n`;
            if (spawned.length === 1) writeFileSync(logPath, line);
            else appendFileSync(logPath, line);
            return { child, logPath };
          },
        }),
      );
      for (let i = 0; i < 3; i += 1) {
        fakeNow += 1_000;
        const before = spawned.length;
        spawned[before - 1]!.emit('exit', 1, null);
        for (let w = 0; w < 40 && spawned.length === before; w += 1) {
          await delay(10);
        }
        expect(spawned).toHaveLength(before + 1);
      }
      return { spawned, handle };
    };

    const capped = await driveThreeCrashes('lark');
    fakeNow += 1_000;
    capped.spawned[3]!.emit('exit', 1, null);
    await delay(50);
    expect(capped.spawned).toHaveLength(4);
    expect(mocks.stderr).toHaveBeenCalledWith(
      expect.stringContaining('restart limit reached (3 restarts in 60s)'),
    );
    await capped.handle.stopAll();

    const windowed = await driveThreeCrashes('lark2');
    fakeNow += 61_000;
    windowed.spawned[3]!.emit('exit', 1, null);
    for (let w = 0; w < 40 && windowed.spawned.length === 4; w += 1) {
      await delay(10);
    }
    expect(windowed.spawned).toHaveLength(5);
    await windowed.handle.stopAll();
  });

  it('surfaces non-ENOENT log read errors in startup timeout while keeping ENOENT silent', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-ml-logerr-'));
    tempDirs.push(dir);
    const logsDirectory = path.join(dir, 'logs');
    mkdirSync(logsDirectory, { recursive: true });
    const controller = new AbortController();

    let enoentErr: Error | undefined;
    try {
      await startManagedLocalChannelChildren(
        makeSupervisorInput(['missing'], logsDirectory, controller.signal, {
          readyTimeoutMs: 120,
        }),
      );
    } catch (error) {
      enoentErr = error as Error;
    }
    expect(enoentErr?.message).toMatch(/did not become ready within 120ms/u);
    expect(enoentErr?.message).not.toContain('log read error:');

    const dirLogPath = path.join(
      logsDirectory,
      `${channelChildLogName('dirlog')}.log`,
    );
    mkdirSync(dirLogPath, { recursive: true });
    await expect(
      startManagedLocalChannelChildren(
        makeSupervisorInput(['dirlog'], logsDirectory, controller.signal, {
          readyTimeoutMs: 120,
          spawnLoggedChild: () => ({
            child: createFakeChild(),
            logPath: dirLogPath,
          }),
        }),
      ),
    ).rejects.toThrow(/\(log read error: log path is not a regular file\)/u);

    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const noReadLogPath = path.join(
        logsDirectory,
        `${channelChildLogName('noread')}.log`,
      );
      writeFileSync(noReadLogPath, '');
      chmodSync(noReadLogPath, 0o000);
      try {
        await expect(
          startManagedLocalChannelChildren(
            makeSupervisorInput(['noread'], logsDirectory, controller.signal, {
              readyTimeoutMs: 120,
              spawnLoggedChild: () => ({
                child: createFakeChild(),
                logPath: noReadLogPath,
              }),
            }),
          ),
        ).rejects.toThrow(/\(log read error: .*EACCES/u);
      } finally {
        chmodSync(noReadLogPath, 0o600);
      }
    }
  });

  it('surfaces the log read error note when a child crashes during startup with an unreadable log', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-ml-crashlog-'));
    tempDirs.push(dir);
    const logsDirectory = path.join(dir, 'logs');
    mkdirSync(logsDirectory, { recursive: true });
    const controller = new AbortController();
    const crashLogPath = path.join(
      logsDirectory,
      `${channelChildLogName('crashlog')}.log`,
    );
    mkdirSync(crashLogPath, { recursive: true });
    await expect(
      startManagedLocalChannelChildren(
        makeSupervisorInput(['crashlog'], logsDirectory, controller.signal, {
          readyTimeoutMs: 2_000,
          spawnLoggedChild: () => {
            const child = createFakeChild();
            setTimeout(() => child.emit('exit', 1, null), 5);
            return { child, logPath: crashLogPath };
          },
        }),
      ),
    ).rejects.toThrow(
      /failed during startup[\s\S]*\(log read error: log path is not a regular file\)/u,
    );
  });

  it('enforces readiness deadline on stalled replacements, stops them once, and counts each timeout once in retry budget', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-ml-rep-to-'));
    tempDirs.push(dir);
    const logsDirectory = path.join(dir, 'logs');
    mkdirSync(logsDirectory, { recursive: true });
    const controller = new AbortController();

    const spawned: Array<EventEmitter & ChildProcess> = [];
    const stopped: Array<EventEmitter & ChildProcess> = [];

    const handle = await startManagedLocalChannelChildren(
      makeSupervisorInput(['lark'], logsDirectory, controller.signal, {
        readyTimeoutMs: 120,
        restartBackoffMs: [10, 10, 10],
        spawnLoggedChild: (logName) => {
          const child = createFakeChild();
          spawned.push(child);
          const logPath = path.join(logsDirectory, `${logName}.log`);
          if (spawned.length === 1) {
            writeFileSync(
              logPath,
              `${formatManagedChannelReadyLine('Feishu', 'lark', 1)}\n`,
            );
          } else if (spawned.length === 2) {
            appendFileSync(logPath, 'connecting...\n');
          } else {
            appendFileSync(
              logPath,
              `${formatManagedChannelReadyLine('Feishu', 'lark', 3)}\n`,
            );
          }
          return { child, logPath };
        },
        stopChild: vi.fn(async (child) => {
          stopped.push(child as EventEmitter & ChildProcess);
          if (stopped.length === 1) {
            // Deliver the predecessor's exit after the successor has spawned
            // (30ms > 10ms backoff) so onExit's process-identity guard must
            // not deregister the live successor.
            setTimeout(() => child.emit('exit', null, 'SIGTERM'), 30);
          } else {
            child.emit('exit', null, 'SIGTERM');
          }
        }),
      }),
    );

    expect(spawned).toHaveLength(1);
    spawned[0]!.emit('exit', 1, null);

    await vi.waitFor(() => expect(spawned).toHaveLength(3), { timeout: 3_000 });
    await delay(180);
    // Replacement #2 stalled and was stopped once; replacement #3 became ready
    // and stays alive with no extra retry triggered by #2's SIGTERM exit.
    expect(spawned).toHaveLength(3);
    expect(stopped).toEqual([spawned[1]]);
    expect(mocks.stderr).toHaveBeenCalledWith(
      expect.stringContaining(
        'did not become ready within 120ms; restarting in 10ms (attempt 2/3)',
      ),
    );
    expect(mocks.stderr).not.toHaveBeenCalledWith(
      expect.stringContaining('attempt 3/3'),
    );

    await handle.stopAll();
    expect(stopped).toEqual([spawned[1], spawned[2]]);
  });

  it('resets the readiness log offset when a replacement writes to a different log path', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-ml-rep-rot-'));
    tempDirs.push(dir);
    const logsDirectory = path.join(dir, 'logs');
    mkdirSync(logsDirectory, { recursive: true });
    const controller = new AbortController();

    const spawned: Array<EventEmitter & ChildProcess> = [];
    const stopChild = vi.fn(async (child) => {
      (child as EventEmitter & ChildProcess).emit('exit', null, 'SIGTERM');
    });

    const handle = await startManagedLocalChannelChildren(
      makeSupervisorInput(['lark-rot'], logsDirectory, controller.signal, {
        readyTimeoutMs: 150,
        restartBackoffMs: [5, 5, 5],
        spawnLoggedChild: () => {
          const child = createFakeChild();
          spawned.push(child);
          const logPath = path.join(logsDirectory, `rot-${spawned.length}.log`);
          const readyLine = formatManagedChannelReadyLine(
            'Feishu',
            'lark-rot',
            spawned.length,
          );
          if (spawned.length === 1) {
            writeFileSync(logPath, `${readyLine}\n${'a'.repeat(40)}\n`);
          } else {
            // Larger than attempt 1's size and carrying its ready line at the
            // start: reusing attempt 1's byte offset would skip the line.
            writeFileSync(logPath, `${readyLine}\n${'b'.repeat(200)}\n`);
          }
          return { child, logPath };
        },
        stopChild,
      }),
    );

    spawned[0]!.emit('exit', 1, null);
    await vi.waitFor(() => expect(spawned).toHaveLength(2), { timeout: 3_000 });
    await delay(250);
    expect(stopChild).not.toHaveBeenCalled();

    await handle.stopAll();
    expect(stopChild).toHaveBeenCalledTimes(1);
    expect(stopChild).toHaveBeenCalledWith(spawned[1], true);
  });

  it('exhausts the 3-restart budget after three timed-out replacements without double-counting SIGTERM exits', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-ml-rep-cap-'));
    tempDirs.push(dir);
    const logsDirectory = path.join(dir, 'logs');
    mkdirSync(logsDirectory, { recursive: true });
    const controller = new AbortController();

    const spawned: Array<EventEmitter & ChildProcess> = [];
    const stopped: Array<EventEmitter & ChildProcess> = [];

    const handle = await startManagedLocalChannelChildren(
      makeSupervisorInput(['lark'], logsDirectory, controller.signal, {
        readyTimeoutMs: 80,
        restartBackoffMs: [5, 5, 5],
        spawnLoggedChild: (logName) => {
          const child = createFakeChild();
          spawned.push(child);
          const logPath = path.join(logsDirectory, `${logName}.log`);
          if (spawned.length === 1) {
            writeFileSync(
              logPath,
              `${formatManagedChannelReadyLine('Feishu', 'lark', 1)}\n`,
            );
          } else {
            appendFileSync(logPath, `attempt ${spawned.length} connecting\n`);
          }
          return { child, logPath };
        },
        stopChild: vi.fn(async (child) => {
          stopped.push(child as EventEmitter & ChildProcess);
          child.emit('exit', null, 'SIGTERM');
        }),
      }),
    );

    spawned[0]!.emit('exit', 1, null);
    await vi.waitFor(() => expect(stopped).toHaveLength(3), { timeout: 3_000 });
    await delay(120);

    // 1 initial + 3 timed-out replacements = 4 spawns; each timed-out
    // replacement stopped exactly once and charged once against the budget.
    expect(spawned).toHaveLength(4);
    expect(stopped).toEqual([spawned[1], spawned[2], spawned[3]]);
    expect(mocks.stderr).toHaveBeenCalledWith(
      expect.stringContaining(
        'did not become ready within 80ms; restart limit reached (3 restarts in 60s)',
      ),
    );
    await handle.stopAll();
  });

  it('retries once when a replacement exits before becoming ready', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-ml-rep-early-'));
    tempDirs.push(dir);
    const logsDirectory = path.join(dir, 'logs');
    mkdirSync(logsDirectory, { recursive: true });
    const controller = new AbortController();

    const spawned: Array<EventEmitter & ChildProcess> = [];
    const stopChild = vi.fn(async () => undefined);

    const handle = await startManagedLocalChannelChildren(
      makeSupervisorInput(['lark'], logsDirectory, controller.signal, {
        readyTimeoutMs: 2_000,
        restartBackoffMs: [10, 10, 10],
        spawnLoggedChild: (logName) => {
          const child = createFakeChild();
          spawned.push(child);
          const logPath = path.join(logsDirectory, `${logName}.log`);
          if (spawned.length === 1) {
            writeFileSync(
              logPath,
              `${formatManagedChannelReadyLine('Feishu', 'lark', 1)}\n`,
            );
          } else if (spawned.length === 2) {
            appendFileSync(logPath, 'transient connect failure\n');
            setTimeout(() => child.emit('exit', 1, null), 10);
          } else {
            appendFileSync(
              logPath,
              `${formatManagedChannelReadyLine('Feishu', 'lark', 3)}\n`,
            );
          }
          return { child, logPath };
        },
        stopChild,
      }),
    );

    spawned[0]!.emit('exit', 1, null);
    await vi.waitFor(() => expect(spawned).toHaveLength(3), { timeout: 3_000 });
    await delay(80);
    expect(spawned).toHaveLength(3);
    expect(stopChild).not.toHaveBeenCalled();

    await handle.stopAll();
    expect(stopChild).toHaveBeenCalledTimes(1);
    expect(stopChild).toHaveBeenCalledWith(spawned[2], true);
  });

  it('stops a waiting replacement cleanly on stopAll and shutdownSignal without waiting for readiness timeout or scheduling retries', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-ml-rep-stop-'));
    tempDirs.push(dir);
    const logsDirectory = path.join(dir, 'logs');
    mkdirSync(logsDirectory, { recursive: true });

    // Case 1: handle.stopAll() while replacement is stalled waiting for readiness.
    const c1 = new AbortController();
    const spawned1: Array<EventEmitter & ChildProcess> = [];
    const stopped1: Array<EventEmitter & ChildProcess> = [];
    const handle1 = await startManagedLocalChannelChildren(
      makeSupervisorInput(['lark-stop'], logsDirectory, c1.signal, {
        readyTimeoutMs: 30_000,
        restartBackoffMs: [5, 5, 5],
        spawnLoggedChild: (logName) => {
          const child = createFakeChild();
          spawned1.push(child);
          const logPath = path.join(logsDirectory, `${logName}.log`);
          if (spawned1.length === 1) {
            writeFileSync(
              logPath,
              `${formatManagedChannelReadyLine('Feishu', 'lark-stop', 1)}\n`,
            );
          } else {
            appendFileSync(logPath, 'connecting forever...\n');
          }
          return { child, logPath };
        },
        stopChild: vi.fn(async (child) => {
          stopped1.push(child as EventEmitter & ChildProcess);
          child.emit('exit', null, 'SIGTERM');
        }),
      }),
    );
    spawned1[0]!.emit('exit', 1, null);
    await vi.waitFor(() => expect(spawned1).toHaveLength(2));
    const startedStopAt = Date.now();
    await handle1.stopAll();
    expect(Date.now() - startedStopAt).toBeLessThan(1_000);
    expect(stopped1).toEqual([spawned1[1]]);
    await delay(50);
    expect(spawned1).toHaveLength(2);
    expect(mocks.stderr).not.toHaveBeenCalledWith(
      expect.stringContaining('did not become ready'),
    );

    // Case 2: direct shutdownSignal abort while replacement is waiting.
    const c2 = new AbortController();
    const spawned2: Array<EventEmitter & ChildProcess> = [];
    const stopped2: Array<EventEmitter & ChildProcess> = [];
    await startManagedLocalChannelChildren(
      makeSupervisorInput(['lark-sig'], logsDirectory, c2.signal, {
        readyTimeoutMs: 30_000,
        restartBackoffMs: [5, 5, 5],
        spawnLoggedChild: (logName) => {
          const child = createFakeChild();
          spawned2.push(child);
          const logPath = path.join(logsDirectory, `${logName}.log`);
          if (spawned2.length === 1) {
            writeFileSync(
              logPath,
              `${formatManagedChannelReadyLine('Feishu', 'lark-sig', 1)}\n`,
            );
          } else {
            appendFileSync(logPath, 'connecting forever...\n');
          }
          return { child, logPath };
        },
        stopChild: vi.fn(async (child) => {
          stopped2.push(child as EventEmitter & ChildProcess);
          child.emit('exit', null, 'SIGTERM');
        }),
      }),
    );
    spawned2[0]!.emit('exit', 1, null);
    await vi.waitFor(() => expect(spawned2).toHaveLength(2));
    c2.abort();
    await vi.waitFor(() => expect(stopped2).toEqual([spawned2[1]]));
    await delay(50);
    expect(spawned2).toHaveLength(2);

    // Case 3: stopAll() races with an in-flight stopChild from a timed-out
    // replacement — waits for stopChild without double-stopping or retrying.
    const c3 = new AbortController();
    const spawned3: Array<EventEmitter & ChildProcess> = [];
    const stopped3: Array<EventEmitter & ChildProcess> = [];
    let releaseStop!: () => void;
    let stopEnteredResolve!: () => void;
    const stopEntered = new Promise<void>((resolve) => {
      stopEnteredResolve = resolve;
    });
    const handle3 = await startManagedLocalChannelChildren(
      makeSupervisorInput(['lark-race'], logsDirectory, c3.signal, {
        readyTimeoutMs: 80,
        restartBackoffMs: [5, 5, 5],
        spawnLoggedChild: (logName) => {
          const child = createFakeChild();
          spawned3.push(child);
          const logPath = path.join(logsDirectory, `${logName}.log`);
          if (spawned3.length === 1) {
            writeFileSync(
              logPath,
              `${formatManagedChannelReadyLine('Feishu', 'lark-race', 1)}\n`,
            );
          } else {
            appendFileSync(logPath, 'stalling...\n');
          }
          return { child, logPath };
        },
        stopChild: vi.fn(async (child) => {
          stopped3.push(child as EventEmitter & ChildProcess);
          stopEnteredResolve();
          await new Promise<void>((resolve) => {
            releaseStop = resolve;
          });
          child.emit('exit', null, 'SIGTERM');
        }),
      }),
    );
    spawned3[0]!.emit('exit', 1, null);
    await stopEntered;
    let stopAllSettled = false;
    const stopAllPromise = handle3.stopAll().then(() => {
      stopAllSettled = true;
    });
    await delay(40);
    expect(stopAllSettled).toBe(false);
    releaseStop();
    await stopAllPromise;
    expect(stopped3).toEqual([spawned3[1]]);
    await delay(50);
    expect(spawned3).toHaveLength(2);
  });
});
