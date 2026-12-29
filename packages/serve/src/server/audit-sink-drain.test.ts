/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { AccessAuditRecord } from './access-audit.js';

const state = vi.hoisted(() => ({
  stalled: false,
  stallOnOpenCall: undefined as number | undefined,
  openCalls: 0,
  onOpen: undefined as (() => void) | undefined,
  rejectOpen: undefined as ((error: Error) => void) | undefined,
  stalledMkdir: false,
  mkdirCalls: 0,
  onMkdir: undefined as (() => void) | undefined,
  releaseMkdir: undefined as (() => Promise<void>) | undefined,
  stallLstatPath: undefined as string | undefined,
  onLstat: undefined as (() => void) | undefined,
  releaseLstat: undefined as (() => Promise<unknown>) | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: (...args: Parameters<typeof actual.open>) => {
      state.openCalls++;
      if (!state.stalled && state.openCalls !== state.stallOnOpenCall)
        return actual.open(...args);
      state.onOpen?.();
      return new Promise((_, reject) => {
        state.rejectOpen = reject;
      });
    },
    mkdir: (...args: Parameters<typeof actual.mkdir>) => {
      state.mkdirCalls++;
      if (!state.stalledMkdir) return actual.mkdir(...args);
      state.onMkdir?.();
      return new Promise<void>((resolve, reject) => {
        state.releaseMkdir = () =>
          actual.mkdir(...args).then(
            () => resolve(),
            (error) => reject(error),
          );
      });
    },
    lstat: ((path: string) => {
      if (state.stallLstatPath === path) {
        state.onLstat?.();
        return new Promise((resolve, reject) => {
          state.releaseLstat = () => actual.lstat(path).then(resolve, reject);
        });
      }
      return actual.lstat(path);
    }) as typeof actual.lstat,
  };
});

const { createAccessAuditSink } = await import('./audit-sink.js');

const record: AccessAuditRecord = {
  kind: 'http_request',
  timestamp: '2026-01-01T00:00:00Z',
  requestId: 'stalled-1',
  transport: 'http',
  method: 'GET',
  route: '/',
  status: 200,
  durationMs: 1,
  outcome: 'allowed',
};

afterEach(() => {
  state.stalled = false;
  state.stallOnOpenCall = undefined;
  state.openCalls = 0;
  state.onOpen = undefined;
  state.rejectOpen = undefined;
  state.stalledMkdir = false;
  state.mkdirCalls = 0;
  state.onMkdir = undefined;
  state.releaseMkdir = undefined;
  state.stallLstatPath = undefined;
  state.onLstat = undefined;
  state.releaseLstat = undefined;
  vi.useRealTimers();
});

it('bounds close to 250 ms and accounts abandoned queued records once', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'audit-sink-drain-'));
  try {
    state.stalled = true;
    const openReached = new Promise<void>((resolve) => {
      state.onOpen = resolve;
    });
    const stderr = vi.fn();
    const sink = createAccessAuditSink(join(directory, 'daemon.log'), {
      stderr,
    });
    const second: AccessAuditRecord = { ...record, requestId: 'stalled-2' };
    const expectedBytes =
      Buffer.byteLength(`${JSON.stringify(record)}\n`) +
      Buffer.byteLength(`${JSON.stringify(second)}\n`);

    sink.write(record);
    sink.write(second);
    await openReached;

    vi.useFakeTimers();
    let settled = false;
    const closing = sink.close().then(() => {
      settled = true;
    });
    const secondClose = sink.close();

    await vi.advanceTimersByTimeAsync(249);
    expect(settled).toBe(false);
    expect(sink.getStatus().droppedRecords).toBe(0);

    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([closing, secondClose]);
    expect(settled).toBe(true);
    expect(sink.getStatus().droppedRecords).toBe(2);
    expect(stderr).toHaveBeenCalledOnce();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining(
        `close timed out; dropped 2 records (${expectedBytes} bytes)`,
      ),
    );

    let repeatedSettled = false;
    void sink.close().then(() => {
      repeatedSettled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(repeatedSettled).toBe(true);

    // A late failure from the abandoned in-flight open must not double-drop
    // or start appending the queued second record.
    vi.useRealTimers();
    state.rejectOpen?.(new Error('late EIO'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    await sink.close();
    expect(sink.getStatus().droppedRecords).toBe(2);
    expect(state.openCalls).toBe(1);
  } finally {
    vi.useRealTimers();
    await rm(directory, { recursive: true, force: true });
  }
});

it('counts only records still pending when close times out after a successful append', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'audit-sink-drain-partial-'));
  try {
    state.stallOnOpenCall = 2;
    const openReached = new Promise<void>((resolve) => {
      state.onOpen = resolve;
    });
    const stderr = vi.fn();
    const sink = createAccessAuditSink(join(directory, 'daemon.log'), {
      stderr,
    });
    const second: AccessAuditRecord = { ...record, requestId: 'stalled-2' };
    const secondBytes = Buffer.byteLength(`${JSON.stringify(second)}\n`);

    sink.write(record);
    sink.write(second);
    await openReached;

    vi.useFakeTimers();
    const closing = sink.close();
    await vi.advanceTimersByTimeAsync(250);
    await closing;
    expect(sink.getStatus().droppedRecords).toBe(1);
    expect(stderr).toHaveBeenCalledOnce();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining(
        `close timed out; dropped 1 records (${secondBytes} bytes)`,
      ),
    );
  } finally {
    vi.useRealTimers();
    await rm(directory, { recursive: true, force: true });
  }
});

