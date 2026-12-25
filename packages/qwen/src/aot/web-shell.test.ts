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
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
  afterEach(() => rmSync(root, { recursive: true, force: true }));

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
    expectComplete(unpack());
    rmSync(path.join(dir, 'assets'), { recursive: true });
    expectComplete(unpack());
    expect(statSync(path.join(dir, 'index.html')).ino).toBe(kept);
  });

  it('closes a directory others could write to', () => {
    chmodSync(unpack(), 0o777);
    expect(mode(unpack())).toBe(0o700);
  });

  it('does not follow a link to another directory', () => {
    mkdirSync(cache, { recursive: true });
    symlinkSync(source, path.join(cache, 'web-shell-1.0.0-abc'));
    expect(unpack).toThrow('is not a directory of this user');
  });

  it('leaves no temporary file behind when it fails', () => {
    const dir = path.join(cache, 'web-shell-1.0.0-abc');
    mkdirSync(path.join(dir, 'index.html', 'in-the-way'), { recursive: true });
    expect(unpack).toThrow();
    expect(readdirSync(dir)).toEqual(['index.html']);
  });
});
