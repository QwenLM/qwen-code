/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isUtf8 } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createRotatingLogWriter,
  getRotatedLogPath,
  getRotatedLogPaths,
  type LogWriter,
} from './rotatingLogWriter.js';

// The shared setup loads diagnostic logging before test-local filesystem mocks.
vi.hoisted(() => vi.resetModules());
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...actual,
    closeSync: vi.fn(actual.closeSync),
    openSync: vi.fn(actual.openSync),
    rmSync: vi.fn(actual.rmSync),
    renameSync: vi.fn(actual.renameSync),
    writeSync: vi.fn(actual.writeSync),
  };
});

const actualFs = await vi.importActual<typeof fs>('node:fs');

describe('rotating process log writer', () => {
  let dir: string;
  let file: string;
  let writer: LogWriter | undefined;

  beforeEach(() => {
    vi.mocked(fs.openSync).mockImplementation(actualFs.openSync);
    vi.mocked(fs.closeSync).mockImplementation(actualFs.closeSync);
    vi.mocked(fs.rmSync).mockImplementation(actualFs.rmSync);
    vi.mocked(fs.renameSync).mockImplementation(actualFs.renameSync);
    vi.mocked(fs.writeSync).mockImplementation(actualFs.writeSync);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'log-rotation-'));
    file = path.join(dir, 'qodercli.log');
  });
  afterEach(() => {
    writer?.close();
    writer = undefined;
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps complete entries until the next write would exceed the byte limit', () => {
    writer = createRotatingLogWriter(file, 64, 4);
    const line = 'x'.repeat(31) + '\n';
    writer.write(line);
    writer.write(line);
    expect(fs.statSync(file).size).toBe(64);
    expect(fs.existsSync(getRotatedLogPath(file, 1))).toBe(false);
    writer.write('next\n');
    expect(fs.readFileSync(getRotatedLogPath(file, 1), 'utf8')).toBe(
      line + line,
    );
    expect(fs.readFileSync(file, 'utf8')).toBe('next\n');
  });

  it('keeps two immutable backups in chronological order across repeated rotations', () => {
    writer = createRotatingLogWriter(file, 64);
    const lines = Array.from({ length: 9 }, (_, i) => `${i}`.repeat(63) + '\n');
    for (const line of lines) writer.write(line);
    expect(fs.readdirSync(dir).sort()).toEqual([
      'qodercli.7.log',
      'qodercli.8.log',
      'qodercli.log',
    ]);
    expect(fs.readFileSync(file, 'utf8')).toBe(lines[8]);
    for (let index = 1; index <= 2; index++) {
      expect(fs.readFileSync(getRotatedLogPath(file, 9 - index), 'utf8')).toBe(
        lines[8 - index],
      );
    }
    expect(
      fs
        .readdirSync(dir)
        .reduce((sum, name) => sum + fs.statSync(path.join(dir, name)).size, 0),
    ).toBe(3 * 64);
  });

  it('rotates at the production 50 MiB limit and evicts the oldest of two backups', () => {
    const maxBytes = 50 * 1024 * 1024;
    for (let round = 0; round < 4; round++) {
      fs.writeFileSync(file, `round-${round}\n`);
      // Sparse fixtures exercise the real byte threshold without large writes.
      fs.truncateSync(file, maxBytes);
      writer = createRotatingLogWriter(file);
      writer.write(`after-${round}\n`);
      writer.close();
    }
    expect(fs.readdirSync(dir).sort()).toEqual([
      'qodercli.3.log',
      'qodercli.4.log',
      'qodercli.log',
    ]);
    expect(fs.readFileSync(file, 'utf8')).toBe('after-3\n');
    for (const [index, round] of [
      [4, 3],
      [3, 2],
    ]) {
      const backup = getRotatedLogPath(file, index!);
      expect(fs.statSync(backup).size).toBe(maxBytes);
      const fd = fs.openSync(backup, 'r');
      try {
        const prefix = Buffer.alloc(8);
        fs.readSync(fd, prefix, 0, prefix.length, 0);
        expect(prefix.toString()).toBe(`round-${round}\n`);
      } finally {
        fs.closeSync(fd);
      }
    }
    expect(fs.statSync(file).size + 2 * maxBytes).toBeLessThanOrEqual(
      150 * 1024 * 1024,
    );
  });

  it('counts UTF-8 bytes rather than JavaScript string length', () => {
    writer = createRotatingLogWriter(file, 64, 4);
    const line = '中'.repeat(10) + '\n';
    writer.write(line);
    writer.write(line);
    writer.write(line);
    expect(fs.statSync(getRotatedLogPath(file, 1)).size).toBe(62);
    expect(fs.readFileSync(file, 'utf8')).toBe(line);
  });

  it('bounds a single oversized entry without splitting UTF-8 or its final newline', () => {
    writer = createRotatingLogWriter(file, 64, 4);
    writer.write('中'.repeat(100) + '\n');
    const bytes = fs.readFileSync(file);
    expect(bytes.length).toBeLessThanOrEqual(64);
    expect(isUtf8(bytes)).toBe(true);
    expect(bytes.toString()).toMatch(/中+ \[log entry truncated\]\n$/);
    writer.write('after\n');
    expect(fs.readFileSync(getRotatedLogPath(file, 1))).toEqual(bytes);
    expect(fs.readFileSync(file, 'utf8')).toBe('after\n');
  });

  it('accounts for existing file size when reopening', () => {
    fs.writeFileSync(file, 'x'.repeat(64));
    writer = createRotatingLogWriter(file, 64, 4);
    writer.write('new\n');
    expect(fs.statSync(getRotatedLogPath(file, 1)).size).toBe(64);
    expect(fs.readFileSync(file, 'utf8')).toBe('new\n');
  });

  it('closes the active descriptor before renaming for Windows compatibility', () => {
    const close = vi.spyOn(fs, 'closeSync');
    const rename = vi.spyOn(fs, 'renameSync');
    writer = createRotatingLogWriter(file, 64, 1);
    writer.write('x'.repeat(64));
    writer.write('next\n');
    expect(close.mock.invocationCallOrder[0]).toBeLessThan(
      rename.mock.invocationCallOrder[0]!,
    );
  });

  it('does not grow or throw on rotation failure, and recovers on the next write', () => {
    writer = createRotatingLogWriter(file, 64, 1);
    writer.write('x'.repeat(64));
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('busy'), { code: 'EACCES' });
    });
    expect(() => writer!.write('dropped\n')).not.toThrow();
    expect(fs.statSync(file).size).toBe(64);
    writer.write('recovered\n');
    expect(fs.statSync(getRotatedLogPath(file, 1)).size).toBe(64);
    expect(fs.readFileSync(file, 'utf8')).toBe('recovered\n');
  });

  it('preserves both backups across repeated active-file rename failures', () => {
    writer = createRotatingLogWriter(file, 64);
    for (const label of ['A', 'B', 'C']) writer.write(label.repeat(64));
    const rename = actualFs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('busy'), { code: 'EACCES' });
    });
    writer.write('dropped-1');
    writer.write('dropped-2');
    expect(
      getRotatedLogPaths(file).map((p) => fs.readFileSync(p, 'utf8')),
    ).toEqual(['A'.repeat(64), 'B'.repeat(64)]);
    expect(fs.readFileSync(file, 'utf8')).toBe('C'.repeat(64));
    vi.mocked(fs.renameSync).mockImplementation(rename);
    writer.write('recovered');
    expect(
      getRotatedLogPaths(file).map((p) => fs.readFileSync(p, 'utf8')),
    ).toEqual(['B'.repeat(64), 'C'.repeat(64)]);
    expect(fs.readFileSync(file, 'utf8')).toBe('recovered');
  });

  it('preserves all history until the new active file can be opened', () => {
    writer = createRotatingLogWriter(file, 64);
    for (const label of ['A', 'B', 'C']) writer.write(label.repeat(64));
    const open = actualFs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation(() => {
      throw Object.assign(new Error('cannot open'), { code: 'EACCES' });
    });
    writer.write('dropped-1');
    writer.write('dropped-2');
    expect(getRotatedLogPaths(file)).toHaveLength(3);
    expect(fs.existsSync(file)).toBe(false);
    vi.mocked(fs.openSync).mockImplementation(open);
    expect(
      getRotatedLogPaths(file).map((p) => fs.readFileSync(p, 'utf8')),
    ).toEqual(['A'.repeat(64), 'B'.repeat(64), 'C'.repeat(64)]);
    writer.write('recovered');
    expect(getRotatedLogPaths(file)).toHaveLength(2);
    expect(fs.readFileSync(file, 'utf8')).toBe('recovered');
  });

  it('bounds disk usage when pruning fails and completes cleanup before accepting bytes', () => {
    writer = createRotatingLogWriter(file, 64);
    for (const label of ['A', 'B', 'C']) writer.write(label.repeat(64));
    const remove = actualFs.rmSync;
    vi.spyOn(fs, 'rmSync').mockImplementation(() => {
      throw Object.assign(new Error('cannot remove'), { code: 'EACCES' });
    });
    for (let i = 0; i < 10; i++) writer.write('dropped');
    expect(getRotatedLogPaths(file)).toHaveLength(3);
    expect(fs.statSync(file).size).toBe(0);
    expect(
      fs
        .readdirSync(dir)
        .reduce((sum, name) => sum + fs.statSync(path.join(dir, name)).size, 0),
    ).toBe(3 * 64);
    vi.mocked(fs.rmSync).mockImplementation(remove);
    writer.write('recovered');
    expect(
      getRotatedLogPaths(file).map((p) => fs.readFileSync(p, 'utf8')),
    ).toEqual(['B'.repeat(64), 'C'.repeat(64)]);
    expect(fs.readFileSync(file, 'utf8')).toBe('recovered');
  });

  it('retries short writes without losing bytes', () => {
    const original = actualFs.writeSync;
    vi.spyOn(fs, 'writeSync').mockImplementationOnce((fd, data) =>
      original(fd, Buffer.isBuffer(data) ? data : Buffer.from(data), 0, 2),
    );
    writer = createRotatingLogWriter(file, 64, 4);
    writer.write('complete\n');
    expect(fs.readFileSync(file, 'utf8')).toBe('complete\n');
  });

  it('does not reopen a closed writer', () => {
    writer = createRotatingLogWriter(file, 64, 4);
    writer.write('before\n');
    writer.close();
    writer.close();
    writer.write('after\n');
    expect(fs.readFileSync(file, 'utf8')).toBe('before\n');
  });
});
