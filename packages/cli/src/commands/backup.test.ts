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
import { DirectoryBackupStorage } from '@qwen-code/serve/backup/directory.js';
import { BackupService } from '@qwen-code/serve/backup/engine.js';
import { backupCommand } from './backup.js';

const repository = '1'.repeat(32);
let root: string;
let home: string;
let runtime: string;
let target: string;
let key: string;
let output: string;

beforeEach(async () => {
  root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'backup-cli-')),
  );
  home = path.join(root, '.qwen');
  runtime = path.join(root, 'runtime');
  target = path.join(root, 'backups');
  key = path.join(root, 'key');
  vi.stubEnv('HOME', root);
  vi.stubEnv('USERPROFILE', root);
  vi.stubEnv('QWEN_HOME', home);
  vi.stubEnv('QWEN_RUNTIME_DIR', runtime);
  await fs.mkdir(home);
  await fs.mkdir(path.join(runtime, 'memories'), { recursive: true });
  await fs.mkdir(target);
  await fs.writeFile(key, randomBytes(32), { mode: 0o600 });
  await fs.writeFile(path.join(home, 'QWEN.md'), 'original');
  await fs.writeFile(path.join(home, 'oauth_creds.json'), 'excluded');
  await fs.writeFile(path.join(runtime, 'memories', 'topic.md'), 'memory');
  output = '';
  vi.spyOn(process.stdout, 'write').mockImplementation(
    (chunk, _encoding, callback) => {
      output += String(chunk);
      callback?.();
      return true;
    },
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

async function run(...args: string[]) {
  output = '';
  await yargs([
    'backup',
    ...args,
    '--repository-id',
    repository,
    '--key-file',
    key,
  ])
    .command(backupCommand)
    .exitProcess(false)
    .fail((message, error) => {
      throw error ?? new Error(message);
    })
    .parseAsync();
  return JSON.parse(output);
}

it('restores the selected version without local state or credentials', async () => {
  await run('init', '--to', target);
  const first = await run('create', '--to', target);
  expect(first.excluded).toContain('Managed');
  expect(first.fileCount).toBe(2);
  await fs.writeFile(path.join(home, 'QWEN.md'), 'changed');
  const second = await run('create', '--to', target);
  await fs.rename(home, `${home}-lost`);
  await fs.rename(runtime, `${runtime}-lost`);
  const list = await run('list', '--from', target);
  expect(list).toHaveLength(2);
  expect(list).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ snapshotId: first.snapshotId }),
      expect.objectContaining({ snapshotId: second.snapshotId }),
    ]),
  );
  const to = path.join(root, 'recovered');
  await run('restore', first.snapshotId, '--from', target, '--to', to);
  expect(await fs.readFile(path.join(to, 'QWEN.md'), 'utf8')).toBe('original');
  expect(await fs.readFile(path.join(to, 'memories', 'topic.md'), 'utf8')).toBe(
    'memory',
  );
  expect(await fs.readdir(to)).toEqual(['QWEN.md', 'memories']);
  await expect(fs.stat(home)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('does not publish a snapshot when a source changes after the first block', async () => {
  await run('init', '--to', target);
  const source = path.join(home, 'QWEN.md');
  await fs.truncate(source, 5 * 1024 * 1024);
  const put = DirectoryBackupStorage.prototype.putIfAbsent;
  vi.spyOn(
    DirectoryBackupStorage.prototype,
    'putIfAbsent',
  ).mockImplementationOnce(async function (
    this: DirectoryBackupStorage,
    name,
    data,
  ) {
    const written = await put.call(this, name, data);
    await fs.truncate(source, 1);
    return written;
  });
  await expect(run('create', '--to', target)).rejects.toThrow(
    'collect backup sources',
  );
  expect((await fs.stat(source)).size).toBe(1);
  expect(await run('list', '--from', target)).toEqual([]);
});

it('backs up complete transcript records only on explicit request', async () => {
  const sessionId = 'a'.repeat(32);
  const file = `projects/demo/chats/${sessionId}.jsonl`;
  const record =
    JSON.stringify({
      sessionId,
      uuid: 'first',
      parentUuid: null,
      timestamp: '2026-12-26T00:00:00Z',
      cwd: '/demo',
      version: '1',
      type: 'user',
    }) + '\n';
  await fs.mkdir(path.dirname(path.join(runtime, file)), { recursive: true });
  await fs.writeFile(path.join(runtime, file), record + '{');
  await run('init', '--to', target);
  const ordinary = await run('create', '--to', target);
  expect(ordinary.sources).not.toContain('sessions');
  expect(ordinary.excluded).toContain('sessions');
  const snapshot = await run('create', '--to', target, '--include-sessions');
  expect(snapshot.sources).toContain('sessions');
  expect(snapshot.excluded).not.toContain('sessions');
  const to = path.join(root, 'restored');
  const result = await run(
    'restore',
    snapshot.snapshotId,
    '--from',
    target,
    '--to',
    to,
  );
  expect(result.excluded).not.toContain('sessions');
  expect(await fs.readFile(path.join(to, file), 'utf8')).toBe(record);
});

it('rejects mixed, unknown and mislabeled sources before publishing files', async () => {
  await run('init', '--to', target);
  const storage = await DirectoryBackupStorage.open({
    directory: target,
    repositoryId: repository,
    protectedRoots: [home, runtime],
  });
  const service = await BackupService.open(
    storage,
    repository,
    await fs.readFile(key),
  );
  const ordinary = { source: 'global', path: 'QWEN.md', data: randomBytes(8) };
  const memory = {
    source: 'user-memory',
    path: 'memories/topic.md',
    data: randomBytes(8),
  };
  const dest = path.join(root, 'new');
  for (const files of [
    [ordinary, { ...memory, source: 'unknown' }],
    [{ ...memory, source: 'global' }],
    [{ ...ordinary, source: 'sessions' }],
  ]) {
    const { snapshotId } = await service.create(files);
    await expect(
      run('restore', snapshotId, '--from', target, '--to', dest),
    ).rejects.toThrow('snapshot sources');
    await expect(fs.stat(dest)).rejects.toMatchObject({ code: 'ENOENT' });
  }
});

it('only initializes explicitly and requires a valid independent key before writing', async () => {
  await expect(run('list', '--from', target)).rejects.toThrow();
  await expect(run('create', '--to', target)).rejects.toThrow();
  await expect(
    run(
      'restore',
      repository,
      '--from',
      target,
      '--to',
      path.join(root, 'new'),
    ),
  ).rejects.toThrow();
  await fs.writeFile(key, randomBytes(31));
  await expect(run('init', '--to', target)).rejects.toThrow('key file');
  for (const dir of [home, runtime, target]) {
    key = path.join(dir, 'bad');
    await fs.writeFile(key, randomBytes(32), { mode: 0o600 });
    await expect(run('init', '--to', target)).rejects.toThrow('key file');
    await fs.unlink(key);
  }
  expect(await fs.readdir(target)).toEqual([]);
});

it('refuses existing, linked and protected destinations and a wrong recovery key', async () => {
  await run('init', '--to', target);
  const { snapshotId } = await run('create', '--to', target);
  const restore = (to: string) =>
    run('restore', snapshotId, '--from', target, '--to', to);
  const empty = path.join(root, 'empty');
  await fs.mkdir(empty);
  await expect(restore(empty)).rejects.toThrow();
  const link = path.join(root, 'linked');
  await fs.symlink(empty, link, 'junction');
  await expect(restore(path.join(link, 'child'))).rejects.toThrow();
  expect(await fs.readdir(empty)).toEqual([]);
  for (const dir of [home, runtime, target])
    await expect(restore(path.join(dir, 'child'))).rejects.toThrow();
  await fs.writeFile(key, randomBytes(32));
  const to = path.join(root, 'new');
  await expect(restore(to)).rejects.toThrow('open repository');
  await expect(fs.stat(to)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('uses the global runtime setting and verifies all objects before creating output', async () => {
  vi.stubEnv('QWEN_RUNTIME_DIR', undefined);
  await fs.writeFile(
    path.join(home, 'settings.json'),
    JSON.stringify({ advanced: { runtimeOutputDir: runtime } }),
  );
  await run('init', '--to', target);
  const { snapshotId, fileCount } = await run('create', '--to', target);
  expect(fileCount).toBe(2);
  const objects = path.join(
    target,
    'qwen-code',
    repository,
    'objects',
    snapshotId,
  );
  await fs.writeFile(
    path.join(objects, (await fs.readdir(objects))[0]),
    'corrupt',
  );
  const to = path.join(root, 'out');
  await expect(
    run('restore', snapshotId, '--from', target, '--to', to),
  ).rejects.toThrow('verify snapshot');
  await expect(fs.stat(to)).rejects.toMatchObject({ code: 'ENOENT' });
});
