/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fsp, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { Ignore, StandardFileSystemService } from '@qwen-code/qwen-code-core';
import { encodeTextCursor } from './text-cursor.js';
import {
  FS_ACCESS_EVENT_TYPE,
  FS_DENIED_EVENT_TYPE,
  createWorkspaceFileSystemFactory,
  resolveNewFileModeBits,
  type NewFileModePolicy,
  type ResolvedPath,
  type WorkspaceFileSystem,
  type WorkspaceFileSystemFactory,
} from './index.js';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import { canonicalizeWorkspace } from './paths.js';
import { isFsError } from './errors.js';
import { PathMutexRegistry } from './path-mutex-registry.js';
import { arePermissionBitsEnforced } from '@qwen-code/serve/support/test-utils/permission-bits.js';

interface Harness {
  factory: WorkspaceFileSystemFactory;
  fs: WorkspaceFileSystem;
  events: BridgeEvent[];
  workspace: string;
  scratch: string;
}

async function makeHarness(opts?: {
  trusted?: boolean;
  ignore?: Ignore;
  includeRawPaths?: boolean;
  generationGuard?: { assertOpen(): void };
  newFileMode?: NewFileModePolicy;
  pathLocks?: PathMutexRegistry;
}): Promise<Harness> {
  const scratch = await fsp.mkdtemp(
    path.join(os.tmpdir(), `qwen-wfs-${randomBytes(4).toString('hex')}-`),
  );
  const wsDir = path.join(scratch, 'ws');
  await fsp.mkdir(wsDir);
  const workspace = canonicalizeWorkspace(wsDir);
  const events: BridgeEvent[] = [];
  const factory = createWorkspaceFileSystemFactory({
    boundWorkspaces: [workspace],
    trusted: opts?.trusted ?? true,
    emit: (e) => events.push(e),
    ignore: opts?.ignore,
    includeRawPaths: opts?.includeRawPaths,
    generationGuard: opts?.generationGuard,
    newFileMode: opts?.newFileMode,
    pathLocks: opts?.pathLocks,
  });
  const fs = factory.forRequest({
    originatorClientId: 'client-x',
    sessionId: 'sess-1',
    route: 'TEST /op',
  });
  return { factory, fs, events, workspace, scratch };
}

async function makeMultiRootHarness(
  setup?: (primaryDir: string, secondDir: string) => Promise<void>,
): Promise<
  Harness & {
    secondWorkspace: string;
  }
> {
  const scratch = await fsp.mkdtemp(
    path.join(os.tmpdir(), `qwen-wfs-${randomBytes(4).toString('hex')}-`),
  );
  const primaryDir = path.join(scratch, 'primary');
  const secondDir = path.join(scratch, 'second');
  await fsp.mkdir(primaryDir);
  await fsp.mkdir(secondDir);
  await setup?.(primaryDir, secondDir);
  const workspace = canonicalizeWorkspace(primaryDir);
  const secondWorkspace = canonicalizeWorkspace(secondDir);
  const events: BridgeEvent[] = [];
  const factory = createWorkspaceFileSystemFactory({
    boundWorkspaces: [workspace, secondWorkspace],
    trusted: true,
    emit: (e) => events.push(e),
  });
  const fs = factory.forRequest({
    originatorClientId: 'client-x',
    sessionId: 'sess-1',
    route: 'TEST /op',
  });
  return { factory, fs, events, workspace, secondWorkspace, scratch };
}

async function teardown(h: Harness): Promise<void> {
  await fsp.rm(h.scratch, { recursive: true, force: true });
}

