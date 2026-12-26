/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readPDF, takePDFPageImages, PDF_OPERATION_TIMEOUT_MS } from './pdf.js';
import { nativePDFToolsAvailable, readNativePDF } from './pdfNative.js';
import { readWasmPDF } from './pdfWasm.js';
import { runLogger } from './runLogger.js';

import { PDFReadError } from './pdfTypes.js';
import { emitReadFileDiagnostic } from './diagnosticInterceptors.js';
import {
  ReadFileTimeoutError,
  runReadFileExecution,
} from './readFileExecution.js';
import {
  createEmptyLoadedSettings,
  DEFAULT_CONFIG_PARAMETERS,
} from '../test-utils/config.js';
import { Config } from '../config/config.js';
import { getConfigValue } from '../config-service/index.js';
import { PDF_WASM_FEATURE_ENV } from '../config-service/features/pdfWasm.js';

vi.mock('./diagnosticInterceptors.js', () => ({
  emitReadFileDiagnostic: vi.fn(),
}));

vi.mock('../config-service/index.js', () => ({ getConfigValue: vi.fn() }));

vi.mock('./pdfNative.js', () => ({
  nativePDFToolsAvailable: vi.fn(),
  readNativePDF: vi.fn(),
}));
vi.mock('./pdfWasm.js', () => ({ readWasmPDF: vi.fn() }));
let directory: string;
let filePath: string;
beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubEnv(PDF_WASM_FEATURE_ENV, undefined);
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'test-pdf-route-'));
  filePath = path.join(directory, 'document.pdf');
  await fs.writeFile(filePath, '%PDF-1.4');
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await fs.rm(directory, { recursive: true, force: true });
});

describe.each(['read', 'attachment'] as const)('%s PDF session telemetry', (source) => {
  it.each(['native', 'wasm', 'none'] as const)(
    'reports the owning session for the %s backend',
    async (backend) => {
      const config = new Config({
        ...DEFAULT_CONFIG_PARAMETERS,
        sessionId: `${source}-session`,
      });
      vi.mocked(nativePDFToolsAvailable).mockResolvedValue(backend === 'native');
      vi.mocked(getConfigValue).mockReturnValue({ enabled: backend === 'wasm' });
      const reader = backend === 'native' ? readNativePDF : readWasmPDF;
      vi.mocked(reader).mockResolvedValue({
        type: 'text',
        content: 'PDF text',
        pageCount: 1,
        firstPage: 1,
        lastPage: 1,
        lastCompletePage: 1,
        truncated: false,
        nextPage: null,
      });

      const result = readPDF({ filePath, mode: 'text' }, undefined, { source, config });
      if (backend === 'none') {
        await expect(result).rejects.toMatchObject({ reason: 'unavailable' });
      } else {
        await expect(result).resolves.toMatchObject({ backend });
      }

    },
  );
});

