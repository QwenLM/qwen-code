/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmodSync,
  linkSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { z } from 'zod';
import { openTeamJson, privateMode } from './managed-team-json.js';

let directory: string;
let file: string;
const schema = z.strictObject({ value: z.string() });
const open = () =>
  openTeamJson(directory, 'team-usage.json', schema, { value: '' });

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'team-json-'));
  file = join(directory, 'team-usage.json');
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

it('isolates snapshots and replaces the private file rather than truncating it', () => {
  const store = open();
  store.read().value = 'changed';
  expect(store.read().value).toBe('');
  store.write({ value: 'one' });
  const first = statSync(file);
  store.write({ value: 'two' });
  expect(statSync(file).ino).not.toBe(first.ino);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(open().read()).toEqual({ value: 'two' });
  expect(readdirSync(directory)).toEqual(['team-usage.json']);
  rmSync(file);
  expect(() => store.read()).toThrow(/^invalid_input$/u);
});

it('rejects invalid and oversized writes without losing previous data', () => {
  const store = open();
  store.write({ value: 'ok' });
  expect(() => store.write({ value: 'x'.repeat(8 * 1024 * 1024) })).toThrow(
    /^invalid_input$/u,
  );
  const extra = { value: 'ok', secret: true };
  expect(() => store.write(extra)).toThrow(/^invalid_input$/u);
  expect(store.read()).toEqual({ value: 'ok' });
});

it.each([
  'secret',
  '{"value":1}',
  '{"value":"ok","secret":1}',
  Buffer.from([0xff]),
])('refuses damaged data on open, read and overwrite', (data) => {
  const store = open();
  writeFileSync(file, data, { mode: 0o600 });
  expect(open).toThrow(/^invalid_input$/u);
  expect(() => store.read()).toThrow(/^invalid_input$/u);
  expect(() => store.write({ value: 'replacement' })).toThrow(
    /^invalid_input$/u,
  );
});

it('treats Windows mode bits as private while enforcing POSIX modes', () => {
  expect(privateMode(0o666, 'win32')).toBe(true);
  expect(privateMode(0o600, 'linux')).toBe(true);
  expect(privateMode(0o666, 'linux')).toBe(false);
  expect(privateMode(0o640, 'darwin')).toBe(false);
});

it('rejects traversal, unsafe permissions and oversized files', () => {
  expect(() =>
    openTeamJson(directory, '../outside.json', schema, { value: '' }),
  ).toThrow('invalid_input');
  open().write({ value: '' });
  chmodSync(file, 0o644);
  expect(open).toThrow('invalid_input');
  chmodSync(file, 0o600);
  writeFileSync(file, JSON.stringify({ value: 'x'.repeat(8 * 1024 * 1024) }));
  expect(open).toThrow('invalid_input');
});

it.each([linkSync, symlinkSync])(
  'rejects linked files even after opening',
  (link) => {
    const store = open();
    const target = join(directory, 'target');
    writeFileSync(target, '{"value":"secret"}', { mode: 0o600 });
    link(target, file);
    expect(open).toThrow(/^invalid_input$/u);
    expect(() => store.write({ value: '' })).toThrow(/^invalid_input$/u);
  },
);