function rawHash(data: string | Buffer): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(data).digest('hex')}`;
}

describe('WorkspaceFileSystem - resolve and stat', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => {
    await teardown(h);
  });

  it('resolves an existing path and emits no audit on resolve alone', async () => {
    const target = path.join(h.workspace, 'a.txt');
    await fsp.writeFile(target, 'x');
    const r = await h.fs.resolve('a.txt', 'read');
    expect(r).toBeTruthy();
    expect(
      h.events.filter((e) => e.type === FS_ACCESS_EVENT_TYPE),
    ).toHaveLength(0);
  });

  it('records fs.denied when resolve fails', async () => {
    await expect(h.fs.resolve('../escape', 'read')).rejects.toBeDefined();
    const denied = h.events.filter((e) => e.type === FS_DENIED_EVENT_TYPE);
    expect(denied).toHaveLength(1);
    expect(denied[0].data).toMatchObject({
      errorKind: 'path_outside_workspace',
    });
  });

  it('stat returns kind/sizeBytes/modifiedMs and emits fs.access', async () => {
    const target = path.join(h.workspace, 'b.txt');
    await fsp.writeFile(target, 'hi');
    const r = await h.fs.resolve('b.txt', 'stat');
    const st = await h.fs.stat(r);
    expect(st.kind).toBe('file');
    expect(st.sizeBytes).toBe(2);
    expect(st.modifiedMs).toBeGreaterThan(0);
    expect(h.events.find((e) => e.type === FS_ACCESS_EVENT_TYPE)).toBeDefined();
  });
});

describe('WorkspaceFileSystem - readText', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => teardown(h));

  it('reads small text and reports lineEnding', async () => {
    const target = path.join(h.workspace, 'plain.txt');
    await fsp.writeFile(target, 'hello\nworld\n');
    const r = await h.fs.resolve('plain.txt', 'read');
    const out = await h.fs.readText(r);
    expect(out.content).toBe('hello\nworld\n');
    expect(out.meta.lineEnding).toBe('lf');
    expect(out.meta.sizeBytes).toBe(12);
    expect(out.meta.hash).toBe(rawHash('hello\nworld\n'));
    expect(out.meta.truncated).toBeUndefined();
  });

  it('truncates content above maxBytes and sets meta.truncated', async () => {
    const big = path.join(h.workspace, 'big.txt');
    const content = 'a'.repeat(2048);
    await fsp.writeFile(big, content);
    const r = await h.fs.resolve('big.txt', 'read');
    const out = await h.fs.readText(r, { maxBytes: 1024 });
    expect(out.meta.truncated).toBe(true);
    expect(out.content.length).toBeLessThanOrEqual(1024);
  });

  it('caps decoded UTF-8 bytes when a smaller source encoding expands', async () => {
    const smallTarget = path.join(h.workspace, 'expanded-small.txt');
    const smallRaw = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('中'.repeat(40), 'utf16le'),
    ]);
    expect(smallRaw.length).toBe(82);
    await fsp.writeFile(smallTarget, smallRaw);
    const smallResolved = await h.fs.resolve('expanded-small.txt', 'read');
    const small = await h.fs.readText(smallResolved, { maxBytes: 100 });
    expect(Buffer.byteLength(small.content)).toBe(99);
    expect(small.content).not.toContain('\uFFFD');
    expect(small.meta.encoding).toBe('utf-16le');
    expect(small.meta.truncated).toBe(true);

    const defaultTarget = path.join(h.workspace, 'expanded-default.txt');
    const defaultRaw = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('中'.repeat(100_000), 'utf16le'),
    ]);
    const maxReadBytes = (await import('./policy.js')).MAX_READ_BYTES;
    expect(defaultRaw.length).toBeLessThan(maxReadBytes);
    await fsp.writeFile(defaultTarget, defaultRaw);
    const defaultResolved = await h.fs.resolve('expanded-default.txt', 'read');
    const expanded = await h.fs.readText(defaultResolved);
    expect(Buffer.byteLength(expanded.content)).toBeLessThanOrEqual(
      maxReadBytes,
    );
    expect(expanded.content).not.toContain('\uFFFD');
    expect(expanded.meta.truncated).toBe(true);
  });

  it('throws file_too_large for an oversized read with no window argument', async () => {
    const big = path.join(h.workspace, 'huge.txt');
    const bytes = (await import('./policy.js')).MAX_READ_BYTES + 1;
    await fsp.writeFile(big, 'a'.repeat(bytes));
    const r = await h.fs.resolve('huge.txt', 'read');
    const err = await h.fs.readText(r).catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('file_too_large');
    // Audit was recorded for the denial (P0 silent-failure fix).
    const denied = h.events.find((e) => e.type === FS_DENIED_EVENT_TYPE);
    expect(denied).toBeDefined();
    expect((denied!.data as { errorKind: string }).errorKind).toBe(
      'file_too_large',
    );
  });

  it('serves oversized text for any explicit window argument, not just limit', async () => {
    // `maxBytes` and `line` bound the response just as much as `limit` does;
    // refusing them while admitting a deep `line` had the cost model backwards.
    const big = path.join(h.workspace, 'huge-window.txt');
    const maxReadBytes = (await import('./policy.js')).MAX_READ_BYTES;
    const line = `${'a'.repeat(99)}\n`;
    await fsp.writeFile(big, line.repeat(Math.ceil(maxReadBytes / 100) + 10));
    const r = await h.fs.resolve('huge-window.txt', 'read');

    const capped = await h.fs.readText(r, { maxBytes: 1024 });
    expect(Buffer.byteLength(capped.content)).toBeLessThanOrEqual(1024);
    expect(capped.meta.truncated).toBe(true);
    expect(capped.meta.hasMore).toBe(true);
    expect(capped.meta.nextCursor).toBeUndefined();
    expect(capped.meta.hash).toBeUndefined();

    const fromLine = await h.fs.readText(r, { line: 2 });
    expect(fromLine.content.startsWith('a'.repeat(99))).toBe(true);
    expect(Buffer.byteLength(fromLine.content)).toBeLessThanOrEqual(
      maxReadBytes,
    );
    expect(fromLine.meta.truncated).toBe(true);
  });

  it('refuses a line offset beyond MAX_TEXT_SCAN_BYTES', async () => {
    const { MAX_TEXT_SCAN_BYTES } = await import('./policy.js');
    const big = path.join(h.workspace, 'deep-offset.txt');
    const line = `${'a'.repeat(99)}\n`;
    const lineCount = Math.ceil((MAX_TEXT_SCAN_BYTES / 100) * 1.5);
    await fsp.writeFile(big, line.repeat(lineCount));
    const r = await h.fs.resolve('deep-offset.txt', 'read');

    // A shallow window on the same file is still cheap and still works.
    const head = await h.fs.readText(r, { limit: 2 });
    expect(head.content.split('\n')).toHaveLength(2);

    // The deep one is refused rather than silently costing a full scan.
    const err = await h.fs
      .readText(r, { line: lineCount - 5, limit: 2 })
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('file_too_large');
    expect((err as { hint?: string }).hint).toMatch(/readBytes/);
  });

  it('reports the same lineEnding on every page of a CRLF file', async () => {
    // A one-line slice arrives as text ending in '\r' — the '\n' was consumed
    // as its terminator — so detecting on the slice would call page 1 'lf'
    // while the cursor path called page 2 'crlf', for one file.
    const target = path.join(h.workspace, 'crlf-pages.txt');
    await fsp.writeFile(target, 'aa\r\nbb\r\ncc\r\n');
    const r = await h.fs.resolve('crlf-pages.txt', 'read');

    const first = await h.fs.readText(r, { limit: 1 });
    expect(first.content).toBe('aa\r');
    expect(first.meta.lineEnding).toBe('crlf');

    const second = await h.fs.readText(r, {
      cursor: first.meta.nextCursor!,
      limit: 1,
    });
    expect(second.content).toBe('bb\r');
    expect(second.meta.lineEnding).toBe('crlf');

    const trunc = await h.fs.readText(r, { maxBytes: 3 });
    expect(trunc.content).toBe('aa\r');
    expect(trunc.meta.truncated).toBe(true);
    expect(trunc.meta.lineEnding).toBe('crlf');
  });

  it('keeps an unterminated CRLF tail page consistent with page one', async () => {
    // The tail page holds only `bb` — no terminator to test — so detection
    // must come from the CRLF pair the cursor resumed after, or the two pages
    // of one file disagree, the exact symptom fixed above.
    const target = path.join(h.workspace, 'crlf-no-final.txt');
    await fsp.writeFile(target, 'aa\r\nbb');
    const r = await h.fs.resolve('crlf-no-final.txt', 'read');

    const first = await h.fs.readText(r, { limit: 1 });
    expect(first.content).toBe('aa\r');
    expect(first.meta.lineEnding).toBe('crlf');

    const tail = await h.fs.readText(r, { cursor: first.meta.nextCursor! });
    expect(tail.content).toBe('bb');
    expect(tail.meta.lineEnding).toBe('crlf');
  });

  it('pages a large log by cursor and reassembles it exactly', async () => {
    const target = path.join(h.workspace, 'cursor-page.log');
    const lines = Array.from(
      { length: 6_000 },
      (_, index) => `row-${index + 1} ${'x'.repeat(60)}`,
    );
    const body = lines.join('\n');
    const maxReadBytes = (await import('./policy.js')).MAX_READ_BYTES;
    expect(Buffer.byteLength(body)).toBeGreaterThan(maxReadBytes);
    await fsp.writeFile(target, body);
    const r = await h.fs.resolve('cursor-page.log', 'read');

    const pages: string[] = [];
    let out = await h.fs.readText(r, { limit: 500 });
    pages.push(out.content);
    expect(out.meta.hasMore).toBe(true);
    expect(out.meta.nextCursor).toBeDefined();

    let guard = 0;
    while (out.meta.nextCursor !== undefined) {
      if (guard++ > 100) throw new Error('paging did not terminate');
      out = await h.fs.readText(r, {
        cursor: out.meta.nextCursor,
        limit: 500,
      });
      pages.push(out.content);
    }
    expect(out.meta.hasMore).toBe(false);
    expect(pages.join('\n')).toBe(body);
  });

  it('serves a cursor read of a file below MAX_READ_BYTES', async () => {
    // The dispatch must branch on `cursor` before the size check; otherwise a
    // small file lands on the snapshot path and silently returns line 0.
    const target = path.join(h.workspace, 'small-cursor.txt');
    await fsp.writeFile(target, 'one\ntwo\nthree\nfour\n');
    const r = await h.fs.resolve('small-cursor.txt', 'read');

    const first = await h.fs.readText(r, { limit: 2 });
    expect(first.content).toBe('one\ntwo');
    expect(first.meta.nextCursor).toBeDefined();

    const second = await h.fs.readText(r, {
      cursor: first.meta.nextCursor!,
      limit: 2,
    });
    expect(second.content).toBe('three\nfour');
    expect(second.meta.hasMore).toBe(false);
    expect(second.meta.nextCursor).toBeUndefined();

    const completeSnapshot = await h.fs.readText(r, { limit: 4 });
    expect(completeSnapshot.content).toBe('one\ntwo\nthree\nfour');
    expect(completeSnapshot.meta.hasMore).toBe(false);
    expect(completeSnapshot.meta.nextCursor).toBeUndefined();
  });

  it('reports remaining content when a cursor page truncates its final line', async () => {
    const target = path.join(h.workspace, 'cursor-long-final-line.txt');
    await fsp.writeFile(target, 'x'.repeat(5_000));
    const stats = await fsp.stat(target);
    const r = await h.fs.resolve('cursor-long-final-line.txt', 'read');

    const page = await h.fs.readText(r, {
      cursor: encodeTextCursor({
        off: 0,
        size: stats.size,
        dev: String(stats.dev),
        ino: String(stats.ino),
      }),
      maxBytes: 100,
    });
    expect(page.content).toBe('x'.repeat(100));
    expect(page.meta.hasMore).toBe(true);
    expect(page.meta.nextCursor).toBeUndefined();
  });

  it('keeps an outstanding cursor valid across an append', async () => {
    const target = path.join(h.workspace, 'cursor-append.log');
    await fsp.writeFile(target, 'a\nb\nc\nd\n');
    const r = await h.fs.resolve('cursor-append.log', 'read');

    const first = await h.fs.readText(r, { limit: 2 });
    await fsp.appendFile(target, 'e\nf\n');

    const second = await h.fs.readText(r, {
      cursor: first.meta.nextCursor!,
      limit: 2,
    });
    expect(second.content).toBe('c\nd');
  });

  it('rejects a cursor after the file is replaced or truncated', async () => {
    const target = path.join(h.workspace, 'cursor-stale.log');
    await fsp.writeFile(target, 'a\nb\nc\nd\n');
    const r = await h.fs.resolve('cursor-stale.log', 'read');
    const first = await h.fs.readText(r, { limit: 2 });

    // Replace via write-new + rename so the inode genuinely changes.
    const replacement = path.join(h.workspace, 'cursor-stale.new');
    await fsp.writeFile(replacement, 'z\ny\nx\nw\n');
    await fsp.rename(replacement, target);

    const err = await h.fs
      .readText(r, { cursor: first.meta.nextCursor! })
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('hash_mismatch');

    // And a shrink on a stable inode is rejected too.
    await fsp.writeFile(target, 'a\nb\nc\nd\n');
    const fresh = await h.fs.readText(r, { limit: 2 });
    await fsp.truncate(target, 2);
    const shrunk = await h.fs
      .readText(r, { cursor: fresh.meta.nextCursor! })
      .catch((e: unknown) => e);
    expect(isFsError(shrunk)).toBe(true);
    expect((shrunk as { kind: string }).kind).toBe('hash_mismatch');
  });

  it('rejects malformed cursors and cursor+line together', async () => {
    const target = path.join(h.workspace, 'cursor-bad.txt');
    await fsp.writeFile(target, 'a\nb\n');
    const r = await h.fs.resolve('cursor-bad.txt', 'read');

    for (const cursor of ['', 'not-base64url!!', 'x'.repeat(2_000)]) {
      const err = await h.fs.readText(r, { cursor }).catch((e: unknown) => e);
      expect(isFsError(err)).toBe(true);
      expect((err as { kind: string }).kind).toBe('parse_error');
    }

    const good = await h.fs.readText(r, { limit: 1 });
    const conflict = await h.fs
      .readText(r, { cursor: good.meta.nextCursor!, line: 2 })
      .catch((e: unknown) => e);
    expect(isFsError(conflict)).toBe(true);
    expect((conflict as { kind: string }).kind).toBe('parse_error');
  });

  it('maps a cursor that points inside a line to parse_error', async () => {
    const target = path.join(h.workspace, 'cursor-mid-line.txt');
    await fsp.writeFile(target, 'alpha');
    const stats = await fsp.stat(target);
    const r = await h.fs.resolve('cursor-mid-line.txt', 'read');

    const err = await h.fs
      .readText(r, {
        cursor: encodeTextCursor({
          off: 1,
          size: stats.size,
          dev: String(stats.dev),
          ino: String(stats.ino),
        }),
      })
      .catch((e: unknown) => e);

    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('parse_error');
  });

  it('refuses a cursor read of oversized non-UTF-8 text', async () => {
    const target = path.join(h.workspace, 'cursor-utf16.txt');
    const body = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('中文日志行\n'.repeat(30_000), 'utf16le'),
    ]);
    await fsp.writeFile(target, body);
    const r = await h.fs.resolve('cursor-utf16.txt', 'read');

    const err = await h.fs
      .readText(r, {
        cursor: encodeTextCursor({
          off: 0,
          size: body.length,
          dev: '0',
          ino: '0',
        }),
      })
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    // dev/ino are placeholders, so the staleness gate fires before decoding.
    expect((err as { kind: string }).kind).toBe('hash_mismatch');
  });

  it('maps a cursor read of oversized non-UTF-8 text to binary_file', async () => {
    const target = path.join(h.workspace, 'cursor-utf16-real.txt');
    const body = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('中文日志行\n'.repeat(30_000), 'utf16le'),
    ]);
    await fsp.writeFile(target, body);
    const stats = await fsp.stat(target);
    const r = await h.fs.resolve('cursor-utf16-real.txt', 'read');

    const err = await h.fs
      .readText(r, {
        cursor: encodeTextCursor({
          off: 0,
          size: stats.size,
          dev: String(stats.dev),
          ino: String(stats.ino),
        }),
      })
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    // Real dev/ino clear the staleness gate, so decoding starts and the
    // non-UTF-8 content is reclassified — not `file_too_large`, which a
    // client would retry forever on.
    expect((err as { kind: string }).kind).toBe('binary_file');
    expect((err as { hint?: string }).hint).toMatch(/convert.*UTF-8/i);
  });

  it('streams bounded line windows from text above MAX_READ_BYTES', async () => {
    const target = path.join(h.workspace, 'large-window.txt');
    const lines = Array.from(
      { length: 100 },
      (_, index) => `line-${index + 1} ${'x'.repeat(80)}`,
    );
    const maxReadBytes = (await import('./policy.js')).MAX_READ_BYTES;
    const prefix = lines.join('\n');
    const filler = 'z'.repeat(maxReadBytes + 1 - Buffer.byteLength(prefix) - 1);
    const allLines = [...lines, filler];
    const content = allLines.join('\n');
    expect(Buffer.byteLength(content)).toBe(maxReadBytes + 1);
    await fsp.writeFile(target, content);
    const r = await h.fs.resolve('large-window.txt', 'read');

    const first = await h.fs.readText(r, { limit: 20 });
    expect(first.content).toBe(lines.slice(0, 20).join('\n'));
    expect(first.meta.sizeBytes).toBe(Buffer.byteLength(content));
    expect(first.meta.truncated).toBe(true);
    expect(first.meta.hash).toBeUndefined();
    expect(first.meta.originalLineCount).toBeUndefined();

    const offset = await h.fs.readText(r, { line: 3, limit: 20 });
    expect(offset.content).toBe(lines.slice(2, 22).join('\n'));
    expect(offset.meta.sizeBytes).toBe(Buffer.byteLength(content));
    expect(offset.meta.truncated).toBe(true);
    expect(offset.meta.hash).toBeUndefined();

    const beyondEof = await h.fs.readText(r, {
      line: allLines.length + 10,
      limit: 20,
    });
    expect(beyondEof.content).toBe('');
    expect(beyondEof.meta.originalLineCount).toBe(allLines.length);
    expect(beyondEof.meta.truncated).toBe(true);
    expect(beyondEof.meta.hash).toBeUndefined();
  });

  it('rejects oversized binary content even with a finite line limit', async () => {
    const target = path.join(h.workspace, 'large-binary.dat');
    const bytes = (await import('./policy.js')).MAX_READ_BYTES + 1;
    await fsp.writeFile(target, Buffer.alloc(bytes));
    const r = await h.fs.resolve('large-binary.dat', 'read');

    const err = await h.fs.readText(r, { limit: 20 }).catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('binary_file');
  });

  it('maps oversized non-UTF-8 text windows to binary_file', async () => {
    const target = path.join(h.workspace, 'large-utf16.txt');
    const body = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('中文日志行\n'.repeat(30_000), 'utf16le'),
    ]);
    const maxReadBytes = (await import('./policy.js')).MAX_READ_BYTES;
    expect(body.length).toBeGreaterThan(maxReadBytes);
    await fsp.writeFile(target, body);
    const r = await h.fs.resolve('large-utf16.txt', 'read');

    const err = await h.fs.readText(r, { limit: 20 }).catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    // Not `file_too_large`: shrinking the window can never make a GBK file
    // decodable, so a client retrying on 413 would loop forever. 422 with the
    // readBytes hint is the same remedy that already works for binary.
    expect((err as { kind: string }).kind).toBe('binary_file');
    expect((err as { hint?: string }).hint).toMatch(/convert.*UTF-8/i);
  });

  it('byte-truncates an oversized multibyte line without replacement characters', async () => {
    const target = path.join(h.workspace, 'large-unicode.txt');
    const content = '中文🙂'.repeat(40_000);
    await fsp.writeFile(target, content, 'utf8');
    const r = await h.fs.resolve('large-unicode.txt', 'read');

    const out = await h.fs.readText(r, { limit: 1, maxBytes: 7 });
    expect(out.content).toBe('中文');
    expect(out.content).not.toContain('\uFFFD');
    expect(out.meta.truncated).toBe(true);
    expect(out.meta.hash).toBeUndefined();
  });

  it('preserves BOM and CRLF metadata for an oversized bounded window', async () => {
    const target = path.join(h.workspace, 'large-crlf.txt');
    const lines = Array.from(
      { length: 8_000 },
      (_, index) => `row-${index + 1} ${'x'.repeat(30)}`,
    );
    const body = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(lines.join('\r\n')),
    ]);
    await fsp.writeFile(target, body);
    const r = await h.fs.resolve('large-crlf.txt', 'read');

    const out = await h.fs.readText(r, { line: 2, limit: 2 });
    // Splitting on LF preserves the selected line's CR terminator, matching
    // the existing full-snapshot range behavior.
    expect(out.content).toBe(`${lines[1]}\r\n${lines[2]}\r`);
    expect(out.meta.bom).toBe(true);
    expect(out.meta.encoding).toBe('utf-8');
    expect(out.meta.lineEnding).toBe('crlf');
    expect(out.meta.hash).toBeUndefined();
  });

  it('reports line endings from the selected large-file window', async () => {
    const target = path.join(h.workspace, 'large-mixed-endings.txt');
    const lines = Array.from(
      { length: 8_000 },
      (_, index) => `row-${index + 1} ${'x'.repeat(30)}`,
    );
    const content = `header\r\n${lines.join('\n')}`;
    const maxReadBytes = (await import('./policy.js')).MAX_READ_BYTES;
    expect(Buffer.byteLength(content)).toBeGreaterThan(maxReadBytes);
    await fsp.writeFile(target, content);
    const resolved = await h.fs.resolve('large-mixed-endings.txt', 'read');

    const out = await h.fs.readText(resolved, { line: 2, limit: 2 });
    expect(out.content).toBe(lines.slice(0, 2).join('\n'));
    expect(out.content).not.toContain('\r\n');
    expect(out.meta.lineEnding).toBe('lf');
  });

  it('rejects a symlink swap while a large range is being read', async () => {
    const target = path.join(h.workspace, 'large-swap.txt');
    const moved = path.join(h.workspace, 'large-swap.original.txt');
    const outside = path.join(h.scratch, 'outside.txt');
    const lines = Array.from(
      { length: 4_000 },
      (_, index) => `line-${index + 1} ${'x'.repeat(80)}`,
    );
    await fsp.writeFile(target, lines.join('\n'));
    await fsp.writeFile(outside, 'replacement\n');
    const resolved = await h.fs.resolve('large-swap.txt', 'read');
    const original = StandardFileSystemService.prototype.readTextFileFromHandle;
    const readSpy = vi
      .spyOn(StandardFileSystemService.prototype, 'readTextFileFromHandle')
      .mockImplementation(async function (
        this: StandardFileSystemService,
        params,
      ) {
        const result = await original.call(this, params);
        await fsp.rename(target, moved);
        await fsp.symlink(outside, target, 'file');
        return result;
      });

    try {
      const err = await h.fs
        .readText(resolved, { limit: 20 })
        .catch((e: unknown) => e);
      expect(isFsError(err)).toBe(true);
      expect((err as { kind: string }).kind).toBe('symlink_escape');
    } finally {
      readSpy.mockRestore();
    }
  });

  it('rejects a truncation while a large range is being read', async () => {
    const target = path.join(h.workspace, 'large-change.txt');
    const lines = Array.from(
      { length: 4_000 },
      (_, index) => `line-${index + 1} ${'x'.repeat(80)}`,
    );
    await fsp.writeFile(target, lines.join('\n'));
    const resolved = await h.fs.resolve('large-change.txt', 'read');
    const original = StandardFileSystemService.prototype.readTextFileFromHandle;
    const readSpy = vi
      .spyOn(StandardFileSystemService.prototype, 'readTextFileFromHandle')
      .mockImplementation(async function (
        this: StandardFileSystemService,
        params,
      ) {
        const result = await original.call(this, params);
        await fsp.truncate(target, 1_000);
        return result;
      });

    try {
      const err = await h.fs
        .readText(resolved, { limit: 20 })
        .catch((e: unknown) => e);
      expect(isFsError(err)).toBe(true);
      expect((err as { kind: string }).kind).toBe('hash_mismatch');
    } finally {
      readSpy.mockRestore();
    }
  });

  it('serves a prefix window from a file being appended to during the read', async () => {
    // The whole point of the feature: tailing a live log. A prefix window
    // does not depend on the tail, so an append must not fail the read.
    const target = path.join(h.workspace, 'large-append.txt');
    const lines = Array.from(
      { length: 4_000 },
      (_, index) => `line-${index + 1} ${'x'.repeat(80)}`,
    );
    await fsp.writeFile(target, lines.join('\n'));
    const resolved = await h.fs.resolve('large-append.txt', 'read');
    const original = StandardFileSystemService.prototype.readTextFileFromHandle;
    const sizeBefore = (await fsp.stat(target)).size;
    const readSpy = vi
      .spyOn(StandardFileSystemService.prototype, 'readTextFileFromHandle')
      .mockImplementation(async function (
        this: StandardFileSystemService,
        params,
      ) {
        const result = await original.call(this, params);
        await fsp.appendFile(target, `\n${'appended '.repeat(50)}`);
        return result;
      });

    try {
      const out = await h.fs.readText(resolved, { limit: 20 });
      expect(out.content).toBe(lines.slice(0, 20).join('\n'));
      // sizeBytes describes the snapshot the window was cut from, not the
      // file as it stands after the concurrent append.
      expect(out.meta.sizeBytes).toBe(sizeBefore);
    } finally {
      readSpy.mockRestore();
    }
  });

  it('rejects same-size in-place overwrites during a large range read', async () => {
    const target = path.join(h.workspace, 'large-overwrite.txt');
    const lines = Array.from(
      { length: 8_000 },
      (_, index) => `line-${index + 1} ${'x'.repeat(80)}`,
    );
    await fsp.writeFile(target, lines.join('\n'));
    const fixedTime = new Date('2026-01-01T00:00:00.000Z');
    await fsp.utimes(target, fixedTime, fixedTime);
    const before = await fsp.stat(target);
    const resolved = await h.fs.resolve('large-overwrite.txt', 'read');
    const original = StandardFileSystemService.prototype.readTextFileFromHandle;
    let changedAfterFirstChunk = false;
    const readSpy = vi
      .spyOn(StandardFileSystemService.prototype, 'readTextFileFromHandle')
      .mockImplementation(async function (
        this: StandardFileSystemService,
        params,
      ) {
        const originalRead = params.fileHandle.read.bind(params.fileHandle);
        params.fileHandle.read = (async (
          buffer: Buffer,
          offset: number,
          length: number,
          position: number,
        ) => {
          const result = await originalRead(buffer, offset, length, position);
          if (
            !changedAfterFirstChunk &&
            length === 512 * 1024 &&
            position === 0
          ) {
            changedAfterFirstChunk = true;
            const writer = await fsp.open(target, 'r+');
            try {
              await writer.write(Buffer.from('X'), 0, 1, 600_000);
            } finally {
              await writer.close();
            }
            // Restore mtime after ctime has advanced so the stability check
            // proves that ctime alone detects the same-size overwrite.
            await new Promise((resolve) => setTimeout(resolve, 50));
            await fsp.utimes(target, before.atime, before.mtime);
          }
          return result;
        }) as typeof params.fileHandle.read;
        return original.call(this, params);
      });

    try {
      const err = await h.fs
        .readText(resolved, { line: 7_000, limit: 20 })
        .catch((e: unknown) => e);
      expect(changedAfterFirstChunk).toBe(true);
      const after = await fsp.stat(target);
      expect(after.size).toBe(before.size);
      expect(after.mtimeMs).toBe(before.mtimeMs);
      expect(after.ctimeMs).not.toBe(before.ctimeMs);
      expect(isFsError(err)).toBe(true);
      expect((err as { kind: string }).kind).toBe('hash_mismatch');
    } finally {
      readSpy.mockRestore();
    }
  });

  it('prioritizes a read-time mutation over the resulting decode error', async () => {
    const target = path.join(h.workspace, 'large-invalidated.txt');
    await fsp.writeFile(
      target,
      `${'a'.repeat(500_000)}\n${'b'.repeat(200_000)}`,
    );
    const fixedTime = new Date('2026-01-01T00:00:00.000Z');
    await fsp.utimes(target, fixedTime, fixedTime);
    const before = await fsp.stat(target);
    const resolved = await h.fs.resolve('large-invalidated.txt', 'read');
    const original = StandardFileSystemService.prototype.readTextFileFromHandle;
    let changedAfterFirstChunk = false;
    let capturedHandle: import('node:fs/promises').FileHandle | undefined;
    const readSpy = vi
      .spyOn(StandardFileSystemService.prototype, 'readTextFileFromHandle')
      .mockImplementation(async function (
        this: StandardFileSystemService,
        params,
      ) {
        capturedHandle = params.fileHandle;
        const originalRead = params.fileHandle.read.bind(params.fileHandle);
        params.fileHandle.read = (async (
          buffer: Buffer,
          offset: number,
          length: number,
          position: number,
        ) => {
          const result = await originalRead(buffer, offset, length, position);
          if (
            !changedAfterFirstChunk &&
            length === 512 * 1024 &&
            position === 0
          ) {
            changedAfterFirstChunk = true;
            const writer = await fsp.open(target, 'r+');
            try {
              await writer.write(Buffer.from([0xff]), 0, 1, 550_000);
            } finally {
              await writer.close();
            }
            // Restore mtime after ctime has advanced so the stability check
            // proves that ctime alone detects the same-size overwrite.
            await new Promise((resolve) => setTimeout(resolve, 50));
            await fsp.utimes(target, before.atime, before.mtime);
          }
          return result;
        }) as typeof params.fileHandle.read;
        return original.call(this, params);
      });

    try {
      const err = await h.fs
        .readText(resolved, { line: 2, limit: 1 })
        .catch((e: unknown) => e);
      expect(changedAfterFirstChunk).toBe(true);
      expect(isFsError(err)).toBe(true);
      expect((err as { kind: string }).kind).toBe('hash_mismatch');
      expect(capturedHandle).toBeDefined();
      await expect(capturedHandle!.stat()).rejects.toMatchObject({
        code: 'EBADF',
      });
    } finally {
      readSpy.mockRestore();
    }
  });

  it('throws binary_file when reading binary content', async () => {
    const bin = path.join(h.workspace, 'bin.dat');
    const buf = Buffer.alloc(64);
    buf[5] = 0;
    await fsp.writeFile(bin, buf);
    const r = await h.fs.resolve('bin.dat', 'read');
    const err = await h.fs.readText(r).catch((e) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('binary_file');
    expect(h.events.find((e) => e.type === FS_DENIED_EVENT_TYPE)).toBeDefined();
  });

  it('annotates meta.matchedIgnore when path is ignored', async () => {
    const ignore = new Ignore().add(['*.log']);
    h = await makeHarness({ ignore });
    const target = path.join(h.workspace, 'app.log');
    await fsp.writeFile(target, 'log content');
    const r = await h.fs.resolve('app.log', 'read');
    const out = await h.fs.readText(r);
    expect(out.meta.matchedIgnore).toBe('file');
  });

  it('rejects a read result when its runtime generation closes in flight', async () => {
    let checks = 0;
    await teardown(h);
    h = await makeHarness({
      generationGuard: {
        assertOpen() {
          checks += 1;
          if (checks === 2) {
            throw Object.assign(new Error('generation closed'), {
              code: 'workspace_generation_closed',
            });
          }
        },
      },
    });
    const target = path.join(h.workspace, 'stale.txt');
    await fsp.writeFile(target, 'must not be returned');

    await expect(h.fs.readText(target as ResolvedPath)).rejects.toMatchObject({
      code: 'workspace_generation_closed',
    });
    expect(checks).toBe(2);
  });
});

describe('WorkspaceFileSystem - readBytes', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => teardown(h));

  it('returns raw bytes', async () => {
    const target = path.join(h.workspace, 'raw.bin');
    await fsp.writeFile(target, Buffer.from([1, 2, 3, 0, 4, 5]));
    const r = await h.fs.resolve('raw.bin', 'read');
    const buf = await h.fs.readBytes(r);
    expect(Array.from(buf)).toEqual([1, 2, 3, 0, 4, 5]);
  });

  it('truncates returned buffer to opts.maxBytes (window read, matches API name)', async () => {
    // Earlier semantics threw `file_too_large` here, but `maxBytes`
    // in the parameter name promises window-read behavior. Files
    // above the HARD `MAX_READ_BYTES` cap still throw — see
    // separate test below — but a caller-supplied tighter cap
    // truncates rather than rejects.
    const target = path.join(h.workspace, 'small.bin');
    await fsp.writeFile(target, Buffer.alloc(2048, 0xab));
    const r = await h.fs.resolve('small.bin', 'read');
    const buf = await h.fs.readBytes(r, { maxBytes: 1024 });
    expect(buf.length).toBe(1024);
    expect(buf[0]).toBe(0xab);
  });

  it('reads a bounded window from a file larger than MAX_READ_BYTES', async () => {
    const policy = await import('./policy.js');
    const target = path.join(h.workspace, 'huge.bin');
    await fsp.writeFile(target, Buffer.alloc(policy.MAX_READ_BYTES + 1));
    const r = await h.fs.resolve('huge.bin', 'read');
    const out = await h.fs.readBytesWindow(r, { maxBytes: 16 });
    expect(out.sizeBytes).toBe(policy.MAX_READ_BYTES + 1);
    expect(out.returnedBytes).toBe(16);
    expect(out.truncated).toBe(true);
    expect(out.hash).toBeUndefined();
  });

  it('readBytesWindow honors byte offsets', async () => {
    const target = path.join(h.workspace, 'offset.bin');
    await fsp.writeFile(target, Buffer.from([1, 2, 3, 4, 5, 6]));
    const r = await h.fs.resolve('offset.bin', 'read');
    const out = await h.fs.readBytesWindow(r, { offset: 2, maxBytes: 3 });
    expect(Array.from(out.buffer)).toEqual([3, 4, 5]);
    expect(out.offset).toBe(2);
    expect(out.returnedBytes).toBe(3);
    expect(out.truncated).toBe(true);
  });
});

describe('WorkspaceFileSystem - list', () => {
  let h: Harness;
  beforeEach(async () => {
    const ignore = new Ignore().add(['*.log']);
    h = await makeHarness({ ignore });
    await fsp.writeFile(path.join(h.workspace, 'a.ts'), '');
    await fsp.writeFile(path.join(h.workspace, 'b.log'), '');
    await fsp.mkdir(path.join(h.workspace, 'sub'));
  });
  afterEach(async () => teardown(h));

  it('drops ignored entries by default', async () => {
    const r = await h.fs.resolve('.', 'list');
    const entries = await h.fs.list(r);
    const names = entries.map((e) => e.name).sort();
    expect(names).toEqual(['a.ts', 'sub']);
  });

  it('includes ignored entries when includeIgnored is true', async () => {
    const r = await h.fs.resolve('.', 'list');
    const entries = await h.fs.list(r, { includeIgnored: true });
    const log = entries.find((e) => e.name === 'b.log');
    expect(log?.ignored).toBe(true);
  });

  it('uses configured custom ignore files in the default ignore loader', async () => {
    const scratch = await fsp.mkdtemp(
      path.join(os.tmpdir(), `qwen-wfs-${randomBytes(4).toString('hex')}-`),
    );
    try {
      const wsDir = path.join(scratch, 'ws');
      await fsp.mkdir(wsDir);
      await fsp.writeFile(path.join(wsDir, '.cursorignore'), 'secret.txt\n');
      await fsp.writeFile(path.join(wsDir, '.agentignore'), 'agent.txt\n');
      await fsp.writeFile(path.join(wsDir, 'secret.txt'), 'secret');
      await fsp.writeFile(path.join(wsDir, 'agent.txt'), 'agent');

      const workspace = canonicalizeWorkspace(wsDir);
      const factory = createWorkspaceFileSystemFactory({
        boundWorkspaces: [workspace],
        trusted: true,
        emit: () => undefined,
        customIgnoreFiles: ['.cursorignore'],
      });
      const workspaceFs = factory.forRequest({ route: 'TEST /op' });
      const r = await workspaceFs.resolve('.', 'list');
      const entries = await workspaceFs.list(r, { includeIgnored: true });

      expect(entries.find((e) => e.name === 'secret.txt')?.ignored).toBe(true);
      expect(entries.find((e) => e.name === 'agent.txt')?.ignored).toBe(false);
    } finally {
      await fsp.rm(scratch, { recursive: true, force: true });
    }
  });

  it('stops collecting entries once maxEntries is reached', async () => {
    const r = await h.fs.resolve('.', 'list');
    const entries = await h.fs.list(r, {
      includeIgnored: true,
      maxEntries: 2,
    });
    expect(entries).toHaveLength(2);
  });

  it('rejects a non-positive-integer maxEntries with parse_error', async () => {
    const r = await h.fs.resolve('.', 'list');
    // Infinity/NaN make `entries.length >= maxEntries` silently never break;
    // floats / 0 / negatives are equally meaningless. Reject them up front,
    // matching how readText() guards its `limit` / `line`.
    for (const bad of [
      Infinity,
      NaN,
      0,
      -1,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      const err = await h.fs.list(r, { maxEntries: bad }).catch((e) => e);
      expect(isFsError(err)).toBe(true);
      expect(String(err)).toContain('maxEntries');
    }
  });
});

describe('WorkspaceFileSystem - glob', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
    await fsp.mkdir(path.join(h.workspace, 'src'));
    await fsp.writeFile(path.join(h.workspace, 'src', 'a.ts'), '');
    await fsp.writeFile(path.join(h.workspace, 'src', 'b.ts'), '');
    await fsp.writeFile(path.join(h.workspace, 'README.md'), '');
  });
  afterEach(async () => teardown(h));

  it('matches files by pattern', async () => {
    const hits = await h.fs.glob('src/*.ts');
    expect(hits.map((p) => path.basename(p)).sort()).toEqual(['a.ts', 'b.ts']);
  });

  it('rejects patterns containing `..`', async () => {
    const err = await h.fs.glob('../**/*.ts').catch((e) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('parse_error');
  });

  it('rejects POSIX-absolute patterns up-front (no I/O outside workspace)', async () => {
    const err = await h.fs.glob('/etc/**/*').catch((e) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('parse_error');
  });

  it('rejects Win32 drive-letter and UNC patterns up-front', async () => {
    for (const pattern of [
      'C:\\Users\\foo\\**\\*.ts',
      'C:/Users/foo/**/*.ts',
      '\\\\server\\share\\**',
      '//server/share/**',
    ]) {
      const err = await h.fs.glob(pattern).catch((e: unknown) => e);
      expect(isFsError(err)).toBe(true);
      expect((err as { kind: string }).kind).toBe('parse_error');
    }
  });

  it('respects directory-only ignore rules (e.g. dist/) on glob hits', async () => {
    const ignore = new Ignore().add(['dist/']);
    h = await makeHarness({ ignore });
    await fsp.mkdir(path.join(h.workspace, 'dist'));
    await fsp.writeFile(path.join(h.workspace, 'dist', 'bundle.js'), '');
    await fsp.writeFile(path.join(h.workspace, 'src.ts'), '');
    const hits = await h.fs.glob('*');
    const names = hits.map((p) => path.basename(p)).sort();
    // `dist` directory is filtered because the trailing-slash dir
    // pattern now probes `<rel>/` against the directory ignorer.
    expect(names).not.toContain('dist');
    expect(names).toContain('src.ts');
  });

  it('prunes node_modules and .git at glob walk time (no traversal cost)', async () => {
    // The `ignore` option passed to `globAsync` short-circuits
    // traversal at the directory level — files under
    // node_modules/.git never reach our per-hit realpath +
    // shouldIgnore filter. Simulate a workspace with deps and
    // assert the deeply-nested `node_modules` file is absent
    // even from a `**/*` glob.
    await fsp.mkdir(
      path.join(h.workspace, 'node_modules', 'left-pad', 'dist'),
      {
        recursive: true,
      },
    );
    await fsp.writeFile(
      path.join(h.workspace, 'node_modules', 'left-pad', 'dist', 'index.js'),
      'module.exports = function leftPad() {};\n',
    );
    await fsp.mkdir(path.join(h.workspace, '.git', 'objects'), {
      recursive: true,
    });
    await fsp.writeFile(
      path.join(h.workspace, '.git', 'objects', 'pack.bin'),
      '',
    );
    await fsp.writeFile(path.join(h.workspace, 'src.ts'), '');
    const hits = await h.fs.glob('**/*');
    const names = hits.map((p) => path.relative(h.workspace, p));
    expect(names.some((n) => n.includes('node_modules'))).toBe(false);
    expect(names.some((n) => n.includes('.git'))).toBe(false);
    expect(names).toContain('src.ts');
  });

  it('respects maxResults', async () => {
    const hits = await h.fs.glob('**/*', { maxResults: 1 });
    expect(hits).toHaveLength(1);
  });

  it('filters ignored hits by default', async () => {
    const ignore = new Ignore().add(['*.md']);
    h = await makeHarness({ ignore });
    await fsp.writeFile(path.join(h.workspace, 'README.md'), '');
    await fsp.writeFile(path.join(h.workspace, 'src.ts'), '');
    const hits = await h.fs.glob('*');
    const names = hits.map((p) => path.basename(p)).sort();
    expect(names).not.toContain('README.md');
  });

  it('prunes gitignored subtrees at walk time without descending into ignored directories', async () => {
    const ignore = new Ignore().add([
      '.qwen/worktrees/',
      'dist/',
      'coverage/',
      'my.assets',
    ]);
    await teardown(h);
    h = await makeHarness({ ignore });
    const wtDir = path.join(h.workspace, '.qwen', 'worktrees', 'wt1', 'src');
    const distDir = path.join(h.workspace, 'dist', 'nested');
    const dottedDir = path.join(h.workspace, 'my.assets', 'nested');
    const outsideTarget = path.join(h.scratch, 'outside-under-ignored.ts');
    await fsp.mkdir(wtDir, { recursive: true });
    await fsp.mkdir(distDir, { recursive: true });
    await fsp.mkdir(dottedDir, { recursive: true });
    await fsp.writeFile(path.join(wtDir, 'deep.ts'), '');
    await fsp.writeFile(path.join(distDir, 'bundle.ts'), '');
    await fsp.writeFile(path.join(dottedDir, 'asset.ts'), '');
    await fsp.writeFile(outsideTarget, '');
    // Symlinks inside ignored directories (both trailing-slash `dist/` via
    // dirFilter and dotted bare `my.assets` via fileFilter(withSlash)) are
    // never skipped by `ignored(p)`: only `childrenIgnored(p)` prevents glob
    // from descending and reaching `realpath` / symlink_escape audit on them.
    await fsp.symlink(outsideTarget, path.join(distDir, 'escape.ts'), 'file');
    await fsp.symlink(
      outsideTarget,
      path.join(dottedDir, 'escape-dot.ts'),
      'file',
    );
    await fsp.writeFile(path.join(h.workspace, 'keep.ts'), '');

    const realpathSpy = vi.spyOn(fsp, 'realpath');
    let calledPaths: string[] = [];
    try {
      const hits = await h.fs.glob('**/*.ts');
      calledPaths = realpathSpy.mock.calls.map((args) => String(args[0]));
      expect(hits.map((p) => path.relative(h.workspace, p))).toEqual([
        'keep.ts',
      ]);
    } finally {
      realpathSpy.mockRestore();
    }
    expect(calledPaths.some((p) => p.includes('.qwen'))).toBe(false);
    expect(calledPaths.some((p) => p.includes(`${path.sep}dist`))).toBe(false);
    expect(calledPaths.some((p) => p.includes('my.assets'))).toBe(false);
    expect(
      h.events.find(
        (e) =>
          e.type === FS_DENIED_EVENT_TYPE &&
          (e.data as { errorKind?: string }).errorKind === 'symlink_escape',
      ),
    ).toBeUndefined();
  });

  it('prunes ignored files inside walked directories at entry level without calling realpath', async () => {
    const ignore = new Ignore().add(['*.log']);
    await teardown(h);
    h = await makeHarness({ ignore });
    const srcDir = path.join(h.workspace, 'src');
    await fsp.mkdir(srcDir, { recursive: true });
    await fsp.writeFile(path.join(srcDir, 'a.ts'), '');
    await fsp.writeFile(path.join(srcDir, 'debug.log'), '');

    const realpathSpy = vi.spyOn(fsp, 'realpath');
    let calledPaths: string[] = [];
    try {
      const hits = await h.fs.glob('**/*');
      calledPaths = realpathSpy.mock.calls.map((args) => String(args[0]));
      const rels = hits.map((p) => path.relative(h.workspace, p));
      expect(rels).toContain(path.join('src', 'a.ts'));
      expect(rels).not.toContain(path.join('src', 'debug.log'));
    } finally {
      realpathSpy.mockRestore();
    }
    expect(calledPaths.some((p) => p.endsWith('debug.log'))).toBe(false);
  });

  it('does not descend into an unreadable 0o000 subdirectory inside an ignored subtree', async () => {
    if (!arePermissionBitsEnforced()) return;
    const ignore = new Ignore().add(['dist/']);
    await teardown(h);
    h = await makeHarness({ ignore });
    const lockedDir = path.join(h.workspace, 'dist', 'locked');
    await fsp.mkdir(lockedDir, { recursive: true });
    await fsp.writeFile(path.join(lockedDir, 'hidden.ts'), '');
    await fsp.writeFile(path.join(h.workspace, 'keep.ts'), '');
    await fsp.chmod(lockedDir, 0o000);

    const realpathSpy = vi.spyOn(fsp, 'realpath');
    let calledPaths: string[] = [];
    try {
      const hits = await h.fs.glob('**/*.ts');
      calledPaths = realpathSpy.mock.calls.map((args) => String(args[0]));
      expect(hits.map((p) => path.relative(h.workspace, p))).toEqual([
        'keep.ts',
      ]);
    } finally {
      await fsp.chmod(lockedDir, 0o700);
      realpathSpy.mockRestore();
    }
    expect(calledPaths.some((p) => p.includes(`${path.sep}dist`))).toBe(false);
    expect(
      h.events.find(
        (e) =>
          e.type === FS_DENIED_EVENT_TYPE &&
          (e.data as { errorKind?: string }).errorKind === 'permission_denied',
      ),
    ).toBeUndefined();
  });

  it('does not falsely prune directories re-included by negated gitignore rules', async () => {
    for (const [rules, dirParts, fileName] of [
      [['*', '!src/', '!src/keep.ts'], ['src'], 'keep.ts'],
      [['*', '!*/', '!*.ts'], ['src', 'sub'], 'keep.ts'],
      [['dist/*', '!dist/keep.ts'], ['dist'], 'keep.ts'],
    ] as const) {
      await teardown(h);
      h = await makeHarness({ ignore: new Ignore().add([...rules]) });
      const targetDir = path.join(h.workspace, ...dirParts);
      await fsp.mkdir(targetDir, { recursive: true });
      await fsp.writeFile(path.join(targetDir, fileName), 'export {};\n');
      await fsp.writeFile(path.join(targetDir, 'drop.log'), 'ignored\n');

      const tsHits = await h.fs.glob('**/*.ts');
      expect(tsHits.map((p) => path.relative(h.workspace, p))).toEqual([
        path.join(...dirParts, fileName),
      ]);
      const allHits = await h.fs.glob('**/*');
      expect(allHits.map((p) => path.relative(h.workspace, p))).toContain(
        path.join(...dirParts, fileName),
      );
      expect(allHits.some((p) => path.basename(p) === 'drop.log')).toBe(false);
    }
  });

  it('never walk-prunes symlinks whose literal name matches a file or bare ignore rule', async () => {
    // Use bare + file-kind rules so they enter `fileIgnorer` (trailing-slash
    // dir rules alone never match a file-classified symlink in `shouldIgnore`).
    const ignore = new Ignore().add(['ignored-link', 'outside-link', '*.log']);
    await teardown(h);
    h = await makeHarness({ ignore, includeRawPaths: true });
    const realSrc = path.join(h.workspace, 'real-src');
    const outsideDir = path.join(h.scratch, 'outside-dir');
    const outsideFile = path.join(h.scratch, 'secret.ts');
    await fsp.mkdir(realSrc, { recursive: true });
    await fsp.mkdir(outsideDir, { recursive: true });
    await fsp.writeFile(path.join(realSrc, 'ok.ts'), '');
    await fsp.writeFile(outsideFile, '');
    await fsp.symlink(realSrc, path.join(h.workspace, 'ignored-link'), 'dir');
    await fsp.symlink(
      outsideDir,
      path.join(h.workspace, 'outside-link'),
      'dir',
    );
    await fsp.symlink(
      path.join(realSrc, 'ok.ts'),
      path.join(h.workspace, 'alias.log'),
      'file',
    );
    await fsp.symlink(outsideFile, path.join(h.workspace, 'leak.log'), 'file');

    const hits = await h.fs.glob('*');
    const rels = hits.map((p) => path.relative(h.workspace, p));
    expect(rels).toContain('real-src');
    expect(rels).toContain(path.join('real-src', 'ok.ts'));
    expect(rels).not.toContain('outside-link');
    expect(rels).not.toContain('leak.log');

    const escapeAudit = h.events.find(
      (e) =>
        e.type === FS_DENIED_EVENT_TYPE &&
        (e.data as { errorKind?: string }).errorKind === 'symlink_escape',
    );
    expect(escapeAudit).toBeDefined();
  });

  it('excludes built-in node_modules and .git even for fixed-prefix patterns and macOS case variants', async () => {
    const nmDemo = path.join(h.workspace, 'node_modules', 'demo');
    const gitHooks = path.join(h.workspace, '.git', 'hooks');
    await fsp.mkdir(nmDemo, { recursive: true });
    await fsp.mkdir(gitHooks, { recursive: true });
    await fsp.writeFile(path.join(nmDemo, 'index.js'), '');
    await fsp.writeFile(path.join(gitHooks, 'pre-commit'), '');

    expect(await h.fs.glob('node_modules/demo/*.js')).toEqual([]);
    expect(
      await h.fs.glob('node_modules/demo/*.js', { includeIgnored: true }),
    ).toEqual([]);
    expect(await h.fs.glob('.git/hooks/*')).toEqual([]);
    expect(await h.fs.glob('.git/hooks/*', { includeIgnored: true })).toEqual(
      [],
    );

    // Case-insensitive built-in exclusion on darwin/win32 (`NODE_MODULES/demo.js`)
    const upperNm = path.join(h.workspace, 'NODE_MODULES');
    await fsp.mkdir(upperNm, { recursive: true });
    await fsp.writeFile(path.join(upperNm, 'demo.js'), '');
    const platformSpy = vi
      .spyOn(process, 'platform', 'get')
      .mockReturnValue('darwin');
    try {
      expect(await h.fs.glob('**/*.js')).toEqual([]);
      expect(await h.fs.glob('**/*.js', { includeIgnored: true })).toEqual([]);
    } finally {
      platformSpy.mockRestore();
    }
  });

  it('does not prune files under a symlinked directory prefix when only the alias path is ignored', async () => {
    const ignore = new Ignore().add(['/alias/*.ts', '/alias/sub/*.ts']);
    await teardown(h);
    h = await makeHarness({ ignore });
    const srcSub = path.join(h.workspace, 'src', 'sub');
    await fsp.mkdir(srcSub, { recursive: true });
    await fsp.writeFile(path.join(h.workspace, 'src', 'index.ts'), '');
    await fsp.writeFile(path.join(srcSub, 'nested.ts'), '');
    await fsp.symlink(
      path.join(h.workspace, 'src'),
      path.join(h.workspace, 'alias'),
      'dir',
    );

    const directHits = await h.fs.glob('alias/*.ts');
    expect(directHits.map((p) => path.relative(h.workspace, p))).toEqual([
      path.join('src', 'index.ts'),
    ]);

    const nestedHits = await h.fs.glob('alias/sub/*.ts');
    expect(nestedHits.map((p) => path.relative(h.workspace, p))).toEqual([
      path.join('src', 'sub', 'nested.ts'),
    ]);
  });

  it('documents that symlinks inside a pruned ignored subtree are skipped unless includeIgnored is true', async () => {
    const ignore = new Ignore().add(['dist/']);
    await teardown(h);
    h = await makeHarness({ ignore });
    await fsp.mkdir(path.join(h.workspace, 'dist'), { recursive: true });
    const target = path.join(h.workspace, 'visible.data');
    await fsp.writeFile(target, 'payload');
    await fsp.symlink(
      target,
      path.join(h.workspace, 'dist', 'alias.ts'),
      'file',
    );

    // Pruned ignored subtree is never walked by default
    expect(await h.fs.glob('**/*.ts')).toEqual([]);
    // With includeIgnored: true, walk pruning is disabled and the target resolves
    const withIgnored = await h.fs.glob('**/*.ts', { includeIgnored: true });
    expect(withIgnored.map((p) => path.relative(h.workspace, p))).toEqual([
      'visible.data',
    ]);
  });

  it('disables workspace-ignore walk pruning when includeIgnored is true', async () => {
    const ignore = new Ignore().add(['dist/', '*.log']);
    await teardown(h);
    h = await makeHarness({ ignore });
    await fsp.mkdir(path.join(h.workspace, 'dist'), { recursive: true });
    await fsp.writeFile(path.join(h.workspace, 'dist', 'bundle.ts'), '');
    await fsp.writeFile(path.join(h.workspace, 'debug.log'), '');
    await fsp.writeFile(path.join(h.workspace, 'src.ts'), '');

    const hits = await h.fs.glob('**/*', { includeIgnored: true });
    const rels = hits.map((p) => path.relative(h.workspace, p));
    expect(rels).toContain(path.join('dist', 'bundle.ts'));
    expect(rels).toContain('debug.log');
    expect(rels).toContain('src.ts');
  });

  it('applies workspace-root-anchored ignore rules when globbing inside a subdirectory cwd', async () => {
    const ignore = new Ignore().add(['/packages/a/generated/']);
    await teardown(h);
    h = await makeHarness({ ignore });
    const pkgA = path.join(h.workspace, 'packages', 'a');
    await fsp.mkdir(path.join(pkgA, 'generated'), { recursive: true });
    await fsp.mkdir(path.join(pkgA, 'src'), { recursive: true });
    await fsp.writeFile(path.join(pkgA, 'generated', 'gen.ts'), '');
    await fsp.writeFile(path.join(pkgA, 'src', 'real.ts'), '');

    const cwd = await h.fs.resolve(pkgA, 'glob');
    const realpathSpy = vi.spyOn(fsp, 'realpath');
    let calledPaths: string[] = [];
    try {
      const hits = await h.fs.glob('**/*.ts', { cwd });
      calledPaths = realpathSpy.mock.calls.map((args) => String(args[0]));
      expect(hits.map((p) => path.relative(h.workspace, p))).toEqual([
        path.join('packages', 'a', 'src', 'real.ts'),
      ]);
    } finally {
      realpathSpy.mockRestore();
    }
    expect(calledPaths.some((p) => p.includes('generated'))).toBe(false);
  });

  it('batches resolution across >32 hits while preserving exact ordered prefix and maxResults without speculative over-auditing', async () => {
    for (let i = 0; i < 50; i++) {
      await fsp.writeFile(
        path.join(h.workspace, `file-${String(i).padStart(2, '0')}.ts`),
        `export const n = ${i};\n`,
      );
    }
    const allHits = await h.fs.glob('file-*.ts');
    const hits = await h.fs.glob('file-*.ts', { maxResults: 40 });
    expect(hits).toHaveLength(40);
    expect(new Set(hits).size).toBe(40);
    expect(hits).toEqual(allHits.slice(0, 40));

    // With maxResults: 1, verifying batchSize <= max - out.length never calls
    // realpath more than once for candidates when the first hit succeeds.
    const singleDir = path.join(h.workspace, 'single-cap');
    await fsp.mkdir(singleDir, { recursive: true });
    await fsp.writeFile(path.join(singleDir, 'first.ts'), 'ok');
    await fsp.writeFile(path.join(singleDir, 'second.ts'), 'ok');
    const singleCwd = await h.fs.resolve(singleDir, 'glob');
    const realpathSpy = vi.spyOn(fsp, 'realpath');
    let resolvedCount = 0;
    try {
      const one = await h.fs.glob('*.ts', { cwd: singleCwd, maxResults: 1 });
      expect(one).toHaveLength(1);
      resolvedCount = realpathSpy.mock.calls.filter((args) =>
        String(args[0]).startsWith(singleDir),
      ).length;
    } finally {
      realpathSpy.mockRestore();
    }
    // 1 for cwd realpath (not workspace root) + 1 for the single hit = 2 max
    expect(resolvedCount).toBeLessThanOrEqual(2);
  });
});