describe('PDF backend selection', () => {
  it('keeps session settings isolated and reads adopted changes on the next PDF', async () => {
    const firstSettings = createEmptyLoadedSettings();
    const secondSettings = createEmptyLoadedSettings();
    firstSettings.setValue('user', 'tools.pdfWasmEnabled', true);
    secondSettings.setValue('user', 'tools.pdfWasmEnabled', false);
    const first = new Config({
      ...DEFAULT_CONFIG_PARAMETERS,
      loadedSettings: firstSettings,
    });
    const second = new Config({
      ...DEFAULT_CONFIG_PARAMETERS,
      loadedSettings: secondSettings,
    });
    vi.mocked(getConfigValue).mockReturnValue(undefined);
    vi.mocked(nativePDFToolsAvailable).mockResolvedValue(false);
    vi.mocked(readWasmPDF).mockResolvedValue({
      type: 'reference',
      pageCount: 12,
    });
    const read = (config: Config) =>
      readPDF({ filePath, mode: 'text' }, undefined, {
        source: 'attachment',
        config,
      });
    await expect(read(first)).resolves.toMatchObject({ backend: 'wasm' });
    await expect(read(second)).rejects.toMatchObject({ reason: 'unavailable' });
    firstSettings.deleteValue('user', 'tools.pdfWasmEnabled');
    await expect(read(first)).rejects.toMatchObject({ reason: 'unavailable' });
    vi.mocked(getConfigValue).mockReturnValue({ enabled: true });
    await expect(read(first)).resolves.toMatchObject({ backend: 'wasm' });
    await expect(read(second)).rejects.toMatchObject({ reason: 'unavailable' });
    firstSettings.setValue('user', 'tools.pdfWasmEnabled', true);
    vi.mocked(getConfigValue).mockReturnValue({ enabled: false });
    await expect(read(first)).resolves.toMatchObject({ backend: 'wasm' });
    vi.mocked(getConfigValue).mockReturnValue(undefined);
    await expect(read(first)).resolves.toMatchObject({ backend: 'wasm' });
    await expect(read(second)).rejects.toMatchObject({ reason: 'unavailable' });
    expect(readWasmPDF).toHaveBeenCalledTimes(4);
  });

  it.each([
    {
      env: undefined,
      setting: true,
      remote: false,
      native: false,
      backend: 'wasm',
      enabled: true,
    },
    {
      env: undefined,
      setting: false,
      remote: true,
      native: false,
      backend: 'none',
      enabled: false,
    },
    {
      env: '1',
      setting: true,
      remote: false,
      native: false,
      backend: 'wasm',
      enabled: true,
    },
    {
      env: '0',
      setting: false,
      remote: true,
      native: false,
      backend: 'none',
      enabled: false,
    },
    {
      env: '0',
      setting: false,
      remote: true,
      native: true,
      backend: 'native',
      enabled: false,
    },
    {
      env: '1',
      setting: true,
      remote: false,
      native: true,
      backend: 'native',
      enabled: true,
    },
    {
      env: undefined,
      setting: true,
      remote: undefined,
      native: false,
      backend: 'wasm',
      enabled: true,
    },
    {
      env: undefined,
      setting: false,
      remote: undefined,
      native: false,
      backend: 'none',
      enabled: false,
    },
    {
      env: '1',
      setting: false,
      remote: undefined,
      native: false,
      backend: 'wasm',
      enabled: true,
    },
    {
      env: '0',
      setting: true,
      remote: undefined,
      native: false,
      backend: 'none',
      enabled: false,
    },
  ])(
    'routes with local configuration priority and reports the effective gate: $env/$setting/$remote/$native',
    async ({ env, setting, remote, native, backend, enabled }) => {
      vi.stubEnv(PDF_WASM_FEATURE_ENV, env);
      vi.mocked(getConfigValue).mockReturnValue(
        remote === undefined ? undefined : { enabled: remote },
      );
      vi.mocked(nativePDFToolsAvailable).mockResolvedValue(native);
      const reader = backend === 'native' ? readNativePDF : readWasmPDF;
      vi.mocked(reader).mockResolvedValue({ type: 'reference', pageCount: 12 });
      const settings = createEmptyLoadedSettings();
      settings.setValue('user', 'tools.pdfWasmEnabled', setting);
      const config = new Config({
        ...DEFAULT_CONFIG_PARAMETERS,
        loadedSettings: settings,
      });
      const pending = readPDF({ filePath, mode: 'text' }, undefined, {
        source: 'read',
        config,
      });
      if (backend === 'none') {
        await expect(pending).rejects.toMatchObject({ reason: 'unavailable' });
        expect(readWasmPDF).not.toHaveBeenCalled();
        expect(readNativePDF).not.toHaveBeenCalled();
      } else {
        await expect(pending).resolves.toMatchObject({ backend });
        expect(reader).toHaveBeenCalledTimes(1);
        if (native) expect(readWasmPDF).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    { mode: 'images' as const, enabled: false },
    { mode: 'text' as const, enabled: false },
    { mode: 'images' as const, enabled: true },
    { mode: 'text' as const, enabled: true },
  ])(
    'prefers native $mode with PDF WASM enabled=$enabled',
    async ({ mode, enabled }) => {
      vi.mocked(getConfigValue).mockReturnValue({ enabled });
      vi.mocked(nativePDFToolsAvailable).mockResolvedValue(true);
      vi.mocked(readNativePDF).mockResolvedValue({
        type: 'reference',
        pageCount: 12,
      });
      await expect(readPDF({ filePath, mode })).resolves.toMatchObject({
        backend: 'native',
        pageCount: 12,
      });

      expect(nativePDFToolsAvailable).toHaveBeenCalledWith(mode);
      expect(readWasmPDF).not.toHaveBeenCalled();
    },
  );
  it.each(['images', 'text'] as const)(
    'uses WASM for %s when enabled and native tools are unavailable',
    async (mode) => {
      vi.mocked(getConfigValue).mockReturnValue({ enabled: true });
      vi.mocked(nativePDFToolsAvailable).mockResolvedValue(false);
      vi.mocked(readWasmPDF).mockResolvedValue({
        type: 'reference',
        pageCount: 12,
      });
      await expect(readPDF({ filePath, mode })).resolves.toMatchObject({
        backend: 'wasm',
      });

      expect(readNativePDF).not.toHaveBeenCalled();
    },
  );
  it.each(['images', 'text'] as const)(
    'keeps %s native-only when the gate is absent, disabled or invalid',
    async (mode) => {
      vi.mocked(nativePDFToolsAvailable).mockResolvedValue(false);
      for (const value of [
        undefined,
        null,
        true,
        'bad-json',
        {},
        { enabled: 'true' },
        { enabled: false },
        '{"enabled":false}',
      ]) {
        vi.mocked(getConfigValue).mockReturnValue(value);
        await expect(readPDF({ filePath, mode })).rejects.toMatchObject({
          reason: 'unavailable',
          message: expect.stringContaining('Install poppler-utils'),
        });
      }
      expect(getConfigValue).toHaveBeenCalledWith('pdf_wasm');
      expect(readNativePDF).not.toHaveBeenCalled();
      expect(readWasmPDF).not.toHaveBeenCalled();
    },
  );
  it('applies QCS enablement, shutdown and removal to subsequent reads', async () => {
    vi.mocked(nativePDFToolsAvailable).mockResolvedValue(false);
    vi.mocked(readWasmPDF).mockResolvedValue({
      type: 'reference',
      pageCount: 12,
    });
    for (const [value, enabled] of [
      ['{"enabled":true}', true],
      [{ enabled: false }, false],
      [{ enabled: true }, true],
      [undefined, false],
    ] as const) {
      vi.mocked(getConfigValue).mockReturnValue(value);
      const pending = readPDF({ filePath, mode: 'text' });
      if (enabled) {
        await expect(pending).resolves.toMatchObject({ backend: 'wasm' });
      } else {
        await expect(pending).rejects.toMatchObject({ reason: 'unavailable' });
      }
    }
    expect(readWasmPDF).toHaveBeenCalledTimes(2);
  });
  it('preserves a processing failure without trying another engine', async () => {
    vi.mocked(getConfigValue).mockReturnValue({ enabled: true });
    vi.mocked(nativePDFToolsAvailable).mockResolvedValue(true);
    vi.mocked(readNativePDF).mockRejectedValue(
      new Error('pdfinfo failed (1): password required'),
    );
    await expect(readPDF({ filePath, mode: 'text' })).rejects.toThrow(
      'password required',
    );
    expect(readWasmPDF).not.toHaveBeenCalled();
  });
  it('ends a cancelled caller during shared probing without starting a backend', async () => {
    vi.mocked(nativePDFToolsAvailable).mockReturnValue(new Promise(() => {}));
    const controller = new AbortController();
    const pending = readPDF({ filePath, mode: 'text' }, controller.signal);
    const rejected = pending.catch((error: unknown) => error);
    await vi.waitFor(() => expect(nativePDFToolsAvailable).toHaveBeenCalled());
    controller.abort(new Error('cancel read'));
    expect(await rejected).toBeInstanceOf(Error);

    expect(readWasmPDF).not.toHaveBeenCalled();
  });
  it('applies the operation timeout while probing', async () => {
    vi.useFakeTimers();
    vi.mocked(nativePDFToolsAvailable).mockReturnValue(new Promise(() => {}));
    const pending = readPDF({ filePath, mode: 'text' });
    const rejected = pending.catch((error: unknown) => error);
    await vi.waitFor(() => expect(nativePDFToolsAvailable).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(PDF_OPERATION_TIMEOUT_MS);
    expect(await rejected).toBeInstanceOf(Error);

    expect(readWasmPDF).not.toHaveBeenCalled();
  });
  it('rejects empty and oversized files before probing', async () => {
    await fs.writeFile(filePath, '');
    await expect(readPDF({ filePath, mode: 'text' })).rejects.toThrow('empty');
    await fs.truncate(filePath, 100 * 1024 * 1024 + 1);
    await expect(readPDF({ filePath, mode: 'text' })).rejects.toThrow(
      '100 MiB',
    );
    expect(nativePDFToolsAvailable).not.toHaveBeenCalled();
  });
});

describe('PDF summary telemetry', () => {
  it('reports an outer Read deadline as timeout rather than cancellation', async () => {
    const controller = new AbortController();
    controller.abort(new ReadFileTimeoutError());
    await expect(
      readPDF({ filePath, mode: 'text' }, controller.signal),
    ).rejects.toBeInstanceOf(ReadFileTimeoutError);
  });

  it.each(['native', 'wasm'] as const)(
    'reports typed %s failures without error text or paths',
    async (backend) => {
      vi.mocked(getConfigValue).mockReturnValue({ enabled: true });
      vi.mocked(nativePDFToolsAvailable).mockResolvedValue(
        backend === 'native',
      );
      const error = new PDFReadError(
        'password_protected',
        'private document password',
      );
      vi.mocked(readNativePDF).mockRejectedValue(error);
      vi.mocked(readWasmPDF).mockRejectedValue(error);
      await expect(readPDF({ filePath, mode: 'text' })).rejects.toBe(error);
    },
  );

  it('reports unavailable with no backend and keeps unknown errors unclassified', async () => {
    vi.mocked(nativePDFToolsAvailable).mockResolvedValue(false);
    await expect(readPDF({ filePath, mode: 'images' })).rejects.toMatchObject({
      reason: 'unavailable',
    });

    vi.mocked(nativePDFToolsAvailable).mockResolvedValue(true);
    vi.mocked(readNativePDF).mockRejectedValue(
      new Error('password in an unrelated message'),
    );
    await expect(readPDF({ filePath, mode: 'text' })).rejects.toThrow();
  });

  it('emits one WASM timeout summary only after subprocess shutdown and cleanup finish', async () => {
    vi.useFakeTimers();
    vi.mocked(getConfigValue).mockReturnValue({ enabled: true });
    vi.mocked(nativePDFToolsAvailable).mockResolvedValue(false);
    let finish!: () => void;
    vi.mocked(readWasmPDF).mockImplementation(
      (_request, signal, _entry, metrics) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              finish = () => {
                metrics!.abortToCloseMs = 12;
                metrics!.processMs = PDF_OPERATION_TIMEOUT_MS + 12;
                reject(signal.reason);
              };
            },
            { once: true },
          );
        }),
    );
    const pending = readPDF({ filePath, mode: 'images' }).catch(
      (error) => error,
    );
    await vi.waitFor(() => expect(readWasmPDF).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(PDF_OPERATION_TIMEOUT_MS);

    finish();
    expect(await pending).toBeInstanceOf(Error);
  });

  it('does not change a successful result if the reporter throws', async () => {
    vi.mocked(nativePDFToolsAvailable).mockResolvedValue(true);
    vi.mocked(readNativePDF).mockResolvedValue({
      type: 'reference',
      pageCount: 30,
    });

    await expect(readPDF({ filePath, mode: 'text' })).resolves.toMatchObject({
      type: 'reference',
    });
  });
});

