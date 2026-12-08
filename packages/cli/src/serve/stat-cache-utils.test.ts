/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  realpathOr,
  setBoundedLru,
  statSig,
  statSigAsync,
  touchLru,
} from './stat-cache-utils.js';

describe('stat-cache-utils', () => {
  const tmpRoots: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (tmpRoots.length > 0) {
      fs.rmSync(tmpRoots.pop()!, { recursive: true, force: true });
    }
  });

  function makeTmpDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-stat-cache-'));
    tmpRoots.push(dir);
    return dir;
  }

  it('produces matching sync/async stat signatures and maps ENOENT/ENOTDIR to missing', async () => {
    const dir = makeTmpDir();
    const file = path.join(dir, 'sample.txt');
    fs.writeFileSync(file, 'hello');

    expect(statSig(file)).toBe(await statSigAsync(file));
    expect(statSig(file)).not.toBe('missing');

    const missing = path.join(dir, 'does-not-exist');
    expect(statSig(missing)).toBe('missing');
    expect(await statSigAsync(missing)).toBe('missing');

    // A path traversing through a regular file triggers ENOTDIR.
    const throughFile = path.join(file, 'child');
    expect(statSig(throughFile)).toBe('missing');
    expect(await statSigAsync(throughFile)).toBe('missing');
  });

  it('supports lstat mode in statSigAsync and propagates non-ENOENT errors', async () => {
    const dir = makeTmpDir();
    const link = path.join(dir, 'dangling-link');
    fs.symlinkSync(path.join(dir, 'missing-target'), link);

    // Following symlinks reports missing; lstat reports the symlink itself.
    expect(await statSigAsync(link, true)).toBe('missing');
    expect(await statSigAsync(link, false)).not.toBe('missing');

    const eacces = Object.assign(new Error('permission denied'), {
      code: 'EACCES',
    });
    vi.spyOn(fs.promises, 'stat').mockRejectedValueOnce(eacces);
    await expect(statSigAsync(dir, true)).rejects.toThrow('permission denied');
  });

  it('canonicalizes existing symlinks in realpathOr and falls back to path.resolve', () => {
    const dir = makeTmpDir();
    const realTarget = path.join(dir, 'real');
    const sym = path.join(dir, 'sym');
    fs.mkdirSync(realTarget);
    fs.symlinkSync(realTarget, sym, 'dir');

    expect(realpathOr(sym)).toBe(fs.realpathSync(realTarget));
    const missing = path.join(dir, 'absent', '..', 'fallback');
    expect(realpathOr(missing)).toBe(path.resolve(missing));
  });

  it('evicts the least-recently-used entry in setBoundedLru after touchLru refresh', () => {
    const map = new Map<string, number>();
    setBoundedLru(map, 'a', 1, 2);
    setBoundedLru(map, 'b', 2, 2);
    // Refresh 'a' so 'b' becomes the oldest entry.
    touchLru(map, 'a', 1);
    setBoundedLru(map, 'c', 3, 2);

    expect([...map.entries()]).toEqual([
      ['a', 1],
      ['c', 3],
    ]);
  });
});