describe('WorkspaceFileSystem - write/edit', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => teardown(h));

  it('writes text and emits fs.access', async () => {
    const r = await h.fs.resolve('newfile.txt', 'write');
    await h.fs.writeText(r, 'hello');
    const written = await fsp.readFile(r as string, 'utf-8');
    expect(written).toBe('hello');
    const access = h.events.find(
      (e) =>
        e.type === FS_ACCESS_EVENT_TYPE &&
        (e.data as { intent: string }).intent === 'write',
    );
    expect(access).toBeDefined();
  });

  it('writeTextAtomic creates a new file and returns a raw-byte hash', async () => {
    const r = await h.fs.resolve('atomic-new.txt', 'write');
    const out = await h.fs.writeTextAtomic(r, 'hello\n', {
      mode: 'create',
    });
    expect(out.created).toBe(true);
    expect(out.sizeBytes).toBe(6);
    expect(out.hash).toBe(rawHash('hello\n'));
    expect(await fsp.readFile(r as string, 'utf-8')).toBe('hello\n');
  });

  it('rechecks the runtime generation immediately before an atomic write', async () => {
    let checks = 0;
    await teardown(h);
    h = await makeHarness({
      generationGuard: {
        assertOpen() {
          checks += 1;
          if (checks === 5) throw new Error('generation closed');
        },
      },
    });
    const target = path.join(h.workspace, 'generation-closed.txt');
    const r = await h.fs.resolve(target, 'write');

    await expect(
      h.fs.writeTextAtomic(r, 'must not be written', { mode: 'create' }),
    ).rejects.toThrow('generation closed');
    expect(checks).toBe(5);
    await expect(fsp.stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('writeTextAtomic create rejects existing files', async () => {
    const target = path.join(h.workspace, 'exists.txt');
    await fsp.writeFile(target, 'old');
    const r = await h.fs.resolve('exists.txt', 'write');
    const err = await h.fs
      .writeTextAtomic(r, 'new', { mode: 'create' })
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('file_already_exists');
    expect(await fsp.readFile(target, 'utf-8')).toBe('old');
  });

  it('writeTextAtomic replace requires the current expectedHash', async () => {
    const target = path.join(h.workspace, 'replace.txt');
    await fsp.writeFile(target, 'old\n');
    const r = await h.fs.resolve('replace.txt', 'write');
    const err = await h.fs
      .writeTextAtomic(r, 'new\n', {
        mode: 'replace',
        expectedHash: rawHash('not current'),
      })
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('hash_mismatch');
    expect(await fsp.readFile(target, 'utf-8')).toBe('old\n');

    const out = await h.fs.writeTextAtomic(r, 'new\n', {
      mode: 'replace',
      expectedHash: rawHash('old\n'),
    });
    expect(out.created).toBe(false);
    expect(out.hash).toBe(rawHash('new\n'));
    expect(await fsp.readFile(target, 'utf-8')).toBe('new\n');
  });

  it('rejects oversize writes with file_too_large', async () => {
    const r = await h.fs.resolve('huge.txt', 'write');
    const err = await h.fs
      .writeText(r, 'a'.repeat(6 * 1024 * 1024))
      .catch((e) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('file_too_large');
  });

  // ----- writeTextOverwrite -----
  // The "unconditional create-or-overwrite, no client hash" primitive
  // used by adapters whose wire format omits expectedHash (ACP
  // `WriteTextFileRequest` is the immediate consumer). Tests pin the
  // BridgeFileSystem-contract guarantees the adapter relies on:
  // atomic write, mode preservation, `0o600` default for new files,
  // symlink rejection.

  it('writeTextOverwrite creates a new file at 0o600 (no umask leakage)', async () => {
    // Skipped on Windows where POSIX permission bits are not honored.
    if (process.platform === 'win32') return;
    const r = await h.fs.resolve('new-overwrite.txt', 'write');
    const out = await h.fs.writeTextOverwrite(r, 'hello\n');
    expect(out.created).toBe(true);
    expect(out.sizeBytes).toBe(6);
    expect(out.hash).toBe(rawHash('hello\n'));
    expect(await fsp.readFile(r as string, 'utf-8')).toBe('hello\n');
    const st = await fsp.lstat(r as string);
    expect(st.mode & 0o7777).toBe(0o600);
  });

  it('writeTextOverwrite preserves existing target mode bits', async () => {
    if (process.platform === 'win32') return;
    const target = path.join(h.workspace, 'secret.txt');
    await fsp.writeFile(target, 'old', { mode: 0o600 });
    await fsp.chmod(target, 0o600);
    const r = await h.fs.resolve('secret.txt', 'write');
    const out = await h.fs.writeTextOverwrite(r, 'new');
    expect(out.created).toBe(false);
    expect(out.hash).toBe(rawHash('new'));
    expect(await fsp.readFile(target, 'utf-8')).toBe('new');
    const st = await fsp.lstat(target);
    expect(st.mode & 0o7777).toBe(0o600);
  });

  it('writeTextOverwrite preserves an executable +x bit on overwrite', async () => {
    if (process.platform === 'win32') return;
    const target = path.join(h.workspace, 'exec.sh');
    await fsp.writeFile(target, '#!/bin/sh\necho old\n', { mode: 0o755 });
    await fsp.chmod(target, 0o755);
    const r = await h.fs.resolve('exec.sh', 'write');
    await h.fs.writeTextOverwrite(r, '#!/bin/sh\necho new\n');
    const st = await fsp.lstat(target);
    expect(st.mode & 0o7777).toBe(0o755);
  });

  it('writeTextOverwrite rejects symlink targets planted post-resolve (symlink_escape)', async () => {
    // Parity with writeTextAtomic and HTTP POST /file from PR 20 —
    // the inline pre-F1 BridgeClient proxy resolved symlinks; PR 18
    // intentionally rejects them so a planted link can't redirect a
    // write outside the operator's expectation. Mirrors the existing
    // `writeText rejects when path was swapped to a symlink between
    // resolve and write` shape so the test only differs in which
    // method is invoked (writeTextOverwrite).
    if (process.platform === 'win32') return;
    const target = path.join(h.workspace, 'about-to-overwrite.txt');
    const r = await h.fs.resolve('about-to-overwrite.txt', 'write');
    const outside = path.join(h.scratch, 'overwrite-outside.txt');
    await fsp.writeFile(outside, ''); // pre-create so symlink isn't dangling
    await fsp.symlink(outside, target, 'file');
    const err = await h.fs
      .writeTextOverwrite(r, 'attacker')
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('symlink_escape');
    // The outside file MUST remain empty (no escape).
    expect(await fsp.readFile(outside, 'utf-8')).toBe('');
  });

  it('writeTextOverwrite enforces the trust gate', async () => {
    const untrusted = await makeHarness({ trusted: false });
    try {
      const r = await untrusted.fs.resolve('denied.txt', 'write');
      const err = await untrusted.fs
        .writeTextOverwrite(r, 'x')
        .catch((e: unknown) => e);
      expect(isFsError(err)).toBe(true);
      expect((err as { kind: string }).kind).toBe('untrusted_workspace');
    } finally {
      await teardown(untrusted);
    }
  });

  it('writeTextOverwrite emits fs.access on success', async () => {
    const r = await h.fs.resolve('audited.txt', 'write');
    await h.fs.writeTextOverwrite(r, 'audited-content');
    const access = h.events.find(
      (e) =>
        e.type === FS_ACCESS_EVENT_TYPE &&
        (e.data as { intent: string }).intent === 'write',
    );
    expect(access).toBeDefined();
  });

  it('writeTextOverwrite succeeds over an existing >MAX_READ_BYTES file', async () => {
    // wenshao #4334 review: the meta-read inside writeTextOverwrite is
    // best-effort (only used for encoding / BOM / line-ending hints).
    // A `file_too_large` thrown by `readExistingTextMeta` must NOT
    // block the overwrite — pre-PR the inline `BridgeClient` proxy
    // never read the existing file, so overwriting a 1 MiB log via
    // the agent was always supported. Regression guard for that.
    const { MAX_READ_BYTES } = await import('./policy.js');
    const target = path.join(h.workspace, 'big-existing.log');
    await fsp.writeFile(target, 'a'.repeat(MAX_READ_BYTES + 1024));
    const r = await h.fs.resolve('big-existing.log', 'write');
    const out = await h.fs.writeTextOverwrite(r, 'tiny');
    expect(out.created).toBe(false);
    expect(await fsp.readFile(target, 'utf-8')).toBe('tiny');
  });

  // wenshao #4334 review: EACCES on the best-effort meta-read must
  // NOT block the overwrite. Pre-PR the inline BridgeClient proxy
  // never read the existing file, so the daemon could always
  // overwrite an unreadable target (subject only to the parent dir's
  // write permission). The 0o000 case also matters as a probing
  // defense — bubbling EACCES on overwrite would let agents probe
  // file readability indirectly. Skipped where permission bits do not
  // bind (Windows, or root bypassing mode bits).
  it.skipIf(!arePermissionBitsEnforced())(
    'writeTextOverwrite succeeds over an existing 0o000 (unreadable) file',
    async () => {
      const target = path.join(h.workspace, 'unreadable-secret.txt');
      await fsp.writeFile(target, 'old-secret', { mode: 0o000 });
      await fsp.chmod(target, 0o000);
      try {
        const r = await h.fs.resolve('unreadable-secret.txt', 'write');
        const out = await h.fs.writeTextOverwrite(r, 'new-content');
        expect(out.created).toBe(false);
        // Restore mode so the test can read back the content for verification.
        await fsp.chmod(target, 0o600);
        expect(await fsp.readFile(target, 'utf-8')).toBe('new-content');
      } finally {
        // Best-effort restore so afterEach rm doesn't trip on a 0o000 file.
        await fsp.chmod(target, 0o600).catch(() => {});
      }
    },
  );

  it('writeTextOverwrite succeeds over an existing binary file', async () => {
    // Sibling of the >MAX_READ_BYTES regression: existing binary
    // content makes `readExistingTextMeta` throw `binary_file`. The
    // overwrite must still succeed since the new content is text and
    // ACP semantics is "just write".
    const target = path.join(h.workspace, 'binary-existing.bin');
    const buf = Buffer.alloc(64);
    buf[5] = 0; // null byte → looksBinary()
    await fsp.writeFile(target, buf);
    const r = await h.fs.resolve('binary-existing.bin', 'write');
    const out = await h.fs.writeTextOverwrite(r, 'now-text');
    expect(out.created).toBe(false);
    expect(await fsp.readFile(target, 'utf-8')).toBe('now-text');
  });

  it('writeTextOverwrite rejects a directory target with parse_error', async () => {
    // wenshao #4334 review sub-bullet: `assertAtomicTargetPrecondition`
    // throws `parse_error` for non-regular files in the 'overwrite'
    // branch (parity with 'replace'). Pin it so a future refactor that
    // accidentally relaxes that branch (e.g. by treating a directory
    // as "missing target → create") is caught.
    const dir = path.join(h.workspace, 'a-dir');
    await fsp.mkdir(dir);
    const r = await h.fs.resolve('a-dir', 'write');
    const err = await h.fs
      .writeTextOverwrite(r, 'noop')
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('parse_error');
  });

  it('writeTextOverwrite rejects content exceeding MAX_WRITE_BYTES with file_too_large', async () => {
    // wenshao #4334 review: the `enforceWriteSize(decodedSizeBytes)`
    // call at the top of `writeTextOverwrite` mirrors `writeText`'s
    // 5 MiB cap. The existing oversized-write test only exercises
    // `writeText`; pin the cap for `writeTextOverwrite` too since it's
    // the primary consumer (ACP adapter). A regression dropping this
    // check would let agents write arbitrarily large files undetected.
    const { MAX_WRITE_BYTES } = await import('./policy.js');
    const r = await h.fs.resolve('huge-overwrite.txt', 'write');
    const err = await h.fs
      .writeTextOverwrite(r, 'a'.repeat(MAX_WRITE_BYTES + 1024))
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('file_too_large');
  });

  it('writeTextAtomic rejects mode="overwrite" with parse_error (internal-only)', async () => {
    // wenshao #4334 review: `'overwrite'` is a `WriteMode` value but
    // `writeTextAtomic`'s `existingMeta` branch only reads metadata for
    // `'replace'` AND its `created` outcome is hard-coded to `opts.mode
    // === 'create'`. A direct caller of `writeTextAtomic({mode:
    // 'overwrite'})` would silently drop CRLF on Windows files and
    // report `created: false` for new files. The validator explicitly
    // rejects this combination so the only supported path for
    // unconditional-overwrite semantics is the dedicated
    // `writeTextOverwrite()` method (which handles both correctly).
    const r = await h.fs.resolve('atomic-overwrite-reject.txt', 'write');
    const err = await h.fs
      .writeTextAtomic(r, 'x', { mode: 'overwrite' as never })
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('parse_error');
    expect((err as Error).message).toMatch(/writeTextOverwrite/);
  });

  it('edits an existing file by replacing oldText with newText', async () => {
    const target = path.join(h.workspace, 'config.txt');
    await fsp.writeFile(target, 'foo=1\nbar=2\n');
    const r = await h.fs.resolve('config.txt', 'write');
    const out = await h.fs.edit(r, 'foo=1', 'foo=42');
    expect(out.writtenBytes).toBeGreaterThan(0);
    const after = await fsp.readFile(target, 'utf-8');
    expect(after).toBe('foo=42\nbar=2\n');
  });

  it('rechecks the runtime generation immediately before an edit commit', async () => {
    let checks = 0;
    await teardown(h);
    h = await makeHarness({
      generationGuard: {
        assertOpen() {
          checks += 1;
          if (checks === 5) throw new Error('generation closed');
        },
      },
    });
    const target = path.join(h.workspace, 'stale-edit.txt');
    await fsp.writeFile(target, 'foo=1\n');
    const r = await h.fs.resolve('stale-edit.txt', 'edit');

    await expect(h.fs.edit(r, 'foo=1', 'foo=2')).rejects.toThrow(
      'generation closed',
    );
    expect(checks).toBe(5);
    expect(await fsp.readFile(target, 'utf-8')).toBe('foo=1\n');
  });

  it('edit() preserves the tail of files larger than the default range cap', async () => {
    const target = path.join(h.workspace, 'large-edit.txt');
    const tail = 'tail-marker\n';
    const content = `foo=1\n${'body\n'.repeat(6_000)}${tail}`;
    await fsp.writeFile(target, content);
    const r = await h.fs.resolve('large-edit.txt', 'edit');

    const out = await h.fs.edit(r, 'foo=1', 'foo=42');

    expect(out.writtenBytes).toBeGreaterThan(25_000);
    const after = await fsp.readFile(target, 'utf-8');
    expect(after).toBe(`foo=42\n${'body\n'.repeat(6_000)}${tail}`);
  });

  it('throws parse_error when oldText is not present', async () => {
    const target = path.join(h.workspace, 'c.txt');
    await fsp.writeFile(target, 'abc');
    const r = await h.fs.resolve('c.txt', 'write');
    const err = await h.fs.edit(r, 'NOT THERE', 'X').catch((e) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('parse_error');
  });

  it('rejects edit on file > MAX_READ_BYTES with file_too_large (no slurp)', async () => {
    const policy = await import('./policy.js');
    const big = path.join(h.workspace, 'huge.txt');
    await fsp.writeFile(big, 'a'.repeat(policy.MAX_READ_BYTES + 1));
    const r = await h.fs.resolve('huge.txt', 'write');
    const err = await h.fs.edit(r, 'a', 'b').catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('file_too_large');
  });

  it('rejects edit() with empty oldText (would silently prepend newText otherwise)', async () => {
    // JS `''.indexOf('')` returns 0, so without the empty-check
    // `current.slice(0, 0) + newText + current.slice(0)` would
    // silently prepend `newText` to the entire file with a success
    // audit event — textbook silent data corruption. Reject up-front.
    const target = path.join(h.workspace, 'silent.txt');
    await fsp.writeFile(target, 'original\n');
    const r = await h.fs.resolve('silent.txt', 'edit');
    const err = await h.fs.edit(r, '', 'INJECTED').catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('parse_error');
    // File must be unchanged.
    const after = await fsp.readFile(target, 'utf-8');
    expect(after).toBe('original\n');
  });

  it('edit() error includes oldText snippet in the hint', async () => {
    const target = path.join(h.workspace, 'snippet.txt');
    await fsp.writeFile(target, 'foo=1\nbar=2\n');
    const r = await h.fs.resolve('snippet.txt', 'edit');
    const err = (await h.fs
      .edit(r, 'this string is not present', 'X')
      .catch((e: unknown) => e)) as { hint?: string };
    expect(err.hint).toMatch(/this string is not present/);
  });

  it('edit() preserves UTF-8 BOM round-trip via lowFs (no \\uFEFF leak into oldText match)', async () => {
    // The earlier `fsp.readFile(p, 'utf-8')` would include the
    // BOM (\\uFEFF codepoint) in the returned string, breaking
    // `oldText` matching even when the user passed the exact
    // source text; and the write-back without `_meta` would
    // strip the BOM, silently changing the file's encoding
    // profile. Using `lowFs.readTextFile` strips the BOM for
    // matching and `_meta.bom: true` preserves it on write-back.
    const target = path.join(h.workspace, 'bom.txt');
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    await fsp.writeFile(
      target,
      Buffer.concat([bom, Buffer.from('foo=1\nbar=2\n', 'utf-8')]),
    );
    const r = await h.fs.resolve('bom.txt', 'edit');
    // oldText is `'foo=1'` WITHOUT BOM — must still match.
    const out = await h.fs.edit(r, 'foo=1', 'foo=42');
    expect(out.writtenBytes).toBeGreaterThan(0);
    const after = await fsp.readFile(target);
    // BOM preserved at start
    expect(after[0]).toBe(0xef);
    expect(after[1]).toBe(0xbb);
    expect(after[2]).toBe(0xbf);
    // Edit applied
    expect(after.subarray(3).toString('utf-8')).toBe('foo=42\nbar=2\n');
  });

  it('rejects edit on binary file', async () => {
    const bin = path.join(h.workspace, 'bin.dat');
    const buf = Buffer.alloc(64);
    buf[5] = 0;
    await fsp.writeFile(bin, buf);
    const r = await h.fs.resolve('bin.dat', 'write');
    const err = await h.fs.edit(r, '\x00', 'x').catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('binary_file');
  });

  it('readText converts 1-based line to 0-based slice (line: 1 returns from first line)', async () => {
    const target = path.join(h.workspace, 'lines.txt');
    await fsp.writeFile(target, 'one\ntwo\nthree\n');
    const r = await h.fs.resolve('lines.txt', 'read');
    const out = await h.fs.readText(r, { line: 1, limit: 1 });
    // 1-based line 1 → 0-based slice index 0 → first line "one"
    expect(out.content.split('\n')[0]).toBe('one');
  });

  it('readText with line: 2 starts from the second line', async () => {
    const target = path.join(h.workspace, 'lines2.txt');
    await fsp.writeFile(target, 'one\ntwo\nthree\n');
    const r = await h.fs.resolve('lines2.txt', 'read');
    const out = await h.fs.readText(r, { line: 2, limit: 1 });
    expect(out.content.split('\n')[0]).toBe('two');
  });

  it('rejects non-positive-integer opts.line with parse_error', async () => {
    const target = path.join(h.workspace, 'v.txt');
    await fsp.writeFile(target, 'a\nb\nc\n');
    const r = await h.fs.resolve('v.txt', 'read');
    for (const bad of [Infinity, -Infinity, 0, -1, 1.5, NaN]) {
      const err = await h.fs
        .readText(r, { line: bad })
        .catch((e: unknown) => e);
      expect(isFsError(err)).toBe(true);
      expect((err as { kind: string }).kind).toBe('parse_error');
    }
  });

  it('rejects non-positive-integer opts.limit with parse_error', async () => {
    const target = path.join(h.workspace, 'v.txt');
    await fsp.writeFile(target, 'a\nb\nc\n');
    const r = await h.fs.resolve('v.txt', 'read');
    for (const bad of [
      Infinity,
      -Infinity,
      Number.MAX_SAFE_INTEGER + 1,
      0,
      -1,
      1.5,
      NaN,
    ]) {
      const err = await h.fs
        .readText(r, { limit: bad })
        .catch((e: unknown) => e);
      expect(isFsError(err)).toBe(true);
      expect((err as { kind: string }).kind).toBe('parse_error');
    }
  });

  it('rejects opts.maxBytes outside the text boundary cap', async () => {
    const target = path.join(h.workspace, 'max-bytes.txt');
    await fsp.writeFile(target, 'a\nb\n');
    const r = await h.fs.resolve('max-bytes.txt', 'read');
    const maxReadBytes = (await import('./policy.js')).MAX_READ_BYTES;
    for (const bad of [0, -1, 1.5, NaN, maxReadBytes + 1]) {
      const err = await h.fs
        .readText(r, { maxBytes: bad })
        .catch((e: unknown) => e);
      expect(isFsError(err)).toBe(true);
      expect((err as { kind: string }).kind).toBe('parse_error');
    }
  });

  it('records matchedIgnore on edit() audit (parity with readText/writeText)', async () => {
    const ignore = new Ignore().add(['*.log']);
    h = await makeHarness({ ignore });
    const target = path.join(h.workspace, 'app.log');
    await fsp.writeFile(target, 'foo=1\nbar=2\n');
    const r = await h.fs.resolve('app.log', 'edit');
    await h.fs.edit(r, 'foo=1', 'foo=2');
    const access = h.events.find(
      (e) =>
        e.type === FS_ACCESS_EVENT_TYPE &&
        (e.data as { intent: string }).intent === 'edit',
    );
    expect(access).toBeDefined();
    expect((access!.data as { matchedIgnore?: string }).matchedIgnore).toBe(
      'file',
    );
  });

  it('editAtomic applies exactly one replacement and returns the new hash', async () => {
    const target = path.join(h.workspace, 'atomic-edit.txt');
    await fsp.writeFile(target, 'foo=1\nbar=2\n');
    const r = await h.fs.resolve('atomic-edit.txt', 'edit');
    const out = await h.fs.editAtomic(r, 'foo=1', 'foo=42', {
      expectedHash: rawHash('foo=1\nbar=2\n'),
    });
    expect(out.writtenBytes).toBe(Buffer.byteLength('foo=42\nbar=2\n'));
    expect(out.hash).toBe(rawHash('foo=42\nbar=2\n'));
    expect(await fsp.readFile(target, 'utf-8')).toBe('foo=42\nbar=2\n');
  });

  it('editAtomic validates expectedHash against the edited snapshot first', async () => {
    const target = path.join(h.workspace, 'atomic-edit-stale.txt');
    await fsp.writeFile(target, 'foo=1\n');
    const r = await h.fs.resolve('atomic-edit-stale.txt', 'edit');
    const err = await h.fs
      .editAtomic(r, 'missing', 'foo=2', {
        expectedHash: rawHash('different\n'),
      })
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('hash_mismatch');
    expect(await fsp.readFile(target, 'utf-8')).toBe('foo=1\n');
  });

  it('editAtomic rejects absent and ambiguous matches with typed errors', async () => {
    const target = path.join(h.workspace, 'atomic-ambiguous.txt');
    await fsp.writeFile(target, 'x\nx\n');
    const r = await h.fs.resolve('atomic-ambiguous.txt', 'edit');
    const missing = await h.fs
      .editAtomic(r, 'y', 'z', { expectedHash: rawHash('x\nx\n') })
      .catch((e: unknown) => e);
    expect(isFsError(missing)).toBe(true);
    expect((missing as { kind: string }).kind).toBe('text_not_found');
    const ambiguous = await h.fs
      .editAtomic(r, 'x', 'z', { expectedHash: rawHash('x\nx\n') })
      .catch((e: unknown) => e);
    expect(isFsError(ambiguous)).toBe(true);
    expect((ambiguous as { kind: string }).kind).toBe('ambiguous_text_match');
  });
});

// New-file mode policy (#9250): the daemon's text writers historically
// created every NEW file at `0o600` regardless of the process umask.
// `QWEN_SERVE_NEW_FILE_MODE=system` lets operators opt into the
// standard `0o666 & ~umask` handling; the default stays owner-only.
describe('WorkspaceFileSystem - new-file mode policy', () => {
  const isPosix = process.platform !== 'win32';

  it('resolveNewFileModeBits: owner policy ignores the umask', () => {
    expect(resolveNewFileModeBits('owner', 0o000)).toBe(0o600);
    expect(resolveNewFileModeBits('owner', 0o002)).toBe(0o600);
    expect(resolveNewFileModeBits('owner', 0o077)).toBe(0o600);
  });

  it('resolveNewFileModeBits: system policy applies 0o666 & ~umask', () => {
    expect(resolveNewFileModeBits('system', 0o000)).toBe(0o666);
    expect(resolveNewFileModeBits('system', 0o002)).toBe(0o664);
    expect(resolveNewFileModeBits('system', 0o022)).toBe(0o644);
    expect(resolveNewFileModeBits('system', 0o077)).toBe(0o600);
  });

  it('default (owner) policy ignores a permissive umask', async () => {
    if (!isPosix) return;
    const h = await makeHarness();
    const prev = process.umask(0o002);
    try {
      const r = await h.fs.resolve('owner-default.txt', 'write');
      await h.fs.writeTextOverwrite(r, 'x');
      const st = await fsp.lstat(r as string);
      expect(st.mode & 0o7777).toBe(0o600);
    } finally {
      process.umask(prev);
      await teardown(h);
    }
  });

  it('system policy creates new files at 0o666 & ~umask', async () => {
    if (!isPosix) return;
    const h = await makeHarness({ newFileMode: 'system' });
    const prev = process.umask(0o002);
    try {
      const r = await h.fs.resolve('system-new.txt', 'write');
      const out = await h.fs.writeTextOverwrite(r, 'hello\n');
      expect(out.created).toBe(true);
      const st = await fsp.lstat(r as string);
      expect(st.mode & 0o7777).toBe(0o664);
    } finally {
      process.umask(prev);
      await teardown(h);
    }
  });

  it('system policy still preserves an existing target mode', async () => {
    if (!isPosix) return;
    const h = await makeHarness({ newFileMode: 'system' });
    const prev = process.umask(0o002);
    try {
      const target = path.join(h.workspace, 'system-secret.txt');
      await fsp.writeFile(target, 'old', { mode: 0o600 });
      await fsp.chmod(target, 0o600);
      const r = await h.fs.resolve('system-secret.txt', 'write');
      const out = await h.fs.writeTextOverwrite(r, 'new');
      expect(out.created).toBe(false);
      const st = await fsp.lstat(target);
      expect(st.mode & 0o7777).toBe(0o600);
    } finally {
      process.umask(prev);
      await teardown(h);
    }
  });

  it('system policy applies to writeTextAtomic create', async () => {
    if (!isPosix) return;
    const h = await makeHarness({ newFileMode: 'system' });
    const prev = process.umask(0o022);
    try {
      const r = await h.fs.resolve('system-atomic.txt', 'write');
      await h.fs.writeTextAtomic(r, 'a\n', { mode: 'create' });
      const st = await fsp.lstat(r as string);
      expect(st.mode & 0o7777).toBe(0o644);
    } finally {
      process.umask(prev);
      await teardown(h);
    }
  });

  it('system policy applies to the same-host external tool write route', async () => {
    if (!isPosix) return;
    const h = await makeHarness({ newFileMode: 'system' });
    const prev = process.umask(0o002);
    try {
      expect(h.factory.writeSameHostToolText).toBeTypeOf('function');
      const external = path.join(h.scratch, 'external-tool-write.txt');
      await h.factory.writeSameHostToolText?.(
        { route: 'TEST same-host', sessionId: 'sess-1' },
        { path: external, content: 'ext\n' },
      );
      const st = await fsp.lstat(external);
      expect(st.mode & 0o7777).toBe(0o664);
    } finally {
      process.umask(prev);
      await teardown(h);
    }
  });

  it('writeBytesAtomic keeps 0o600 even under the system policy', async () => {
    if (!isPosix) return;
    const h = await makeHarness({ newFileMode: 'system' });
    const prev = process.umask(0o002);
    try {
      const r = await h.fs.resolve('system-bytes.bin', 'write');
      await h.fs.writeBytesAtomic(r, Buffer.from('bin'));
      const st = await fsp.lstat(r as string);
      expect(st.mode & 0o7777).toBe(0o600);
    } finally {
      process.umask(prev);
      await teardown(h);
    }
  });
});

describe('WorkspaceFileSystem - trust gate', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness({ trusted: false });
    await fsp.writeFile(path.join(h.workspace, 'r.txt'), 'r');
  });
  afterEach(async () => teardown(h));

  it('allows read on untrusted workspace', async () => {
    const r = await h.fs.resolve('r.txt', 'read');
    const out = await h.fs.readText(r);
    expect(out.content).toBe('r');
  });

  it('denies write with untrusted_workspace', async () => {
    const r = await h.fs.resolve('w.txt', 'write');
    const err = await h.fs.writeText(r, 'x').catch((e) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('untrusted_workspace');
    const denied = h.events.find((e) => e.type === FS_DENIED_EVENT_TYPE);
    expect(denied).toBeDefined();
  });

  it('denies edit with untrusted_workspace', async () => {
    await fsp.writeFile(path.join(h.workspace, 'e.txt'), 'old');
    const r = await h.fs.resolve('e.txt', 'edit');
    const err = await h.fs.edit(r, 'old', 'new').catch((e) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('untrusted_workspace');
  });
});

describe('WorkspaceFileSystem - TOCTOU + UTF-8 + cwd hardening', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => teardown(h));

  it('readText detects post-stat symlink swap and rejects with symlink_escape', async () => {
    // Simulate the swap: write a regular file, resolve, then
    // replace it with a symlink to outside the workspace AFTER the
    // boundary's pre-stat. We approximate by performing the swap
    // *before* the call but after `resolve`; since the pre-stat
    // and post-lstat happen back-to-back in the actual call, the
    // post-lstat catches the symlink state.
    const target = path.join(h.workspace, 'victim.txt');
    await fsp.writeFile(target, 'plain');
    const r = await h.fs.resolve('victim.txt', 'read');
    // Replace the regular file with a symlink to an outside path.
    const outside = path.join(h.scratch, 'sensitive.txt');
    await fsp.writeFile(outside, 'sensitive');
    await fsp.unlink(target);
    await fsp.symlink(outside, target, 'file');
    const err = await h.fs.readText(r).catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('symlink_escape');
  });

  it('safeUtf8Truncate keeps multi-byte codepoints intact at the boundary', async () => {
    // 4-char Chinese string, each char 3 bytes UTF-8 = 12 bytes.
    // A naive slice at 7 bytes would split the 3rd char.
    const src = '中文测试';
    const target = path.join(h.workspace, 'cjk.txt');
    await fsp.writeFile(target, src, 'utf-8');
    const r = await h.fs.resolve('cjk.txt', 'read');
    const out = await h.fs.readText(r, { maxBytes: 7 });
    expect(out.meta.truncated).toBe(true);
    // Result must be a valid prefix (no U+FFFD); 7 bytes / 3 bytes
    // per char → 2 complete chars.
    expect(out.content).toBe('中文');
    expect(out.content).not.toMatch(/�/);
  });

  it('glob rejects opts.cwd that lies outside boundWorkspace', async () => {
    // Forge a `cwd` brand cast pointing outside the workspace; the
    // entry-point validation should refuse before `globAsync` runs.
    const outsideCwd = h.scratch as unknown as ResolvedPath;
    const err = await h.fs
      .glob('**/*', { cwd: outsideCwd })
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('path_outside_workspace');
  });

  it('glob rejects opts.cwd that is a symlink resolving outside the workspace', async () => {
    // The textual `path.resolve` + `isWithinRoot` check admits
    // `<ws>/link` even when `<ws>/link → /scratch` is a symlink
    // to outside. `realpath` on cwd follows the chain so the
    // containment check sees the actual walk root and rejects.
    const link = path.join(h.workspace, 'link-to-scratch');
    await fsp.symlink(h.scratch, link, 'dir');
    const err = await h.fs
      .glob('**/*', { cwd: link as unknown as ResolvedPath })
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('path_outside_workspace');
  });

  it('writeText rejects when path was swapped to a symlink between resolve and write', async () => {
    // resolve a path → swap target with a symlink to outside →
    // writeText should reject with `symlink_escape` rather than
    // letting `atomicWriteFile`'s symlink-following code write
    // outside the workspace.
    const target = path.join(h.workspace, 'about-to-write.txt');
    const r = await h.fs.resolve('about-to-write.txt', 'write');
    const outside = path.join(h.scratch, 'outside-target.txt');
    await fsp.writeFile(outside, ''); // pre-create so symlink isn't dangling
    await fsp.symlink(outside, target, 'file');
    const err = await h.fs.writeText(r, 'hello').catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('symlink_escape');
    // The outside file MUST remain empty (no escape).
    const outsideContent = await fsp.readFile(outside, 'utf-8');
    expect(outsideContent).toBe('');
  });

  it('edit rejects when path was swapped to a symlink between read and write', async () => {
    // edit() reads the file, then writes back. After the post-read
    // inode check, an attacker could in theory swap to a symlink
    // before the writeTextFile call. The pre-write guard catches
    // that. We approximate: write a file, resolve, edit-pattern
    // setup, then mid-operation we can't easily inject — instead
    // we test the boundary directly by setting up a symlink that
    // matches a pre-existing inode but points outside, similar
    // shape to the writeText test above.
    const target = path.join(h.workspace, 'edit-target.txt');
    await fsp.writeFile(target, 'foo=1\n');
    const r = await h.fs.resolve('edit-target.txt', 'edit');
    // Replace with symlink-to-outside AFTER resolve.
    const outside = path.join(h.scratch, 'edit-outside.txt');
    await fsp.writeFile(outside, 'foo=1\n');
    await fsp.unlink(target);
    await fsp.symlink(outside, target, 'file');
    const err = await h.fs.edit(r, 'foo=1', 'foo=2').catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    // post-read inode check fires first since inode changed; either
    // catch is acceptable as a security signal.
    expect(['symlink_escape']).toContain((err as { kind: string }).kind);
    const outsideContent = await fsp.readFile(outside, 'utf-8');
    expect(outsideContent).toBe('foo=1\n');
  });

  it('writeTextAtomic does not write through a swapped temporary symlink', async () => {
    const outside = path.join(h.scratch, 'temp-race-outside.txt');
    await fsp.writeFile(outside, 'outside\n');
    const originalOpen = fsp.open.bind(fsp);
    const openSpy = vi
      .spyOn(fsp, 'open')
      .mockImplementation(async (...args) => {
        const fh = await originalOpen(...args);
        const candidate = String(args[0]);
        if (
          candidate.includes('.temp-race.txt.') &&
          candidate.endsWith('.tmp') &&
          args[1] === 'wx'
        ) {
          const originalWriteFile = fh.writeFile.bind(fh);
          vi.spyOn(fh, 'writeFile').mockImplementation(async (...writeArgs) => {
            await fsp.unlink(candidate);
            await fsp.symlink(outside, candidate, 'file');
            return originalWriteFile(...writeArgs);
          });
        }
        return fh;
      });

    try {
      const r = await h.fs.resolve('temp-race.txt', 'write');
      const err = await h.fs
        .writeTextAtomic(r, 'secret\n', { mode: 'create' })
        .catch((e: unknown) => e);
      expect(isFsError(err)).toBe(true);
      expect((err as { kind: string }).kind).toBe('symlink_escape');
      expect(await fsp.readFile(outside, 'utf-8')).toBe('outside\n');
    } finally {
      openSpy.mockRestore();
    }
  });

  it('readBytes rejects opts.maxBytes above MAX_READ_BYTES', async () => {
    const policy = await import('./policy.js');
    const big = path.join(h.workspace, 'overrun.bin');
    await fsp.writeFile(big, Buffer.alloc(policy.MAX_READ_BYTES + 1));
    const r = await h.fs.resolve('overrun.bin', 'read');
    const err = await h.fs
      .readBytes(r, { maxBytes: policy.MAX_READ_BYTES * 10 })
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('parse_error');
  });
});

