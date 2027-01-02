/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { z } from 'zod';

const MAX_BYTES = 8 * 1024 * 1024;

export function privateMode(
  mode: number,
  platform: NodeJS.Platform = process.platform,
) {
  return platform === 'win32' || (mode & 0o077) === 0;
}

// The launcher owns the directory lock for the entire synchronous read-modify-write.
export function openTeamJson<T>(
  directory: string,
  filename: string,
  schema: z.ZodType<T>,
  initial: T,
) {
  if (!/^[a-zA-Z0-9_-]+\.json$/u.test(filename))
    throw new Error('invalid_input');
  const file = join(directory, filename);
  let present = false;

  function encode(value: T): string {
    try {
      const data = JSON.stringify(schema.parse(value));
      if (Buffer.byteLength(data) > MAX_BYTES) throw new Error();
      schema.parse(JSON.parse(data));
      return data;
    } catch {
      throw new Error('invalid_input');
    }
  }

  const fallback = encode(initial);
  function read(): T {
    try {
      if (!lstatSync(directory).isDirectory()) throw new Error();
      const entry = lstatSync(file, { throwIfNoEntry: false });
      if (!entry && !present) return schema.parse(JSON.parse(fallback));
      if (!entry?.isFile()) throw new Error();
      const fd = openSync(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const stat = fstatSync(fd);
        if (
          !stat.isFile() ||
          stat.nlink !== 1 ||
          stat.ino !== entry.ino ||
          stat.dev !== entry.dev ||
          !privateMode(stat.mode) ||
          stat.size > MAX_BYTES
        )
          throw new Error();
        const bytes = Buffer.alloc(stat.size + 1);
        if (readSync(fd, bytes) !== stat.size) throw new Error();
        const data = new TextDecoder('utf-8', { fatal: true }).decode(
          bytes.subarray(0, stat.size),
        );
        const result = schema.parse(JSON.parse(data));
        present = true;
        return result;
      } finally {
        closeSync(fd);
      }
    } catch {
      throw new Error('invalid_input');
    }
  }

  function write(next: T): void {
    const data = encode(next);
    read();
    const temporary = join(directory, `${filename}-${randomUUID()}.tmp`);
    try {
      writeFileSync(temporary, data, { mode: 0o600, flag: 'wx' });
      renameSync(temporary, file);
      present = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        rmSync(temporary, { force: true });
      }
      throw new Error('invalid_input');
    }
  }

  read();
  return { read, write };
}
