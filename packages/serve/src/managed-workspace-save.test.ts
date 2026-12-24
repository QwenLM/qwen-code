/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  inspectSshStorage,
  executeSshBootstrap,
} from './managed-runtime-bootstrap.js';
import { pinHostMachineId } from './managed-runtime-bootstrap.test-helper.js';
import { workspaceUploadRequest } from './managed-workspace-upload.js';

const sha = (data: string | Buffer) =>
  createHash('sha256').update(data).digest('hex');
const original = '\ufeff中文\r\n';
function save(text = 'private-source', before: string | Buffer = original) {
  return {
    protocolVersion: 1,
    operation: 'save',
    uploadId: randomUUID(),
    path: 'file',
    expectedSha256: sha(before),
    sizeBytes: Buffer.byteLength(text),
    sha256: sha(text),
    data: Buffer.from(text).toString('base64'),
  };
}
function status({ data: _data, ...info }: ReturnType<typeof save>) {
  return { ...info, operation: 'save-status' };
}

describe.skipIf(process.platform === 'win32')('Managed Workspace save', () => {
  let base: string;
  let root: string;
  let stateDirectory: string;
  let file: string;
  let envelope: Record<string, unknown>;
  beforeEach(async () => {
    pinHostMachineId();
    base = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'managed-save-')),
    );
    root = path.join(base, 'workspace');
    stateDirectory = path.join(base, 'state');
    file = path.join(root, 'file');
    await fs.mkdir(root);
    await fs.writeFile(file, original);
    const { device, inode } = await inspectSshStorage(root);
    envelope = {
      protocolVersion: 1,
      operation: 'probe',
      nodeId: 'local-files',
      root,
      allowedRoots: [root],
      stateDirectory,
      cwdRelative: '.',
      localRootIdentity: { device, inode },
    };
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(base, { recursive: true, force: true });
  });
  async function run(files: Record<string, unknown>, scope = envelope) {
    return (await executeSshBootstrap({ ...scope, files }))['files'];
  }
  function receipt(info: ReturnType<typeof save>) {
    return path.join(stateDirectory, 'workspace-uploads', info.uploadId);
  }
  it('hashes the BOM and CRLF, preserves mode atomically and never replays source', async () => {
    const text = '\ufeffprivate-source\r\n';
    const info = save(text);
    await fs.chmod(file, 0o751);
    const before = await fs.open(file, 'r');
    try {
      const result = await run(info);
      expect(result).toMatchObject({
        state: 'completed',
        expectedSha256: sha(original),
        sha256: sha(text),
        sizeBytes: Buffer.byteLength(text),
      });
      expect(await before.readFile('utf8')).toBe(original);
      expect(await fs.readFile(file, 'utf8')).toBe(text);
      expect((await fs.stat(file)).mode & 0o777).toBe(0o751);
      await fs.writeFile(file, 'edited later');
      expect(await run(status(info))).toEqual(result);
      expect(await run(info)).toEqual(result);
      expect(await fs.readFile(file, 'utf8')).toBe('edited later');
      for (const name of await fs.readdir(receipt(info))) {
        const entry = await fs.readFile(path.join(receipt(info), name), 'utf8');
        expect(entry).not.toContain('private-source');
        expect(entry).not.toContain(info.data);
      }
      await expect(
        run({ ...info, expectedSha256: sha('different') }),
      ).rejects.toMatchObject({ code: 'ssh_runtime_file_upload_conflict' });
      const { expectedSha256: _expected, ...upload } = info;
      await expect(
        run({ ...upload, operation: 'upload' }),
      ).rejects.toMatchObject({ code: 'ssh_runtime_file_upload_conflict' });
      expect(
        await run({ ...upload, uploadId: randomUUID(), operation: 'upload' }),
      ).toMatchObject({ state: 'failed', code: 'ssh_runtime_file_exists' });
    } finally {
      await before.close();
    }
  });
  it('accepts empty text both ways and exactly 256 KiB with SSH_LOCAL identity', async () => {
    const identity = await inspectSshStorage(root);
    const { localRootIdentity: _local, ...scope } = envelope;
    const marker = {
      ...identity,
      version: 2,
      tenantId: 'tenant',
      storageId: 'storage',
      registrationId: randomUUID(),
    };
    const remote = { ...scope, nodeId: 'ssh-1', identity, marker };
    await executeSshBootstrap({ ...remote, operation: 'register-storage' });
    expect(await run(save(''), remote)).toMatchObject({
      state: 'completed',
      sizeBytes: 0,
    });
    expect(await fs.readFile(file, 'utf8')).toBe('');
    const max = '😄'.repeat(65536);
    expect(await run(save(max, ''), remote)).toMatchObject({
      state: 'completed',
      sizeBytes: 262144,
    });
    expect(await run(save('', max), remote)).toMatchObject({
      state: 'completed',
    });
    expect(
      await run(save('secret', ''), {
        ...remote,
        identity: { ...identity, inode: '1' },
        marker: { ...marker, inode: '1' },
      }),
    ).toMatchObject({ state: 'failed' });
    expect(await fs.readFile(file, 'utf8')).toBe('');
  });
  it('confines the destination to a pinned session worktree and never falls back to root', async () => {
    const worktreeId = 'a'.repeat(32);
    const cwdRelative = `.qwen-managed-worktrees/${worktreeId}`;
    const tree = path.join(root, cwdRelative);
    await fs.mkdir(tree, { recursive: true });
    await fs.writeFile(path.join(tree, 'file'), original);
    const { device, inode } = await inspectSshStorage(tree);
    const sessionFileScope = {
      worktreeId,
      sessionId: 'session',
      worktreeRevision: 1,
      contextDigest: `sha256:${'a'.repeat(64)}`,
      cwdRelative,
      worktreeRootIdentity: { device, inode },
    };
    const scope = { ...envelope, cwdRelative, sessionFileScope };
    expect(await run(save('here'), scope)).toMatchObject({
      state: 'completed',
    });
    expect(await fs.readFile(path.join(tree, 'file'), 'utf8')).toBe('here');
    await fs.rename(tree, tree + '-moved');
    await fs.mkdir(tree);
    await fs.writeFile(path.join(tree, 'file'), original);
    expect(await run(save(), scope)).toMatchObject({ state: 'failed' });
    expect(await fs.readFile(file, 'utf8')).toBe(original);
    expect(await fs.readFile(path.join(tree, 'file'), 'utf8')).toBe(original);
  });
  it('rejects malformed inputs and never accepts save metadata as create', () => {
    const invalid = Buffer.from([0xff]);
    const info = save();
    for (const request of [
      { ...info, expectedSha256: undefined },
      { ...info, expectedSha256: 'F'.repeat(64) },
      { ...info, operation: 'upload' },
      { ...info, operation: 'save-status' },
      { ...info, path: '.git/config' },
      { ...info, path: '../file' },
      save('a\0b'),
      save('x'.repeat(262145)),
      {
        ...info,
        sizeBytes: 1,
        data: invalid.toString('base64'),
        sha256: sha(invalid),
      },
    ]) {
      expect(() => workspaceUploadRequest(request)).toThrow();
    }
  });
  it('rejects missing, nonregular, oversize, binary and symlink targets without writing through a link', async () => {
    const outside = path.join(base, 'other');
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'file'), original);
    await fs.symlink(outside, path.join(root, 'link'));
    await fs.symlink(path.join(outside, 'file'), path.join(root, 'leaf'));
    await fs.mkdir(path.join(root, 'dir'));
    for (const [target, code] of [
      ['missing', 'ssh_runtime_file_changed'],
      ['dir', 'ssh_runtime_file_changed'],
      ['link/file', 'ssh_runtime_file_unavailable'],
      ['leaf', 'ssh_runtime_file_changed'],
    ])
      expect(await run({ ...save(), path: target })).toMatchObject({
        state: 'failed',
        code,
      });
    expect(await fs.readFile(path.join(outside, 'file'), 'utf8')).toBe(
      original,
    );
    for (const bad of [
      Buffer.from([0xff]),
      Buffer.from([0]),
      Buffer.alloc(262145, 'x'),
    ]) {
      await fs.writeFile(file, bad);
      expect(await run(save('ok', bad))).toMatchObject({
        state: 'failed',
        code: 'ssh_runtime_file_changed',
      });
      expect((await fs.readFile(file)).equals(bad)).toBe(true);
    }
    await fs.writeFile(file, original);
    const realLstat = fs.lstat.bind(fs);
    const spy = vi.spyOn(fs, 'lstat').mockImplementation(((
      target: Parameters<typeof fs.lstat>[0],
      options: Parameters<typeof fs.lstat>[1],
    ) => {
      if (String(target).endsWith(`${path.sep}file`))
        throw Object.assign(new Error('io'), { code: 'EIO' });
      return realLstat(target, options);
    }) as typeof fs.lstat);
    try {
      expect(await run(save('ok', original))).toMatchObject({
        state: 'failed',
        code: 'ssh_runtime_file_unavailable',
      });
    } finally {
      spy.mockRestore();
    }
    expect(await fs.readdir(root)).toEqual(
      expect.arrayContaining(['dir', 'file', 'leaf', 'link']),
    );
  });
  it('rechecks the destination after staging, before rename and never overwrites the intervening writer', async () => {
    const link = fs.link.bind(fs);
    vi.spyOn(fs, 'link').mockImplementation(async (from, to) => {
      if (String(to).endsWith('staged.json'))
        await fs.writeFile(file, 'external');
      return link(from, to);
    });
    const info = save();
    const result = await run(info);
    expect(result).toMatchObject({
      state: 'failed',
      code: 'ssh_runtime_file_hash_mismatch',
    });
    expect(await run(info)).toEqual(result);
    expect(await fs.readFile(file, 'utf8')).toBe('external');
    expect(await fs.readdir(root)).toEqual(['file']);
  });
  it('does not follow a parent symlink substituted after staging', async () => {
    const parent = path.join(root, 'sub');
    const outside = path.join(base, 'other');
    await fs.mkdir(parent);
    await fs.mkdir(outside);
    for (const directory of [parent, outside])
      await fs.writeFile(path.join(directory, 'file'), original);
    const link = fs.link.bind(fs);
    vi.spyOn(fs, 'link').mockImplementation(async (from, to) => {
      if (String(to).endsWith('staged.json')) {
        await fs.rename(parent, parent + '-moved');
        await fs.symlink(outside, parent);
      }
      return link(from, to);
    });
    const result = run({ ...save(), path: 'sub/file' });
    if (process.platform === 'linux')
      expect(await result).toMatchObject({ state: 'failed' });
    else await expect(result).rejects.toThrow();
    expect(await fs.readFile(path.join(outside, 'file'), 'utf8')).toBe(
      original,
    );
    expect(await fs.readdir(outside)).toEqual(['file']);
    expect(
      await fs.readFile(path.join(parent + '-moved', 'file'), 'utf8'),
    ).toBe(original);
  });
  it('serializes two aliases of the same revision with distinct operation ids', async () => {
    const dir = path.join(root, 'sub');
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, 'file'), original);
    const results = await Promise.all([
      run({ ...save('first'), path: 'sub/file' }),
      run(save('second'), { ...envelope, cwdRelative: 'sub' }),
    ]);
    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ state: 'completed' }),
        expect.objectContaining({
          state: 'failed',
          code: 'ssh_runtime_file_hash_mismatch',
        }),
      ]),
    );
    expect(['first', 'second']).toContain(
      await fs.readFile(path.join(dir, 'file'), 'utf8'),
    );
    expect(await fs.readdir(dir)).toEqual(['file']);
  });
  it.each([true, false])(
    'requires both the staged identity and the final bytes to reconcile a missing receipt: %s',
    async (matching) => {
      const info = save();
      expect(await run(info)).toMatchObject({ state: 'completed' });
      await fs.unlink(path.join(receipt(info), 'receipt.json'));
      expect(await run(status(info))).toMatchObject({ state: 'pending' });
      if (!matching) {
        await fs.rename(file, file + '.old');
        await fs.writeFile(file, 'private-source');
      }
      vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      });
      const result = await run(status(info));
      expect(result).toMatchObject({
        state: matching ? 'completed' : 'failed',
      });
      expect(await run(info)).toEqual(result);
    },
  );
  it('does not settle a failure on cleanup after publication', async () => {
    const info = save();
    const rmdir = fs.rmdir.bind(fs);
    const spy = vi.spyOn(fs, 'rmdir').mockImplementation(async (directory) => {
      if (String(directory).endsWith('.qwen-managed-save.lock'))
        throw Object.assign(new Error('cleanup'), { code: 'EACCES' });
      await rmdir(directory);
    });
    await expect(run(info)).rejects.toThrow('cleanup');
    expect(await fs.readFile(file, 'utf8')).toBe('private-source');
    await expect(
      fs.stat(path.join(receipt(info), 'receipt.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await run(status(info))).toMatchObject({ state: 'pending' });
    spy.mockRestore();
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    });
    expect(await run(status(info))).toMatchObject({ state: 'completed' });
    expect(await fs.readdir(root)).toEqual(['file']);
  });
  it('tombstones before dispatch; a late save cannot mutate', async () => {
    const info = save();
    const result = await run(status(info));
    expect(result).toMatchObject({
      state: 'failed',
      code: 'ssh_runtime_file_upload_not_started',
    });
    expect(await run(info)).toEqual(result);
    expect(await fs.readFile(file, 'utf8')).toBe(original);
  });

  it('blocks a double ancestor symlink swap from pinning an external parent directory', async () => {
    const insideDir = path.join(root, 'a', 'b');
    const outsideBase = path.join(base, 'outside');
    const outsideDir = path.join(outsideBase, 'b');
    await fs.mkdir(insideDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(path.join(insideDir, 'file'), original);
    await fs.writeFile(path.join(outsideDir, 'file'), original);
    const aPath = path.join(root, 'a');
    const aBackup = path.join(root, 'a-backup');
    const realOpen = fs.open.bind(fs);
    const realLstat = fs.lstat.bind(fs);
    let openSwapped = false;
    let lstatSwapped = false;
    vi.spyOn(fs, 'open').mockImplementation(async (target, flags, mode) => {
      if (!openSwapped && String(target) === insideDir) {
        openSwapped = true;
        await fs.rename(aPath, aBackup);
        await fs.symlink(outsideBase, aPath);
        try {
          return await realOpen(target, flags, mode);
        } finally {
          await fs.unlink(aPath);
          await fs.rename(aBackup, aPath);
        }
      }
      return realOpen(target, flags, mode);
    });
    vi.spyOn(fs, 'lstat').mockImplementation((async (
      target: Parameters<typeof fs.lstat>[0],
      options?: Parameters<typeof fs.lstat>[1],
    ) => {
      if (openSwapped && !lstatSwapped && String(target) === insideDir) {
        lstatSwapped = true;
        await fs.rename(aPath, aBackup);
        await fs.symlink(outsideBase, aPath);
        try {
          return await realLstat(target, options as never);
        } finally {
          await fs.unlink(aPath);
          await fs.rename(aBackup, aPath);
        }
      }
      return realLstat(target, options as never);
    }) as typeof fs.lstat);
    const result = await run({ ...save('overwritten'), path: 'a/b/file' });
    expect(result).toMatchObject({
      state: 'failed',
      code: 'ssh_runtime_file_changed',
    });
    expect(await fs.readFile(path.join(outsideDir, 'file'), 'utf8')).toBe(
      original,
    );
    expect(await fs.readFile(path.join(insideDir, 'file'), 'utf8')).toBe(
      original,
    );
  });

  it('rejects case-folded reserved paths and releases stale locks when target becomes unreadable', async () => {
    for (const reserved of [
      '.GIT',
      '.Git/config',
      '.QWEN-MANAGED-STORAGE.JSON',
      '.QWEN-CHILD-WORKSPACES/a',
    ]) {
      expect(() =>
        workspaceUploadRequest({ ...save('x'), path: reserved }),
      ).toThrow();
    }
    const info = save('updated');
    const sibling = path.join(root, 'b.txt');
    await fs.writeFile(sibling, 'before-b');
    const rmdir = fs.rmdir.bind(fs);
    const failCleanup = vi
      .spyOn(fs, 'rmdir')
      .mockImplementation(async (directory) => {
        if (String(directory).endsWith('.qwen-managed-save.lock'))
          throw Object.assign(new Error('crash'), { code: 'EACCES' });
        await rmdir(directory);
      });
    await expect(run(info)).rejects.toThrow('crash');
    failCleanup.mockRestore();
    await fs.unlink(path.join(receipt(info), 'staged.json'));
    await fs.chmod(file, 0o000);
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    });
    try {
      expect(await run(status(info))).toMatchObject({
        state: 'failed',
        code: 'ssh_runtime_file_upload_incomplete',
      });
      expect(
        await run({
          ...save('after-b', 'before-b'),
          path: 'b.txt',
        }),
      ).toMatchObject({ state: 'completed' });
      expect(await fs.readFile(sibling, 'utf8')).toBe('after-b');
    } finally {
      await fs.chmod(file, 0o600);
    }
  });
});