describe('WorkspaceFileSystem - audit always emits on body errors', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => teardown(h));

  it('wraps a raw ENOENT from edit() and emits fs.denied', async () => {
    // edit() reads via fsp.readFile; against a non-existent file the
    // raw ENOENT used to escape uncategorized — the wrapper now
    // converts it to FsError(path_not_found) and records denial.
    const r = await h.fs.resolve('vanished.txt', 'write');
    const err = await h.fs.edit(r, 'a', 'b').catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('path_not_found');
    const denied = h.events.find((e) => e.type === FS_DENIED_EVENT_TYPE);
    expect(denied).toBeDefined();
    expect((denied!.data as { errorKind: string }).errorKind).toBe(
      'path_not_found',
    );
  });

  it('rejects ENOTDIR ancestor walk with parse_error rather than passing boundary', async () => {
    // Place a regular file where the request expects a directory.
    await fsp.writeFile(path.join(h.workspace, 'block'), 'not a dir');
    const err = await h.fs
      .resolve('block/leaf', 'write')
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('parse_error');
    const denied = h.events.find((e) => e.type === FS_DENIED_EVENT_TYPE);
    expect(denied).toBeDefined();
  });

  it('fs.denied audit message field is gated behind QWEN_AUDIT_RAW_PATHS (privacy default omits)', async () => {
    // Default (privacy) mode: `message` MUST be absent because the
    // underlying `FsError.message` embeds `${p}` absolute paths
    // that would otherwise leak workspace structure to audit
    // consumers — even when operators explicitly disabled
    // raw-path logging via not-setting `QWEN_AUDIT_RAW_PATHS`.
    // See `audit.ts:recordDenied` — message gates on
    // `includeRawPaths`.
    const err = (await h.fs
      .resolve('../escape', 'read')
      .catch((e: unknown) => e)) as { message: string };
    expect(err.message).toMatch(/escapes workspace/);
    const denied = h.events.find((e) => e.type === FS_DENIED_EVENT_TYPE);
    expect(denied).toBeDefined();
    // Privacy-default mode: message is OMITTED.
    expect((denied!.data as { message?: string }).message).toBeUndefined();
  });

  it('fs.denied carries message when includeRawPaths is enabled (forensic mode)', async () => {
    // Build a fresh harness with includeRawPaths: true to verify
    // the audit message round-trip works in raw-path mode.
    const events: BridgeEvent[] = [];
    const factory = createWorkspaceFileSystemFactory({
      boundWorkspaces: [h.workspace],
      trusted: true,
      emit: (e) => events.push(e),
      includeRawPaths: true,
    });
    const fs = factory.forRequest({ route: 'TEST /op' });
    const err = (await fs
      .resolve('../escape', 'read')
      .catch((e: unknown) => e)) as { message: string };
    expect(err.message).toMatch(/escapes workspace/);
    const denied = events.find((e) => e.type === FS_DENIED_EVENT_TYPE);
    expect(denied).toBeDefined();
    expect((denied!.data as { message?: string }).message).toBe(err.message);
  });
});

