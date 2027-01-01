/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChildProcess } from 'node:child_process';

const spawnMock = vi.hoisted(() => vi.fn());
const getCliNodeExecutableMock = vi.hoisted(() =>
  vi.fn(() => process.execPath),
);
const loggerMock = vi.hoisted(() => ({
  log: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('node:child_process', () => ({ spawn: spawnMock }));
vi.mock('../utils/nodeRuntime.js', () => ({
  getCliNodeExecutable: getCliNodeExecutableMock,
}));
vi.mock('../utils/logger.js', () => ({
  logger: loggerMock,
}));

import {
  QwenDaemonProcess,
  QwenDaemonStartupError,
  type QwenDaemonExitInfo,
} from './qwenDaemonProcess.js';

type Listener = (...args: unknown[]) => void;

interface FakeChild {
  process: ChildProcess;
  kill: ReturnType<typeof vi.fn>;
  emitStdout: (text: string) => void;
  emitStderr: (text: string) => void;
  emitExit: (code: number | null, signal: NodeJS.Signals | null) => void;
  listenerCount: (key: string) => number;
}

function createFakeChild(): FakeChild {
  const listeners = new Map<string, Listener[]>();
  const on = (key: string, callback: Listener) => {
    const list = listeners.get(key) ?? [];
    list.push(callback);
    listeners.set(key, list);
  };
  const removeListener = (key: string, callback: Listener) => {
    const list = listeners.get(key);
    if (!list) return;
    listeners.set(
      key,
      list.filter((entry) => entry !== callback),
    );
  };
  const kill = vi.fn();
  return {
    kill,
    process: {
      stdout: {
        on: (event: string, cb: Listener) => on(`stdout:${event}`, cb),
        removeListener: (event: string, cb: Listener) =>
          removeListener(`stdout:${event}`, cb),
      },
      stderr: {
        on: (event: string, cb: Listener) => on(`stderr:${event}`, cb),
        removeListener: (event: string, cb: Listener) =>
          removeListener(`stderr:${event}`, cb),
      },
      once: (event: string, cb: Listener) => on(event, cb),
      kill,
      exitCode: null,
    } as unknown as ChildProcess,
    emitStdout(text: string) {
      for (const callback of [...(listeners.get('stdout:data') ?? [])]) {
        callback(Buffer.from(text));
      }
    },
    emitStderr(text: string) {
      for (const callback of [...(listeners.get('stderr:data') ?? [])]) {
        callback(Buffer.from(text));
      }
    },
    emitExit(code: number | null, signal: NodeJS.Signals | null) {
      for (const callback of [...(listeners.get('exit') ?? [])]) {
        callback(code, signal);
      }
    },
    listenerCount(key: string) {
      return listeners.get(key)?.length ?? 0;
    },
  };
}

async function settle(
  daemon: QwenDaemonProcess,
  child: FakeChild,
  workspace: string,
  port: number,
): Promise<void> {
  const start = daemon.start('/cli.js', workspace);
  child.emitStdout(`qwen serve listening on http://127.0.0.1:${port}\n`);
  await start;
}

describe('QwenDaemonProcess exit notification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('does not report the exit of a child superseded by a workspace switch', async () => {
    const childA = createFakeChild();
    const childB = createFakeChild();
    spawnMock
      .mockReturnValueOnce(childA.process)
      .mockReturnValueOnce(childB.process);

    const daemon = new QwenDaemonProcess();
    const onExit = vi.fn();
    daemon.addExitListener(onExit);

    await settle(daemon, childA, '/workspace-a', 4101);

    // A multi-root window opening a chat against another root respawns the
    // daemon and kills the first child; that child's later exit is not a
    // crash of the live daemon.
    const startB = daemon.start('/cli.js', '/workspace-b');
    childB.emitStdout('qwen serve listening on http://127.0.0.1:4102\n');
    await startB;

    expect(childA.kill).toHaveBeenCalled();
    childA.emitExit(0, 'SIGTERM');
    expect(onExit).not.toHaveBeenCalled();

    // The live daemon dying is still reported.
    childB.emitExit(1, null);
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('notifies every registered listener when the live daemon exits', async () => {
    const childA = createFakeChild();
    spawnMock.mockReturnValueOnce(childA.process);

    const daemon = new QwenDaemonProcess();
    const first = vi.fn();
    const second = vi.fn();
    daemon.addExitListener(first);
    daemon.addExitListener(second);

    await settle(daemon, childA, '/workspace-a', 4101);
    childA.emitExit(1, null);

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('does not notify listeners whose subscription was disposed', async () => {
    const childA = createFakeChild();
    spawnMock.mockReturnValueOnce(childA.process);

    const daemon = new QwenDaemonProcess();
    const onExit = vi.fn();
    const handle = daemon.addExitListener(onExit);

    await settle(daemon, childA, '/workspace-a', 4101);
    handle.dispose();
    childA.emitExit(1, null);

    expect(onExit).not.toHaveBeenCalled();
  });

  it('does not report the exit of a child killed by dispose()', async () => {
    const childA = createFakeChild();
    spawnMock.mockReturnValueOnce(childA.process);

    const daemon = new QwenDaemonProcess();
    const onExit = vi.fn();
    daemon.addExitListener(onExit);

    await settle(daemon, childA, '/workspace-a', 4101);

    daemon.dispose();
    childA.emitExit(0, 'SIGTERM');

    expect(onExit).not.toHaveBeenCalled();
  });

  it('notifies superseded listeners when a workspace switch replaces the live daemon', async () => {
    const childA = createFakeChild();
    const childB = createFakeChild();
    spawnMock
      .mockReturnValueOnce(childA.process)
      .mockReturnValueOnce(childB.process);

    const daemon = new QwenDaemonProcess();
    const onExit = vi.fn();
    const onSuperseded = vi.fn();
    daemon.addExitListener(onExit);
    daemon.addSupersededListener(onSuperseded);

    await settle(daemon, childA, '/workspace-a', 4101);

    // The switch must tell hosts still bound to the old runtime that it is
    // gone — the suppressed exit notification never reaches them.
    const startB = daemon.start('/cli.js', '/workspace-b');
    expect(onSuperseded).toHaveBeenCalledTimes(1);

    childB.emitStdout('qwen serve listening on http://127.0.0.1:4102\n');
    await startB;

    childA.emitExit(0, 'SIGTERM');
    expect(onExit).not.toHaveBeenCalled();
    expect(onSuperseded).toHaveBeenCalledTimes(1);
  });

  it('does not treat dispose() as a supersede', async () => {
    const childA = createFakeChild();
    spawnMock.mockReturnValueOnce(childA.process);

    const daemon = new QwenDaemonProcess();
    const onSuperseded = vi.fn();
    daemon.addSupersededListener(onSuperseded);

    await settle(daemon, childA, '/workspace-a', 4101);
    daemon.dispose();

    expect(onSuperseded).not.toHaveBeenCalled();
  });

  it('detaches stdout on startup settle while keeping a bounded stderr listener until exit', async () => {
    const childA = createFakeChild();
    spawnMock.mockReturnValueOnce(childA.process);

    const daemon = new QwenDaemonProcess();
    const onExit = vi.fn();
    daemon.addExitListener(onExit);
    await settle(daemon, childA, '/workspace-a', 4101);

    // stdout is only needed to match LISTENING_URL; stderr stays attached with
    // a 4KB ring buffer so post-startup crashes report their stderr and logs.
    expect(childA.listenerCount('stdout:data')).toBe(0);
    expect(childA.listenerCount('stderr:data')).toBe(1);

    childA.emitStderr('x'.repeat(5000));
    childA.emitStderr('\nFatal error: hook failed\n');
    childA.emitExit(1, null);

    expect(childA.listenerCount('stderr:data')).toBe(0);
    expect(loggerMock.error).toHaveBeenCalledWith(
      '[QwenDaemon]',
      '\nFatal error: hook failed',
    );
    expect(onExit).toHaveBeenCalledWith({
      code: 1,
      signal: null,
      stderr: expect.stringContaining('Fatal error: hook failed'),
    });
    const reportedStderr = onExit.mock.calls[0]?.[0]?.stderr as string;
    expect(Buffer.byteLength(reportedStderr, 'utf8')).toBeLessThanOrEqual(4096);
  });

  it('detaches stderr listener when dispose() is called', async () => {
    const childA = createFakeChild();
    spawnMock.mockReturnValueOnce(childA.process);

    const daemon = new QwenDaemonProcess();
    await settle(daemon, childA, '/workspace-a', 4101);
    expect(childA.listenerCount('stderr:data')).toBe(1);

    daemon.dispose();
    expect(childA.listenerCount('stderr:data')).toBe(0);
  });

  it('rejects with structured QwenDaemonStartupError when exiting before startup', async () => {
    const child = createFakeChild();
    spawnMock.mockReturnValueOnce(child.process);

    const daemon = new QwenDaemonProcess();
    const start = daemon.start('/cli.js', '/workspace-a');
    child.emitStdout('booting...\n');
    child.emitStderr(
      'Invalid hook tool name "run_shell_command" in ~/.qwen/settings.json\n',
    );
    child.emitExit(1, null);

    const error = await start.catch((err: unknown) => err);
    expect(error).toBeInstanceOf(QwenDaemonStartupError);
    const startupError = error as QwenDaemonStartupError;
    expect(startupError.code).toBe(1);
    expect(startupError.signal).toBeNull();
    expect(startupError.stderr).toBe(
      'Invalid hook tool name "run_shell_command" in ~/.qwen/settings.json',
    );
    expect(startupError.stderr).not.toContain('booting...');
    expect(startupError.message).toContain('code=1');
    expect(child.listenerCount('stdout:data')).toBe(0);
    expect(child.listenerCount('stderr:data')).toBe(0);
  });

  it('rejects with QwenDaemonStartupError including stderr on startup timeout', async () => {
    vi.useFakeTimers();
    try {
      const child = createFakeChild();
      spawnMock.mockReturnValueOnce(child.process);

      const daemon = new QwenDaemonProcess();
      const start = daemon.start('/cli.js', '/workspace-a');
      child.emitStderr('waiting on config migration...\n');
      void start.catch(() => {});

      await vi.advanceTimersByTimeAsync(30_000);
      const error = await start.catch((err: unknown) => err);
      expect(error).toBeInstanceOf(QwenDaemonStartupError);
      expect((error as QwenDaemonStartupError).message).toContain('Timed out');
      expect((error as QwenDaemonStartupError).stderr).toBe(
        'waiting on config migration...',
      );
    } finally {
      vi.useRealTimers();
    }
  });
  it('waits briefly for trailing stderr flush when exit fires before stderr end', async () => {
    const listeners = new Map<string, Listener[]>();
    const on = (key: string, cb: Listener) => {
      const list = listeners.get(key) ?? [];
      list.push(cb);
      listeners.set(key, list);
    };
    const removeListener = (key: string, cb: Listener) => {
      const list = listeners.get(key);
      if (!list) return;
      listeners.set(
        key,
        list.filter((entry) => entry !== cb),
      );
    };
    const stderr = {
      readableEnded: false,
      on: (event: string, cb: Listener) => on(`stderr:${event}`, cb),
      once: (event: string, cb: Listener) => on(`stderr:${event}`, cb),
      removeListener: (event: string, cb: Listener) =>
        removeListener(`stderr:${event}`, cb),
    };
    const child = {
      stdout: {
        on: (event: string, cb: Listener) => on(`stdout:${event}`, cb),
        removeListener: (event: string, cb: Listener) =>
          removeListener(`stdout:${event}`, cb),
      },
      stderr,
      once: (event: string, cb: Listener) => on(event, cb),
      kill: vi.fn(),
      exitCode: null,
    } as unknown as ChildProcess;
    spawnMock.mockReturnValueOnce(child);

    const daemon = new QwenDaemonProcess();
    const start = daemon.start('/cli.js', '/workspace-a');

    // Simulate Node's exit-before-stderr-end ordering.
    for (const cb of [...(listeners.get('exit') ?? [])]) {
      cb(1, null);
    }
    for (const cb of [...(listeners.get('stderr:data') ?? [])]) {
      cb(Buffer.from('Late stderr: run_shell_command rejected\n'));
    }
    stderr.readableEnded = true;
    for (const cb of [...(listeners.get('stderr:end') ?? [])]) {
      cb();
    }

    const error = await start.catch((err: unknown) => err);
    expect(error).toBeInstanceOf(QwenDaemonStartupError);
    expect((error as QwenDaemonStartupError).stderr).toBe(
      'Late stderr: run_shell_command rejected',
    );
    expect((error as QwenDaemonStartupError).code).toBe(1);
  });

  it('notifies exit listeners with structured exit info', async () => {
    const childA = createFakeChild();
    spawnMock.mockReturnValueOnce(childA.process);

    const daemon = new QwenDaemonProcess();
    const received: QwenDaemonExitInfo[] = [];
    daemon.addExitListener((info) => received.push(info));

    await settle(daemon, childA, '/workspace-a', 4101);
    childA.emitStderr('crash detail\n');
    childA.emitExit(null, 'SIGABRT');

    expect(received).toEqual([
      { code: null, signal: 'SIGABRT', stderr: 'crash detail' },
    ]);
  });

  it('does not notify listeners added after exit while stderr is draining', async () => {
    const listeners = new Map<string, Listener[]>();
    const on = (key: string, cb: Listener) => {
      const list = listeners.get(key) ?? [];
      list.push(cb);
      listeners.set(key, list);
    };
    const removeListener = (key: string, cb: Listener) => {
      const list = listeners.get(key);
      if (!list) return;
      listeners.set(
        key,
        list.filter((entry) => entry !== cb),
      );
    };
    const stderr = {
      readableEnded: false,
      on: (event: string, cb: Listener) => on(`stderr:${event}`, cb),
      once: (event: string, cb: Listener) => on(`stderr:${event}`, cb),
      removeListener: (event: string, cb: Listener) =>
        removeListener(`stderr:${event}`, cb),
    };
    const child = {
      stdout: {
        on: (event: string, cb: Listener) => on(`stdout:${event}`, cb),
        removeListener: (event: string, cb: Listener) =>
          removeListener(`stdout:${event}`, cb),
      },
      stderr,
      once: (event: string, cb: Listener) => on(event, cb),
      kill: vi.fn(),
      exitCode: null,
    } as unknown as ChildProcess;
    spawnMock.mockReturnValueOnce(child);

    const daemon = new QwenDaemonProcess();
    const oldListener = vi.fn();
    daemon.addExitListener(oldListener);

    const start = daemon.start('/cli.js', '/workspace-a');
    for (const cb of [...(listeners.get('stdout:data') ?? [])]) {
      cb(Buffer.from('qwen serve listening on http://127.0.0.1:4101\n'));
    }
    await start;

    // Exit fires while stderr is still open; a new listener registered after
    // exit (e.g., for a replacement daemon) must not receive the old crash.
    for (const cb of [...(listeners.get('exit') ?? [])]) {
      cb(1, null);
    }
    const newListener = vi.fn();
    daemon.addExitListener(newListener);

    stderr.readableEnded = true;
    for (const cb of [...(listeners.get('stderr:end') ?? [])]) {
      cb();
    }

    expect(oldListener).toHaveBeenCalledTimes(1);
    expect(newListener).not.toHaveBeenCalled();
  });
});

describe('QwenDaemonProcess runtime selection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('spawns the daemon with the resolved Node runtime', async () => {
    getCliNodeExecutableMock.mockReturnValueOnce('/usr/bin/node');
    const child = createFakeChild();
    spawnMock.mockReturnValueOnce(child.process);

    const daemon = new QwenDaemonProcess();
    await settle(daemon, child, '/workspace-a', 4101);

    expect(spawnMock.mock.calls.at(-1)?.[0]).toBe('/usr/bin/node');
    expect(getCliNodeExecutableMock).toHaveBeenLastCalledWith('/workspace-a');
    expect(spawnMock.mock.calls.at(-1)?.[2]).toMatchObject({
      cwd: '/workspace-a',
    });
  });
});
