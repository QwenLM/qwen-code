/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { readWasmPDF } from './pdfWasm.js';
import { runLogger } from './runLogger.js';
import type { PDFMetrics } from './pdfMetrics.js';
import { PDFReadError } from './pdfTypes.js';

const state = vi.hoisted(() => ({
  child: undefined as unknown,
  outputDir: '',
  startupError: undefined as Error | undefined,
}));
vi.mock('node:child_process', () => ({
  spawn: () => {
    if (state.startupError) throw state.startupError;
    const child = Object.assign(new EventEmitter(), {
      pid: 17,
      exitCode: null,
      signalCode: null,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(() => true),
    });
    child.stdin.on('data', (chunk) => {
      state.outputDir = JSON.parse(String(chunk)).outputDir;
    });
    state.child = child;
    return child;
  },
}));
type FakeChild = EventEmitter & {
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  stdout: PassThrough;
  kill: ReturnType<typeof vi.fn>;
};
afterEach(async () => {
  vi.restoreAllMocks();
  if (state.outputDir)
    await fs.rm(state.outputDir, { recursive: true, force: true });
  state.child = undefined;
  state.outputDir = '';
  state.startupError = undefined;
});

it('waits for close before returning cancellation and records cleanup failure', async () => {
  const warn = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
  const controller = new AbortController();
  let settled = false;
  const metrics: PDFMetrics = {};
  const pending = readWasmPDF(
    { filePath: '/test.pdf', mode: 'text' },
    controller.signal,
    undefined,
    metrics,
  ).catch((error) => {
    settled = true;
    return error;
  });
  await vi.waitFor(() => expect(state.child).toBeDefined());
  const child = state.child as FakeChild;
  controller.abort(new Error('user cancelled'));
  await Promise.resolve();
  expect(settled).toBe(false);
  expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  vi.spyOn(fs, 'rm').mockRejectedValueOnce(new Error('cleanup failed'));
  child.emit('error', new Error('kill failure'));
  child.emit('close', null, 'SIGKILL');
  expect(await pending).toMatchObject({ message: 'user cancelled' });
  expect(metrics.cleanupFailed).toBe(true);
  expect(metrics.abortToCloseMs).toBeGreaterThanOrEqual(0);
  expect(metrics.processMs).toBeGreaterThanOrEqual(metrics.abortToCloseMs!);
  expect(metrics.compileMs).toBeUndefined();
  expect(warn).toHaveBeenCalledWith(
    'PDF subprocess error.',
    expect.objectContaining({ pid: 17 }),
  );
  expect(warn).toHaveBeenCalledWith(
    expect.stringContaining('cleanup failed'),
    expect.anything(),
  );
});

it.each(['pdf-error', 'process-error', 'success'] as const)(
  'preserves primary outcome when cleanup fails: %s',
  async (scenario) => {
    vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
    const metrics: PDFMetrics = {};
    const pending = readWasmPDF(
      { filePath: '/test.pdf', mode: 'text' },
      new AbortController().signal,
      undefined,
      metrics,
    ).catch((error) => error);
    await vi.waitFor(() => expect(state.child).toBeDefined());
    const child = state.child as FakeChild;
    const processError = new Error('process failed');
    const cleanupError = new Error('cleanup failed');
    if (scenario === 'pdf-error')
      child.stdout.write(
        JSON.stringify({
          error: { reason: 'password_protected', message: 'Password required' },
        }),
      );
    else if (scenario === 'process-error') child.emit('error', processError);
    else
      child.stdout.write(
        JSON.stringify({ result: { type: 'reference', pageCount: 30 } }),
      );
    vi.spyOn(fs, 'rm').mockRejectedValueOnce(cleanupError);
    child.emit('close', scenario === 'success' ? 0 : 1, null);
    const result = await pending;
    expect(metrics.cleanupFailed).toBe(true);
    expect(metrics.stage).toBe(
      scenario === 'success' ? 'cleanup' : 'process_result',
    );
    if (scenario === 'pdf-error') {
      expect(result).toBeInstanceOf(PDFReadError);
      expect(result.reason).toBe('password_protected');
    } else
      expect(result).toBe(
        scenario === 'process-error' ? processError : cleanupError,
      );
  },
);

it('preserves startup error when directory cleanup fails', async () => {
  const warn = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
  const startupError = new Error('spawn failed');
  state.startupError = startupError;
  const directory = await fs.mkdtemp('/tmp/pdf-startup-test-');
  state.outputDir = directory;
  vi.spyOn(fs, 'mkdtemp').mockResolvedValueOnce(directory);
  vi.spyOn(fs, 'rm').mockRejectedValueOnce(new Error('cleanup failed'));
  await expect(
    readWasmPDF(
      { filePath: '/test.pdf', mode: 'text' },
      new AbortController().signal,
    ),
  ).rejects.toBe(startupError);
  expect(warn).toHaveBeenCalledWith(
    expect.stringContaining('cleanup failed'),
    expect.anything(),
  );
});

it('records a failed kill without replacing the cancellation reason', async () => {
  const controller = new AbortController();
  const metrics: PDFMetrics = {};
  const reason = new Error('cancel');
  const pending = readWasmPDF(
    { filePath: '/test.pdf', mode: 'text' },
    controller.signal,
    undefined,
    metrics,
  ).catch((error) => error);
  await vi.waitFor(() => expect(state.child).toBeDefined());
  const child = state.child as FakeChild;
  child.kill.mockReturnValueOnce(false);
  controller.abort(reason);
  child.emit('close', 0, null);
  expect(await pending).toBe(reason);
  expect(metrics.killFailed).toBe(true);
  expect(metrics.abortToCloseMs).toBeGreaterThanOrEqual(0);
});

it.each([
  { exitCode: 0, signalCode: null },
  { exitCode: 1, signalCode: null },
  { exitCode: null, signalCode: 'SIGKILL' as const },
])(
  'does not report kill failure after exit but still waits for close: %j',
  async ({ exitCode, signalCode }) => {
    const controller = new AbortController();
    const metrics: PDFMetrics = {};
    const reason = new Error('cancel after exit');
    let settled = false;
    const pending = readWasmPDF(
      { filePath: '/test.pdf', mode: 'text' },
      controller.signal,
      undefined,
      metrics,
    ).catch((error) => {
      settled = true;
      return error;
    });
    await vi.waitFor(() => expect(state.child).toBeDefined());
    const child = state.child as FakeChild;
    child.exitCode = exitCode;
    child.signalCode = signalCode;
    child.kill.mockReturnValue(false);
    child.emit('exit', exitCode, signalCode);
    controller.abort(reason);
    await Promise.resolve();
    expect(child.kill).not.toHaveBeenCalled();
    expect(settled).toBe(false);
    await fs.access(state.outputDir);
    child.emit('close', exitCode, signalCode);
    expect(await pending).toBe(reason);
    expect(metrics.killFailed).toBeUndefined();
    expect(metrics.abortToCloseMs).toBeGreaterThanOrEqual(0);
    await expect(fs.access(state.outputDir)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  },
);
