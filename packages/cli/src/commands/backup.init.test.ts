/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import yargs from 'yargs';
import { backupCommand } from './backup.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, open: vi.fn(fs.open) };
});

let root: string;
let target: string;
let key: string;
let stdout: string;
let stderr: string;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'init-')));
  target = path.join(root, 'repo');
  key = path.join(root, 'key');
  vi.stubEnv('HOME', root);
  vi.stubEnv('USERPROFILE', root);
  vi.stubEnv('QWEN_HOME', path.join(root, '.qwen'));
  vi.stubEnv('QWEN_RUNTIME_DIR', path.join(root, 'runtime'));
  for (const name of ['repo', '.qwen', 'runtime']) {
    await fs.mkdir(path.join(root, name));
  }
  stdout = stderr = '';
  vi.spyOn(process.stdout, 'write').mockImplementation(
    (chunk, _encoding, callback) => {
      stdout += String(chunk);
      callback?.();
      return true;
    },
  );
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

async function run(...args: string[]) {
  stdout = '';
  await yargs(['backup', ...args, '--key-file', key])
    .command(backupCommand)
    .exitProcess(false)
    .fail((message, error) => {
      throw error ?? new Error(message);
    })
    .parseAsync();
  return JSON.parse(stdout);
}

const generate = (...args: string[]) =>
  run('init', '--to', target, '--generate-key', ...args);

it.skipIf(!process.geteuid)(
  'generates a private key and prints only the public ID on stdout',
  async () => {
    const result = await generate();
    expect(result).toEqual({
      repositoryId: expect.stringMatching(/^[a-f0-9]{32}$/),
    });
    const stat = await fs.lstat(key);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(stat.nlink).toBe(1);
    expect(stat.size).toBe(32);
    expect(stderr).toContain('separate secure copy');
    const bytes = await fs.readFile(key);
    for (const encoding of ['hex', 'base64', 'utf8'] as const) {
      expect(stderr).not.toContain(bytes.toString(encoding));
    }
    expect(
      await run(
        'list',
        '--from',
        target,
        '--repository-id',
        result.repositoryId,
      ),
    ).toEqual([]);
  },
);

it('requires explicit generation and accepts an existing key without an ID', async () => {
  await expect(run('init', '--to', target)).rejects.toThrow('read private');
  await expect(fs.stat(key)).rejects.toMatchObject({ code: 'ENOENT' });
  const original = randomBytes(32);
  await fs.writeFile(key, original, { mode: 0o600 });
  await expect(generate()).rejects.toThrow('create a new private');
  const result = await run('init', '--to', target);
  expect(result.repositoryId).toMatch(/^[a-f0-9]{32}$/);
  expect(await fs.readFile(key)).toEqual(original);
  await expect(run('list', '--from', target)).rejects.toThrow();
});

it.skipIf(!process.geteuid)(
  'rejects links, relative paths and protected roots before writing',
  async () => {
    await fs.symlink(root, path.join(root, 'alias'));
    await fs.symlink(key, path.join(root, 'link'));
    for (const name of [
      'alias/key',
      'link',
      'repo/key',
      'runtime/key',
      '.qwen/key',
    ]) {
      key = path.join(root, name);
      await expect(generate()).rejects.toThrow('create a new private');
      await expect(fs.stat(key)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    key = 'relative';
    await expect(generate()).rejects.toThrow('create a new private');
    expect(await fs.readdir(target)).toEqual([]);
  },
);

it.skipIf(!process.geteuid)(
  'preserves generated keys after a repository conflict',
  async () => {
    const id = 'a'.repeat(32);
    expect(await generate('--repository-id', id)).toEqual({ repositoryId: id });
    const first = await fs.readFile(key);
    key = path.join(root, 'second');
    stderr = '';
    await expect(generate('--repository-id', id)).rejects.toThrow();
    const second = await fs.readFile(key);
    expect(second).toHaveLength(32);
    expect(second).not.toEqual(first);
    expect(stderr).toContain('Keep the recovery key');
    expect(stderr).toContain(id);
    expect(stdout).toBe('');
  },
);

it.skipIf(!process.geteuid)(
  'removes an empty key file when post-create checks fail and allows retry',
  async () => {
    const realOpen = (
      await vi.importActual<typeof import('node:fs/promises')>(
        'node:fs/promises',
      )
    ).open;
    vi.mocked(fs.open).mockImplementationOnce(async (...args) => {
      const handle = await realOpen(...(args as Parameters<typeof fs.open>));
      vi.spyOn(handle, 'chmod').mockRejectedValueOnce(
        new Error('chmod unsupported'),
      );
      return handle;
    });
    await expect(generate()).rejects.toThrow('create a new private');
    await expect(fs.stat(key)).rejects.toMatchObject({ code: 'ENOENT' });
    const result = await generate();
    expect(result.repositoryId).toMatch(/^[a-f0-9]{32}$/);
    expect((await fs.stat(key)).size).toBe(32);
  },
);