describe('WorkspaceFileSystem - glob escape audit', () => {
  // `pattern` rides on the same privacy gate as `relPath` /
  // `message`. Use `includeRawPaths: true` so the orchestrator's
  // pattern wiring is observable in the test harness.
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness({ includeRawPaths: true });
  });
  afterEach(async () => teardown(h));

  it('emits aggregated fs.denied for glob hits filtered as escape', async () => {
    // Create an in-workspace file (legit hit) plus a symlink that
    // resolves outside the workspace (filtered hit). The glob
    // aggregation reports the escape count via a single denial
    // event so audit volume stays bounded on misconfigured trees.
    await fsp.writeFile(path.join(h.workspace, 'inside.ts'), 'x');
    const outside = path.join(h.scratch, 'outside.ts');
    await fsp.writeFile(outside, 'y');
    await fsp.symlink(outside, path.join(h.workspace, 'leak.ts'), 'file');
    const hits = await h.fs.glob('*.ts');
    const names = hits.map((p) => path.basename(p)).sort();
    expect(names).toContain('inside.ts');
    expect(names).not.toContain('outside.ts');
    const denied = h.events.find(
      (e) =>
        e.type === FS_DENIED_EVENT_TYPE &&
        (e.data as { errorKind: string }).errorKind === 'symlink_escape',
    );
    expect(denied).toBeDefined();
    expect((denied!.data as { hint?: string }).hint).toMatch(
      /\d+ hit\(s\) that resolved outside workspace/,
    );
    expect((denied!.data as { pattern?: string }).pattern).toBe('*.ts');
  });

  it('classifies glob realpath permission failures separately', async () => {
    await fsp.writeFile(path.join(h.workspace, 'inside.ts'), 'x');
    await fsp.writeFile(path.join(h.workspace, 'blocked.ts'), 'y');

    const originalRealpath = fsp.realpath.bind(fsp);
    const realpathSpy = vi.spyOn(fsp, 'realpath').mockImplementation((async (
      ...args: Parameters<typeof fsp.realpath>
    ) => {
      if (String(args[0]).endsWith(`${path.sep}blocked.ts`)) {
        const err = new Error('blocked') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return originalRealpath(...args);
    }) as typeof fsp.realpath);

    try {
      const hits = await h.fs.glob('*.ts');
      expect(hits.map((p) => path.basename(p))).toEqual(['inside.ts']);
    } finally {
      realpathSpy.mockRestore();
    }

    const permissionDenied = h.events.find(
      (e) =>
        e.type === FS_DENIED_EVENT_TYPE &&
        (e.data as { errorKind: string }).errorKind === 'permission_denied',
    );
    const symlinkEscape = h.events.find(
      (e) =>
        e.type === FS_DENIED_EVENT_TYPE &&
        (e.data as { errorKind: string }).errorKind === 'symlink_escape',
    );
    expect(permissionDenied).toBeDefined();
    expect(symlinkEscape).toBeUndefined();
  });

  it('records fs.access with workspace-hashed pathHash and pattern field on glob success (raw-paths mode)', async () => {
    await fsp.writeFile(path.join(h.workspace, 'one.ts'), 'a');
    await h.fs.glob('*.ts');
    const access = h.events.find(
      (e) =>
        e.type === FS_ACCESS_EVENT_TYPE &&
        (e.data as { intent: string }).intent === 'glob',
    );
    expect(access).toBeDefined();
    const data = access!.data as { pathHash: string; pattern?: string };
    expect(data.pattern).toBe('*.ts');
    // Hash equals sha256(boundWorkspace) sliced to 16 hex chars —
    // every glob audit row in this workspace shares the same
    // pathHash, and `pattern` is the per-call signal.
    const expectedHash = createHash('sha256')
      .update(h.workspace)
      .digest('hex')
      .slice(0, 16);
    expect(data.pathHash).toBe(expectedHash);
  });

  it('emits fs.denied with pattern when glob pattern is rejected as parse_error (raw-paths mode)', async () => {
    await expect(h.fs.glob('../../**')).rejects.toThrow(/'..' segments/);
    const denied = h.events.find(
      (e) =>
        e.type === FS_DENIED_EVENT_TYPE &&
        (e.data as { intent: string }).intent === 'glob' &&
        (e.data as { errorKind: string }).errorKind === 'parse_error',
    );
    expect(denied).toBeDefined();
    expect((denied!.data as { pattern?: string }).pattern).toBe('../../**');
  });
});

