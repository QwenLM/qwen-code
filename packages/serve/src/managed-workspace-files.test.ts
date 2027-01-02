/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, openSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isPrivateWorkspaceSegment,
  readWorkspaceFiles,
  sessionWorkspaceFileScope,
  type SessionWorkspaceFileScope,
} from './managed-workspace-files.js';

const hasMkfifo = (() => {
  try {
    execFileSync('sh', ['-c', 'command -v mkfifo'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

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
    await fs.writeFile(path.join(root, 'AGENTS.md'), '"'.repeat(10 * 1024));
    const files = async () => {
      const read = (await request('instructions'))['files'] as Array<{
        name: string;
        text: string;
      }>;
      expect(read.map((file) => file.name)).toEqual(['QWEN.md', 'AGENTS.md']);
      expect(Buffer.byteLength(JSON.stringify(read))).toBeLessThanOrEqual(
        56 * 1024,
      );
      return read.map((file) => file.text);
    };
    const [qwen, agents] = await files();
    expect(qwen).toMatch(/^x+\n\[Truncated: [^\]]+\]$/);
    expect(agents).toBe('"'.repeat(10 * 1024));

    // Two files that each fit the per-file cap share the reply instead of
    // the first losing all of its text to the second.
    await fs.writeFile(path.join(root, 'QWEN.md'), 'x'.repeat(60 * 1024));
    await fs.writeFile(path.join(root, 'AGENTS.md'), 'y'.repeat(60 * 1024));
    for (const [text, char] of (await files()).map(
      (text, index) => [text, 'xy'[index]!] as const,
    )) {
      expect(text).toMatch(new RegExp(`^${char}{27000,}\\n\\[Truncated: `));
    }

    // Both cuts, the per-file one and the reply one, end on a code point.
    await fs.writeFile(path.join(root, 'QWEN.md'), '中'.repeat(30 * 1024));
    await fs.writeFile(path.join(root, 'AGENTS.md'), '😀'.repeat(16 * 1024));
    for (const text of await files()) {
      expect(text).toMatch(/\n\[Truncated: [^\]]+\]$/);
      expect(Buffer.from(text, 'utf8').toString('utf8')).toBe(text);
    }
  });

  it('walks nested instruction files, skips private dirs, dedupes symlinks, and pages within 56 KiB', async () => {
    await fs.writeFile(path.join(root, 'QWEN.md'), 'root qwen');
    await fs.symlink('QWEN.md', path.join(root, 'AGENTS.md'));
    await fs.mkdir(path.join(root, 'packages/payments'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'packages/payments/QWEN.md'),
      'payments qwen',
    );
    await fs.writeFile(
      path.join(root, 'packages/payments/AGENTS.md'),
      'payments agents',
    );
    // Skipped directories must never contribute files.
    for (const dir of [
      '.git',
      'node_modules/pkg',
      '.qwen-child-workspaces/c1',
      '.qwen-managed-worktrees/w1',
    ]) {
      await fs.mkdir(path.join(root, dir), { recursive: true });
      await fs.writeFile(path.join(root, dir, 'QWEN.md'), `skip-${dir}`);
    }
    // Symlinked directories and symlinks escaping the root are ignored.
    await fs.mkdir(path.join(root, 'real-sub'), { recursive: true });
    await fs.writeFile(path.join(root, 'real-sub/QWEN.md'), 'real sub');
    await fs.symlink(
      path.join(root, 'real-sub'),
      path.join(root, 'linked-sub'),
    );
    const outside = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-recursive-outside-')),
    );
    try {
      await fs.writeFile(path.join(outside, 'secret.md'), 'secret');
      await fs.mkdir(path.join(root, 'escaped'), { recursive: true });
      await fs.symlink(
        path.join(outside, 'secret.md'),
        path.join(root, 'escaped/QWEN.md'),
      );
      // Symlinks targeting private workspace directories or files are ignored.
      await fs.writeFile(path.join(root, '.git/config'), 'git-secret');
      await fs.writeFile(
        path.join(root, '.qwen-managed-storage.json'),
        'storage-secret',
      );
      await fs.mkdir(path.join(root, 'private-links'), { recursive: true });
      await fs.symlink(
        path.join(root, '.git/config'),
        path.join(root, 'private-links/QWEN.md'),
      );
      await fs.symlink(
        path.join(root, '.qwen-managed-worktrees/w1/QWEN.md'),
        path.join(root, 'private-links/AGENTS.md'),
      );
      await fs.mkdir(path.join(root, 'private-links/child'), {
        recursive: true,
      });
      await fs.symlink(
        path.join(root, '.qwen-child-workspaces/c1/QWEN.md'),
        path.join(root, 'private-links/child/QWEN.md'),
      );
      await fs.symlink(
        path.join(root, '.qwen-managed-storage.json'),
        path.join(root, 'private-links/child/AGENTS.md'),
      );
      // Two symlinks to one non-candidate file keep only the earlier path.
      await fs.mkdir(path.join(root, 'shared'), { recursive: true });
      await fs.writeFile(path.join(root, 'shared/rules.md'), 'shared');
      await fs.symlink(
        path.join(root, 'shared/rules.md'),
        path.join(root, 'packages/AGENTS.md'),
      );
      await fs.symlink(
        path.join(root, 'shared/rules.md'),
        path.join(root, 'packages/QWEN.md'),
      );
      // Symlink pointing to another candidate yields to the canonical candidate.
      await fs.mkdir(path.join(root, 'alias'), { recursive: true });
      await fs.symlink(
        path.join(root, 'QWEN.md'),
        path.join(root, 'alias/QWEN.md'),
      );

      const page = await request('instructions', { recursive: true });
      expect(page).toEqual({
        protocolVersion: 1,
        files: [
          { name: 'QWEN.md', text: 'root qwen' },
          { name: 'packages/AGENTS.md', text: 'shared' },
          { name: 'packages/payments/AGENTS.md', text: 'payments agents' },
          { name: 'packages/payments/QWEN.md', text: 'payments qwen' },
          { name: 'real-sub/QWEN.md', text: 'real sub' },
        ],
        truncated: false,
      });
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }

    // Invalid recursive / after parameters are rejected.
    await expect(
      request('instructions', { recursive: 'yes' }),
    ).rejects.toMatchObject({ code: 'ssh_runtime_file_invalid_request' });
    await expect(
      request('instructions', { after: 'QWEN.md' }),
    ).rejects.toMatchObject({ code: 'ssh_runtime_file_invalid_request' });
    await expect(
      request('instructions', { recursive: true, after: '' }),
    ).rejects.toMatchObject({ code: 'ssh_runtime_file_invalid_request' });
  });

  it('reads the rule files whole, and names the ones it leaves out', async () => {
    const write = async (name: string, content: string | Buffer) => {
      const file = path.join(root, name);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, content);
    };
    await expect(request('instructions', { rules: true })).resolves.toEqual({
      protocolVersion: 1,
      rules: [],
      truncated: false,
    });

    const sql = '---\r\npaths: ["**/*.sql"]\r\n---\r\n规则\n';
    await write('.qwen/rules/data/sql.md', sql);
    await write('.qwen/rules/base.md', ' BASE ');
    await write('.qwen/rules/Z.md', '');
    await write('.qwen/rules/notes.txt', 'not a rule');
    await write('.qwen/other/a.md', 'not a rule');
    await write('sub/.qwen/rules/a.md', 'not the root');
    await write('QWEN.md', 'not a rule');
    await write('.qwen/rules/binary.md', Buffer.from([0x61, 0xff, 0x62]));
    await write('.qwen/rules/nul.md', 'a\0b');
    await write('.qwen/rules/large.md', 'x'.repeat(64 * 1024 + 1));
    // Within the size limit, but not within one reply.
    await write('.qwen/rules/wide.md', 'x'.repeat(64 * 1024));
    await fs.symlink(
      path.join(root, '.qwen/rules/base.md'),
      path.join(root, '.qwen/rules/link.md'),
    );
    await fs.symlink(
      path.join(root, 'sub/.qwen/rules'),
      path.join(root, '.qwen/rules/linked'),
    );
    await expect(request('instructions', { rules: true })).resolves.toEqual({
      protocolVersion: 1,
      rules: [
        { name: '.qwen/rules/Z.md', text: '' },
        { name: '.qwen/rules/base.md', text: ' BASE ' },
        { name: '.qwen/rules/binary.md', skipped: 'invalid_text' },
        { name: '.qwen/rules/data/sql.md', text: sql },
        { name: '.qwen/rules/large.md', skipped: 'file_too_large' },
        { name: '.qwen/rules/nul.md', skipped: 'invalid_text' },
        { name: '.qwen/rules/wide.md', skipped: 'file_too_large' },
      ],
      truncated: false,
    });

    // A linked directory can lead out of the Workspace.
    await fs.rename(path.join(root, '.qwen'), path.join(root, 'moved'));
    await fs.symlink(path.join(root, 'moved'), path.join(root, '.qwen'));
    expect((await request('instructions', { rules: true }))['rules']).toEqual(
      [],
    );
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'reports rule files and directories that it cannot read',
    async () => {
      const rules = path.join(root, '.qwen/rules');
      await fs.mkdir(path.join(rules, 'closed'), { recursive: true });
      await fs.writeFile(path.join(rules, 'a.md'), 'a', { mode: 0 });
      await fs.chmod(path.join(rules, 'closed'), 0);
      try {
        await expect(request('instructions', { rules: true })).resolves.toEqual(
          {
            protocolVersion: 1,
            rules: [{ name: '.qwen/rules/a.md', skipped: 'unreadable' }],
            truncated: true,
          },
        );
      } finally {
        await fs.chmod(path.join(rules, 'closed'), 0o700);
      }
    },
  );

  it('pages the rule files and stops at 256 of them', async () => {
    const rules = path.join(root, '.qwen/rules');
    await fs.mkdir(rules, { recursive: true });
    for (const name of ['a', 'b', 'c', 'd', 'e'])
      await fs.writeFile(path.join(rules, `${name}.md`), name.repeat(25_000));
    const names: string[] = [];
    const sizes: number[] = [];
    let after: string | undefined;
    do {
      const page = (await request('instructions', {
        rules: true,
        ...(after && { after }),
      })) as { rules: Array<{ name: string; text: string }>; next?: string };
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(
        56 * 1024,
      );
      expect(page.rules.every(({ text }) => text.length === 25_000)).toBe(true);
      names.push(...page.rules.map(({ name }) => name));
      sizes.push(page.rules.length);
      after = page.next;
    } while (after);
    expect(sizes).toEqual([2, 2, 1]);
    expect(names).toEqual(
      ['a', 'b', 'c', 'd', 'e'].map((name) => `.qwen/rules/${name}.md`),
    );

    for (let index = 0; index < 252; index++)
      await fs.writeFile(path.join(rules, `n${index}.md`), 'x');
    const capped = await request('instructions', {
      rules: true,
      after: '.qwen/rules/e.md',
    });
    expect(capped['truncated']).toBe(true);
    expect(capped['rules']).toHaveLength(251);

    for (const fields of [
      { rules: false },
      { rules: 'yes' },
      { rules: true, recursive: true },
      { rules: true, after: '' },
    ]) {
      await expect(request('instructions', fields)).rejects.toMatchObject({
        code: 'ssh_runtime_file_invalid_request',
      });
    }
  });

  it('counts the cursor when it fills a page of rules', async () => {
    await fs.mkdir(path.join(root, '.qwen/rules'), { recursive: true });
    const [a, b, c] = ['a', 'b', 'c'].map((name) => `.qwen/rules/${name}.md`);
    const page = (text: string) => ({
      protocolVersion: 1,
      rules: [
        { name: a, text },
        { name: b, text: 'b' },
      ],
      next: b,
      truncated: false,
    });
    const text = 'a'.repeat(
      56 * 1024 - Buffer.byteLength(JSON.stringify(page(''))),
    );
    await fs.writeFile(path.join(root, a!), text);
    await fs.writeFile(path.join(root, b!), 'b');
    await fs.writeFile(path.join(root, c!), 'c');
    expect(await request('instructions', { rules: true })).toEqual(page(text));

    await fs.appendFile(path.join(root, a!), 'a');
    expect(await request('instructions', { rules: true })).toEqual({
      ...page(text),
      rules: [{ name: a, text: `${text}a` }],
      next: a,
    });
  });

  it('preserves root and sibling symlink scopes while deduplicating along ancestor chains', async () => {
    await fs.mkdir(path.join(root, 'pkg'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'pkg/QWEN.md'),
      'shared repository policy',
    );
    await fs.symlink(
      path.join(root, 'pkg/QWEN.md'),
      path.join(root, 'QWEN.md'),
    );
    await fs.mkdir(path.join(root, 'packages/a'), { recursive: true });
    await fs.mkdir(path.join(root, 'packages/b'), { recursive: true });
    await fs.writeFile(path.join(root, 'packages/a/QWEN.md'), 'shared module');
    await fs.symlink(
      path.join(root, 'packages/a/QWEN.md'),
      path.join(root, 'packages/b/QWEN.md'),
    );

    const legacyRoot = await request('instructions');
    expect(legacyRoot).toEqual({
      protocolVersion: 1,
      files: [{ name: 'QWEN.md', text: 'shared repository policy' }],
    });

    const recursive = await request('instructions', { recursive: true });
    expect(recursive).toEqual({
      protocolVersion: 1,
      files: [
        { name: 'QWEN.md', text: 'shared repository policy' },
        { name: 'packages/a/QWEN.md', text: 'shared module' },
        { name: 'packages/b/QWEN.md', text: 'shared module' },
      ],
      truncated: false,
    });
  });

  it('pages large recursive instruction sets within 56 KiB and reports candidate truncation', async () => {
    for (const dir of ['a', 'b', 'c']) {
      await fs.mkdir(path.join(root, dir), { recursive: true });
      await fs.writeFile(
        path.join(root, dir, 'QWEN.md'),
        dir.repeat(35 * 1024),
      );
    }
    const collected: Array<{ name: string; text: string }> = [];
    let after: string | undefined;
    let pages = 0;
    for (;;) {
      const response = (await request('instructions', {
        recursive: true,
        ...(after ? { after } : {}),
      })) as {
        protocolVersion: number;
        files: Array<{ name: string; text: string }>;
        next?: string;
        truncated: boolean;
      };
      expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(
        56 * 1024,
      );
      expect(response.truncated).toBe(false);
      collected.push(...response.files);
      pages++;
      if (!response.next) break;
      after = response.next;
      expect(pages).toBeLessThan(10);
    }
    expect(pages).toBe(3);
    expect(collected.map((file) => file.name)).toEqual([
      'a/QWEN.md',
      'b/QWEN.md',
      'c/QWEN.md',
    ]);
    expect(collected[0]!.text).toBe('a'.repeat(35 * 1024));

    // A single file exceeding 56 KiB JSON-encoded is trimmed cleanly on a code point.
    await fs.mkdir(path.join(root, 'huge'), { recursive: true });
    await fs.writeFile(path.join(root, 'huge/QWEN.md'), '中'.repeat(30 * 1024));
    const hugePage = (await request('instructions', {
      recursive: true,
      after: 'c/QWEN.md',
    })) as { files: Array<{ name: string; text: string }> };
    expect(Buffer.byteLength(JSON.stringify(hugePage))).toBeLessThanOrEqual(
      56 * 1024,
    );
    expect(hugePage.files).toHaveLength(1);
    expect(hugePage.files[0]!.name).toBe('huge/QWEN.md');
    expect(hugePage.files[0]!.text).toMatch(/\n\[Truncated: [^\]]+\]$/);

    // More than 64 candidates sets truncated: true.
    for (let i = 0; i < 65; i++) {
      const dir = path.join(root, `m${String(i).padStart(2, '0')}`);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'QWEN.md'), `rule-${i}`);
    }
    const capped = (await request('instructions', { recursive: true })) as {
      truncated: boolean;
    };
    expect(capped.truncated).toBe(true);
  });

  it('marks truncated when exceeding depth 32 without dropping shallower siblings', async () => {
    let deep = root;
    for (let i = 0; i < 33; i++) {
      deep = path.join(deep, `d${i}`);
    }
    await fs.mkdir(deep, { recursive: true });
    await fs.writeFile(path.join(deep, 'QWEN.md'), 'too-deep');
    await fs.mkdir(path.join(root, 'z-sibling'), { recursive: true });
    await fs.writeFile(path.join(root, 'z-sibling/QWEN.md'), 'sibling');

    const page = (await request('instructions', { recursive: true })) as {
      files: Array<{ name: string; text: string }>;
      truncated: boolean;
    };
    expect(page.truncated).toBe(true);
    expect(page.files).toEqual([
      { name: 'z-sibling/QWEN.md', text: 'sibling' },
    ]);
  });

  it.skipIf(!hasMkfifo)(
    'skips a FIFO at an instruction name instead of blocking on it',
    async () => {
      const fifo = path.join(root, 'AGENTS.md');
      await fs.writeFile(path.join(root, 'QWEN.md'), 'q');
      execFileSync('mkfifo', [fifo]);
      // Raced so that a regression fails the case instead of hanging the
      // suite; a stuck reader is released before the assertion throws.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const blocked = new Promise<'blocked'>((resolve) => {
        timer = setTimeout(() => resolve('blocked'), 5000);
      });
      const outcome = await Promise.race([request('instructions'), blocked]);
      clearTimeout(timer);
      if (outcome === 'blocked') {
        closeSync(openSync(fifo, 'w'));
        throw new Error('The instruction read blocked on a FIFO.');
      }
      expect(outcome).toEqual({
        protocolVersion: 1,
        files: [{ name: 'QWEN.md', text: 'q' }],
      });
    },
  );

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

  it.each([0, 262144])(
    'returns a complete editor snapshot of %i bytes without widening references',
    async (length) => {
      const text = length
        ? '\uFEFF' +
          '\u0001'.repeat(40956) +
          '你好\r\n' +
          'x'.repeat(length - 40967)
        : '';
      const bytes = Buffer.from(text);
      expect(bytes.length).toBe(length);
      await fs.writeFile(path.join(root, '文.txt'), bytes);
      await expect(request('read', { path: '文.txt' })).rejects.toThrow();
      const chunks: Buffer[] = [];
      let offset = 0;
      let snapshot: unknown;
      do {
        const files = await request('read-editor', {
          path: '文.txt',
          offset,
          snapshot,
        });
        expect(files).toMatchObject({
          protocolVersion: 1,
          path: '文.txt',
          byteLength: length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          snapshot: snapshot ?? expect.stringMatching(/^[a-f0-9]{64}$/),
          offset,
        });
        expect(files).not.toHaveProperty('text');
        const frame = {
          protocolVersion: 1,
          ok: true,
          result: { qwenVersion: '0.31.0', files },
        };
        expect(
          Buffer.byteLength(JSON.stringify(frame)) + 1,
        ).toBeLessThanOrEqual(65536);
        snapshot = files['snapshot'];
        const chunk = Buffer.from(files['data'] as string, 'base64');
        expect(chunk.length).toBe(Math.min(40960, length - offset));
        chunks.push(chunk);
        offset += chunk.length;
      } while (offset < length);
      expect(Buffer.concat(chunks).equals(bytes)).toBe(true);
    },
  );

  it('rejects changed and unpinned editor chunks, invalid bytes and links', async () => {
    const file = path.join(root, 'input');
    const fields = { path: 'input', offset: 0 };
    await fs.writeFile(file, 'a'.repeat(50000));
    const first = await request('read-editor', fields);
    const next = { ...fields, offset: 40960, snapshot: first['snapshot'] };
    await expect(
      request('read-editor', { ...next, snapshot: undefined }),
    ).rejects.toThrow();
    await fs.writeFile(file, 'b'.repeat(40960) + 'a'.repeat(9040));
    await expect(request('read-editor', next)).rejects.toMatchObject({
      code: 'ssh_runtime_file_changed',
    });
    for (const [bytes, code] of [
      [Buffer.from([0xff]), 'ssh_runtime_file_unsupported_content'],
      [Buffer.from('a\0b'), 'ssh_runtime_file_unsupported_content'],
      [Buffer.alloc(262145, 97), 'ssh_runtime_file_too_large'],
    ] as const) {
      await fs.writeFile(file, bytes);
      await expect(request('read-editor', fields)).rejects.toMatchObject({
        code,
      });
    }
    await fs.writeFile(file, 'plain');
    await fs.symlink(file, path.join(root, 'link'));
    await fs.symlink(root, path.join(root, 'alias'));
    for (const relative of [
      'link',
      'alias/input',
      '../secret',
      '.git/config',
    ]) {
      await expect(
        request('read-editor', { ...fields, path: relative }),
      ).rejects.toThrow();
    }
    await expect(request('query', { directory: 'alias' })).rejects.toThrow();
  });

  it('paginates a sorted directory by returned count, including byte-limited pages', async () => {
    const directory = 'dir';
    const dir = path.join(root, directory);
    await fs.mkdir(dir);
    const names = Array.from(
      { length: 107 },
      (_, i) => `${106 - i}-${'中'.repeat(80)}`,
    );
    await Promise.all(
      names.map((name) => fs.writeFile(path.join(dir, name), '')),
    );
    await fs.mkdir(path.join(dir, '.git'));
    await fs.symlink(root, path.join(dir, 'link'));
    const seen: string[] = [];
    let cursor: unknown;
    do {
      const page = await request('query', { directory, cursor });
      expect(page['maxEditBytes']).toBe(262144);
      expect(page['cursor']).toBe(cursor);
      const entries = page['entries'] as Array<{ name: string }>;
      expect(entries.length).toBeGreaterThan(0);
      expect(entries.length).toBeLessThan(50);
      expect(Buffer.byteLength(JSON.stringify(entries))).toBeLessThanOrEqual(
        24 * 1024,
      );
      seen.push(...entries.map((entry) => entry.name));
      expect(seen.length).toBeLessThanOrEqual(names.length);
      cursor = page['nextCursor'];
      expect(page['truncated']).toBe(cursor !== undefined);
    } while (cursor);
    expect(seen).toEqual(names.sort());
  });

  it('binds continuation to the same listing and scope and keeps searches unpaged', async () => {
    const names = Array.from({ length: 100 }, (_, i) => `file-${i}`);
    await Promise.all(
      names.map((name) => fs.writeFile(path.join(root, name), '')),
    );
    const scope = { scopeRevision: 'a'.repeat(64) };
    const first = await request('query', scope);
    const cursor = first['nextCursor'] as string;
    expect(cursor.length).toBeLessThanOrEqual(2048);
    const second = await request('query', { ...scope, cursor });
    expect(second['entries']).toHaveLength(50);
    expect(second['truncated']).toBe(false);
    expect(second).not.toHaveProperty('nextCursor');
    expect(
      [first, second].flatMap((page) =>
        (page['entries'] as Array<{ name: string }>).map((entry) => entry.name),
      ),
    ).toEqual(names.sort());
    const search = await request('query', { query: 'file-' });
    expect(search['truncated']).toBe(true);
    expect(search).not.toHaveProperty('nextCursor');
    for (const fields of [
      { cursor, query: 'file-' },
      { cursor, scopeRevision: 'b'.repeat(64) },
      { cursor: cursor.replace(/^50/, '51') },
      { cursor: 'x'.repeat(2049) },
    ]) {
      await expect(request('query', { ...scope, ...fields })).rejects.toThrow();
    }
    await fs.rename(path.join(root, names[0]!), path.join(root, 'z'));
    await expect(request('query', { ...scope, cursor })).rejects.toMatchObject({
      code: 'ssh_runtime_file_changed',
    });
  });

  it('refuses a directory opened through a temporarily replaced ancestor', async () => {
    const parent = path.join(root, 'parent');
    const privateDir = path.join(root, '.qwen-managed-private');
    await fs.mkdir(path.join(parent, 'src'), { recursive: true });
    await fs.mkdir(path.join(privateDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(privateDir, 'src', 'secret'), '');
    await fs.utimes(root, 1, 1);
    const opendir = fs.opendir;
    const open = vi.spyOn(fs, 'opendir').mockImplementationOnce(async (dir) => {
      await fs.rename(parent, `${parent}-old`);
      await fs.symlink(privateDir, parent);
      try {
        return await opendir(dir);
      } finally {
        await fs.unlink(parent);
        await fs.rename(`${parent}-old`, parent);
      }
    });
    try {
      await expect(
        request('query', { directory: 'parent/src' }),
      ).rejects.toMatchObject({ code: 'ssh_runtime_file_changed' });
    } finally {
      open.mockRestore();
    }
  });

  it('reports terminal truncation when the scan budget expires', async () => {
    await fs.writeFile(path.join(root, 'a'), '');
    await fs.writeFile(path.join(root, 'b'), '');
    const now = vi
      .spyOn(Date, 'now')
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(1)
      .mockReturnValue(2001);
    try {
      const page = await request('query');
      expect(page['entries']).toHaveLength(1);
      expect(page['truncated']).toBe(true);
      expect(page).not.toHaveProperty('nextCursor');
    } finally {
      now.mockRestore();
    }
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

  it('rejects case-folded reserved paths, trailing-slash worktree scopes, and same-tick symlink swaps', async () => {
    for (const reserved of [
      '.GIT',
      '.Git/config',
      '.QWEN-MANAGED-STORAGE.JSON',
      '.QWEN-CHILD-WORKSPACES/a',
    ]) {
      await expect(request('read', { path: reserved })).rejects.toMatchObject({
        code: 'ssh_runtime_file_invalid_path',
      });
    }
    for (const badCwd of [
      '.qwen-managed-worktrees/wt1/',
      '.qwen-managed-worktrees/wt1/.',
    ]) {
      expect(() =>
        sessionWorkspaceFileScope(
          {
            sessionId: 's1',
            contextDigest: `sha256:${'a'.repeat(64)}`,
            worktreeId: 'wt1',
            worktreeRevision: 1,
            cwdRelative: badCwd,
            worktreeRootIdentity: { device: '1', inode: '2' },
          },
          badCwd,
        ),
      ).toThrow();
    }
    const parent = path.join(root, 'same-tick');
    const outside = path.join(root, '.qwen-managed-outside');
    await fs.mkdir(path.join(parent, 'sub'), { recursive: true });
    await fs.mkdir(path.join(outside, 'sub'), { recursive: true });
    await fs.writeFile(path.join(parent, 'sub', 'file.txt'), 'inside');
    await fs.writeFile(path.join(outside, 'sub', 'file.txt'), 'outside');
    const realOpen = fs.open.bind(fs);
    for (const op of ['query', 'read'] as const) {
      let swapped = false;
      const spy = vi
        .spyOn(fs, 'open')
        .mockImplementation(async (target, flags, mode) => {
          if (!swapped && String(target).startsWith(path.join(parent, 'sub'))) {
            swapped = true;
            await fs.rename(parent, `${parent}-old`);
            await fs.symlink(outside, parent);
            try {
              return await realOpen(target, flags, mode);
            } finally {
              await fs.unlink(parent);
              await fs.rename(`${parent}-old`, parent);
            }
          }
          return realOpen(target, flags, mode);
        });
      try {
        if (op === 'query' && process.platform !== 'linux') {
          await request('query', { directory: 'same-tick/sub' });
          expect(swapped).toBe(false);
        } else {
          await expect(
            request(
              op,
              op === 'query'
                ? { directory: 'same-tick/sub' }
                : { path: 'same-tick/sub/file.txt' },
            ),
          ).rejects.toMatchObject({ code: 'ssh_runtime_file_changed' });
          expect(swapped).toBe(true);
        }
      } finally {
        spy.mockRestore();
      }
    }
  });
});

describe('private segment rules', () => {
  it('rejects win32-normalized aliases of private segments', () => {
    const aliases =
      '.git|.GIT|.git.|.git |.git:stream|.git.:stream|.git :stream|.qwen-child-workspaces.:stream|GIT~1|git~7|.qwen-child-workspaces.|.qwen-managed-x:y';
    for (const segment of aliases.split('|'))
      expect(isPrivateWorkspaceSegment(segment, 'win32')).toBe(true);
    for (const segment of ['file.txt', 'git~1.txt', '.gitignore'])
      expect(isPrivateWorkspaceSegment(segment, 'win32')).toBe(false);
    expect(isPrivateWorkspaceSegment('.git', 'darwin')).toBe(true);
    expect(isPrivateWorkspaceSegment('.git.', 'darwin')).toBe(false);
    expect(isPrivateWorkspaceSegment('.qwen-managed-x', 'linux')).toBe(true);
  });
});
