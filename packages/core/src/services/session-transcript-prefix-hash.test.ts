/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  hashDeltaPrefixSha256,
  matchesSnapshotStats,
  resolveIncrementalPrefixSha256,
  startBackgroundPrefixSha256,
  type PrefixSha256Holder,
} from './session-transcript-prefix-hash.js';

describe('session-transcript-prefix-hash', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-prefix-hash-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('computes exact 64-hex SHA-256 in the background worker across multiple chunks', async () => {
    const file = path.join(tempDir, 'multi.jsonl');
    const payload = Buffer.from(
      '{"uuid":"u1","text":"hello"}\n'.repeat(25_000),
    );
    fs.writeFileSync(file, payload);
    const st = fs.statSync(file);
    const expected = crypto.createHash('sha256').update(payload).digest('hex');

    const hex = await startBackgroundPrefixSha256(
      file,
      { dev: st.dev, ino: st.ino },
      st.size,
      new Date(st.mtimeMs).toISOString(),
      async () => true,
    );
    expect(hex).toBe(expected);
  });

  it('fails closed with empty string in the background worker (>=512 KiB) on concurrent growth, mtime mismatch, or inode change', async () => {
    const file = path.join(tempDir, 'worker-fail-closed.jsonl');
    const prefix = Buffer.from('{"uuid":"u1","text":"hello"}\n'.repeat(20_000));
    const suffix = Buffer.from('{"uuid":"u2"}\n');
    expect(prefix.length).toBeGreaterThanOrEqual(512 * 1024);
    fs.writeFileSync(file, Buffer.concat([prefix, suffix]));
    const st = fs.statSync(file);

    // File grew past snapshotSize (protects against rewrite+append race)
    expect(
      await startBackgroundPrefixSha256(
        file,
        { dev: st.dev, ino: st.ino },
        prefix.length,
        new Date(st.mtimeMs).toISOString(),
        async () => true,
      ),
    ).toBe('');

    // Mtime mismatch at equal size
    expect(
      await startBackgroundPrefixSha256(
        file,
        { dev: st.dev, ino: st.ino },
        st.size,
        '2020-01-01T00:00:00.000Z',
        async () => true,
      ),
    ).toBe('');

    // Inode mismatch
    expect(
      await startBackgroundPrefixSha256(
        file,
        { dev: st.dev, ino: st.ino + 1 },
        st.size,
        new Date(st.mtimeMs).toISOString(),
        async () => true,
      ),
    ).toBe('');
  });

  it('fails closed with empty string when the file grows concurrently (preventing rewrite+append races)', async () => {
    const file = path.join(tempDir, 'append.jsonl');
    const prefix = Buffer.from('{"uuid":"u1"}\n'.repeat(100));
    const suffix = Buffer.from('{"uuid":"u2"}\n');
    fs.writeFileSync(file, Buffer.concat([prefix, suffix]));
    const st = fs.statSync(file);

    const hex = await startBackgroundPrefixSha256(
      file,
      { dev: st.dev, ino: st.ino },
      prefix.length,
      new Date(st.mtimeMs).toISOString(),
      async () => true,
    );
    expect(hex).toBe('');
  });

  it('fails closed with empty string on mtime mismatch, truncation, or inode replacement', async () => {
    const file = path.join(tempDir, 'rewrite.jsonl');
    const payload = Buffer.from('{"uuid":"u1"}\n'.repeat(10));
    fs.writeFileSync(file, payload);
    const st = fs.statSync(file);

    // Mtime mismatch at equal size
    expect(
      await startBackgroundPrefixSha256(
        file,
        { dev: st.dev, ino: st.ino },
        st.size,
        '2020-01-01T00:00:00.000Z',
        async () => true,
      ),
    ).toBe('');

    // Truncation (snapshotSize > actual file size)
    expect(
      await startBackgroundPrefixSha256(
        file,
        { dev: st.dev, ino: st.ino },
        st.size + 100,
        new Date(st.mtimeMs).toISOString(),
        async () => true,
      ),
    ).toBe('');

    // Inode mismatch
    expect(
      await startBackgroundPrefixSha256(
        file,
        { dev: st.dev, ino: st.ino + 1 },
        st.size,
        new Date(st.mtimeMs).toISOString(),
        async () => true,
      ),
    ).toBe('');
  });

  it('aborts background worker cleanly when cancelSignal fires', async () => {
    const file = path.join(tempDir, 'cancel.jsonl');
    fs.writeFileSync(file, 'x'.repeat(1024));
    const st = fs.statSync(file);
    const controller = new AbortController();
    controller.abort();

    const hex = await startBackgroundPrefixSha256(
      file,
      { dev: st.dev, ino: st.ino },
      st.size,
      new Date(st.mtimeMs).toISOString(),
      async () => true,
      undefined,
      controller.signal,
    );
    expect(hex).toBe('');
  });

  it('extends an incremental prefix hash via hashDeltaPrefixSha256 and fails closed when snapshot changes', async () => {
    const file = path.join(tempDir, 'delta.jsonl');
    const part1 = Buffer.from('{"uuid":"u1"}\n');
    const part2 = Buffer.from('{"uuid":"u2"}\n');
    fs.writeFileSync(file, Buffer.concat([part1, part2]));
    const expected = crypto
      .createHash('sha256')
      .update(part1)
      .update(part2)
      .digest('hex');

    const baseHash = crypto.createHash('sha256').update(part1);
    const ok = await hashDeltaPrefixSha256(
      file,
      part1.length,
      part1.length + part2.length,
      baseHash.copy(),
      async () => true,
    );
    expect(ok).toBe(expected);

    // Pre-check fails closed
    expect(
      await hashDeltaPrefixSha256(
        file,
        part1.length,
        part1.length + part2.length,
        baseHash.copy(),
        async () => false,
      ),
    ).toBe('');

    // Post-check fails closed (first check true, second false)
    let calls = 0;
    expect(
      await hashDeltaPrefixSha256(
        file,
        part1.length,
        part1.length + part2.length,
        baseHash.copy(),
        async () => {
          calls += 1;
          return calls === 1;
        },
      ),
    ).toBe('');
    expect(calls).toBe(2);
  });

  it('resolves and caches prefixSha256Promise while honoring AbortSignal', async () => {
    let resolvePending!: (v: string) => void;
    const pending = new Promise<string>((r) => {
      resolvePending = r;
    });
    const holder: PrefixSha256Holder = {
      prefixSha256: '',
      prefixSha256Promise: pending,
    };

    const controller = new AbortController();
    const abortedRead = resolveIncrementalPrefixSha256(
      holder,
      controller.signal,
    );
    controller.abort(new Error('caller aborted'));
    await expect(abortedRead).rejects.toThrow('caller aborted');
    // Underlying promise remains available for subsequent callers
    expect(holder.prefixSha256Promise).toBe(pending);

    const expected = 'a'.repeat(64);
    resolvePending(expected);
    expect(await resolveIncrementalPrefixSha256(holder)).toBe(expected);
    expect(holder.prefixSha256).toBe(expected);
    expect(holder.prefixSha256Promise).toBeUndefined();
  });

  it('resolves to empty string without unhandledRejection when first verifySnapshot throws EIO', async () => {
    const file = path.join(tempDir, 'eio.jsonl');
    fs.writeFileSync(file, '{"uuid":"u1"}\n');
    let unhandled = 0;
    const onUnhandled = () => {
      unhandled += 1;
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const hex = await hashDeltaPrefixSha256(
        file,
        0,
        14,
        crypto.createHash('sha256'),
        async () => {
          throw Object.assign(new Error('injected EIO'), { code: 'EIO' });
        },
      );
      await new Promise((r) => setImmediate(r));
      expect(hex).toBe('');
      expect(unhandled).toBe(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('keeps the background worker MessagePort unreferenced until actively awaited', async () => {
    const file = path.join(tempDir, 'unref.jsonl');
    const payload = Buffer.from(
      '{"uuid":"u1","text":"hello"}\n'.repeat(20_000),
    );
    expect(payload.length).toBeGreaterThanOrEqual(512 * 1024);
    fs.writeFileSync(file, payload);
    const st = fs.statSync(file);
    const expected = crypto.createHash('sha256').update(payload).digest('hex');

    const portsBefore = process
      .getActiveResourcesInfo()
      .filter((r) => r === 'MessagePort').length;
    const promise = startBackgroundPrefixSha256(
      file,
      { dev: st.dev, ino: st.ino },
      st.size,
      new Date(st.mtimeMs).toISOString(),
      async () => true,
    );
    const portsAfterStart = process
      .getActiveResourcesInfo()
      .filter((r) => r === 'MessagePort').length;
    expect(portsAfterStart).toBe(portsBefore);

    const holder: PrefixSha256Holder = {
      prefixSha256: '',
      prefixSha256Promise: promise,
    };
    const resolvePromise = resolveIncrementalPrefixSha256(holder);
    // Actively awaiting via resolveIncrementalPrefixSha256 re-refs the worker's MessagePort.
    const portsWhileAwaiting = process
      .getActiveResourcesInfo()
      .filter((r) => r === 'MessagePort').length;
    expect(portsWhileAwaiting).toBeGreaterThan(portsBefore);
    expect(await resolvePromise).toBe(expected);
    const portsAfterSettle = process
      .getActiveResourcesInfo()
      .filter((r) => r === 'MessagePort').length;
    expect(portsAfterSettle).toBe(portsBefore);
  });

  it('aborts hashDeltaPrefixSha256 mid-stream when cancelSignal fires', async () => {
    const file = path.join(tempDir, 'abort-delta.jsonl');
    const payload = Buffer.from('{"uuid":"u1"}\n'.repeat(60_000)); // ~840 KiB (>3 chunks)
    fs.writeFileSync(file, payload);
    const controller = new AbortController();
    let chunksSeen = 0;
    const hex = await hashDeltaPrefixSha256(
      file,
      0,
      payload.length,
      crypto.createHash('sha256'),
      async () => true,
      async () => {
        chunksSeen += 1;
        if (chunksSeen === 1) {
          controller.abort();
        }
      },
      controller.signal,
    );
    expect(hex).toBe('');
    expect(chunksSeen).toBe(1);
  });

  it('fails closed when the file grows before or during incremental delta hashing', async () => {
    const file = path.join(tempDir, 'mid-append.jsonl');
    const part1 = Buffer.from('{"uuid":"u1"}\n');
    const part2 = Buffer.from('{"uuid":"u2"}\n'.repeat(25_000));
    const trailingAppend = Buffer.from('{"uuid":"u3-appended"}\n');
    fs.writeFileSync(file, Buffer.concat([part1, part2]));
    const snapshotSize = part1.length + part2.length;

    const baseHash = crypto.createHash('sha256').update(part1);
    // Append mid-hash: strict post-read snapshot check rejects growth -> ''
    const midGrownHex = await hashDeltaPrefixSha256(
      file,
      part1.length,
      snapshotSize,
      baseHash.copy(),
      async () => fs.statSync(file).size === snapshotSize,
      async () => {
        if (fs.statSync(file).size === snapshotSize) {
          fs.appendFileSync(file, trailingAppend);
        }
      },
    );
    expect(midGrownHex).toBe('');

    // Already grown before hashing starts: strict pre-read rejects -> ''
    const preGrownHex = await hashDeltaPrefixSha256(
      file,
      part1.length,
      snapshotSize,
      baseHash.copy(),
      async () => fs.statSync(file).size === snapshotSize,
    );
    expect(preGrownHex).toBe('');
  });

  it('cancels an active >=512 KiB background worker mid-flight when cancelSignal aborts', async () => {
    const file = path.join(tempDir, 'cancel-worker.jsonl');
    const payload = Buffer.from(
      '{"uuid":"u1","text":"hello"}\n'.repeat(160_000),
    ); // ~2.2 MiB so worker is genuinely in flight on next macrotask
    expect(payload.length).toBeGreaterThanOrEqual(512 * 1024);
    fs.writeFileSync(file, payload);
    const st = fs.statSync(file);
    const controller = new AbortController();

    const promise = startBackgroundPrefixSha256(
      file,
      { dev: st.dev, ino: st.ino },
      st.size,
      new Date(st.mtimeMs).toISOString(),
      async () => true,
      undefined,
      controller.signal,
    );
    // Abort on a later macrotask so worker.terminate() executes asynchronously.
    await new Promise((r) => setTimeout(r, 5));
    controller.abort();
    expect(await promise).toBe('');
  });

  it('matchesSnapshotStats enforces strict snapshot identity (rejects growth, truncation, mtime/inode/dev/type changes)', () => {
    const mtimeMs = Date.parse('2026-12-04T00:00:00.000Z');
    const lastUpdated = new Date(mtimeMs).toISOString();
    const base = {
      isFile: () => true,
      dev: 1,
      ino: 2,
      size: 1000,
      mtimeMs,
    };

    expect(matchesSnapshotStats(base, 1, 2, 1000, lastUpdated)).toBe(true);
    expect(
      matchesSnapshotStats(
        { ...base, isFile: () => false },
        1,
        2,
        1000,
        lastUpdated,
      ),
    ).toBe(false);
    expect(
      matchesSnapshotStats({ ...base, dev: 9 }, 1, 2, 1000, lastUpdated),
    ).toBe(false);
    // File growth is rejected so an equal-length rewrite + append cannot poison the digest.
    expect(
      matchesSnapshotStats(
        { ...base, size: 1500, mtimeMs: mtimeMs + 5000 },
        1,
        2,
        1000,
        lastUpdated,
      ),
    ).toBe(false);
    expect(
      matchesSnapshotStats(
        { ...base, mtimeMs: mtimeMs + 1000 },
        1,
        2,
        1000,
        lastUpdated,
      ),
    ).toBe(false);
    expect(
      matchesSnapshotStats({ ...base, size: 900 }, 1, 2, 1000, lastUpdated),
    ).toBe(false);
    expect(
      matchesSnapshotStats(
        { ...base, size: 1500, ino: 3 },
        1,
        2,
        1000,
        lastUpdated,
      ),
    ).toBe(false);
  });

  it('completes background worker hashing even when the parent process runs with --input-type=module', async () => {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const { pathToFileURL } = await import('node:url');
    const execFileAsync = promisify(execFile);

    const file = path.join(tempDir, 'esm-parent-worker.jsonl');
    const payload = Buffer.from(
      '{"uuid":"u1","text":"esm-parent-check"}\n'.repeat(16_000),
    );
    expect(payload.length).toBeGreaterThanOrEqual(512 * 1024);
    fs.writeFileSync(file, payload);
    const st = fs.statSync(file);
    const expected = crypto.createHash('sha256').update(payload).digest('hex');

    const distModUrl = pathToFileURL(
      path.resolve(
        import.meta.dirname,
        '../../dist/src/services/session-transcript-prefix-hash.js',
      ),
    ).href;
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { startBackgroundPrefixSha256, resolveIncrementalPrefixSha256 } from ${JSON.stringify(distModUrl)};
const p = startBackgroundPrefixSha256(${JSON.stringify(file)}, { dev: ${st.dev}, ino: ${st.ino} }, ${st.size}, ${JSON.stringify(new Date(st.mtimeMs).toISOString())}, async () => true);
const hex = await resolveIncrementalPrefixSha256({ prefixSha256: '', prefixSha256Promise: p });
process.stdout.write(hex);`,
      ],
      { encoding: 'utf8', timeout: 30_000 },
    );
    expect(stdout).toBe(expected);
  });
});