describe('WorkspaceFileSystem - glob audit privacy default', () => {
  // Default factory has `includeRawPaths: false`. The orchestrator
  // still passes the pattern, but the audit publisher must strip it
  // — same gate as `relPath` / `message`. Locks the privacy regression
  // surfaced by the round-1 review on PR #4269.
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => teardown(h));

  it('strips pattern from fs.access in privacy default', async () => {
    await fsp.writeFile(path.join(h.workspace, 'one.ts'), 'a');
    await h.fs.glob('*.ts');
    const access = h.events.find(
      (e) =>
        e.type === FS_ACCESS_EVENT_TYPE &&
        (e.data as { intent: string }).intent === 'glob',
    );
    expect(access).toBeDefined();
    expect(access!.data).not.toHaveProperty('pattern');
    expect(access!.data).not.toHaveProperty('relPath');
  });

  it('strips pattern from fs.denied in privacy default', async () => {
    await expect(h.fs.glob('../../**')).rejects.toThrow();
    const denied = h.events.find(
      (e) =>
        e.type === FS_DENIED_EVENT_TYPE &&
        (e.data as { intent: string }).intent === 'glob' &&
        (e.data as { errorKind: string }).errorKind === 'parse_error',
    );
    expect(denied).toBeDefined();
    expect(denied!.data).not.toHaveProperty('pattern');
  });
});

describe('WorkspaceFileSystem - multi-root workspaces', () => {
  let h: Harness & { secondWorkspace: string };
  beforeEach(async () => {
    h = await makeMultiRootHarness();
  });
  afterEach(async () => teardown(h));

  it('resolves and reads absolute paths from a secondary root', async () => {
    const target = path.join(h.secondWorkspace, 'pkg', 'index.ts');
    await fsp.mkdir(path.dirname(target));
    await fsp.writeFile(target, 'export const value = 1;\n');

    const resolved = await h.fs.resolve(target, 'read');
    const out = await h.fs.readText(resolved);

    expect(resolved).toBe(target);
    expect(out.content).toBe('export const value = 1;\n');
  });

  it('resolves relative write targets against the primary root', async () => {
    await fsp.mkdir(path.join(h.secondWorkspace, 'src'));

    const resolved = await h.fs.resolve('src/new.ts', 'write');

    expect(resolved).toBe(path.join(h.workspace, 'src', 'new.ts'));
  });

  it('writes absolute paths inside a secondary root', async () => {
    const target = path.join(h.secondWorkspace, 'src', 'created.ts');
    await fsp.mkdir(path.dirname(target));

    const resolved = await h.fs.resolve(target, 'write');
    await h.fs.writeText(resolved, 'export const created = true;\n');

    await expect(fsp.readFile(target, 'utf8')).resolves.toBe(
      'export const created = true;\n',
    );
    expect(
      h.events.find(
        (e) =>
          e.type === FS_ACCESS_EVENT_TYPE &&
          (e.data as { intent?: string }).intent === 'write',
      ),
    ).toBeDefined();
  });

  it('glob searches every root and returns absolute paths without relative dedup', async () => {
    const primaryPackage = path.join(h.workspace, 'package.json');
    const secondPackage = path.join(h.secondWorkspace, 'package.json');
    await fsp.writeFile(primaryPackage, '{}\n');
    await fsp.writeFile(secondPackage, '{}\n');

    const hits = await h.fs.glob('package.json');

    expect(hits.sort()).toEqual([primaryPackage, secondPackage].sort());
  });

  it('glob enforces maxResults across all roots', async () => {
    for (const workspace of [h.workspace, h.secondWorkspace]) {
      await fsp.writeFile(path.join(workspace, 'a.ts'), '');
      await fsp.writeFile(path.join(workspace, 'b.ts'), '');
      await fsp.writeFile(path.join(workspace, 'c.ts'), '');
    }

    const hits = await h.fs.glob('*.ts', { maxResults: 3 });

    expect(hits).toHaveLength(3);
  });

  // Where permission bits do not bind, the mode-000 root stays readable
  // and the failing-root branch is never taken.
  it.skipIf(!arePermissionBitsEnforced())(
    'returns healthy root glob results when one workspace root fails',
    async () => {
      await fsp.writeFile(path.join(h.workspace, 'primary.ts'), '');
      await fsp.chmod(h.secondWorkspace, 0o000);
      try {
        await expect(h.fs.glob('*.ts')).resolves.toEqual([
          path.join(h.workspace, 'primary.ts'),
        ]);
      } finally {
        await fsp.chmod(h.secondWorkspace, 0o700);
      }
    },
  );

  // Where permission bits do not bind, both mode-000 roots stay readable
  // and both globs succeed.
  it.skipIf(!arePermissionBitsEnforced())(
    'throws AggregateError when every workspace root glob fails',
    async () => {
      await fsp.chmod(h.workspace, 0o000);
      await fsp.chmod(h.secondWorkspace, 0o000);
      try {
        const err = await h.fs.glob('*.ts').catch((e: unknown) => e);
        const cause = (err as Error & { cause?: unknown }).cause;

        expect(isFsError(err)).toBe(true);
        expect(cause).toBeInstanceOf(AggregateError);
        expect((cause as AggregateError).errors).toHaveLength(2);
      } finally {
        await fsp.chmod(h.workspace, 0o700);
        await fsp.chmod(h.secondWorkspace, 0o700);
      }
    },
  );

  it('glob with cwd searches only that resolved root', async () => {
    await fsp.writeFile(path.join(h.workspace, 'primary.ts'), '');
    await fsp.writeFile(path.join(h.secondWorkspace, 'secondary.ts'), '');
    const cwd = await h.fs.resolve(h.secondWorkspace, 'glob');

    const hits = await h.fs.glob('*.ts', { cwd });

    expect(hits).toEqual([path.join(h.secondWorkspace, 'secondary.ts')]);
  });

  it('deduplicates glob hits that resolve to the same workspace file', async () => {
    const target = path.join(h.secondWorkspace, 'shared.ts');
    await fsp.writeFile(target, '');
    await fsp.symlink(target, path.join(h.workspace, 'linked.ts'), 'file');

    const hits = await h.fs.glob('*.ts');

    expect(hits).toEqual([target]);
  });

  it('glob applies ignore rules from the canonical target workspace', async () => {
    await teardown(h);
    h = await makeMultiRootHarness((_primaryDir, secondDir) =>
      fsp.writeFile(path.join(secondDir, '.gitignore'), '*.log\n'),
    );
    const target = path.join(h.secondWorkspace, 'secret.log');
    await fsp.writeFile(target, '');
    await fsp.symlink(target, path.join(h.workspace, 'linked.log'), 'file');

    const hits = await h.fs.glob('linked.log');

    expect(hits).toEqual([]);
  });

  it('rejects nested workspace roots at factory construction', async () => {
    const scratch = await fsp.mkdtemp(
      path.join(
        os.tmpdir(),
        `qwen-wfs-nested-${randomBytes(4).toString('hex')}-`,
      ),
    );
    try {
      const parent = path.join(scratch, 'parent');
      const child = path.join(parent, 'child');
      await fsp.mkdir(child, { recursive: true });

      expect(() =>
        createWorkspaceFileSystemFactory({
          boundWorkspaces: [
            canonicalizeWorkspace(parent),
            canonicalizeWorkspace(child),
          ],
          trusted: true,
          emit: () => undefined,
        }),
      ).toThrow(/nested/i);
    } finally {
      await fsp.rm(scratch, { recursive: true, force: true });
    }
  });
});

