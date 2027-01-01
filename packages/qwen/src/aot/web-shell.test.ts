/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { unpackWebShell } from './web-shell.js';

const FILES = { 'index.html': '<html>', 'assets/app.js': 'app()' };
const embedded = {
  key: '1.0.0-abc',
  files: Object.fromEntries(
    Object.entries(FILES).map(([name, text]) => [name, text.length]),
  ),
};

// Windows is not a target of the executable.
describe.skipIf(process.platform === 'win32')('unpackWebShell', () => {
  let root: string;
  let source: string;
  let cache: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'qwen-web-shell-'));
    source = path.join(root, 'source');
    cache = path.join(root, 'home', 'cache');
    mkdirSync(path.join(source, 'assets'), { recursive: true });
    for (const [name, text] of Object.entries(FILES)) {
      writeFileSync(path.join(source, name), text);
    }
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  const unpack = () => unpackWebShell(embedded, source, cache);
  const mode = (file: string) => statSync(file).mode & 0o777;
  function expectComplete(dir: string): void {
    for (const [name, text] of Object.entries(FILES)) {
      expect(readFileSync(path.join(dir, name), 'utf8')).toBe(text);
    }
    const names = readdirSync(dir, { recursive: true }).sort();
    expect(names).toEqual(['assets', 'assets/app.js', 'index.html']);
  }

  it('writes the files for this user only', () => {
    const dir = unpack();
    expect(dir).toBe(path.join(cache, 'web-shell-1.0.0-abc'));
    expectComplete(dir);
    expect(mode(dir)).toBe(0o700);
    expect(mode(path.join(dir, 'assets'))).toBe(0o700);
    expect(mode(path.join(dir, 'index.html'))).toBe(0o600);
  });

  it('writes only what is missing or incomplete', () => {
    const dir = unpack();
    const kept = statSync(path.join(dir, 'index.html')).ino;
    writeFileSync(path.join(dir, 'assets/app.js'), 'ap');
    const broken = statSync(path.join(dir, 'assets/app.js')).ino;
    expectComplete(unpack());
    // Replaced, not rewritten: another daemon may be reading the old file.
    expect(statSync(path.join(dir, 'assets/app.js')).ino).not.toBe(broken);
    rmSync(path.join(dir, 'assets'), { recursive: true });
    expectComplete(unpack());
    expect(statSync(path.join(dir, 'index.html')).ino).toBe(kept);
  });

  it.each(['.', 'assets'])('closes %s when others could write to it', (sub) => {
    const dir = path.join(unpack(), sub);
    chmodSync(dir, 0o777);
    unpack();
    expect(mode(dir)).toBe(0o700);
  });

  it.each(['.', 'assets'])('does not follow a link in place of %s', (sub) => {
    const dir = path.join(unpack(), sub);
    rmSync(dir, { recursive: true });
    const elsewhere = path.join(root, 'elsewhere');
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, dir);
    expect(unpack).toThrow('is not a directory of this user');
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it('refuses a directory of another user', () => {
    const { uid } = statSync(unpack());
    vi.spyOn(process, 'getuid').mockReturnValue(uid + 1);
    expect(unpack).toThrow('is not a directory of this user');
  });

  it('leaves no temporary file behind when it fails', () => {
    const dir = path.join(cache, 'web-shell-1.0.0-abc');
    mkdirSync(path.join(dir, 'index.html', 'in-the-way'), { recursive: true });
    expect(unpack).toThrow();
    expect(readdirSync(dir)).toEqual(['assets', 'index.html']);
  });
});