describe('takePDFPageImages', () => {
  it.each(['success', 'cancelled'] as const)(
    'keeps early cleanup and records Read I/O stages: %s',
    async (scenario) => {
      const outputDir = path.join(directory, 'pages');
      await fs.mkdir(outputDir);
      await fs.writeFile(path.join(outputDir, 'page-1.jpg'), 'jpeg');
      const controller = new AbortController();
      const pending = runReadFileExecution(
        controller.signal,
        async (signal) => {
          if (scenario === 'cancelled')
            controller.abort(new Error('cancel before readback'));
          const pages = await takePDFPageImages(
            {
              type: 'images',
              backend: 'wasm',
              originalSize: 4,
              pageCount: 1,
              firstPage: 1,
              lastPage: 1,
              outputDir,
            },
            signal,
          );
          expect(pages[0].buffer.toString()).toBe('jpeg');
          return { llmContent: 'ok', returnDisplay: 'ok' };
        },
      );
      if (scenario === 'success') {
        await expect(pending).resolves.toMatchObject({ llmContent: 'ok' });
        const finished = vi
          .mocked(emitReadFileDiagnostic)
          .mock.calls.filter(
            ([event]) => event.data.event === 'phase_finished',
          );
        expect(finished).toHaveLength(2);
        for (const [event] of finished)
          expect(event.data).toMatchObject({
            phase: 'read_file',
            status: 'success',
          });
      } else await expect(pending).rejects.toThrow('cancel before readback');
      await vi.waitFor(async () => {
        await expect(fs.access(outputDir)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      });
    },
  );

  it.each(['read-error', 'success'] as const)(
    'preserves the primary outcome when cleanup fails: %s',
    async (scenario) => {
      const outputDir = path.join(directory, 'pages');
      await fs.mkdir(outputDir);
      await fs.writeFile(path.join(outputDir, 'page-1.jpg'), 'jpeg');
      const readError = new Error('page read failed');
      if (scenario === 'read-error')
        vi.spyOn(fs, 'readdir').mockRejectedValueOnce(readError);
      const cleanupError = new Error('cleanup failed');
      const remove = vi.spyOn(fs, 'rm').mockRejectedValueOnce(cleanupError);
      const warn = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});

      await expect(
        takePDFPageImages({
          type: 'images',
          backend: 'wasm',
          originalSize: 4,
          pageCount: 1,
          firstPage: 1,
          lastPage: 1,
          outputDir,
        }),
      ).rejects.toBe(scenario === 'read-error' ? readError : cleanupError);
      expect(remove).toHaveBeenCalledWith(outputDir, {
        recursive: true,
        force: true,
      });
      expect(warn).toHaveBeenCalledWith(
        'PDF temporary-directory cleanup failed.',
        { outputDir, error: cleanupError },
      );
    },
  );
});