describe('WorkspaceFileSystem - writeBytesAtomic', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => teardown(h));

  it('round-trips arbitrary bytes byte-identically', async () => {
    const data = randomBytes(4096);
    const r = await h.fs.resolve('blob.bin', 'write');
    const out = await h.fs.writeBytesAtomic(r, data);
    expect(out.sizeBytes).toBe(data.length);
    expect(out.hash).toBe(rawHash(data));
    expect(await fsp.readFile(r as string)).toEqual(data);
  });

  it('accepts an empty buffer and hashes it', async () => {
    const r = await h.fs.resolve('empty.bin', 'write');
    const out = await h.fs.writeBytesAtomic(r, Buffer.alloc(0));
    expect(out.sizeBytes).toBe(0);
    expect(out.hash).toBe(rawHash(Buffer.alloc(0)));
    expect((await fsp.stat(r as string)).size).toBe(0);
  });

  it('accepts a payload above the 5 MiB text cap (binary policy applies)', async () => {
    // 6 MiB > MAX_WRITE_BYTES (5 MiB) but <= MAX_UPLOAD_BYTES (50 MiB):
    // proves the byte path does not reuse the text-write default.
    const data = Buffer.alloc(6 * 1024 * 1024, 7);
    const r = await h.fs.resolve('big.bin', 'write');
    const out = await h.fs.writeBytesAtomic(r, data);
    expect(out.sizeBytes).toBe(data.length);
    expect((await fsp.stat(r as string)).size).toBe(data.length);
  });

  it('rejects a payload above MAX_UPLOAD_BYTES with file_too_large', async () => {
    const data = Buffer.alloc(50 * 1024 * 1024 + 1);
    const r = await h.fs.resolve('too-big.bin', 'write');
    const err = await h.fs.writeBytesAtomic(r, data).catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('file_too_large');
    await expect(fsp.stat(r as string)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('rejects an existing target with file_already_exists', async () => {
    await fsp.writeFile(path.join(h.workspace, 'taken.bin'), 'x');
    const r = await h.fs.resolve('taken.bin', 'write');
    const err = await h.fs
      .writeBytesAtomic(r, Buffer.from('y'))
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('file_already_exists');
    // The existing content is untouched.
    expect(
      await fsp.readFile(path.join(h.workspace, 'taken.bin'), 'utf-8'),
    ).toBe('x');
  });

  it('does not audit a no-clobber collision as fs.denied', async () => {
    // Collisions are the upload route's expected candidate-loop control
    // flow; monitoring keyed on fs.denied volume must not see them.
    await fsp.writeFile(path.join(h.workspace, 'taken.bin'), 'x');
    const r = await h.fs.resolve('taken.bin', 'write');
    const deniedBefore = h.events.filter(
      (e) => e.type === FS_DENIED_EVENT_TYPE,
    ).length;
    await expect(
      h.fs.writeBytesAtomic(r, Buffer.from('y')),
    ).rejects.toMatchObject({ kind: 'file_already_exists' });
    expect(
      h.events.filter((e) => e.type === FS_DENIED_EVENT_TYPE),
    ).toHaveLength(deniedBefore);
  });

  it('rejects an escaping symlink at the boundary', async () => {
    const outside = path.join(h.scratch, 'outside.txt');
    await fsp.writeFile(outside, 'external');
    const link = path.join(h.workspace, 'evil-link');
    await fsp.symlink(outside, link);
    const err = await h.fs.resolve('evil-link', 'write').catch((e) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('symlink_escape');
    expect(await fsp.readFile(outside, 'utf-8')).toBe('external');
  });

  it('rejects a direct symlink target with symlink_escape', async () => {
    // Bypasses `resolve`'s realpath-follow to exercise the defensive
    // lstat branch in the no-clobber create path. The route never hands
    // `writeBytesAtomic` an in-workspace symlink (it numbers instead), but
    // the fs primitive must still refuse to publish through one.
    const real = path.join(h.workspace, 'real.bin');
    await fsp.writeFile(real, 'orig');
    const link = path.join(h.workspace, 'link.bin');
    await fsp.symlink(real, link);
    const err = await h.fs
      .writeBytesAtomic(link as ResolvedPath, Buffer.from('overwrite?'))
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('symlink_escape');
    expect(await fsp.readFile(real, 'utf-8')).toBe('orig');
  });

  it('creates new files at 0o600', async () => {
    if (process.platform === 'win32') return;
    const r = await h.fs.resolve('secret.bin', 'write');
    await h.fs.writeBytesAtomic(r, Buffer.from('s3cret'));
    const mode = (await fsp.stat(r as string)).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('fails with untrusted_workspace on an untrusted factory', async () => {
    await teardown(h);
    h = await makeHarness({ trusted: false });
    const r = await h.fs.resolve('nope.bin', 'write');
    const err = await h.fs
      .writeBytesAtomic(r, Buffer.from('x'))
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('untrusted_workspace');
  });

  it('leaves no target when the generation closes before publication', async () => {
    let checks = 0;
    await teardown(h);
    h = await makeHarness({
      generationGuard: {
        assertOpen() {
          checks += 1;
          // resolve() consumes calls 1-2; writeBytesAtomic entry (3) and
          // the inside-lock re-check (4) precede the pre-publish checkpoint
          // (5). Close at the final publish checkpoint, when the temp file
          // already exists.
          if (checks === 5) throw new Error('generation closed');
        },
      },
    });
    const target = path.join(h.workspace, 'gen-closed.bin');
    const r = await h.fs.resolve(target, 'write');
    await expect(
      h.fs.writeBytesAtomic(r, Buffer.from('must not land')),
    ).rejects.toThrow('generation closed');
    expect(checks).toBe(5);
    await expect(fsp.stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    // No stray temp files left behind in the workspace.
    const leftover = (await fsp.readdir(h.workspace)).filter((n) =>
      n.endsWith('.tmp'),
    );
    expect(leftover).toEqual([]);
  });

  it('never clobbers when an external writer wins the pre-publish race', async () => {
    let checks = 0;
    let target = '';
    await teardown(h);
    h = await makeHarness({
      generationGuard: {
        assertOpen() {
          checks += 1;
          // At the pre-publish checkpoint (after the entry/lock checks and
          // the temp write), an external writer grabs the name.
          if (checks === 5) writeFileSync(target, 'external');
        },
      },
    });
    target = path.join(h.workspace, 'race.bin');
    const r = await h.fs.resolve('race.bin', 'write');
    const err = await h.fs
      .writeBytesAtomic(r, Buffer.from('upload'))
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('file_already_exists');
    // The external writer's content is untouched.
    expect(await fsp.readFile(target, 'utf-8')).toBe('external');
    const leftover = (await fsp.readdir(h.workspace)).filter((n) =>
      n.endsWith('.tmp'),
    );
    expect(leftover).toEqual([]);
  });

  it('records audit access on success and denial', async () => {
    const ignore = new Ignore().add(['*.log']);
    await teardown(h);
    h = await makeHarness({ ignore });

    const data = randomBytes(64);
    const r = await h.fs.resolve('audit.log', 'write');
    await h.fs.writeBytesAtomic(r, data);
    const access = h.events.find(
      (e) =>
        e.type === FS_ACCESS_EVENT_TYPE &&
        (e.data as { intent: string }).intent === 'write',
    );
    expect(access).toBeDefined();
    expect((access!.data as { sizeBytes: number }).sizeBytes).toBe(data.length);
    expect((access!.data as { matchedIgnore?: string }).matchedIgnore).toBe(
      'file',
    );

    const tooBig = await h.fs.resolve('audit-big.bin', 'write');
    await h.fs
      .writeBytesAtomic(tooBig, Buffer.alloc(50 * 1024 * 1024 + 1))
      .catch(() => {});
    const denied = h.events.find(
      (e) =>
        e.type === FS_DENIED_EVENT_TYPE &&
        (e.data as { errorKind: string }).errorKind === 'file_too_large',
    );
    expect(denied).toBeDefined();
  });
});

describe('WorkspaceFileSystem - deleteDirectory', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await teardown(h);
  });

  it('classifies changing directory contents as retryable without deleting siblings', async () => {
    const target = path.join(h.workspace, 'folder');
    await fsp.mkdir(target);
    await fsp.writeFile(path.join(target, 'keep.txt'), 'keep');
    await fsp.writeFile(path.join(h.workspace, 'sibling.txt'), 'sibling');
    vi.spyOn(fsp, 'rm').mockRejectedValueOnce(
      Object.assign(new Error('directory is not empty'), { code: 'ENOTEMPTY' }),
    );
    await expect(h.fs.deleteDirectory!('folder')).rejects.toMatchObject({
      kind: 'io_error',
      status: 503,
    });
    expect(await fsp.readFile(path.join(target, 'keep.txt'), 'utf8')).toBe(
      'keep',
    );
    expect(
      await fsp.readFile(path.join(h.workspace, 'sibling.txt'), 'utf8'),
    ).toBe('sibling');
  });

  it.each([false, true])(
    'deletes a directory with contents=%s and audits it',
    async (nonempty) => {
      const target = path.join(h.workspace, 'folder');
      await fsp.mkdir(target);
      if (nonempty) {
        await fsp.mkdir(path.join(target, 'nested'));
        await fsp.writeFile(
          path.join(target, 'nested/data.bin'),
          Buffer.from([0, 255]),
        );
      }
      await fsp.writeFile(path.join(h.workspace, 'keep.txt'), 'keep');
      expect(await h.fs.deleteDirectory!('folder')).toBe(target);
      await expect(fsp.stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(
        await fsp.readFile(path.join(h.workspace, 'keep.txt'), 'utf8'),
      ).toBe('keep');
      expect(h.events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: FS_ACCESS_EVENT_TYPE,
            data: expect.objectContaining({
              intent: 'delete',
              operation: 'rm',
            }),
          }),
        ]),
      );
    },
  );

  it('unlinks nested symlinks without removing their inside or outside targets', async () => {
    const folder = path.join(h.workspace, 'folder');
    const inside = path.join(h.workspace, 'keep-inside');
    const outside = path.join(h.scratch, 'keep-outside');
    for (const directory of [folder, inside, outside])
      await fsp.mkdir(directory);
    for (const directory of [inside, outside])
      await fsp.writeFile(path.join(directory, 'keep.txt'), 'keep');
    await fsp.symlink(inside, path.join(folder, 'inside-link'), 'dir');
    await fsp.symlink(outside, path.join(folder, 'outside-link'), 'dir');
    await fsp.symlink(
      path.join(outside, 'keep.txt'),
      path.join(folder, 'file-link'),
      'file',
    );
    await fsp.symlink('absent', path.join(folder, 'dangling-link'), 'file');
    await h.fs.deleteDirectory!('folder');
    await expect(fsp.stat(folder)).rejects.toMatchObject({ code: 'ENOENT' });
    for (const directory of [inside, outside])
      expect(await fsp.readFile(path.join(directory, 'keep.txt'), 'utf8')).toBe(
        'keep',
      );
  });

  it.each(['', '.', '..', 'folder/', '../outside', 'regular.txt'])(
    'refuses invalid or non-directory target %j',
    async (input) => {
      await fsp.mkdir(path.join(h.workspace, 'folder'));
      await fsp.writeFile(path.join(h.workspace, 'folder/keep.txt'), 'keep');
      await fsp.writeFile(path.join(h.workspace, 'regular.txt'), 'keep');
      await expect(h.fs.deleteDirectory!(input)).rejects.toBeInstanceOf(Error);
      expect(
        await fsp.readFile(path.join(h.workspace, 'folder/keep.txt'), 'utf8'),
      ).toBe('keep');
      expect(
        await fsp.readFile(path.join(h.workspace, 'regular.txt'), 'utf8'),
      ).toBe('keep');
    },
  );

  it('refuses an absolute workspace root and reports missing directories', async () => {
    await expect(h.fs.deleteDirectory!(h.workspace)).rejects.toBeInstanceOf(
      Error,
    );
    await expect(h.fs.deleteDirectory!('absent')).rejects.toMatchObject({
      kind: 'path_not_found',
    });
    expect((await fsp.stat(h.workspace)).isDirectory()).toBe(true);
  });

  it('refuses final symlinks and escaping symlink ancestors', async () => {
    const outside = path.join(h.scratch, 'outside');
    await fsp.mkdir(path.join(outside, 'nested'), { recursive: true });
    await fsp.writeFile(path.join(outside, 'nested/keep.txt'), 'keep');
    const link = path.join(h.workspace, 'link');
    await fsp.symlink(outside, link, 'dir');
    for (const input of ['link', 'link/nested'])
      await expect(h.fs.deleteDirectory!(input)).rejects.toMatchObject({
        kind: 'symlink_escape',
      });
    expect((await fsp.lstat(link)).isSymbolicLink()).toBe(true);
    expect(
      await fsp.readFile(path.join(outside, 'nested/keep.txt'), 'utf8'),
    ).toBe('keep');
  });

  it('refuses a directory swapped for a symlink after metadata inspection', async () => {
    const target = path.join(h.workspace, 'folder');
    const moved = path.join(h.workspace, 'moved');
    const outside = path.join(h.scratch, 'outside');
    for (const directory of [target, outside]) {
      await fsp.mkdir(directory);
      await fsp.writeFile(path.join(directory, 'keep.txt'), 'keep');
    }
    const lstat = fsp.lstat;
    vi.spyOn(fsp, 'lstat').mockImplementation(async (...args) => {
      const stat = await lstat(...args);
      if (args[0] === target) {
        await fsp.rename(target, moved);
        await fsp.symlink(outside, target, 'dir');
      }
      return stat;
    });
    await expect(h.fs.deleteDirectory!('folder')).rejects.toMatchObject({
      kind: 'symlink_escape',
    });
    for (const directory of [moved, outside]) {
      expect(await fsp.readFile(path.join(directory, 'keep.txt'), 'utf8')).toBe(
        'keep',
      );
    }
  });

  it('refuses untrusted deletion and rechecks generation before recursive removal', async () => {
    await teardown(h);
    h = await makeHarness({ trusted: false });
    await fsp.mkdir(path.join(h.workspace, 'folder'));
    await expect(h.fs.deleteDirectory!('folder')).rejects.toMatchObject({
      kind: 'untrusted_workspace',
    });
    await teardown(h);
    let closed = false;
    const failure = Object.assign(new Error('closed'), {
      code: 'workspace_generation_closed',
    });
    h = await makeHarness({
      generationGuard: {
        assertOpen() {
          if (closed) throw failure;
        },
      },
    });
    const target = path.join(h.workspace, 'folder');
    await fsp.mkdir(target);
    await fsp.writeFile(path.join(target, 'keep.txt'), 'keep');
    const lstat = fsp.lstat;
    vi.spyOn(fsp, 'lstat').mockImplementation(async (...args) => {
      const stat = await lstat(...args);
      if (args[0] === target) closed = true;
      return stat;
    });
    await expect(h.fs.deleteDirectory!('folder')).rejects.toBe(failure);
    expect(await fsp.readFile(path.join(target, 'keep.txt'), 'utf8')).toBe(
      'keep',
    );
  });
});

