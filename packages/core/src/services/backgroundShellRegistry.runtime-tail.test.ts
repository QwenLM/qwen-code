/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  closeSync,
  constants as fsConstants,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_NOTIFICATION_OUTPUT_TAIL_BYTES,
  MAX_RUNTIME_OUTPUT_TAIL_BYTES,
  readBackgroundShellOutputTail,
} from './backgroundShellRegistry.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'shell-tail-runtime-'));
  tempDirs.push(dir);
  return dir;
}

function makeOutputFile(content: string): string {
  const file = join(makeTempDir(), 'shell.output');
  writeFileSync(file, content, 'utf8');
  return file;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('readBackgroundShellOutputTail bounded maxBytes', () => {
  it('supports larger bounded tails up to MAX_RUNTIME_OUTPUT_TAIL_BYTES and clamps larger requests', () => {
    const body = `${'a'.repeat(10_000)}MID${'b'.repeat(70_000)}END`;
    const file = makeOutputFile(body);

    const defaultTail = readBackgroundShellOutputTail(file);
    expect(defaultTail).toBeDefined();
    expect('error' in defaultTail!).toBe(false);
    if (defaultTail && !('error' in defaultTail)) {
      expect(defaultTail.truncated).toBe(true);
      expect(Buffer.byteLength(defaultTail.text, 'utf8')).toBeLessThanOrEqual(
        MAX_NOTIFICATION_OUTPUT_TAIL_BYTES,
      );
      expect(defaultTail.text.endsWith('END')).toBe(true);
    }

    const mediumFile = makeOutputFile(`${'x'.repeat(20_000)}TAIL`);
    const fullMedium = readBackgroundShellOutputTail(mediumFile, {
      maxBytes: 32 * 1024,
    });
    expect(fullMedium).toEqual({
      text: `${'x'.repeat(20_000)}TAIL`,
      truncated: false,
    });

    const clamped = readBackgroundShellOutputTail(file, {
      maxBytes: MAX_RUNTIME_OUTPUT_TAIL_BYTES * 4,
    });
    expect(clamped).toBeDefined();
    expect('error' in clamped!).toBe(false);
    if (clamped && !('error' in clamped)) {
      expect(clamped.truncated).toBe(true);
      expect(Buffer.byteLength(clamped.text, 'utf8')).toBeLessThanOrEqual(
        MAX_RUNTIME_OUTPUT_TAIL_BYTES,
      );
      expect(Buffer.byteLength(clamped.text, 'utf8')).toBeGreaterThan(
        MAX_NOTIFICATION_OUTPUT_TAIL_BYTES,
      );
      expect(clamped.text.endsWith('END')).toBe(true);
    }
  });

  it('refuses symlinks, directories, and a planted writer-fed FIFO with custom maxBytes', async () => {
    const dir = makeTempDir();
    const directory = join(dir, 'dir.output');
    mkdirSync(directory);
    // A directory reports a non-zero size; only the isFile() guard rejects it.
    expect(
      readBackgroundShellOutputTail(directory, { maxBytes: 32 * 1024 }),
    ).toBeUndefined();

    // Symlink creation on Windows requires SeCreateSymbolicLinkPrivilege /
    // developer mode; guard symlink and mkfifo controls to POSIX, matching
    // backgroundShellRegistry.test.ts and no-follow-open.test.ts.
    if (process.platform !== 'win32') {
      const target = join(dir, 'secret.log');
      writeFileSync(target, 'SECRET_CONTENT');
      const link = join(dir, 'link.output');
      symlinkSync(target, link);

      const linkResult = readBackgroundShellOutputTail(link, {
        maxBytes: 32 * 1024,
      });
      expect(linkResult).toBeDefined();
      expect('error' in linkResult!).toBe(true);
      expect(JSON.stringify(linkResult)).not.toContain('SECRET_CONTENT');

      const fifo = join(dir, 'pipe.output');
      execFileSync('mkfifo', [fifo]);
      // Open read+write on the FIFO so a real writer exists and O_NONBLOCK
      // open succeeds — forcing the `stat.isFile()` guard to carry the load.
      const rwFd = openSync(fifo, fsConstants.O_RDWR | fsConstants.O_NONBLOCK);
      try {
        writeSync(rwFd, 'FIFO_SECRET');
        expect(
          readBackgroundShellOutputTail(fifo, { maxBytes: 32 * 1024 }),
        ).toBeUndefined();
      } finally {
        closeSync(rwFd);
      }
    }
  });
});
