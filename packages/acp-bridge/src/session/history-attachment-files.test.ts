/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as noFollow from '@qwen-code/qwen-code-core/noFollowOpen';
import {
  HistoryAttachmentUnsafeError,
  listHistoryAttachments,
  readHistoryAttachment,
  readHistoryAttachmentWithPath,
  SessionAttachmentStore,
} from './sessionAttachments.js';

describe('read-only history attachments', () => {
  let base: string;
  let root: string;
  let fallback: string;
  let directory: string;
  let file: string;
  const ids = ['canonical', 'stored'];
  const name = 'note.ts';
  const primary = () => ({ root, anchor: path.dirname(path.dirname(root)) });
  const legacy = () => ({ root: fallback, anchor: fallback });
  const read = (id = name) =>
    readHistoryAttachment(primary(), ids, id, legacy());
  const list = () => listHistoryAttachments(primary(), ids, legacy());

  beforeEach(async () => {
    base = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'history-')));
    root = path.join(base, 'configured', 'project', 'attachments');
    fallback = path.join(base, 'legacy');
    directory = path.join(root, 'session-canonical');
    file = path.join(directory, name);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(base, { recursive: true, force: true });
  });

  async function put(dir: string, contents: string, id = name) {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, id), contents);
  }

  it('does not create missing directories or resolve invalid names', async () => {
    expect(await list()).toEqual([]);
    expect(await read()).toBeUndefined();
    expect(await fs.readdir(base)).toEqual([]);
    await put(directory, 'ok');
    await put(root, 'outside');
    await put(directory, 'leading', ' note.ts');
    if (process.platform !== 'win32') {
      await put(directory, 'reserved', 'con');
    }
    expect(await list()).toMatchObject([{ attachmentId: name, size: 2 }]);
    for (const id of ['../note.ts', 'a\\note.ts', ' note.ts', 'con']) {
      expect(await read(id)).toBeUndefined();
    }
  });

  it('checks the recorded size before opening the file and keeps paths local', async () => {
    await put(directory, 'data');
    const open = vi.spyOn(noFollow, 'openNoFollowWithParentIdentity');
    await expect(
      readHistoryAttachmentWithPath(primary(), ids, name, legacy(), 3),
    ).rejects.toThrow(HistoryAttachmentUnsafeError);
    expect(open).not.toHaveBeenCalled();
    expect(
      await readHistoryAttachmentWithPath(primary(), ids, name, legacy(), 4),
    ).toMatchObject({ absolutePath: file });
    expect(await read()).not.toHaveProperty('absolutePath');
  });

  it('preserves store metadata, upload order and per-ID precedence', async () => {
    const legacy = path.join(fallback, 'session-canonical');
    const stored = path.join(root, 'session-stored');
    await put(directory, 'primary');
    await put(legacy, 'fallback');
    await put(legacy, 'img', 'photo.png');
    await fs.utimes(path.join(legacy, 'photo.png'), 1000, 1000);
    await put(stored, 'duplicate');
    await put(stored, 'extra', 'other.txt');
    await fs.utimes(path.join(stored, 'other.txt'), 500, 500);
    const canonical = new SessionAttachmentStore(root, ids[0], fallback);
    expect(await list()).toEqual([
      ...(await canonical.list()),
      {
        attachmentId: 'other.txt',
        type: 'resource',
        size: 5,
        mimeType: 'text/plain',
      },
    ]);
    expect(await read()).toEqual(await canonical.read(name));
    await fs.unlink(file);
    expect((await read())?.data.toString()).toBe('fallback');
    await fs.unlink(path.join(legacy, name));
    expect((await read())?.data.toString()).toBe('duplicate');
  });

  it('allows an ordinary primary I/O fault to fall back', async () => {
    await put(directory, 'primary');
    await put(path.join(fallback, 'session-canonical'), 'legacy');
    const failure = Object.assign(new Error('unavailable'), { code: 'EIO' });
    vi.spyOn(fs, 'readdir').mockRejectedValueOnce(failure);
    expect(await list()).toMatchObject([{ attachmentId: name, size: 6 }]);
    vi.spyOn(fs, 'readdir').mockRejectedValueOnce(failure);
    expect((await read())?.data.toString()).toBe('legacy');
  });

  it('reports storage unavailable when no fallback succeeds', async () => {
    await put(directory, 'primary');
    await put(path.join(fallback, 'session-canonical'), 'legacy');
    const failure = Object.assign(new Error('unavailable'), { code: 'EIO' });
    vi.spyOn(fs, 'readdir').mockRejectedValueOnce(failure);
    await expect(listHistoryAttachments(primary(), ids)).rejects.toThrow(
      'Session attachment storage unavailable',
    );
    vi.spyOn(fs, 'readdir').mockRejectedValueOnce(failure);
    await expect(readHistoryAttachment(primary(), ids, name)).rejects.toThrow(
      'Session attachment storage unavailable',
    );
    vi.spyOn(fs, 'readdir')
      .mockRejectedValueOnce(failure)
      .mockRejectedValueOnce(failure);
    await expect(list()).rejects.toThrow(
      'Session attachment storage unavailable',
    );
  });

  it('accepts a differently-cased configured anchor on case-insensitive volumes', async () => {
    const askedAnchor = path.join(base, 'Configured');
    const storedAnchor = path.join(base, 'configured');
    const casedRoot = path.join(askedAnchor, 'project', 'attachments');
    await put(path.join(casedRoot, 'session-canonical'), 'primary');
    const realRealpath = fs.realpath.bind(fs);
    const realLstat = fs.lstat.bind(fs);
    vi.spyOn(fs, 'realpath').mockImplementation((async (
      target: Parameters<typeof fs.realpath>[0],
      options?: Parameters<typeof fs.realpath>[1],
    ) => {
      const resolved = String(await realRealpath(target, options));
      return resolved.startsWith(askedAnchor)
        ? storedAnchor + resolved.slice(askedAnchor.length)
        : resolved;
    }) as typeof fs.realpath);
    vi.spyOn(fs, 'lstat').mockImplementation(((
      target: Parameters<typeof fs.lstat>[0],
      options?: Parameters<typeof fs.lstat>[1],
    ) => {
      const filePath = String(target);
      const mapped = filePath.startsWith(storedAnchor)
        ? askedAnchor + filePath.slice(storedAnchor.length)
        : filePath;
      return realLstat(mapped, options as never);
    }) as typeof fs.lstat);
    const location = { root: casedRoot, anchor: askedAnchor };
    expect(await listHistoryAttachments(location, ['canonical'])).toMatchObject(
      [{ attachmentId: name, size: 7 }],
    );
    expect(
      (
        await readHistoryAttachment(location, ['canonical'], name)
      )?.data.toString(),
    ).toBe('primary');
  });

  it('never substitutes fallback bytes when the primary file cannot be opened', async () => {
    await put(directory, 'primary');
    await put(path.join(fallback, 'session-canonical'), 'stale');
    vi.spyOn(noFollow, 'openNoFollowWithParentIdentity').mockRejectedValueOnce(
      Object.assign(new Error('denied'), { code: 'EACCES' }),
    );
    await expect(read()).rejects.toBeInstanceOf(HistoryAttachmentUnsafeError);
  });

  it('reads each case-sensitive ID from the directory that listed it', async () => {
    await put(directory, 'primary', 'Report.txt');
    await put(path.join(fallback, 'session-canonical'), 'legacy', 'report.txt');
    expect((await list()).map((entry) => entry.attachmentId).sort()).toEqual([
      'Report.txt',
      'report.txt',
    ]);
    expect((await read('Report.txt'))?.data.toString()).toBe('primary');
    expect((await read('report.txt'))?.data.toString()).toBe('legacy');
    expect(await read('REPORT.TXT')).toBeUndefined();
  });

  it('prefers the canonical ID fallback to an upper-case stored ID', async () => {
    await put(path.join(root, 'session-CANONICAL'), 'stored ID');
    await put(path.join(fallback, 'session-canonical'), 'legacy');
    const candidates = ['canonical', 'CANONICAL'];
    expect(
      await listHistoryAttachments(primary(), candidates, legacy()),
    ).toMatchObject([{ attachmentId: name, size: 6 }]);
    expect(
      (
        await readHistoryAttachment(primary(), candidates, name, legacy())
      )?.data.toString(),
    ).toBe('legacy');
  });

  it.skipIf(process.platform === 'win32')(
    'permits an alias above the trusted anchor',
    async () => {
      await put(directory, 'primary');
      const alias = path.join(base, 'alias');
      await fs.symlink(base, alias);
      root = path.join(alias, path.relative(base, root));
      expect(await list()).toMatchObject([{ attachmentId: name, size: 7 }]);
      expect((await read())?.data.toString()).toBe('primary');
      const original = noFollow.readRangeAsync;
      vi.spyOn(noFollow, 'readRangeAsync').mockImplementationOnce(
        async (...args) => {
          const count = await original(...args);
          await fs.unlink(alias);
          await fs.symlink(path.join(base, 'other'), alias);
          return count;
        },
      );
      await expect(read()).rejects.toBeInstanceOf(HistoryAttachmentUnsafeError);
    },
  );

  async function rejectsBoth() {
    await expect(list()).rejects.toBeInstanceOf(HistoryAttachmentUnsafeError);
    await expect(read()).rejects.toBeInstanceOf(HistoryAttachmentUnsafeError);
  }

  it
    .skipIf(process.platform === 'win32')
    .each(['anchor', 'project', 'root', 'session', 'file'])(
    'rejects a symlink at the %s without fallback',
    async (level) => {
      await put(directory, 'unsafe');
      await put(path.join(fallback, 'session-canonical'), 'legacy');
      const paths: Record<string, string> = {
        anchor: path.join(base, 'configured'),
        project: path.dirname(root),
        root,
        session: directory,
        file,
      };
      const target = path.join(base, 'outside');
      await fs.rename(paths[level], target);
      await fs.symlink(target, paths[level]);
      await rejectsBoth();
    },
  );

  it('rejects hard links and non-files even with a stored-ID copy', async () => {
    await put(directory, 'unsafe');
    await put(path.join(root, 'session-stored'), 'other');
    await fs.link(file, path.join(base, 'alias'));
    await rejectsBoth();
    await fs.unlink(file);
    await fs.mkdir(file);
    await rejectsBoth();
  });

  it.each([
    [name, 50],
    ['photo.png', 8],
  ] as const)(
    'checks the %s limit of %i MiB before reading',
    async (id, mib) => {
      await put(directory, '', id);
      const target = path.join(directory, id);
      const size = mib * 1024 * 1024;
      await fs.truncate(target, size);
      expect(await list()).toMatchObject([{ attachmentId: id, size }]);
      expect((await read(id))?.data.length).toBe(size);
      await fs.appendFile(target, 'x');
      const spy = vi.spyOn(noFollow, 'readRangeAsync');
      await expect(list()).rejects.toThrow(HistoryAttachmentUnsafeError);
      await expect(read(id)).rejects.toThrow(HistoryAttachmentUnsafeError);
      expect(spy).not.toHaveBeenCalled();
    },
  );

  it.each(['grow', 'replace', 'session', 'root'])(
    'rejects a change during the read (%s)',
    async (change) => {
      await put(directory, 'original');
      await put(path.join(fallback, 'session-canonical'), 'legacy');
      const original = noFollow.readRangeAsync;
      vi.spyOn(noFollow, 'readRangeAsync').mockImplementationOnce(
        async (...args) => {
          const count = await original(...args);
          if (change === 'grow') {
            await fs.appendFile(file, 'x');
          } else {
            const target =
              change === 'root'
                ? root
                : change === 'session'
                  ? directory
                  : file;
            await fs.rename(target, path.join(base, 'old'));
            await put(directory, 'replaced');
          }
          return count;
        },
      );
      await expect(read()).rejects.toBeInstanceOf(HistoryAttachmentUnsafeError);
    },
  );
});