describe('WorkspaceFileSystem - createDirectory', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => {
    await teardown(h);
  });

  it.each(['create', 'delete'] as const)(
    'records ignored-directory audit metadata on %s',
    async (operation) => {
      await teardown(h);
      h = await makeHarness({ ignore: new Ignore().add(['dist/']) });
      if (operation === 'delete')
        await fsp.mkdir(path.join(h.workspace, 'dist'));
      await (operation === 'create'
        ? h.fs.createDirectory!('dist')
        : h.fs.deleteDirectory!('dist'));
      const event = h.events.find(
        (entry) => entry.type === FS_ACCESS_EVENT_TYPE,
      );
      expect(event?.data).toMatchObject({
        matchedIgnore: 'directory',
        ...(operation === 'create' ? { sizeBytes: 0 } : {}),
      });
    },
  );

  it.each(['reports.', 'NUL'])(
    'rejects suspicious leaf %j and preserves reports',
    async (input) => {
      await fsp.mkdir(path.join(h.workspace, 'reports'));
      await fsp.writeFile(path.join(h.workspace, 'reports/keep.txt'), 'keep');
      for (const operation of [h.fs.createDirectory!, h.fs.deleteDirectory!]) {
        await expect(operation.call(h.fs, input)).rejects.toMatchObject({
          kind: 'path_outside_workspace',
          status: 400,
        });
      }
      expect(
        await fsp.readFile(path.join(h.workspace, 'reports/keep.txt'), 'utf8'),
      ).toBe('keep');
    },
  );

  it('creates exactly one directory under an existing parent and audits it', async () => {
    await fsp.mkdir(path.join(h.workspace, 'src'));
    await expect(h.fs.createDirectory!('src/新 folder')).resolves.toBe(
      path.join(h.workspace, 'src/新 folder'),
    );
    expect(
      (await fsp.stat(path.join(h.workspace, 'src/新 folder'))).isDirectory(),
    ).toBe(true);
    expect(h.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: FS_ACCESS_EVENT_TYPE,
          data: expect.objectContaining({
            intent: 'write',
            operation: 'mkdir',
          }),
        }),
      ]),
    );
  });

  it('preserves existing files and directories on collision', async () => {
    await fsp.writeFile(path.join(h.workspace, 'file'), 'keep');
    await fsp.mkdir(path.join(h.workspace, 'folder'));
    for (const input of ['file', 'folder']) {
      await expect(h.fs.createDirectory!(input)).rejects.toMatchObject({
        kind: 'file_already_exists',
        status: 409,
      });
    }
    expect(await fsp.readFile(path.join(h.workspace, 'file'), 'utf8')).toBe(
      'keep',
    );
  });

  it('only one same-path create succeeds', async () => {
    const results = await Promise.allSettled([
      h.fs.createDirectory!('same'),
      h.fs.createDirectory!('same'),
    ]);
    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    expect(
      results.find((result) => result.status === 'rejected'),
    ).toMatchObject({ reason: { kind: 'file_already_exists' } });
  });

  it('reports a directory created externally at the final mkdir as a collision', async () => {
    const target = path.join(h.workspace, 'raced');
    const mkdir = fsp.mkdir;
    const spy = vi
      .spyOn(fsp, 'mkdir')
      .mockImplementation(async (input, options) => {
        if (String(input) === target) await mkdir(target);
        return mkdir(input, options);
      });
    try {
      await expect(h.fs.createDirectory!('raced')).rejects.toMatchObject({
        kind: 'file_already_exists',
        status: 409,
      });
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    '',
    '.',
    '..',
    '/',
    'folder/',
    'name\0',
    '../escape',
    'missing/child',
  ])('refuses invalid, escaping or missing-parent path %j', async (input) => {
    await expect(h.fs.createDirectory!(input)).rejects.toBeInstanceOf(Error);
    await expect(
      fsp.stat(path.join(h.scratch, 'escape')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      fsp.stat(path.join(h.workspace, 'missing')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses final symlinks and parent symlink escapes', async () => {
    await fsp.symlink(h.scratch, path.join(h.workspace, 'link'), 'dir');
    for (const input of ['link', 'link/child']) {
      await expect(h.fs.createDirectory!(input)).rejects.toMatchObject({
        kind: 'symlink_escape',
      });
    }
    await expect(fsp.stat(path.join(h.scratch, 'child'))).rejects.toMatchObject(
      { code: 'ENOENT' },
    );
  });

  it('refuses a canonical parent swapped for a symlink before creation', async () => {
    await fsp.mkdir(path.join(h.workspace, 'parent'));
    const target = path.join(h.workspace, 'parent/new');
    const realLstat = fsp.lstat;
    const spy = vi.spyOn(fsp, 'lstat').mockImplementation(async (...args) => {
      if (String(args[0]) === target) {
        await fsp.rmdir(path.dirname(target));
        await fsp.symlink(h.scratch, path.dirname(target), 'dir');
      }
      return realLstat(...args);
    });
    try {
      await expect(h.fs.createDirectory!('parent/new')).rejects.toMatchObject({
        kind: 'symlink_escape',
      });
      await expect(fsp.stat(path.join(h.scratch, 'new'))).rejects.toMatchObject(
        { code: 'ENOENT' },
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('enforces trust and the final runtime generation checkpoint', async () => {
    await teardown(h);
    h = await makeHarness({ trusted: false });
    await expect(h.fs.createDirectory!('blocked')).rejects.toMatchObject({
      kind: 'untrusted_workspace',
    });
    await teardown(h);
    let checks = 0;
    h = await makeHarness({
      generationGuard: {
        assertOpen() {
          if (++checks === 3)
            throw Object.assign(new Error('closed'), {
              code: 'workspace_generation_closed',
            });
        },
      },
    });
    await expect(h.fs.createDirectory!('blocked')).rejects.toMatchObject({
      code: 'workspace_generation_closed',
    });
    await expect(
      fsp.stat(path.join(h.workspace, 'blocked')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('WorkspaceFileSystem - mkdir', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => {
    await teardown(h);
  });

  it('creates a missing directory', async () => {
    const r = await h.fs.resolve('new-dir', 'write');
    await h.fs.mkdir(r);
    const st = await fsp.stat(path.join(h.workspace, 'new-dir'));
    expect(st.isDirectory()).toBe(true);
  });

  it('creates missing parents recursively', async () => {
    const r = await h.fs.resolve('a/b/c', 'write');
    await h.fs.mkdir(r, { recursive: true });
    for (const p of ['a', 'a/b', 'a/b/c']) {
      const st = await fsp.stat(path.join(h.workspace, p));
      expect(st.isDirectory()).toBe(true);
    }
  });

  it('reuses an existing directory without error', async () => {
    const target = path.join(h.workspace, 'existing');
    await fsp.mkdir(target);
    const r = await h.fs.resolve('existing', 'write');
    await expect(h.fs.mkdir(r)).resolves.toBeUndefined();
    const st = await fsp.stat(target);
    expect(st.isDirectory()).toBe(true);
  });

  it('rejects an existing non-directory at the target', async () => {
    await fsp.writeFile(path.join(h.workspace, 'file.txt'), 'x');
    const r = await h.fs.resolve('file.txt', 'write');
    const err = await h.fs.mkdir(r).catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('parse_error');
  });

  it('rejects a target that becomes a symlink before creation completes', async () => {
    // `resolve` already rejects symlink escapes at admission; this pins the
    // post-create `lstat` re-check that defends the create itself.
    const realMkdir = fsp.mkdir;
    const target = path.join(h.workspace, 'race-dir');
    const spy = vi
      .spyOn(fsp, 'mkdir')
      .mockImplementation(
        async (
          input: Parameters<typeof fsp.mkdir>[0],
          options?: Parameters<typeof fsp.mkdir>[1],
        ) => {
          if (String(input) === target) {
            await fsp.rm(target, { recursive: true, force: true });
            await fsp.symlink(h.scratch, target, 'dir');
          }
          return realMkdir(input, options);
        },
      );
    try {
      const r = await h.fs.resolve('race-dir', 'write');
      const err = await h.fs.mkdir(r).catch((e: unknown) => e);
      expect(isFsError(err)).toBe(true);
      expect((err as { kind: string }).kind).toBe('symlink_escape');
      await expect(
        fsp.stat(path.join(h.scratch, 'race-dir')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects a parent swapped for a symlink mid-recursive-create', async () => {
    // The per-component `lstat` re-check cannot see an INTERMEDIATE ancestor
    // that becomes a symlink (it only refuses to follow the final component);
    // the parent re-check before the next `mkdir` is what closes that window.
    let checks = 0;
    let firstComponent = '';
    await teardown(h);
    h = await makeHarness({
      generationGuard: {
        assertOpen() {
          checks += 1;
          // The create loop's second iteration is about to mkdir `a/b`; the
          // just-created `a` has been swapped for a symlink out of the
          // workspace in the meantime.
          if (checks === 5) {
            rmSync(firstComponent, { recursive: true, force: true });
            symlinkSync(h.scratch, firstComponent, 'dir');
          }
        },
      },
    });
    firstComponent = path.join(h.workspace, 'a');
    const r = await h.fs.resolve('a/b', 'write');
    const err = await h.fs
      .mkdir(r, { recursive: true })
      .catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('symlink_escape');
    // Nothing was created through the symlink.
    await expect(fsp.stat(path.join(h.scratch, 'b'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('refuses the non-recursive create when a parent is missing', async () => {
    const r = await h.fs.resolve('a/b', 'write');
    const err = await h.fs.mkdir(r).catch((e: unknown) => e);
    expect(isFsError(err)).toBe(true);
    expect((err as { kind: string }).kind).toBe('path_not_found');
  });

  it('records audit access on success', async () => {
    const r = await h.fs.resolve('audit-dir', 'write');
    await h.fs.mkdir(r);
    const access = h.events.find(
      (e) =>
        e.type === FS_ACCESS_EVENT_TYPE &&
        (e.data as { intent: string }).intent === 'write',
    );
    expect(access).toBeDefined();
    // Privacy mode hashes the path; only `QWEN_AUDIT_RAW_PATHS=1` exposes it.
    expect((access!.data as { pathHash: string }).pathHash).toMatch(
      /^[0-9a-f]{16}$/,
    );
    // `mkdir` must be distinguishable from a zero-byte file write.
    expect((access!.data as { operation?: string }).operation).toBe('mkdir');
  });
});

describe('WorkspaceFileSystem - factory', () => {
  it('canonicalizes the workspace once at factory build', async () => {
    const scratch = await fsp.mkdtemp(
      path.join(
        os.tmpdir(),
        `qwen-wfs-canon-${randomBytes(4).toString('hex')}-`,
      ),
    );
    try {
      const real = path.join(scratch, 'ws');
      await fsp.mkdir(real);
      const aliased = path.join(scratch, 'alias');
      await fsp.symlink(real, aliased, 'dir');
      const events: BridgeEvent[] = [];
      const factory = createWorkspaceFileSystemFactory({
        boundWorkspaces: [aliased],
        trusted: true,
        emit: (e) => events.push(e),
      });
      const fs = factory.forRequest({ route: 'TEST /op' });
      await fsp.writeFile(path.join(real, 'inside.txt'), 'i');
      const r = await fs.resolve('inside.txt', 'read');
      const out = await fs.readText(r);
      expect(out.content).toBe('i');
    } finally {
      await fsp.rm(scratch, { recursive: true, force: true });
    }
  });
});

describe('WorkspaceFileSystem - deleteFile', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await teardown(h);
  });

  it.each(['text', 'binary', 'empty'])(
    'deletes only the requested %s file and audits the operation',
    async (kind) => {
      await fsp.mkdir(path.join(h.workspace, 'nested'));
      const target = path.join(h.workspace, 'nested', 'file.bin');
      await fsp.writeFile(
        target,
        kind === 'empty'
          ? Buffer.alloc(0)
          : kind === 'binary'
            ? Buffer.from([0, 255, 128])
            : 'text',
      );
      await fsp.writeFile(path.join(h.workspace, 'keep.txt'), 'keep');
      expect(await h.fs.deleteFile!('nested/file.bin')).toBe(target);
      expect(await fsp.stat(target).catch(() => null)).toBeNull();
      expect(
        await fsp.readFile(path.join(h.workspace, 'keep.txt'), 'utf8'),
      ).toBe('keep');
      expect(
        h.events.some(
          (event) =>
            event.type === FS_ACCESS_EVENT_TYPE &&
            (event.data as { intent: string }).intent === 'delete',
        ),
      ).toBe(true);
    },
  );

  it.each([
    ['.', 'parse_error', 400],
    ['..', 'parse_error', 400],
    ['', 'parse_error', 400],
    ['folder/', 'parse_error', 400],
    ['folder', 'parse_error', 400],
    ['a\0b.txt', 'parse_error', 400],
    ['file.', 'parse_error', 400],
    ['../outside.txt', 'path_outside_workspace', 400],
    ['missing.txt', 'path_not_found', 404],
  ] as const)(
    'refuses target %j with %s (%i)',
    async (target, kind, status) => {
      await fsp.mkdir(path.join(h.workspace, 'folder'));
      await fsp.writeFile(path.join(h.workspace, 'folder', 'keep.txt'), 'keep');
      await fsp.writeFile(path.join(h.scratch, 'outside.txt'), 'outside');
      await expect(h.fs.deleteFile!(target)).rejects.toMatchObject({
        kind,
        status,
      });
      expect(
        await fsp.readFile(
          path.join(h.workspace, 'folder', 'keep.txt'),
          'utf8',
        ),
      ).toBe('keep');
      expect(
        await fsp.readFile(path.join(h.scratch, 'outside.txt'), 'utf8'),
      ).toBe('outside');
    },
  );

  it('records ignore attribution and original size for deleted files', async () => {
    await teardown(h);
    h = await makeHarness({ ignore: new Ignore().add('*.log') });
    await fsp.writeFile(path.join(h.workspace, 'ignored.log'), 'audit');
    await h.fs.deleteFile!('ignored.log');
    expect(
      h.events.find((event) => event.type === FS_ACCESS_EVENT_TYPE)?.data,
    ).toMatchObject({
      intent: 'delete',
      matchedIgnore: 'file',
      sizeBytes: 5,
    });
  });

  it('waits on the canonical path lock used by other mutations', async () => {
    await teardown(h);
    const pathLocks = new PathMutexRegistry();
    h = await makeHarness({ pathLocks });
    const target = path.join(h.workspace, 'keep.txt');
    await fsp.writeFile(target, 'keep');
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const lock = vi.spyOn(pathLocks, 'runExclusive');
    const held = pathLocks.runExclusive(target, () => hold);
    const unlink = vi.spyOn(fsp, 'unlink');
    const deletion = h.fs.deleteFile!('./keep.txt');
    try {
      await vi.waitFor(() => expect(lock).toHaveBeenCalledTimes(2));
      expect(lock).toHaveBeenLastCalledWith(target, expect.any(Function));
      expect(unlink).not.toHaveBeenCalled();
      expect(await fsp.readFile(target, 'utf8')).toBe('keep');
    } finally {
      release();
      await held;
      await deletion;
    }
    await expect(fsp.stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['lock acquisition', 'metadata read'])(
    'refuses a parent replaced after %s without deleting either file',
    async (phase) => {
      await teardown(h);
      const pathLocks = new PathMutexRegistry();
      h = await makeHarness({ pathLocks });
      const parent = path.join(h.workspace, 'nested');
      const saved = path.join(h.workspace, 'saved');
      const outside = path.join(h.scratch, 'outside');
      await fsp.mkdir(parent);
      await fsp.mkdir(outside);
      await fsp.writeFile(path.join(parent, 'keep.txt'), 'inside');
      await fsp.writeFile(path.join(outside, 'keep.txt'), 'outside');
      const swap = async () => {
        await fsp.rename(parent, saved);
        await fsp.symlink(outside, parent, 'dir');
      };
      const lstat = fsp.lstat;
      const metadata = vi.spyOn(fsp, 'lstat');
      if (phase === 'lock acquisition') {
        const runExclusive = pathLocks.runExclusive.bind(pathLocks);
        vi.spyOn(pathLocks, 'runExclusive').mockImplementation((key, fn) =>
          runExclusive(key, async () => {
            await swap();
            return fn();
          }),
        );
      } else {
        metadata.mockImplementation(async (...args) => {
          const stat = await lstat(...args);
          if (args[0] === path.join(parent, 'keep.txt')) await swap();
          return stat;
        });
      }
      await expect(h.fs.deleteFile!('nested/keep.txt')).rejects.toMatchObject({
        kind: 'symlink_escape',
      });
      if (phase === 'lock acquisition') {
        expect(metadata).not.toHaveBeenCalledWith(
          path.join(parent, 'keep.txt'),
        );
      }
      expect(await fsp.readFile(path.join(saved, 'keep.txt'), 'utf8')).toBe(
        'inside',
      );
      expect(await fsp.readFile(path.join(outside, 'keep.txt'), 'utf8')).toBe(
        'outside',
      );
    },
  );

  it('rejects final symlinks without removing either link or target', async () => {
    const target = path.join(h.workspace, 'target.txt');
    await fsp.writeFile(target, 'keep');
    await fsp.symlink(target, path.join(h.workspace, 'link'));
    await expect(h.fs.deleteFile!('link')).rejects.toMatchObject({
      kind: 'symlink_escape',
    });
    expect(
      (await fsp.lstat(path.join(h.workspace, 'link'))).isSymbolicLink(),
    ).toBe(true);
    expect(await fsp.readFile(target, 'utf8')).toBe('keep');
  });

  it('rejects a symlink parent escaping the workspace', async () => {
    const outside = path.join(h.scratch, 'outside');
    await fsp.mkdir(outside);
    await fsp.writeFile(path.join(outside, 'keep.txt'), 'keep');
    await fsp.symlink(outside, path.join(h.workspace, 'link'), 'dir');
    await expect(h.fs.deleteFile!('link/keep.txt')).rejects.toMatchObject({
      kind: 'symlink_escape',
    });
    expect(await fsp.readFile(path.join(outside, 'keep.txt'), 'utf8')).toBe(
      'keep',
    );
    expect(
      h.events.filter((event) => event.type === FS_DENIED_EVENT_TYPE),
    ).toHaveLength(1);
  });

  it('rejects untrusted workspaces before deletion', async () => {
    await teardown(h);
    h = await makeHarness({ trusted: false });
    const target = path.join(h.workspace, 'keep.txt');
    await fsp.writeFile(target, 'keep');
    await expect(h.fs.deleteFile!('keep.txt')).rejects.toMatchObject({
      kind: 'untrusted_workspace',
    });
    expect(await fsp.readFile(target, 'utf8')).toBe('keep');
  });

  it('rechecks generation after metadata work and before unlink', async () => {
    await teardown(h);
    let closed = false;
    const failure = Object.assign(new Error('generation closed'), {
      code: 'workspace_generation_closed',
    });
    h = await makeHarness({
      generationGuard: {
        assertOpen() {
          if (closed) throw failure;
        },
      },
    });
    const target = path.join(h.workspace, 'keep.txt');
    await fsp.writeFile(target, 'keep');
    const original = fsp.lstat;
    vi.spyOn(fsp, 'lstat').mockImplementation(async (...args) => {
      const stat = await original(...args);
      if (args[0] === target) closed = true;
      return stat;
    });
    await expect(h.fs.deleteFile!('keep.txt')).rejects.toBe(failure);
    expect(await fsp.readFile(target, 'utf8')).toBe('keep');
  });

  it('defers .gitignore reads until the first forRequest() call and caches loaded rules', async () => {
    const scratch = await fsp.mkdtemp(
      path.join(
        os.tmpdir(),
        `qwen-wfs-lazy-ignore-${randomBytes(4).toString('hex')}-`,
      ),
    );
    try {
      const ws = canonicalizeWorkspace(scratch);
      await fsp.writeFile(path.join(ws, 'skip.ignored'), 'x');
      await fsp.writeFile(path.join(ws, 'keep.ts'), 'y');

      // Construct factory BEFORE .gitignore exists: if construction eagerly
      // loaded ignore rules, skip.ignored would NOT be excluded later.
      const factory = createWorkspaceFileSystemFactory({
        boundWorkspaces: [ws],
        trusted: true,
        emit: () => undefined,
      });

      await fsp.writeFile(path.join(ws, '.gitignore'), '*.ignored\n');

      const reqFs1 = factory.forRequest({ route: 'TEST /glob-1' });
      const hits1 = await reqFs1.glob('*');
      expect(hits1).toContain(path.join(ws, 'keep.ts'));
      expect(hits1).not.toContain(path.join(ws, 'skip.ignored'));

      // Once loaded and frozen on first forRequest(), modifying .gitignore
      // does not alter the cached frozen ignore rules for subsequent requests.
      await fsp.writeFile(path.join(ws, '.gitignore'), '');
      const reqFs2 = factory.forRequest({ route: 'TEST /glob-2' });
      const hits2 = await reqFs2.glob('*');
      expect(hits2).toContain(path.join(ws, 'keep.ts'));
      expect(hits2).not.toContain(path.join(ws, 'skip.ignored'));
    } finally {
      await fsp.rm(scratch, { recursive: true, force: true });
    }
  });
});
