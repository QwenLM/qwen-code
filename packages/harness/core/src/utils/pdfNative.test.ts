/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let directory: string;
let native: typeof import('./pdfNative.js');
let logger: (typeof import('./runLogger.js'))['runLogger'];

// Shell builtins avoid charging Node startup time to the production 1 s probe budget.
describe.skipIf(process.platform === 'win32')('native PDF recovery', () => {
  beforeEach(async () => {
    vi.resetModules();
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pdf-native-test-'));
    vi.stubEnv('PATH', directory);
    native = await import('./pdfNative.js');
    logger = (await import('./runLogger.js')).runLogger;
    await writeCommand('pdfinfo', "printf 'Pages: 1\\n'");
    await writeCommand(
      'pdftotext',
      `if [ "$1" != '-v' ]; then
  for target do :; done
  printf '%s' 'PDF text' > "$target"
fi`,
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(directory, { recursive: true, force: true });
  });

  it('shares concurrent probes, retries failure and caches success', async () => {
    await writeCommand('pdfinfo', 'exit 1');
    expect(
      await Promise.all([
        native.nativePDFToolsAvailable('text'),
        native.nativePDFToolsAvailable('text'),
      ]),
    ).toEqual([false, false]);
    expect(await callCount('pdfinfo')).toBe(1);
    expect(await callCount('pdftotext')).toBe(1);
    await writeCommand('pdfinfo', '');
    expect(
      await Promise.all([
        native.nativePDFToolsAvailable('text'),
        native.nativePDFToolsAvailable('text'),
      ]),
    ).toEqual([true, true]);
    await expect(native.nativePDFToolsAvailable('text')).resolves.toBe(true);
    expect(await callCount('pdfinfo')).toBe(2);
    expect(await callCount('pdftotext')).toBe(1);
  });

  it('retries a real command after its first probe times out', async () => {
    await writeCommand('pdfinfo', 'exec /bin/sleep 10');
    await expect(native.nativePDFToolsAvailable('text')).resolves.toBe(false);
    await writeCommand('pdfinfo', '');
    await expect(native.nativePDFToolsAvailable('text')).resolves.toBe(true);
    expect(await callCount('pdfinfo')).toBe(2);
  });

  it('retries after executable permissions are restored', async () => {
    await fs.chmod(path.join(directory, 'pdfinfo'), 0o600);
    await expect(native.nativePDFToolsAvailable('text')).rejects.toMatchObject({
      code: 'EACCES',
    });
    await fs.chmod(path.join(directory, 'pdfinfo'), 0o700);
    await expect(native.nativePDFToolsAvailable('text')).resolves.toBe(true);
  });

  it('retries a previously missing command', async () => {
    await fs.unlink(path.join(directory, 'pdfinfo'));
    await expect(native.nativePDFToolsAvailable('text')).resolves.toBe(false);
    await writeCommand('pdfinfo', '');
    await expect(native.nativePDFToolsAvailable('text')).resolves.toBe(true);
  });

  it('continues caching the supported version exit code 99', async () => {
    await writeCommand(
      'pdfinfo',
      "printf 'pdfinfo version 1.0\\n' >&2; exit 99",
    );
    await expect(native.nativePDFToolsAvailable('text')).resolves.toBe(true);
    await expect(native.nativePDFToolsAvailable('text')).resolves.toBe(true);
    expect(await callCount('pdfinfo')).toBe(1);
  });

  it.each(['password', 'corrupted', 'success'] as const)(
    'preserves the primary outcome and logs cleanup failure: %s',
    async (scenario) => {
      if (scenario !== 'success') {
        await writeCommand(
          'pdftotext',
          `printf '%s\\n' '${scenario} PDF' >&2; exit 1`,
        );
      }
      const outputDir = path.join(directory, 'output');
      await fs.mkdir(outputDir);
      vi.spyOn(fs, 'mkdtemp').mockResolvedValueOnce(outputDir);
      const cleanupError = new Error('cleanup failed');
      vi.spyOn(fs, 'rm').mockRejectedValueOnce(cleanupError);
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const pending = native.readNativePDF(
        { filePath: path.join(directory, 'document.pdf'), mode: 'text' },
        new AbortController().signal,
      );
      if (scenario === 'success')
        await expect(pending).rejects.toBe(cleanupError);
      else
        await expect(pending).rejects.toMatchObject({
          reason: scenario === 'password' ? 'password_protected' : 'corrupted',
          message: expect.stringContaining(`${scenario} PDF`),
        });
      expect(warn).toHaveBeenCalledWith(
        'PDF native temporary-directory cleanup failed.',
        { outputDir, error: cleanupError },
      );
    },
  );
});

async function writeCommand(command: string, body: string): Promise<void> {
  const script = `#!/bin/sh
[ "$1" = '--warmup' ] && exit 0
printf 'call\\n' >> "$0.calls"
${body}
`;
  const executable = path.join(directory, command);
  await fs.writeFile(executable, script, { mode: 0o700 });
  // First execution of a new temporary executable can exceed 1 s on macOS.
  // Warm only the fixture; production probes still exercise their real timeout.
  await promisify(execFile)(executable, ['--warmup']);
}

async function callCount(command: string): Promise<number> {
  const calls = await fs.readFile(
    path.join(directory, `${command}.calls`),
    'utf8',
  );
  return calls.trim().split('\n').length;
}
