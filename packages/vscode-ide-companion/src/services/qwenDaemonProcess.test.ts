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

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: spawnMock };
});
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

    childA.emitStderr('daemon ready on worker pool\n');
    expect(loggerMock.log).toHaveBeenCalledWith(
      '[QwenDaemon]',
      'daemon ready on worker pool',
    );
    expect(loggerMock.error).not.toHaveBeenCalled();

    childA.emitStderr(`OLD_PREFIX_${'x'.repeat(2500)}\n`);
    childA.emitStderr(`RETAINED_3KB_MARKER_${'y'.repeat(3000)}`);
    childA.emitStderr('\nFatal error: hook failed\n');
    childA.emitExit(1, null);

    expect(childA.listenerCount('stderr:data')).toBe(0);
    expect(loggerMock.error).toHaveBeenCalledWith(
      '[QwenDaemon]',
      'Fatal error: hook failed',
    );
    expect(onExit).toHaveBeenCalledWith({
      code: 1,
      signal: null,
      stderr: expect.stringContaining('Fatal error: hook failed'),
    });
    const reportedStderr = onExit.mock.calls[0]?.[0]?.stderr as string;
    expect(reportedStderr).toContain('RETAINED_3KB_MARKER_');
    expect(reportedStderr).not.toContain('OLD_PREFIX_');
    expect(Buffer.byteLength(reportedStderr, 'utf8')).toBeLessThanOrEqual(4096);
    expect(Buffer.byteLength(reportedStderr, 'utf8')).toBeGreaterThan(3000);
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
    const stderrText = [
      'Settings name 0.28 tools:',
      'hooks.PreToolUse[0].matcher: `run_shell_command` is a 0.28 tool name; use `Bash` instead.',
    ].join('\n');
    child.emitStderr(`${stderrText}\n`);
    child.emitExit(1, null);

    const error = await start.catch((err: unknown) => err);
    expect(error).toBeInstanceOf(QwenDaemonStartupError);
    const startupError = error as QwenDaemonStartupError;
    expect(startupError.code).toBe(1);
    expect(startupError.signal).toBeNull();
    expect(startupError.stderr).toBe(stderrText);
    expect(startupError.stderr).not.toContain('booting...');
    expect(startupError.message).toContain('code=1');
    expect(child.listenerCount('stdout:data')).toBe(0);
    expect(child.listenerCount('stderr:data')).toBe(0);
  });

  it('rejects as superseded when dispose() is called during pre-startup before exit', async () => {
    const child = createFakeChild();
    spawnMock.mockReturnValueOnce(child.process);

    const daemon = new QwenDaemonProcess();
    const start = daemon.start('/cli.js', '/workspace-a');
    daemon.dispose();
    child.emitExit(0, 'SIGTERM');

    const error = await start.catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(QwenDaemonStartupError);
    expect((error as Error).message).toContain('superseded during startup');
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

  function createDrainableChild() {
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
    const process = {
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
    return {
      process,
      emitStdout(text: string) {
        for (const cb of [...(listeners.get('stdout:data') ?? [])]) {
          cb(Buffer.from(text));
        }
      },
      emitStderr(text: string) {
        for (const cb of [...(listeners.get('stderr:data') ?? [])]) {
          cb(Buffer.from(text));
        }
      },
      emitStderrEnd() {
        stderr.readableEnded = true;
        for (const cb of [...(listeners.get('stderr:end') ?? [])]) {
          cb();
        }
      },
      emitExit(code: number | null, signal: NodeJS.Signals | null) {
        for (const cb of [...(listeners.get('exit') ?? [])]) {
          cb(code, signal);
        }
      },
      listenerCount(key: string) {
        return listeners.get(key)?.length ?? 0;
      },
    };
  }

  it('waits briefly for trailing stderr flush when exit fires before stderr end', async () => {
    const child = createDrainableChild();
    spawnMock.mockReturnValueOnce(child.process);

    const daemon = new QwenDaemonProcess();
    const start = daemon.start('/cli.js', '/workspace-a');

    // Simulate Node's exit-before-stderr-end ordering.
    child.emitExit(1, null);
    child.emitStderr('Late stderr: run_shell_command rejected\n');
    child.emitStderrEnd();

    const error = await start.catch((err: unknown) => err);
    expect(error).toBeInstanceOf(QwenDaemonStartupError);
    expect((error as QwenDaemonStartupError).stderr).toBe(
      'Late stderr: run_shell_command rejected',
    );
    expect((error as QwenDaemonStartupError).code).toBe(1);
  });

  it('rejects with QwenDaemonStartupError even if a late stdout listening banner arrives during exit drain', async () => {
    const child = createDrainableChild();
    spawnMock.mockReturnValueOnce(child.process);

    const daemon = new QwenDaemonProcess();
    const start = daemon.start('/cli.js', '/workspace-a');

    child.emitExit(1, null);
    expect(child.listenerCount('stdout:data')).toBe(0);
    child.emitStdout('qwen serve listening on http://127.0.0.1:4101\n');
    child.emitStderr('crash right after banner\n');
    child.emitStderrEnd();

    const error = await start.catch((err: unknown) => err);
    expect(error).toBeInstanceOf(QwenDaemonStartupError);
    expect((error as QwenDaemonStartupError).stderr).toBe(
      'crash right after banner',
    );
  });

  it('settles pre-startup and post-startup drains via the 100ms grace timer when stderr never ends', async () => {
    vi.useFakeTimers();
    try {
      const childA = createDrainableChild();
      const childB = createDrainableChild();
      spawnMock
        .mockReturnValueOnce(childA.process)
        .mockReturnValueOnce(childB.process);

      const daemon = new QwenDaemonProcess();
      const startA = daemon.start('/cli.js', '/workspace-a');
      void startA.catch(() => {});
      childA.emitStderr('stuck stderr before startup\n');
      childA.emitExit(1, null);

      await vi.advanceTimersByTimeAsync(100);
      const errA = await startA.catch((err: unknown) => err);
      expect(errA).toBeInstanceOf(QwenDaemonStartupError);
      expect((errA as QwenDaemonStartupError).stderr).toBe(
        'stuck stderr before startup',
      );

      const onExit = vi.fn();
      daemon.addExitListener(onExit);
      const startB = daemon.start('/cli.js', '/workspace-a');
      childB.emitStdout('qwen serve listening on http://127.0.0.1:4102\n');
      await startB;

      childB.emitStderr('stuck stderr after startup\n');
      childB.emitExit(1, null);
      expect(onExit).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(100);
      expect(onExit).toHaveBeenCalledTimes(1);
      expect(onExit).toHaveBeenCalledWith({
        code: 1,
        signal: null,
        stderr: 'stuck stderr after startup',
      });
    } finally {
      vi.useRealTimers();
    }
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

  it('defers post-startup exit notification until stderr ends, includes late stderr, and ignores listeners added or disposed during drain', async () => {
    const child = createDrainableChild();
    spawnMock.mockReturnValueOnce(child.process);

    const daemon = new QwenDaemonProcess();
    const keptListener = vi.fn();
    const disposedDuringDrain = vi.fn();
    daemon.addExitListener(keptListener);
    const disposedHandle = daemon.addExitListener(disposedDuringDrain);

    const start = daemon.start('/cli.js', '/workspace-a');
    child.emitStdout('qwen serve listening on http://127.0.0.1:4101\n');
    await start;

    child.emitExit(1, null);
    // Deferred until stderr ends.
    expect(keptListener).not.toHaveBeenCalled();

    const addedAfterExit = vi.fn();
    daemon.addExitListener(addedAfterExit);
    disposedHandle.dispose();
    child.emitStderr('late crash line after exit\n');
    child.emitStderrEnd();

    expect(keptListener).toHaveBeenCalledTimes(1);
    expect(keptListener).toHaveBeenCalledWith({
      code: 1,
      signal: null,
      stderr: 'late crash line after exit',
    });
    expect(addedAfterExit).not.toHaveBeenCalled();
    expect(disposedDuringDrain).not.toHaveBeenCalled();
  });

  it('suppresses post-startup exit notification if dispose() runs during stderr drain', async () => {
    const child = createDrainableChild();
    spawnMock.mockReturnValueOnce(child.process);

    const daemon = new QwenDaemonProcess();
    const onExit = vi.fn();
    daemon.addExitListener(onExit);

    const start = daemon.start('/cli.js', '/workspace-a');
    child.emitStdout('qwen serve listening on http://127.0.0.1:4101\n');
    await start;

    child.emitExit(1, null);
    daemon.dispose();
    child.emitStderrEnd();

    expect(onExit).not.toHaveBeenCalled();
  });

  it('still notifies daemon A exit listeners if replacement daemon B fails fast during A stderr drain', async () => {
    const childA = createDrainableChild();
    const childB = createFakeChild();
    spawnMock
      .mockReturnValueOnce(childA.process)
      .mockReturnValueOnce(childB.process);

    const daemon = new QwenDaemonProcess();
    const onExitA = vi.fn();
    daemon.addExitListener(onExitA);

    const startA = daemon.start('/cli.js', '/workspace-a');
    childA.emitStdout('qwen serve listening on http://127.0.0.1:4101\n');
    await startA;

    // Daemon A crashes and enters drain.
    childA.emitExit(1, null);
    childA.emitStderr('daemon A fatal stderr\n');

    // During A's drain, another host starts replacement B which fails immediately.
    const startB = daemon.start('/cli.js', '/workspace-a');
    childB.emitStderr('daemon B startup failed\n');
    childB.emitExit(1, null);
    await expect(startB).rejects.toBeInstanceOf(QwenDaemonStartupError);

    // Daemon A finishes draining and must still notify its listeners.
    childA.emitStderrEnd();
    expect(onExitA).toHaveBeenCalledTimes(1);
    expect(onExitA).toHaveBeenCalledWith({
      code: 1,
      signal: null,
      stderr: 'daemon A fatal stderr',
    });
  });

  it('still notifies daemon A exit listeners if another host switches workspaces during A stderr drain', async () => {
    const childA = createDrainableChild();
    const childB = createDrainableChild();
    const childC = createFakeChild();
    spawnMock
      .mockReturnValueOnce(childA.process)
      .mockReturnValueOnce(childB.process)
      .mockReturnValueOnce(childC.process);

    const daemon = new QwenDaemonProcess();
    const onExitA = vi.fn();
    daemon.addExitListener(onExitA);

    const startA = daemon.start('/cli.js', '/workspace-a');
    childA.emitStdout('qwen serve listening on http://127.0.0.1:4101\n');
    await startA;

    // Daemon A crashes and enters stderr drain.
    childA.emitExit(1, null);
    childA.emitStderr('daemon A workspace-switch crash\n');

    // Replacement B boots on workspace-a, then another host switches to workspace-b
    // while A's stderr pipe is still draining.
    const startB = daemon.start('/cli.js', '/workspace-a');
    childB.emitStdout('qwen serve listening on http://127.0.0.1:4102\n');
    await startB;

    const startC = daemon.start('/cli.js', '/workspace-b');
    childC.emitStdout('qwen serve listening on http://127.0.0.1:4103\n');
    await startC;

    // Finishing A's drain must still notify A's exit listener.
    childA.emitStderrEnd();
    expect(onExitA).toHaveBeenCalledTimes(1);
    expect(onExitA).toHaveBeenCalledWith({
      code: 1,
      signal: null,
      stderr: 'daemon A workspace-switch crash',
    });
  });

  it('keeps successor stderr listener detachable when superseded daemon exits during startup', async () => {
    const childA = createDrainableChild();
    const childB = createDrainableChild();
    spawnMock
      .mockReturnValueOnce(childA.process)
      .mockReturnValueOnce(childB.process);

    const daemon = new QwenDaemonProcess();
    const startA = daemon.start('/cli.js', '/workspace-a');
    void startA.catch(() => {});

    // Switch workspaces before daemon A emits its listening URL.
    const startB = daemon.start('/cli.js', '/workspace-b');

    // Superseded daemon A exits; its cleanup must not clear daemon B's
    // detachStderrListener slot.
    childA.emitExit(null, 'SIGTERM');
    childA.emitStderrEnd();

    const errA = await startA.catch((err: unknown) => err);
    expect(errA).toBeInstanceOf(Error);
    expect(errA).not.toBeInstanceOf(QwenDaemonStartupError);
    expect((errA as Error).message).toContain('superseded during startup');

    childB.emitStdout('qwen serve listening on http://127.0.0.1:4102\n');
    await expect(startB).resolves.toMatchObject({
      baseUrl: 'http://127.0.0.1:4102',
    });
    expect(childB.listenerCount('stderr:data')).toBe(1);

    daemon.dispose();
    expect(childB.listenerCount('stderr:data')).toBe(0);
  });

  it('line-buffers and redacts daemon stderr chunks before forwarding to logger', async () => {
    const child = createDrainableChild();
    spawnMock.mockReturnValueOnce(child.process);

    const daemon = new QwenDaemonProcess();
    const startPromise = daemon.start('/cli.js', '/workspace-a');
    child.emitStdout('qwen serve listening on http://127.0.0.1:4101\n');
    await startPromise;

    // Split a credential across two data chunks and include ANSI/bidi escapes.
    child.emitStderr('\u001b[31mAuthorization: Bearer sec');
    expect(loggerMock.log).not.toHaveBeenCalled();
    expect(loggerMock.error).not.toHaveBeenCalled();

    child.emitStderr('ret123456\u001b[0m\u202e\n');
    expect(loggerMock.log).toHaveBeenCalledWith(
      '[QwenDaemon]',
      'Authorization: <redacted>',
    );

    // An unterminated trailing line is flushed on exit drain.
    child.emitStderr('Error: trailing without newline');
    child.emitExit(1, null);
    child.emitStderrEnd();

    expect(loggerMock.error).toHaveBeenCalledWith(
      '[QwenDaemon]',
      'Error: trailing without newline',
    );
    const allLoggedArgs = [
      ...loggerMock.log.mock.calls.flat(),
      ...loggerMock.error.mock.calls.flat(),
    ].join('\n');
    expect(allLoggedArgs).not.toContain('ret123456');
    expect(allLoggedArgs).not.toContain('\u001b');
    expect(allLoggedArgs).not.toContain('\u202e');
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
