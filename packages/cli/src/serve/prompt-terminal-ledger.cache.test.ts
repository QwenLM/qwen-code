/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  readTranscriptTailUuid,
  readTranscriptTailUuidAsync,
  resetTranscriptTailUuidCacheForTesting,
} from './prompt-terminal-ledger.js';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function ageFileMtime(filePath: string, msAgo = 5_000): void {
  const past = new Date(Date.now() - msAgo);
  fs.utimesSync(filePath, past, past);
}

afterEach(() => {
  vi.restoreAllMocks();
  resetTranscriptTailUuidCacheForTesting();
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('readTranscriptTailUuid reverse scan and stat cache', () => {
  it('parses single-line, CRLF, multi-trailing-newline, multibyte UTF-8, and 8 KiB -> 64 KiB fallback transcripts', async () => {
    const dir = makeTempDir('qwen-ptl-scan-');

    const singleLine = path.join(dir, 'single.jsonl');
    fs.writeFileSync(singleLine, JSON.stringify({ uuid: 'single-no-nl' }));
    expect(await readTranscriptTailUuidAsync(singleLine)).toBe('single-no-nl');
    expect(readTranscriptTailUuid(singleLine)).toBe('single-no-nl');

    const crlfAndBlankTail = path.join(dir, 'crlf.jsonl');
    fs.writeFileSync(
      crlfAndBlankTail,
      `${JSON.stringify({ uuid: 'first' })}\r\n${JSON.stringify({ uuid: 'second-crlf' })}\r\n\n\n`,
    );
    expect(await readTranscriptTailUuidAsync(crlfAndBlankTail)).toBe(
      'second-crlf',
    );
    expect(readTranscriptTailUuid(crlfAndBlankTail)).toBe('second-crlf');

    // Multibyte UTF-8 characters spanning before the 8 KiB boundary and inside
    // the final record must decode cleanly without splitting code points.
    const utf8Path = path.join(dir, 'utf8.jsonl');
    const utf8Prefix = `${JSON.stringify({ uuid: 'early', text: '中文🚀'.repeat(3_000) })}\n`;
    const utf8Tail = `${JSON.stringify({ uuid: 'utf8-tail-✓', text: '你好世界🎉' })}\n`;
    fs.writeFileSync(utf8Path, utf8Prefix + utf8Tail);
    expect(await readTranscriptTailUuidAsync(utf8Path)).toBe('utf8-tail-✓');
    expect(readTranscriptTailUuid(utf8Path)).toBe('utf8-tail-✓');

    // Final line between 8 KiB and 64 KiB triggers fallback from the 8 KiB fast
    // window to the 64 KiB window and still returns the tail uuid.
    const mediumTailPath = path.join(dir, 'medium-tail.jsonl');
    const mediumPrefix = `${JSON.stringify({ uuid: 'older', payload: 'p'.repeat(4_000) })}\n`;
    const mediumTail = `${JSON.stringify({ uuid: 'tail-20k', payload: 'y'.repeat(20_000) })}\n`;
    fs.writeFileSync(mediumTailPath, mediumPrefix + mediumTail);
    expect(await readTranscriptTailUuidAsync(mediumTailPath)).toBe('tail-20k');
    expect(readTranscriptTailUuid(mediumTailPath)).toBe('tail-20k');

    // Final line larger than the 64 KiB ceiling degrades cleanly to undefined.
    const over64kPath = path.join(dir, 'over-64k.jsonl');
    fs.writeFileSync(
      over64kPath,
      `${JSON.stringify({ uuid: 'prior' })}\n${JSON.stringify({ uuid: 'too-big', payload: 'z'.repeat(70_000) })}\n`,
    );
    expect(await readTranscriptTailUuidAsync(over64kPath)).toBeUndefined();
    expect(readTranscriptTailUuid(over64kPath)).toBeUndefined();

    // Only newlines degrades to undefined.
    const onlyNewlines = path.join(dir, 'only-nl.jsonl');
    fs.writeFileSync(onlyNewlines, '\n\n\n');
    expect(await readTranscriptTailUuidAsync(onlyNewlines)).toBeUndefined();
    expect(readTranscriptTailUuid(onlyNewlines)).toBeUndefined();
  });

  it('reads only the 8 KiB fast tail window when the final record is short', () => {
    const dir = makeTempDir('qwen-ptl-fast-window-');
    const transcriptPath = path.join(dir, 'large-short-tail.jsonl');
    const prefix = `${JSON.stringify({ uuid: 'old', payload: 'a'.repeat(30_000) })}\n`;
    const tail = `${JSON.stringify({ uuid: 'short-tail' })}\n`;
    fs.writeFileSync(transcriptPath, prefix + tail);

    const readSyncSpy = vi.spyOn(fs, 'readSync');
    expect(readTranscriptTailUuid(transcriptPath)).toBe('short-tail');
    expect(readSyncSpy).toHaveBeenCalledTimes(1);
    const firstCall = readSyncSpy.mock.calls[0] as unknown[] | undefined;
    expect((firstCall?.[1] as Buffer | undefined)?.byteLength).toBe(8 * 1024);
    expect(firstCall?.[3]).toBe(8 * 1024);
  });

  it('reads only the 8 KiB fast tail window asynchronously when the final record is short', async () => {
    const dir = makeTempDir('qwen-ptl-fast-window-async-');
    const transcriptPath = path.join(dir, 'large-short-tail-async.jsonl');
    const prefix = `${JSON.stringify({ uuid: 'old', payload: 'a'.repeat(30_000) })}\n`;
    const tail = `${JSON.stringify({ uuid: 'short-tail-async' })}\n`;
    fs.writeFileSync(transcriptPath, prefix + tail);

    const readLengths: Array<{ bufLen: number; reqLen: number | undefined }> =
      [];
    const origOpen = fs.promises.open.bind(fs.promises);
    const openSpy = vi
      .spyOn(fs.promises, 'open')
      .mockImplementation(async (...args) => {
        const handle = await origOpen(...args);
        const origRead = handle.read.bind(handle);
        vi.spyOn(handle, 'read').mockImplementation(((
          buffer: NodeJS.ArrayBufferView,
          offset?: number | null,
          length?: number | null,
          position?: number | bigint | null,
        ) => {
          readLengths.push({
            bufLen: buffer.byteLength,
            reqLen: length ?? undefined,
          });
          return origRead(buffer, offset, length, position);
        }) as typeof handle.read);
        return handle;
      });

    try {
      expect(await readTranscriptTailUuidAsync(transcriptPath)).toBe(
        'short-tail-async',
      );
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(readLengths).toEqual([{ bufLen: 8 * 1024, reqLen: 8 * 1024 }]);
    } finally {
      openSpy.mockRestore();
    }
  });

  it('populates the shared stat cache on a cold synchronous read so subsequent sync and async reads avoid reopening', async () => {
    const dir = makeTempDir('qwen-ptl-sync-cache-fill-');
    const transcriptPath = path.join(dir, 'sync-cold.jsonl');
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({ uuid: 'sync-cold-u1' })}\n`,
    );
    ageFileMtime(transcriptPath);

    const openSyncSpy = vi.spyOn(fs, 'openSync');
    const openAsyncSpy = vi.spyOn(fs.promises, 'open');

    // Cold sync read populates the cache with a single openSync.
    expect(readTranscriptTailUuid(transcriptPath)).toBe('sync-cold-u1');
    expect(openSyncSpy).toHaveBeenCalledTimes(1);

    // Subsequent sync read hits cache without another openSync.
    expect(readTranscriptTailUuid(transcriptPath)).toBe('sync-cold-u1');
    expect(openSyncSpy).toHaveBeenCalledTimes(1);

    // Subsequent async read hits the same cache entry without fs.promises.open.
    expect(await readTranscriptTailUuidAsync(transcriptPath)).toBe(
      'sync-cold-u1',
    );
    expect(openAsyncSpy).not.toHaveBeenCalled();
  });

  it('invalidates a warm cache entry when only mtimeNs/ctimeNs change on a same-size, same-inode overwrite', async () => {
    const dir = makeTempDir('qwen-ptl-mtime-only-');
    const transcriptPath = path.join(dir, 'same-size.jsonl');
    const firstPayload = `${JSON.stringify({ uuid: 'mtime-u1' })}\n`;
    const secondPayload = `${JSON.stringify({ uuid: 'mtime-u2' })}\n`;
    expect(Buffer.byteLength(secondPayload)).toBe(
      Buffer.byteLength(firstPayload),
    );

    fs.writeFileSync(transcriptPath, firstPayload);
    ageFileMtime(transcriptPath, 10_000);
    const statBefore = fs.lstatSync(transcriptPath, { bigint: true });

    const openSpy = vi.spyOn(fs.promises, 'open');
    expect(await readTranscriptTailUuidAsync(transcriptPath)).toBe('mtime-u1');
    expect(openSpy).toHaveBeenCalledTimes(1);

    // Confirm warm hit before overwrite.
    expect(await readTranscriptTailUuidAsync(transcriptPath)).toBe('mtime-u1');
    expect(openSpy).toHaveBeenCalledTimes(1);

    // Overwrite in place via r+ so dev, ino, and byte size stay identical while
    // mtimeNs/ctimeNs advance.
    const fd = fs.openSync(transcriptPath, 'r+');
    try {
      fs.writeSync(fd, Buffer.from(secondPayload, 'utf8'), 0, undefined, 0);
    } finally {
      fs.closeSync(fd);
    }
    ageFileMtime(transcriptPath, 4_000);
    const statAfter = fs.lstatSync(transcriptPath, { bigint: true });
    expect(statAfter.dev).toBe(statBefore.dev);
    expect(statAfter.ino).toBe(statBefore.ino);
    expect(statAfter.size).toBe(statBefore.size);
    expect(
      statAfter.mtimeNs !== statBefore.mtimeNs ||
        statAfter.ctimeNs !== statBefore.ctimeNs,
    ).toBe(true);

    expect(await readTranscriptTailUuidAsync(transcriptPath)).toBe('mtime-u2');
    expect(openSpy).toHaveBeenCalledTimes(2);
  });

  it('hits the (dev, ino, size, mtimeNs, ctimeNs) cache on unchanged files and invalidates on append, truncate, torn line, symlink swap, and delete', async () => {
    const dir = makeTempDir('qwen-ptl-cache-');
    const transcriptPath = path.join(dir, 'session.jsonl');
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({ uuid: 'u1' })}\n${JSON.stringify({ uuid: 'u2' })}\n`,
    );
    ageFileMtime(transcriptPath);

    const openSpy = vi.spyOn(fs.promises, 'open');

    // Cold read opens and populates the cache.
    expect(await readTranscriptTailUuidAsync(transcriptPath)).toBe('u2');
    expect(openSpy).toHaveBeenCalledTimes(1);

    // Unchanged file hits the cache via lstat without reopening or reading.
    expect(await readTranscriptTailUuidAsync(transcriptPath)).toBe('u2');
    expect(openSpy).toHaveBeenCalledTimes(1);

    // Sync reader also shares the same verified stat cache.
    const openSyncSpy = vi.spyOn(fs, 'openSync');
    expect(readTranscriptTailUuid(transcriptPath)).toBe('u2');
    expect(openSyncSpy).not.toHaveBeenCalled();

    // Append changes size/mtimeNs -> cache invalidates and reads new tail.
    fs.appendFileSync(transcriptPath, `${JSON.stringify({ uuid: 'u3' })}\n`);
    expect(await readTranscriptTailUuidAsync(transcriptPath)).toBe('u3');
    expect(openSpy).toHaveBeenCalledTimes(2);

    // Truncate back to a shorter valid transcript -> cache invalidates.
    fs.writeFileSync(transcriptPath, `${JSON.stringify({ uuid: 'u1' })}\n`);
    ageFileMtime(transcriptPath, 4_000);
    expect(await readTranscriptTailUuidAsync(transcriptPath)).toBe('u1');
    expect(openSpy).toHaveBeenCalledTimes(3);

    // Re-hit cache on the truncated stable file.
    expect(await readTranscriptTailUuidAsync(transcriptPath)).toBe('u1');
    expect(openSpy).toHaveBeenCalledTimes(3);

    // Torn trailing line invalidates and returns undefined.
    fs.appendFileSync(transcriptPath, '{"uuid":"torn');
    expect(await readTranscriptTailUuidAsync(transcriptPath)).toBeUndefined();
    expect(openSpy).toHaveBeenCalledTimes(4);

    // Truncate to empty clears cache and returns undefined without reopening.
    fs.writeFileSync(transcriptPath, `${JSON.stringify({ uuid: 'u4' })}\n`);
    ageFileMtime(transcriptPath, 3_000);
    expect(await readTranscriptTailUuidAsync(transcriptPath)).toBe('u4');
    const opensBeforeEmpty = openSpy.mock.calls.length;
    fs.truncateSync(transcriptPath, 0);
    expect(await readTranscriptTailUuidAsync(transcriptPath)).toBeUndefined();
    expect(openSpy).toHaveBeenCalledTimes(opensBeforeEmpty);

    // Replacing a cached regular file with a symlink returns undefined without opening.
    const secretFile = path.join(dir, 'secret.jsonl');
    fs.writeFileSync(secretFile, `${JSON.stringify({ uuid: 'secret' })}\n`);
    fs.writeFileSync(transcriptPath, `${JSON.stringify({ uuid: 'u5' })}\n`);
    ageFileMtime(transcriptPath, 3_000);
    expect(await readTranscriptTailUuidAsync(transcriptPath)).toBe('u5');
    const opensBeforeSymlink = openSpy.mock.calls.length;
    fs.unlinkSync(transcriptPath);
    fs.symlinkSync(secretFile, transcriptPath);
    expect(await readTranscriptTailUuidAsync(transcriptPath)).toBeUndefined();
    expect(openSpy).toHaveBeenCalledTimes(opensBeforeSymlink);

    // Deleting a cached file clears cache and returns undefined.
    fs.unlinkSync(transcriptPath);
    fs.writeFileSync(transcriptPath, `${JSON.stringify({ uuid: 'u6' })}\n`);
    ageFileMtime(transcriptPath, 3_000);
    expect(await readTranscriptTailUuidAsync(transcriptPath)).toBe('u6');
    fs.unlinkSync(transcriptPath);
    expect(await readTranscriptTailUuidAsync(transcriptPath)).toBeUndefined();
  });

  it('does not cache fresh-mtime entries inside the coarse timestamp window and serves updated uuids under frozen stat', async () => {
    const dir = makeTempDir('qwen-ptl-racy-');
    const transcriptPath = path.join(dir, 'racy.jsonl');

    // Write a fresh file (mtime inside the 25ms racy window) and verify the
    // second read reopens the file instead of serving a cached entry.
    fs.writeFileSync(transcriptPath, `${JSON.stringify({ uuid: 'racy-1' })}\n`);
    const frozenStat = fs.lstatSync(transcriptPath, { bigint: true });
    const lstatSpy = vi
      .spyOn(fs.promises, 'lstat')
      .mockResolvedValue(frozenStat);
    const openSpy = vi.spyOn(fs.promises, 'open');

    try {
      expect(await readTranscriptTailUuidAsync(transcriptPath)).toBe('racy-1');
      expect(openSpy).toHaveBeenCalledTimes(1);

      // Same-size in-place overwrite with a frozen stat identity (simulating a
      // coarse-jiffy filesystem where mtimeNs/ctimeNs do not advance) must still
      // re-open and read the updated uuid because the first read was inside the
      // coarse timestamp racy window and was not cached.
      fs.writeFileSync(
        transcriptPath,
        `${JSON.stringify({ uuid: 'racy-2' })}\n`,
      );
      expect(await readTranscriptTailUuidAsync(transcriptPath)).toBe('racy-2');
      expect(openSpy).toHaveBeenCalledTimes(2);
    } finally {
      lstatSpy.mockRestore();
      openSpy.mockRestore();
    }
    expect(readTranscriptTailUuid(transcriptPath)).toBe('racy-2');
  });

  it('evicts the oldest entries once the 512-entry tail-UUID LRU cache limit is exceeded', async () => {
    const dir = makeTempDir('qwen-ptl-lru-');
    const totalFiles = 520;
    const files: string[] = [];
    const past = new Date(Date.now() - 10_000);

    for (let i = 0; i < totalFiles; i += 1) {
      const filePath = path.join(dir, `s-${String(i).padStart(4, '0')}.jsonl`);
      fs.writeFileSync(filePath, `${JSON.stringify({ uuid: `u-${i}` })}\n`);
      fs.utimesSync(filePath, past, past);
      files.push(filePath);
    }

    for (let i = 0; i < totalFiles; i += 1) {
      expect(await readTranscriptTailUuidAsync(files[i]!)).toBe(`u-${i}`);
    }

    const openSpy = vi.spyOn(fs.promises, 'open');
    try {
      // Most recently read entry must still be cached (0 opens).
      expect(await readTranscriptTailUuidAsync(files[totalFiles - 1]!)).toBe(
        `u-${totalFiles - 1}`,
      );
      expect(openSpy).toHaveBeenCalledTimes(0);

      // Oldest entry (index 0, past the 512-entry cap) must have been evicted (1 open).
      expect(await readTranscriptTailUuidAsync(files[0]!)).toBe('u-0');
      expect(openSpy).toHaveBeenCalledTimes(1);
    } finally {
      openSpy.mockRestore();
    }
  });
});