it('stops before appending when close abandons a sink still initializing', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'audit-sink-init-drain-'));
  try {
    state.stalledMkdir = true;
    const mkdirReached = new Promise<void>((resolve) => {
      state.onMkdir = resolve;
    });
    const stderr = vi.fn();
    const sink = createAccessAuditSink(
      join(directory, 'nested', 'daemon.log'),
      { stderr },
    );
    sink.write(record);
    await mkdirReached;

    vi.useFakeTimers();
    const closing = sink.close();
    await vi.advanceTimersByTimeAsync(250);
    await closing;
    expect(sink.getStatus().droppedRecords).toBe(1);
    expect(stderr).toHaveBeenCalledOnce();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('close timed out; dropped 1 records'),
    );

    vi.useRealTimers();
    await state.releaseMkdir?.();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(state.openCalls).toBe(0);
    expect(state.mkdirCalls).toBe(1);
    expect(sink.getStatus().droppedRecords).toBe(1);
  } finally {
    vi.useRealTimers();
    await rm(directory, { recursive: true, force: true });
  }
});

it('does not create the fallback run directory when close abandons a sink still initializing', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'audit-sink-fallback-init-'));
  try {
    state.stalledMkdir = true;
    const mkdirReached = new Promise<void>((resolve) => {
      state.onMkdir = resolve;
    });
    const stderr = vi.fn();
    const sink = createAccessAuditSink(
      join(directory, 'daemon', 'runs', 'run-abc', 'daemon.log'),
      { stderr },
    );
    sink.write(record);
    await mkdirReached;

    vi.useFakeTimers();
    const closing = sink.close();
    await vi.advanceTimersByTimeAsync(250);
    await closing;
    expect(sink.getStatus().droppedRecords).toBe(1);
    expect(stderr).toHaveBeenCalledOnce();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('close timed out; dropped 1 records'),
    );

    vi.useRealTimers();
    await state.releaseMkdir?.();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(state.mkdirCalls).toBe(1);
    expect(state.openCalls).toBe(0);
    expect(await readdir(join(directory, 'daemon', 'audits'))).toEqual([]);
    expect(sink.getStatus().droppedRecords).toBe(1);
  } finally {
    vi.useRealTimers();
    await rm(directory, { recursive: true, force: true });
  }
});

it('does not start a child mkdir when close abandons a sink during the child lstat', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'audit-sink-lstat-init-'));
  try {
    const auditsDir = join(directory, 'daemon', 'audits');
    await mkdir(auditsDir, { recursive: true });
    state.mkdirCalls = 0;
    state.stallLstatPath = join(auditsDir, 'run-abc');
    const lstatReached = new Promise<void>((resolve) => {
      state.onLstat = resolve;
    });
    const stderr = vi.fn();
    const sink = createAccessAuditSink(
      join(directory, 'daemon', 'runs', 'run-abc', 'daemon.log'),
      { stderr },
    );
    sink.write(record);
    await lstatReached;

    vi.useFakeTimers();
    const closing = sink.close();
    await vi.advanceTimersByTimeAsync(250);
    await closing;
    expect(sink.getStatus().droppedRecords).toBe(1);
    expect(stderr).toHaveBeenCalledOnce();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('close timed out; dropped 1 records'),
    );

    vi.useRealTimers();
    await state.releaseLstat?.();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(state.mkdirCalls).toBe(0);
    expect(state.openCalls).toBe(0);
    expect(await readdir(auditsDir)).toEqual([]);
    expect(sink.getStatus().droppedRecords).toBe(1);
  } finally {
    vi.useRealTimers();
    await rm(directory, { recursive: true, force: true });
  }
});

it('reports close-timeout drops even within the warning cooldown window', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'audit-sink-drain-warn-'));
  try {
    state.stalled = true;
    const openReached = new Promise<void>((resolve) => {
      state.onOpen = resolve;
    });
    const stderr = vi.fn();
    const recordBytes = Buffer.byteLength(`${JSON.stringify(record)}\n`);
    const sink = createAccessAuditSink(join(directory, 'daemon.log'), {
      maxPendingBytes: recordBytes,
      stderr,
    });
    sink.write(record);
    sink.write(record);
    await openReached;
    expect(stderr).toHaveBeenCalledOnce();
    expect(sink.getStatus().droppedRecords).toBe(1);

    vi.useFakeTimers();
    const closing = sink.close();
    await vi.advanceTimersByTimeAsync(250);
    await closing;
    expect(sink.getStatus().droppedRecords).toBe(2);
    expect(stderr).toHaveBeenCalledTimes(2);
    expect(stderr).toHaveBeenLastCalledWith(
      expect.stringContaining(
        `close timed out; dropped 2 records (${2 * recordBytes} bytes)`,
      ),
    );
  } finally {
    vi.useRealTimers();
    await rm(directory, { recursive: true, force: true });
  }
});
