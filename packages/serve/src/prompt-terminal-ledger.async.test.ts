/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bindBridgePromptLedger,
  createPromptLedgerSink,
  prefetchBridgeTranscriptTailUuid,
  readTranscriptTailUuid,
  readTranscriptTailUuidAsync,
  runWithAsyncTranscriptTailUuid,
  withPrimedTranscriptTailUuid,
} from './prompt-terminal-ledger.js';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('readTranscriptTailUuidAsync and async prompt ledger prefetch', () => {
  it('reads the trailing record uuid asynchronously across normal, empty, missing, torn, and >64 KiB transcripts', async () => {
    const dir = makeTempDir('qwen-ptl-async-');
    const missingPath = path.join(dir, 'missing.jsonl');
    expect(await readTranscriptTailUuidAsync(missingPath)).toBeUndefined();

    const emptyPath = path.join(dir, 'empty.jsonl');
    fs.writeFileSync(emptyPath, '');
    expect(await readTranscriptTailUuidAsync(emptyPath)).toBeUndefined();

    const normalPath = path.join(dir, 'normal.jsonl');
    fs.writeFileSync(
      normalPath,
      `${JSON.stringify({ uuid: 'u1', type: 'user' })}\n${JSON.stringify({ uuid: 'u2', type: 'assistant' })}\n`,
    );
    expect(await readTranscriptTailUuidAsync(normalPath)).toBe('u2');

    // Oversized transcript (> 64 KiB): reads only the trailing window and
    // still extracts the final record uuid accurately.
    const bigPath = path.join(dir, 'big.jsonl');
    const bigPrefix = `${JSON.stringify({ uuid: 'early', payload: 'x'.repeat(80_000) })}\n`;
    const bigTail = `${JSON.stringify({ uuid: 'tail-after-64k', type: 'assistant' })}\n`;
    fs.writeFileSync(bigPath, bigPrefix + bigTail);
    expect(await readTranscriptTailUuidAsync(bigPath)).toBe('tail-after-64k');

    // Torn/corrupt final line degrades cleanly to undefined.
    const tornPath = path.join(dir, 'torn.jsonl');
    fs.writeFileSync(
      tornPath,
      `${JSON.stringify({ uuid: 'u1' })}\n{"uuid":"partial`,
    );
    expect(await readTranscriptTailUuidAsync(tornPath)).toBeUndefined();

    // Non-string or empty uuid degrades to undefined.
    const emptyUuidPath = path.join(dir, 'empty-uuid.jsonl');
    fs.writeFileSync(emptyUuidPath, `${JSON.stringify({ uuid: '' })}\n`);
    expect(await readTranscriptTailUuidAsync(emptyUuidPath)).toBeUndefined();
  });

  it('rejects symlinks and directories in both async and sync transcript tail readers', async () => {
    const dir = makeTempDir('qwen-ptl-guard-');
    const realFile = path.join(dir, 'real.jsonl');
    fs.writeFileSync(realFile, `${JSON.stringify({ uuid: 'secret-uuid' })}\n`);
    const linkPath = path.join(dir, 'link.jsonl');
    fs.symlinkSync(realFile, linkPath);

    expect(await readTranscriptTailUuidAsync(linkPath)).toBeUndefined();
    expect(readTranscriptTailUuid(linkPath)).toBeUndefined();

    const subDir = path.join(dir, 'subdir.jsonl');
    fs.mkdirSync(subDir);
    expect(await readTranscriptTailUuidAsync(subDir)).toBeUndefined();
    expect(readTranscriptTailUuid(subDir)).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')(
    'rejects a writer-fed FIFO without blocking in both async and sync readers',
    async () => {
      const dir = makeTempDir('qwen-ptl-fifo-');
      const fifoPath = path.join(dir, 'fifo.jsonl');
      execFileSync('mkfifo', [fifoPath]);
      const writerFd = fs.openSync(fifoPath, fs.constants.O_RDWR);
      try {
        expect(await readTranscriptTailUuidAsync(fifoPath)).toBeUndefined();
        expect(readTranscriptTailUuid(fifoPath)).toBeUndefined();
      } finally {
        fs.closeSync(writerFd);
      }
    },
  );

  it('tolerates handle.close() rejection after a successful async read', async () => {
    const dir = makeTempDir('qwen-ptl-close-');
    const transcriptPath = path.join(dir, 'close-err.jsonl');
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({ uuid: 'survived-close-err' })}\n`,
    );

    const realOpen = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementation(async (p, flags, mode) => {
      const handle = await realOpen(p, flags, mode);
      if (String(p) === transcriptPath) {
        const realClose = handle.close.bind(handle);
        handle.close = async () => {
          await realClose();
          throw new Error('simulated EIO on close');
        };
      }
      return handle;
    });

    expect(await readTranscriptTailUuidAsync(transcriptPath)).toBe(
      'survived-close-err',
    );
  });

  it('serves primed transcriptTailUuid with zero synchronous fs calls and clears unconditionally on throw', async () => {
    const root = makeTempDir('qwen-ptl-bridge-');
    const workspaceCwd = path.join(root, 'ws');
    const runtimeBaseDir = path.join(root, 'runtime');
    fs.mkdirSync(workspaceCwd, { recursive: true });
    fs.mkdirSync(runtimeBaseDir, { recursive: true });

    const sessionId = 'sess-async-prime';
    const sessionService = new SessionService(workspaceCwd, {
      runtimeBaseDir,
    });
    const transcriptPath = sessionService.getSessionTranscriptPath(sessionId);
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({ uuid: 'uuid-async-1', type: 'assistant' })}\n`,
    );

    const sink = createPromptLedgerSink(workspaceCwd, runtimeBaseDir);
    const bridge = bindBridgePromptLedger({ id: 'fake-bridge' }, sink);

    const openSyncSpy = vi.spyOn(fs, 'openSync');
    const fstatSyncSpy = vi.spyOn(fs, 'fstatSync');
    const readSyncSpy = vi.spyOn(fs, 'readSync');
    const statSyncSpy = vi.spyOn(fs, 'statSync');
    const closeSyncSpy = vi.spyOn(fs, 'closeSync');

    // 1. Present transcript: prefetched via fs.promises, consumed synchronously with zero sync fs calls.
    const observed = await runWithAsyncTranscriptTailUuid(
      bridge,
      sessionId,
      () => sink.transcriptTailUuid?.(sessionId),
    );
    expect(observed).toBe('uuid-async-1');

    // 2. Missing transcript (primed undefined): still zero sync fs calls.
    const observedMissing = await runWithAsyncTranscriptTailUuid(
      bridge,
      'sess-no-transcript',
      () => sink.transcriptTailUuid?.('sess-no-transcript'),
    );
    expect(observedMissing).toBeUndefined();

    expect(openSyncSpy).not.toHaveBeenCalled();
    expect(fstatSyncSpy).not.toHaveBeenCalled();
    expect(readSyncSpy).not.toHaveBeenCalled();
    expect(statSyncSpy).not.toHaveBeenCalled();
    expect(closeSyncSpy).not.toHaveBeenCalled();

    // 3. If admission throws before reading transcriptTailUuid, the primed slot
    // is cleared in finally so a subsequent turn never observes a stale value.
    const primed = await prefetchBridgeTranscriptTailUuid(bridge, sessionId);
    expect(() =>
      withPrimedTranscriptTailUuid(bridge, sessionId, primed, () => {
        throw new Error('admission rejected');
      }),
    ).toThrow('admission rejected');

    fs.appendFileSync(
      transcriptPath,
      `${JSON.stringify({ uuid: 'uuid-async-2', type: 'assistant' })}\n`,
    );
    // Direct unprimed fallback reads the updated disk tail, proving no stale
    // primed value leaked out of the throwing admission.
    expect(sink.transcriptTailUuid?.(sessionId)).toBe('uuid-async-2');

    // 4. Unbound bridge performs no fs work and returns undefined.
    expect(
      await prefetchBridgeTranscriptTailUuid({ id: 'unbound' }, sessionId),
    ).toBeUndefined();
  });
});
