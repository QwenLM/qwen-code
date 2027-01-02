/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  installAcpSignalHandlers,
  snapshotSignalListeners,
  type ProcessSignalTarget,
} from './acp-signal-handler.js';

function createFakeProcess() {
  const emitter = new EventEmitter();
  const exit = vi.fn();
  const operations: string[] = [];
  const proc: ProcessSignalTarget = {
    listeners: (signal: NodeJS.Signals) =>
      emitter.listeners(signal) as NodeJS.SignalsListener[],
    on: (signal, listener) => {
      operations.push(`on:${signal}`);
      emitter.on(signal, listener);
      return proc;
    },
    off: (signal, listener) => {
      operations.push(`off:${signal}`);
      emitter.off(signal, listener);
      return proc;
    },
    exit,
  };
  return { emitter, exit, operations, proc };
}

describe('installAcpSignalHandlers', () => {
  it('replaces harness SIGTERM/SIGINT listeners while preserving signal-exit', async () => {
    const { emitter, operations, proc } = createFakeProcess();
    const preExisting = vi.fn();
    emitter.on('SIGTERM', preExisting);
    const before = snapshotSignalListeners(proc);

    // Simulate harness setupSignalHandlers(): onExit(() => {}) + process.on(...)
    const signalExitTerm = vi.fn();
    const signalExitInt = vi.fn();
    const harnessTerm = vi.fn();
    const harnessInt = vi.fn();
    emitter.on('SIGTERM', signalExitTerm);
    emitter.on('SIGTERM', harnessTerm);
    emitter.on('SIGINT', signalExitInt);
    emitter.on('SIGINT', harnessInt);

    const exitCli = vi.fn(async () => {});
    const restore = installAcpSignalHandlers({ before, exitCli, proc });

    // Registers the replacement before removing the harness listener so the
    // listener count never drops to zero.
    expect(operations).toEqual([
      'on:SIGTERM',
      'off:SIGTERM',
      'on:SIGINT',
      'off:SIGINT',
    ]);
    expect(proc.listeners('SIGTERM')).toContain(preExisting);
    expect(proc.listeners('SIGTERM')).toContain(signalExitTerm);
    expect(proc.listeners('SIGTERM')).not.toContain(harnessTerm);
    expect(proc.listeners('SIGINT')).toContain(signalExitInt);
    expect(proc.listeners('SIGINT')).not.toContain(harnessInt);

    emitter.emit('SIGTERM');
    emitter.emit('SIGTERM');
    emitter.emit('SIGINT');

    expect(harnessTerm).not.toHaveBeenCalled();
    expect(harnessInt).not.toHaveBeenCalled();
    expect(signalExitTerm).toHaveBeenCalledTimes(2);
    expect(exitCli).toHaveBeenCalledOnce();
    expect(exitCli).toHaveBeenCalledWith(0);

    restore();
    expect(proc.listeners('SIGTERM')).toEqual([
      preExisting,
      signalExitTerm,
      harnessTerm,
    ]);
    expect(proc.listeners('SIGINT')).toEqual([signalExitInt, harnessInt]);
  });

  it('handles SIGINT cleanly when no prior listeners were registered', () => {
    const { emitter, operations, proc } = createFakeProcess();
    const before = snapshotSignalListeners(proc);
    const harnessInt = vi.fn();
    emitter.on('SIGINT', harnessInt);

    const exitCli = vi.fn(async () => {});
    const restore = installAcpSignalHandlers({ before, exitCli, proc });

    emitter.emit('SIGINT');

    expect(harnessInt).not.toHaveBeenCalled();
    expect(exitCli).toHaveBeenCalledOnce();
    expect(exitCli).toHaveBeenCalledWith(0);

    operations.length = 0;
    restore();
    expect(proc.listeners('SIGINT')).toEqual([harnessInt]);
    expect(proc.listeners('SIGTERM')).toEqual([]);
    expect(operations).toEqual(['off:SIGTERM', 'on:SIGINT', 'off:SIGINT']);
  });

  it('falls back to proc.exit(1) if exitCli rejects', async () => {
    const { emitter, exit, proc } = createFakeProcess();
    const before = snapshotSignalListeners(proc);
    const exitCli = vi.fn(async () => {
      throw new Error('cleanup failed');
    });
    installAcpSignalHandlers({ before, exitCli, proc });

    emitter.emit('SIGTERM');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
  });
});
