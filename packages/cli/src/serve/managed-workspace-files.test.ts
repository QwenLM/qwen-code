/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  readWorkspaceFiles,
  type SessionWorkspaceFileScope,
} from './managed-workspace-files.js';

describe('Managed Workspace file snapshots', () => {
  let root: string;
  let identity: { device: string; inode: string };
  beforeEach(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-reference-unit-')),
    );
    const stat = await fs.stat(root, { bigint: true });
    identity = { device: String(stat.dev), inode: String(stat.ino) };
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  const request = (
    operation: string,
    fields: Record<string, unknown> = {},
    cwd = '.',
  ) =>
    readWorkspaceFiles(
      root,
      cwd,
      { protocolVersion: 1, operation, ...fields },
      identity,
    );

  it('browses directories, searches paths and preserves exact UTF-8 including BOM', async () => {
    await fs.mkdir(path.join(root, 'folder with spaces'));
    const text = '\uFEFF你好\r\n  exact\n';
    await fs.writeFile(path.join(root, 'folder with spaces', 'same.ts'), text);
    await fs.writeFile(path.join(root, 'same.ts'), 'different');
    const listing = await request('query');
    expect(listing['entries']).toEqual(
      expect.arrayContaining([
        {
          path: 'folder with spaces',
          name: 'folder with spaces',
          kind: 'directory',
        },
      ]),
    );
    const search = await request('query', { query: 'same.ts' });
    expect(
      (search['entries'] as Array<{ path: string }>)
        .map((entry) => entry.path)
        .sort(),
    ).toEqual(['folder with spaces/same.ts', 'same.ts']);
    const read = await request(
      'read',
      { path: 'same.ts' },
      'folder with spaces',
    );
    expect(read['text']).toBe(text);
    expect(read['byteLength']).toBe(Buffer.byteLength(text));
    expect(read['sha256']).toMatch(/^[a-f0-9]{64}$/);
  });

  it.each([
    '../secret',
    '/etc/passwd',
    'a/../secret',
    'a//b',
    'a\\b',
    '.git/config',
    '.qwen-managed-storage.json',
    '\u0000',
  ])('refuses %s', async (relative) => {
    await expect(request('read', { path: relative })).rejects.toThrow();
  });

  it('permits only the internally resolved Session base and still blocks private relative paths', async () => {
    const cwd = '.qwen-managed-worktrees/owned/src';
    const target = path.join(root, '.qwen-managed-worktrees/owned');
    await fs.mkdir(path.join(root, cwd), { recursive: true });
    await fs.writeFile(path.join(root, cwd, 'a.txt'), 'owned');
    const stat = await fs.stat(target, { bigint: true });
    const scope: SessionWorkspaceFileScope = {
      sessionId: 'session-a',
      contextDigest: `sha256:${'a'.repeat(64)}`,
      worktreeId: 'owned',
      worktreeRevision: 2,
      cwdRelative: cwd,
      worktreeRootIdentity: {
        device: String(stat.dev),
        inode: String(stat.ino),
      },
    };
    const read = (relative: string, proof = scope) =>
      readWorkspaceFiles(
        root,
        cwd,
        { protocolVersion: 1, operation: 'read', path: relative },
        identity,
        proof,
      );
    await expect(request('read', { path: 'a.txt' }, cwd)).rejects.toThrow();
    expect((await read('a.txt'))['text']).toBe('owned');
    for (const relative of [
      '../a.txt',
      '.git/config',
      '.qwen-managed-worktrees/other/a.txt',
    ]) {
      await expect(read(relative)).rejects.toThrow();
    }
    await expect(
      read('a.txt', { ...scope, worktreeId: 'other' }),
    ).rejects.toThrow();
    await fs.rename(target, `${target}-moved`);
    await fs.mkdir(path.join(root, cwd), { recursive: true });
    await fs.writeFile(path.join(root, cwd, 'a.txt'), 'replacement');
    await expect(read('a.txt')).rejects.toMatchObject({
      code: 'ssh_runtime_file_changed',
    });
  });

  it('reads the root instruction files once, inside the root and within the reply bound', async () => {
    await expect(request('instructions')).resolves.toEqual({
      protocolVersion: 1,
      files: [],
    });
    await fs.writeFile(path.join(root, 'QWEN.md'), 'q');
    await fs.symlink('QWEN.md', path.join(root, 'AGENTS.md'));
    await expect(request('instructions')).resolves.toEqual({
      protocolVersion: 1,
      files: [{ name: 'QWEN.md', text: 'q' }],
    });
    const outside = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-reference-outside-')),
    );
    try {
      await fs.writeFile(path.join(outside, 'secret'), 's');
      await fs.rm(path.join(root, 'AGENTS.md'));
      await fs.symlink(
        path.join(outside, 'secret'),
        path.join(root, 'AGENTS.md'),
      );
      await expect(request('instructions')).resolves.toEqual({
        protocolVersion: 1,
        files: [{ name: 'QWEN.md', text: 'q' }],
      });
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
    await fs.rm(path.join(root, 'AGENTS.md'));
    await fs.writeFile(path.join(root, 'QWEN.md'), 'x'.repeat(70 * 1024));
    await fs.writeFile(path.join(root, 'AGENTS.md'), '"'.repeat(20 * 1024));
    const files = (await request('instructions'))['files'] as Array<{
      name: string;
      text: string;
    }>;
    expect(files.map((file) => file.name)).toEqual(['QWEN.md', 'AGENTS.md']);
    expect(Buffer.byteLength(JSON.stringify(files))).toBeLessThanOrEqual(
      56 * 1024,
    );
    expect(files[0]!.text).toMatch(/\n\[Truncated: [^\]]+\]$/);
    expect(files[1]!.text).toBe('"'.repeat(20 * 1024));
  });

  it('refuses symlink files, symlink ancestors, wrong root identity and special files', async () => {
    await fs.writeFile(path.join(root, 'real'), 'text');
    await fs.symlink(path.join(root, 'real'), path.join(root, 'link'));
    await fs.symlink(root, path.join(root, 'alias'));
    await expect(request('read', { path: 'link' })).rejects.toThrow();
    await expect(request('read', { path: 'alias/real' })).rejects.toThrow();
    await expect(request('read', { path: '.' })).rejects.toThrow();
    identity = { ...identity, inode: '0' };
    await expect(request('query')).rejects.toThrow();
  });

  it.each([
    Buffer.alloc(0),
    Buffer.from([0xff]),
    Buffer.from('a\0b'),
    Buffer.alloc(24577, 97),
  ])('refuses unsupported content %#', async (bytes) => {
    await fs.writeFile(path.join(root, 'input'), bytes);
    await expect(request('read', { path: 'input' })).rejects.toThrow();
  });

  it('bounds both directory results and escaped snapshot bytes', async () => {
    await Promise.all(
      Array.from({ length: 60 }, (_, n) =>
        fs.writeFile(path.join(root, `${n}.txt`), 'text'),
      ),
    );
    const listing = await request('query');
    expect(listing['truncated']).toBe(true);
    expect(listing['entries']).toHaveLength(50);
    await fs.writeFile(path.join(root, 'escaped.txt'), '\u0001'.repeat(10000));
    await expect(request('read', { path: 'escaped.txt' })).rejects.toThrow(
      'unavailable',
    );
    expect(await fs.readdir(root)).toHaveLength(61);
  });
});
