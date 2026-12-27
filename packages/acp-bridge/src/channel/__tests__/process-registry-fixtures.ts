/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { type ChildProcess, execFile, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, vi } from 'vitest';

const mockExecFile = vi.hoisted(() => vi.fn());
const mockSpawnSync = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: mockExecFile,
    spawnSync: mockSpawnSync,
  };
});
// These tests use synthetic PIDs. Never run real process-tree commands.
if (
  !Object.is(execFile, mockExecFile) ||
  !Object.is(spawnSync, mockSpawnSync)
) {
  throw new Error('Process registry test mocks were not installed');
}
export { mockExecFile, mockSpawnSync };

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
export const TASKKILL = `${process.env['SystemRoot'] || 'C:\\Windows'}\\System32\\taskkill.exe`;

export type StringExecCallback = (
  error: Error | null,
  stdout: string,
  stderr: string,
) => void;

export function fakeChild(pid: number | undefined): ChildProcess {
  return Object.assign(new EventEmitter(), {
    pid,
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => true),
  }) as unknown as ChildProcess;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  mockExecFile.mockReset();
  mockSpawnSync.mockReset();
  Object.defineProperty(process, 'platform', originalPlatform);
});

export function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', {
    configurable: true,
    enumerable: true,
    value: platform,
  });
}

export function setAsyncProcessTable(stdout: string): void {
  mockExecFile.mockImplementation((...args: unknown[]) => {
    const callback = args[3] as StringExecCallback;
    callback(null, stdout, '');
    return new EventEmitter();
  });
}

export function setSyncProcessTable(stdout: string): void {
  mockSpawnSync.mockReturnValue({
    error: undefined,
    status: 0,
    stderr: '',
    stdout,
  });
}

export function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

export function mockGroupKills(
  aliveGroups: Set<number>,
  onSignal: (group: number, signal?: NodeJS.Signals | number) => void,
) {
  return vi.spyOn(process, 'kill').mockImplementation(((
    pid: number,
    signal?: NodeJS.Signals | number,
  ) => {
    const group = -pid;
    if (signal === 0) {
      if (!aliveGroups.has(group)) throw errno('ESRCH');
      return true;
    }
    onSignal(group, signal);
    return true;
  }) as typeof process.kill);
}
