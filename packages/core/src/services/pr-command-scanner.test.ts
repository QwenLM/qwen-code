/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { constants as bufferConstants } from 'node:buffer';
import { EventEmitter } from 'node:events';
import { execFileSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PR_COMMAND_MAX_LENGTH,
  STREAM_CHUNK_BYTES,
  extractPrCommandPromptFromLine,
  extractPrCommandPromptsStreaming,
  isRustPrCommandScanDisabled,
  resetPrCommandScannerForTesting,
  scanPrCommandsWithRust,
  setPrCommandScannerBinaryResolverForTesting,
  setPrCommandScannerSpawnForTesting,
  type PrCommandScannerSpawn,
} from './pr-command-scanner.js';
import { resolveSessionScanner } from './session-scanner.js';

const HAS_RUST_BINARY =
  resolveSessionScanner() !== undefined && !isRustPrCommandScanDisabled();
const describeWithBinary = HAS_RUST_BINARY ? describe : describe.skip;

function makeFakeChild(): {
  child: ChildProcess;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: ReturnType<typeof vi.fn>;
} {
  const child = new EventEmitter() as ChildProcess;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const kill = vi.fn(() => true);
  Object.assign(child, { stdin, stdout, stderr, kill });
  return { child, stdin, stdout, stderr, kill };
}

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-pr-cmd-scan-'));
}

describe('extractPrCommandPromptsStreaming', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTempDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('extracts system slash_command invocations and user first-part commands while filtering noise', async () => {
    const filePath = path.join(tmpDir, 'session.jsonl');
    const lines = [
      JSON.stringify({
        type: 'system',
        subtype: 'slash_command',
        systemPayload: { phase: 'invocation', rawCommand: '/review 101' },
      }),
      // Non-invocation phase ignored
      JSON.stringify({
        type: 'system',
        subtype: 'slash_command',
        systemPayload: { phase: 'result', rawCommand: '/review 102' },
      }),
      // User first part accepted with falsy functionResponse variants
      JSON.stringify({
        type: 'user',
        message: {
          parts: [
            { text: '/verify-pr #201', functionResponse: null },
            { text: '/review 999' },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        message: { parts: [{ text: '/review 202', functionResponse: false }] },
      }),
      JSON.stringify({
        type: 'user',
        message: { parts: [{ text: '/review 203', functionResponse: 0 }] },
      }),
      JSON.stringify({
        type: 'user',
        message: { parts: [{ text: '/review 204', functionResponse: '' }] },
      }),
      // Truthy functionResponse variants ignored
      JSON.stringify({
        type: 'user',
        message: {
          parts: [{ text: '/review 301', functionResponse: { id: 'fn' } }],
        },
      }),
      JSON.stringify({
        type: 'user',
        message: { parts: [{ text: '/review 302', functionResponse: [] }] },
      }),
      JSON.stringify({
        type: 'user',
        message: { parts: [{ text: '/review 303', functionResponse: 1 }] },
      }),
      JSON.stringify({
        type: 'user',
        message: { parts: [{ text: '/review 304', functionResponse: 'ok' }] },
      }),
      JSON.stringify({
        type: 'user',
        message: { parts: [{ text: '/review 305', functionResponse: true }] },
      }),
      // Assistant & mid-text prose ignored
      JSON.stringify({
        type: 'assistant',
        message: { parts: [{ text: '/review 401' }] },
      }),
      JSON.stringify({
        type: 'user',
        message: { parts: [{ text: 'Please run /review 402 later' }] },
      }),
      // BOM & U+2028/U+2029 inside prompt preserved
      JSON.stringify({
        type: 'user',
        message: {
          parts: [{ text: '\uFEFF /review 501\u2028note\u2029end' }],
        },
      }),
      // Syntax error line skipped cleanly
      '{"type":"user","message":{"parts":[{"text":"/review 601"',
    ];
    // Intentionally omit trailing newline to exercise EOF flush
    fs.writeFileSync(filePath, lines.join('\n'), 'utf8');

    const prompts = await extractPrCommandPromptsStreaming(filePath);
    expect(prompts).toEqual([
      '/review 101',
      '/verify-pr #201',
      '/review 202',
      '/review 203',
      '/review 204',
      '\uFEFF /review 501\u2028note\u2029end',
    ]);
  });

  it('handles markers split across STREAM_CHUNK_BYTES boundaries (including worst-case /verify-pr splits), >4 MiB matching lines, and multi-chunk unterminated EOF', async () => {
    // Exercise worst-case /verify-pr splits (k = 1, 5, 9) and /review split (k = 6)
    for (const [marker, cmd, cut] of [
      ['/verify-pr', '/verify-pr 701', 1],
      ['/verify-pr', '/verify-pr 701', 5],
      ['/verify-pr', '/verify-pr 701', 9],
      ['/review', '/review 701', 6],
    ] as const) {
      const splitPath = path.join(
        tmpDir,
        `boundary-${marker.slice(1)}-${cut}.jsonl`,
      );
      const splitCmdLine = `${JSON.stringify({
        type: 'user',
        message: { parts: [{ text: cmd }] },
      })}\n`;
      const markerOffsetInLine = splitCmdLine.indexOf(marker);
      expect(markerOffsetInLine).toBeGreaterThan(0);
      const padLineLen = STREAM_CHUNK_BYTES - markerOffsetInLine - cut;
      const padLine = `${'a'.repeat(padLineLen - 1)}\n`;
      // Keep the rest of chunk 2 free of any marker so the chunk-level fast skip
      // MUST consult the cross-chunk boundary overlap to avoid skipping splitCmdLine.
      const chunk2Spacer = `${'s'.repeat(STREAM_CHUNK_BYTES)}\n`;
      fs.writeFileSync(
        splitPath,
        padLine + splitCmdLine + chunk2Spacer,
        'utf8',
      );
      const written = fs.readFileSync(splitPath);
      expect(
        written
          .subarray(
            STREAM_CHUNK_BYTES - cut,
            STREAM_CHUNK_BYTES - cut + marker.length,
          )
          .toString('utf8'),
      ).toBe(marker);
      expect(await extractPrCommandPromptsStreaming(splitPath)).toEqual([cmd]);
    }

    const filePath = path.join(tmpDir, 'big-and-eof.jsonl');
    // >4 MiB line with a real matching command
    const bigMatchingLine = `${JSON.stringify({
      type: 'user',
      padding: 'z'.repeat(4 * 1024 * 1024 + 64),
      message: { parts: [{ text: '/verify-pr 702' }] },
    })}\n`;
    // >4 MiB line without marker
    const bigNoiseLine = `${JSON.stringify({
      type: 'assistant',
      padding: 'q'.repeat(4 * 1024 * 1024 + 64),
    })}\n`;
    // Multi-chunk (>STREAM_CHUNK_BYTES) unterminated final record whose marker sits past chunk 1
    const multiChunkEofLine = JSON.stringify({
      type: 'system',
      subtype: 'slash_command',
      padding: 'e'.repeat(STREAM_CHUNK_BYTES + 4096),
      systemPayload: { phase: 'invocation', rawCommand: '/review 703' },
    });

    fs.writeFileSync(
      filePath,
      bigMatchingLine + bigNoiseLine + multiChunkEofLine,
      'utf8',
    );

    const prompts = await extractPrCommandPromptsStreaming(filePath);
    expect(prompts).toEqual(['/verify-pr 702', '/review 703']);
  });

  it('enforces the shared 16 KiB UTF-16 prompt length ceiling', () => {
    const exactOk = `/review ${'a'.repeat(PR_COMMAND_MAX_LENGTH - '/review '.length)}`;
    const tooLong = `${exactOk}a`;
    expect(
      extractPrCommandPromptFromLine(
        JSON.stringify({
          type: 'user',
          message: { parts: [{ text: exactOk }] },
        }),
      ),
    ).toBe(exactOk);
    expect(
      extractPrCommandPromptFromLine(
        JSON.stringify({
          type: 'user',
          message: { parts: [{ text: tooLong }] },
        }),
      ),
    ).toBeUndefined();
  });

  it('parses single marker-bearing records larger than 64 MiB without dropping them', async () => {
    const filePath = path.join(tmpDir, 'over-64mib-line.jsonl');
    const pad65MiB = 'q'.repeat(65 * 1024 * 1024);
    const fd = fs.openSync(filePath, 'w');
    try {
      fs.writeSync(
        fd,
        `{"type":"user","message":{"parts":[{"text":"/review 42"},{"text":"${pad65MiB}"}]}}\n`,
      );
      fs.writeSync(
        fd,
        `{"type":"user","pad":"${pad65MiB}","message":{"parts":[{"text":"/verify-pr 43"}]}}\n`,
      );
    } finally {
      fs.closeSync(fd);
    }

    const prompts = await extractPrCommandPromptsStreaming(filePath);
    expect(prompts).toEqual(['/review 42', '/verify-pr 43']);
  }, 30_000);

  it('streams transcripts above V8 MAX_STRING_LENGTH without calling fs.readFile and discards single lines above MAX_STRING_LENGTH cleanly', async () => {
    // Sparse file >512 MiB: a single oversized marker-bearing line past
    // MAX_STRING_LENGTH (exercises discardingLongLine) followed by a normal
    // `/review 9100` record past the 512 MiB mark.
    const filePath = path.join(tmpDir, 'over-512mib-sparse.jsonl');
    const oversizedLineLen =
      bufferConstants.MAX_STRING_LENGTH + 16 * 1024 * 1024;
    const fd = fs.openSync(filePath, 'w');
    try {
      fs.writeSync(fd, '/review oversized-head');
      fs.ftruncateSync(fd, oversizedLineLen);
      const tail = Buffer.from(
        `\n${JSON.stringify({
          type: 'user',
          message: { parts: [{ text: '/review 9100' }] },
        })}\n`,
        'utf8',
      );
      fs.writeSync(fd, tail, 0, tail.length, oversizedLineLen);
    } finally {
      fs.closeSync(fd);
    }
    expect(fs.statSync(filePath).size).toBeGreaterThan(
      bufferConstants.MAX_STRING_LENGTH,
    );
    // Confirm whole-file fs.readFile cannot decode this >512 MiB transcript
    await expect(fs.promises.readFile(filePath, 'utf8')).rejects.toThrow();

    const prompts = await extractPrCommandPromptsStreaming(filePath);
    expect(prompts).toEqual(['/review 9100']);
  }, 30_000);

  it('refuses symlinks, missing files, POSIX FIFOs, and post-open dev/ino TOCTOU mismatches without hanging', async () => {
    const outside = path.join(tmpDir, 'outside.jsonl');
    fs.writeFileSync(
      outside,
      `${JSON.stringify({
        type: 'user',
        message: { parts: [{ text: '/review 801' }] },
      })}\n`,
      'utf8',
    );
    const link = path.join(tmpDir, 'link.jsonl');
    fs.symlinkSync(outside, link);

    expect(await extractPrCommandPromptsStreaming(link)).toEqual([]);
    expect(
      await extractPrCommandPromptsStreaming(
        path.join(tmpDir, 'missing.jsonl'),
      ),
    ).toEqual([]);

    if (process.platform !== 'win32') {
      const fifo = path.join(tmpDir, 'fifo.jsonl');
      execFileSync('mkfifo', [fifo]);
      expect(await extractPrCommandPromptsStreaming(fifo)).toEqual([]);

      // Pin the post-open dev/ino TOCTOU guard independently of lstat/O_NOFOLLOW
      const realOpen = fs.promises.open;
      const openSpy = vi
        .spyOn(fs.promises, 'open')
        .mockImplementationOnce(async (p, flags) => {
          const handle = await realOpen(p, flags);
          const realStat = handle.stat.bind(handle);
          vi.spyOn(handle, 'stat').mockImplementationOnce(async () => {
            const st = await realStat();
            return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
              ino: st.ino + 1,
            });
          });
          return handle;
        });
      try {
        expect(await extractPrCommandPromptsStreaming(outside)).toEqual([]);
      } finally {
        openSpy.mockRestore();
      }
    }
  });

  it.skipIf(process.platform === 'win32' || !fs.constants.O_NOFOLLOW)(
    'refuses same-inode symlink swaps via O_NOFOLLOW (ELOOP) independently of lstat and dev/ino checks',
    async () => {
      const swapPath = path.join(tmpDir, 'nofollow-swap.jsonl');
      const movedTarget = path.join(tmpDir, 'nofollow-target.jsonl');
      fs.writeFileSync(
        swapPath,
        `${JSON.stringify({
          type: 'user',
          message: { parts: [{ text: '/review 802' }] },
        })}\n`,
        'utf8',
      );
      const originalStat = fs.lstatSync(swapPath);

      // Swap the lstat-cleared path to a symlink pointing at the exact same
      // inode right before realOpen so the post-open dev/ino guard cannot
      // catch it and only O_NOFOLLOW (ELOOP) rejects the open.
      const realOpen = fs.promises.open;
      let openErrorCode: string | undefined;
      const openSpy = vi
        .spyOn(fs.promises, 'open')
        .mockImplementationOnce(async (p, flags) => {
          fs.renameSync(swapPath, movedTarget);
          fs.symlinkSync(movedTarget, swapPath);
          try {
            return await realOpen(p, flags);
          } catch (err) {
            openErrorCode = (err as NodeJS.ErrnoException).code;
            throw err;
          }
        });
      try {
        expect(await extractPrCommandPromptsStreaming(swapPath)).toEqual([]);
        expect(openSpy).toHaveBeenCalledTimes(1);
        expect(fs.lstatSync(swapPath).isSymbolicLink()).toBe(true);
        const swappedTargetStat = fs.statSync(swapPath);
        expect(swappedTargetStat.dev).toBe(originalStat.dev);
        expect(swappedTargetStat.ino).toBe(originalStat.ino);
        expect(openErrorCode).toBe('ELOOP');
      } finally {
        openSpy.mockRestore();
      }
    },
  );
});

describeWithBinary('scanPrCommandsWithRust parity with streaming JS', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTempDir();
    resetPrCommandScannerForTesting();
  });

  afterEach(() => {
    resetPrCommandScannerForTesting();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('matches extractPrCommandPromptsStreaming across normal, boundary, Unicode, and fail-closed inputs', async () => {
    const fNormal = path.join(tmpDir, 'normal.jsonl');
    fs.writeFileSync(
      fNormal,
      [
        JSON.stringify({
          type: 'system',
          subtype: 'slash_command',
          systemPayload: { phase: 'invocation', rawCommand: '/review 1001' },
        }),
        JSON.stringify({
          type: 'user',
          message: {
            parts: [
              {
                text: '\uFEFF  /verify-pr #1002\u2028line2',
                functionResponse: null,
              },
              { text: '/review 9999' },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          message: { parts: [{ text: '/review 1003', functionResponse: 0 }] },
        }),
        JSON.stringify({
          type: 'user',
          message: { parts: [{ text: '/review 1004', functionResponse: '' }] },
        }),
        // All remaining JS-falsy & JS-truthy functionResponse variants
        JSON.stringify({
          type: 'user',
          message: {
            parts: [{ text: '/review 1013', functionResponse: false }],
          },
        }),
        '{"type":"user","message":{"parts":[{"text":"/review 1014","functionResponse":-0}]}}',
        JSON.stringify({
          type: 'user',
          message: {
            parts: [{ text: '/review 1015', functionResponse: true }],
          },
        }),
        JSON.stringify({
          type: 'user',
          message: { parts: [{ text: '/review 1016', functionResponse: 1 }] },
        }),
        JSON.stringify({
          type: 'user',
          message: { parts: [{ text: '/review 1017', functionResponse: 'x' }] },
        }),
        JSON.stringify({
          type: 'user',
          message: { parts: [{ text: '/review 1018', functionResponse: [] }] },
        }),
        JSON.stringify({
          type: 'user',
          message: {
            parts: [{ text: '/review 1005', functionResponse: { a: 1 } }],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          message: { parts: [{ text: '/review 1006' }] },
        }),
        JSON.stringify({
          type: 'user',
          message: { parts: [{ text: '\u0085/review 1008' }] },
        }),
        // Trailing commas at every object level must be rejected identically to JSON.parse
        '{"type":"user","message":{"parts":[{"text":"/review 1009"}]},}',
        '{"type":"user","message":{"parts":[{"text":"/review 1010"}],}}',
        '{"type":"user","message":{"parts":[{"text":"/review 1011",}]}}',
        '{"type":"system","subtype":"slash_command","systemPayload":{"phase":"invocation","rawCommand":"/review 1012",}}',
        '{"type":"user","message":{"parts":[{"text":"/review 1007"',
      ].join('\n'),
      'utf8',
    );

    // Valid unterminated final record (EOF flush arm in Rust)
    const fEof = path.join(tmpDir, 'eof-valid.jsonl');
    fs.writeFileSync(
      fEof,
      `${JSON.stringify({ type: 'user', message: { parts: [{ text: '/review 4001' }] } })}\n${JSON.stringify(
        {
          type: 'system',
          subtype: 'slash_command',
          systemPayload: { phase: 'invocation', rawCommand: '/verify-pr 4002' },
        },
      )}`,
      'utf8',
    );

    // 64 KiB boundary splits inside Rust read buffer (including worst-case k=1, 5, 9) + >4 MiB noise line (must stay ok)
    const fBoundaries: string[] = [];
    for (const cut of [1, 5, 9] as const) {
      const fb = path.join(tmpDir, `boundary64k-k${cut}.jsonl`);
      const boundaryCmd = `${JSON.stringify({
        type: 'user',
        message: { parts: [{ text: `/verify-pr 200${cut}` }] },
      })}\n`;
      const verifyOffset = boundaryCmd.indexOf('/verify-pr');
      const pad64Len = 64 * 1024 - verifyOffset - cut;
      const pad64 = `${'b'.repeat(pad64Len - 1)}\n`;
      const bigNoise = `${JSON.stringify({
        type: 'assistant',
        padding: 'x'.repeat(4 * 1024 * 1024 + 128),
      })}\n`;
      const afterBigNoise = `${JSON.stringify({
        type: 'user',
        message: { parts: [{ text: `/review 210${cut}` }] },
      })}\n`;
      fs.writeFileSync(
        fb,
        pad64 + boundaryCmd + bigNoise + afterBigNoise,
        'utf8',
      );
      expect(
        fs
          .readFileSync(fb)
          .subarray(64 * 1024 - cut, 64 * 1024 - cut + '/verify-pr'.length)
          .toString('utf8'),
      ).toBe('/verify-pr');
      fBoundaries.push(fb);
    }

    // Post-4MiB-transition boundary straddle (exercises discarding_long_line + boundary_has_pr_marker)
    const fPostTransitionFiles: string[] = [];
    for (const cut of [1, 5, 6] as const) {
      const fp = path.join(tmpDir, `post-4m-boundary-k${cut}.jsonl`);
      const targetOffset = 4 * 1024 * 1024 + 64 * 1024 - cut;
      const prefix = '{"type":"user","pad":"';
      const suffix = '","message":{"parts":[{"text":"/verify-pr 2501"}]}}\n';
      const markerInSuffix = suffix.indexOf('/verify-pr');
      const padLen = targetOffset - prefix.length - markerInSuffix;
      const payload = prefix + 'p'.repeat(padLen) + suffix;
      fs.writeFileSync(fp, payload, 'utf8');
      expect(
        fs
          .readFileSync(fp)
          .subarray(
            4 * 1024 * 1024 + 64 * 1024 - cut,
            4 * 1024 * 1024 + 64 * 1024 - cut + '/verify-pr'.length,
          )
          .toString('utf8'),
      ).toBe('/verify-pr');
      fPostTransitionFiles.push(fp);
    }

    // UTF-16 length guard with surrogate-pair emoji (each emoji = 2 UTF-16 code units)
    const fUtf16 = path.join(tmpDir, 'utf16.jsonl');
    const emojiPromptOver = `/review ${'🚀'.repeat(8190)}`; // 8 + 16380 = 16388 > 16384 UTF-16 units
    const emojiPromptOk = `/review ${'🚀'.repeat(8188)}`; // 8 + 16376 = 16384 UTF-16 units
    fs.writeFileSync(
      fUtf16,
      [
        JSON.stringify({
          type: 'user',
          message: { parts: [{ text: emojiPromptOver }] },
        }),
        JSON.stringify({
          type: 'user',
          message: { parts: [{ text: emojiPromptOk }] },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    // Fail-closed fallback cases: >4 MiB matching line, duplicate keys (top-level & nested last-occurrence-non-matching), lone surrogate, object-shaped message.parts
    const fBigMatch = path.join(tmpDir, 'big-match.jsonl');
    fs.writeFileSync(
      fBigMatch,
      `${JSON.stringify({
        type: 'user',
        padding: 'p'.repeat(4 * 1024 * 1024 + 64),
        message: { parts: [{ text: '/review 3001' }] },
      })}\n`,
      'utf8',
    );
    const fDupKey = path.join(tmpDir, 'dup-key.jsonl');
    fs.writeFileSync(
      fDupKey,
      '{"type":"assistant","type":"user","message":{"parts":[{"text":"/review 3002"}]}}\n',
      'utf8',
    );
    const fNestedDupText = path.join(tmpDir, 'nested-dup-text.jsonl');
    fs.writeFileSync(
      fNestedDupText,
      '{"type":"user","message":{"parts":[{"text":"/review 7","text":null}]}}\n',
      'utf8',
    );
    const fNestedDupParts = path.join(tmpDir, 'nested-dup-parts.jsonl');
    fs.writeFileSync(
      fNestedDupParts,
      '{"type":"user","message":{"parts":[{"text":"/review 7"}],"parts":null}}\n',
      'utf8',
    );
    const fNestedDupRawCmd = path.join(tmpDir, 'nested-dup-rawcmd.jsonl');
    fs.writeFileSync(
      fNestedDupRawCmd,
      '{"type":"system","subtype":"slash_command","systemPayload":{"phase":"invocation","rawCommand":"/review 7","rawCommand":null}}\n',
      'utf8',
    );
    const fNestedDupPhase = path.join(tmpDir, 'nested-dup-phase.jsonl');
    fs.writeFileSync(
      fNestedDupPhase,
      '{"type":"system","subtype":"slash_command","systemPayload":{"phase":"invocation","phase":null,"rawCommand":"/review 7"}}\n',
      'utf8',
    );
    const fSurrogate = path.join(tmpDir, 'surrogate.jsonl');
    fs.writeFileSync(
      fSurrogate,
      '{"type":"user","message":{"parts":[{"text":"/review 3003 \\uD800"}]}}\n',
      'utf8',
    );
    const fPartsObject = path.join(tmpDir, 'parts-object.jsonl');
    fs.writeFileSync(
      fPartsObject,
      '{"type":"user","message":{"parts":{"0":{"text":"/review 3004"}}}}\n',
      'utf8',
    );

    // Skip cases: missing, symlink, POSIX FIFO
    const fMissing = path.join(tmpDir, 'missing.jsonl');
    const fSymlink = path.join(tmpDir, 'symlink.jsonl');
    fs.symlinkSync(fNormal, fSymlink);
    const files = [
      fNormal,
      fNormal, // duplicate path must be deduplicated cleanly
      fEof,
      ...fBoundaries,
      ...fPostTransitionFiles,
      fUtf16,
      fBigMatch,
      fDupKey,
      fNestedDupText,
      fNestedDupParts,
      fNestedDupRawCmd,
      fNestedDupPhase,
      fSurrogate,
      fPartsObject,
      fMissing,
      fSymlink,
    ];
    let fFifo: string | undefined;
    if (process.platform !== 'win32') {
      fFifo = path.join(tmpDir, 'fifo.jsonl');
      execFileSync('mkfifo', [fFifo]);
      files.push(fFifo);
    }

    const rustMap = await scanPrCommandsWithRust(files);
    expect(rustMap).not.toBeNull();

    // Exact parity on ok files (including valid unterminated EOF)
    for (const file of [fNormal, fEof, ...fBoundaries, fUtf16]) {
      const outcome = rustMap!.get(file);
      expect(outcome?.status).toBe('ok');
      const jsPrompts = await extractPrCommandPromptsStreaming(file);
      expect(outcome?.status === 'ok' ? outcome.prompts : []).toEqual(
        jsPrompts,
      );
    }
    expect(rustMap!.get(fEof)).toEqual({
      status: 'ok',
      prompts: ['/review 4001', '/verify-pr 4002'],
    });

    // Post-4MiB-transition boundary straddles must escalate to fallback and parse cleanly in JS
    for (const fp of fPostTransitionFiles) {
      expect(rustMap!.get(fp)).toEqual({ status: 'fallback' });
      expect(await extractPrCommandPromptsStreaming(fp)).toEqual([
        '/verify-pr 2501',
      ]);
    }

    // Fail-closed files escalate to fallback and JS streaming resolves them accurately
    for (const [file, expectedPrefix] of [
      [fBigMatch, '/review 3001'],
      [fDupKey, '/review 3002'],
      [fSurrogate, '/review 3003'],
      [fPartsObject, '/review 3004'],
    ] as const) {
      expect(rustMap!.get(file)).toEqual({ status: 'fallback' });
      const jsPrompts = await extractPrCommandPromptsStreaming(file);
      expect(jsPrompts).toHaveLength(1);
      expect(jsPrompts[0]!.startsWith(expectedPrefix)).toBe(true);
    }

    // Nested duplicate keys whose last occurrence is null escalate to fallback and yield [] in JS
    for (const fp of [
      fNestedDupText,
      fNestedDupParts,
      fNestedDupRawCmd,
      fNestedDupPhase,
    ]) {
      expect(rustMap!.get(fp)).toEqual({ status: 'fallback' });
      expect(await extractPrCommandPromptsStreaming(fp)).toEqual([]);
    }

    // Safety skips
    expect(rustMap!.get(fMissing)).toEqual({ status: 'skip' });
    expect(rustMap!.get(fSymlink)).toEqual({ status: 'skip' });
    if (fFifo) {
      expect(rustMap!.get(fFifo)).toEqual({ status: 'skip' });
    }
  });
});

describe('scanPrCommandsWithRust resilience (binary-independent)', () => {
  beforeEach(() => {
    resetPrCommandScannerForTesting();
    setPrCommandScannerBinaryResolverForTesting(
      () => '/fake/qwen-session-scan',
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    delete process.env['QWEN_DISABLE_RUST_PR_COMMAND_SCAN'];
    delete process.env['QWEN_DISABLE_RUST_SESSION_SCAN'];
    resetPrCommandScannerForTesting();
  });

  it('honors QWEN_DISABLE_RUST_PR_COMMAND_SCAN and QWEN_DISABLE_RUST_SESSION_SCAN', async () => {
    const spawnSpy = vi.fn();
    setPrCommandScannerSpawnForTesting(
      spawnSpy as unknown as PrCommandScannerSpawn,
    );

    process.env['QWEN_DISABLE_RUST_PR_COMMAND_SCAN'] = '1';
    expect(isRustPrCommandScanDisabled()).toBe(true);
    expect(await scanPrCommandsWithRust(['/tmp/a.jsonl'])).toBeNull();
    expect(spawnSpy).not.toHaveBeenCalled();

    delete process.env['QWEN_DISABLE_RUST_PR_COMMAND_SCAN'];
    process.env['QWEN_DISABLE_RUST_SESSION_SCAN'] = 'true';
    expect(isRustPrCommandScanDisabled()).toBe(true);
    expect(await scanPrCommandsWithRust(['/tmp/a.jsonl'])).toBeNull();
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it('kills a stalled helper on the 30s inactivity watchdog without retiring it and ignores empty-line resets', async () => {
    vi.useFakeTimers();
    const fake1 = makeFakeChild();
    const fake2 = makeFakeChild();
    const spawnSpy = vi
      .fn()
      .mockReturnValueOnce(fake1.child)
      .mockReturnValueOnce(fake2.child);
    setPrCommandScannerSpawnForTesting(
      spawnSpy as unknown as PrCommandScannerSpawn,
    );

    const p1 = scanPrCommandsWithRust(['/tmp/a.jsonl']);
    fake1.stdout.write('{"version":1,"type":"header"}\n');
    await vi.advanceTimersByTimeAsync(20_000);
    // Empty lines must NOT reset the inactivity timer
    fake1.stdout.write('\n\n\n');
    await vi.advanceTimersByTimeAsync(10_500);
    expect(await p1).toBeNull();
    expect(fake1.kill).toHaveBeenCalledWith('SIGKILL');
    // Raced exit code 2 after timeout must NOT retire the binary
    fake1.child.emit('close', 2, null);

    const p2 = scanPrCommandsWithRust(['/tmp/a.jsonl']);
    fake2.stdout.write('{"version":1,"type":"header"}\n');
    fake2.stdout.write(
      '{"type":"file","idx":0,"status":"ok","prompts":["/review 42"]}\n',
    );
    fake2.stdout.write('{"type":"done"}\n');
    fake2.stdout.end();
    fake2.child.emit('close', 0, null);
    const res2 = await p2;
    expect(res2?.get('/tmp/a.jsonl')).toEqual({
      status: 'ok',
      prompts: ['/review 42'],
    });
    expect(spawnSpy).toHaveBeenCalledTimes(2);
  });

  it('rejects protocol violations (bad order, duplicate idx, out-of-range idx, empty-line flood, malformed JSON) without retiring binary on raced close(2)', async () => {
    const badStreams = [
      '{"type":"file","idx":0,"status":"skip"}\n{"type":"done"}\n', // missing header
      '{"version":2,"type":"header"}\n{"type":"done"}\n', // wrong version
      '{"version":1,"type":"header"}\n{"version":1,"type":"header"}\n', // duplicate header
      '{"version":1,"type":"header"}\n{"type":"file","idx":0,"status":"skip"}\n{"type":"file","idx":0,"status":"skip"}\n', // duplicate idx
      '{"version":1,"type":"header"}\n{"type":"file","idx":1,"status":"skip"}\n', // out-of-range idx
      '{"version":1,"type":"header"}\n{"type":"done"}\n{"type":"file","idx":0,"status":"skip"}\n', // file after done
      '{"version":1,"type":"header"}\n{"type":"file","idx":0,"status":"ok","prompts":[123]}\n', // non-string prompt
      '{"version":1,"type":"header"}\nnot-json\n', // malformed json
      `${'\n'.repeat(1025)}`, // empty-line flood
    ];

    for (const payload of badStreams) {
      const fake = makeFakeChild();
      setPrCommandScannerSpawnForTesting(
        vi.fn(() => fake.child) as unknown as PrCommandScannerSpawn,
      );
      const p = scanPrCommandsWithRust(['/tmp/a.jsonl']);
      fake.stdout.write(payload);
      fake.stdout.end();
      fake.child.emit('close', 2, null);
      expect(await p).toBeNull();
      expect(fake.kill).toHaveBeenCalledWith('SIGKILL');
    }

    // Binary must still be active (none of the protocol errors retired it)
    const okFake = makeFakeChild();
    const okSpy = vi.fn(() => okFake.child);
    setPrCommandScannerSpawnForTesting(
      okSpy as unknown as PrCommandScannerSpawn,
    );
    const pOk = scanPrCommandsWithRust(['/tmp/a.jsonl']);
    okFake.stdout.write('{"version":1,"type":"header"}\n');
    okFake.stdout.write('{"type":"file","idx":0,"status":"skip"}\n');
    okFake.stdout.write('{"type":"done"}\n');
    okFake.stdout.end();
    okFake.child.emit('close', 0, null);
    expect((await pOk)?.get('/tmp/a.jsonl')).toEqual({ status: 'skip' });
    expect(okSpy).toHaveBeenCalledTimes(1);
  });

  it('resets the 30s inactivity watchdog on valid frames so slow streaming scans past 30s succeed', async () => {
    vi.useFakeTimers();
    const fake = makeFakeChild();
    setPrCommandScannerSpawnForTesting(
      vi.fn(() => fake.child) as unknown as PrCommandScannerSpawn,
    );

    const p = scanPrCommandsWithRust(['/tmp/a.jsonl']);
    fake.stdout.write('{"version":1,"type":"header"}\n');
    await vi.advanceTimersByTimeAsync(20_000);
    fake.stdout.write(
      '{"type":"file","idx":0,"status":"ok","prompts":["/review 42"]}\n',
    );
    await vi.advanceTimersByTimeAsync(20_000);
    fake.stdout.write('{"type":"done"}\n');
    fake.stdout.end();
    fake.child.emit('close', 0, null);

    const res = await p;
    expect(res?.get('/tmp/a.jsonl')).toEqual({
      status: 'ok',
      prompts: ['/review 42'],
    });
    expect(fake.kill).not.toHaveBeenCalled();
  });

  it('flushes an unterminated trailing done frame at stdout end', async () => {
    // The helper's last record can arrive without a trailing newline (partial
    // write, pipe closed early). Only the call site's stream.finish() turns that
    // text into a line; without it sawDone stays false and a valid scan of N
    // files resolves null, sending the caller back to the streaming JS path.
    const fake = makeFakeChild();
    setPrCommandScannerSpawnForTesting(
      vi.fn(() => fake.child) as unknown as PrCommandScannerSpawn,
    );

    const p = scanPrCommandsWithRust(['/tmp/a.jsonl']);
    fake.stdout.write('{"version":1,"type":"header"}\n');
    fake.stdout.write('{"type":"file","idx":0,"status":"skip"}\n');
    fake.stdout.write('{"type":"done"}');
    const ended = new Promise<void>((resolve) =>
      fake.stdout.once('end', () => resolve()),
    );
    fake.stdout.end();
    await ended;
    fake.child.emit('close', 0, null);

    const res = await p;
    expect(res?.get('/tmp/a.jsonl')).toEqual({ status: 'skip' });
    expect(fake.kill).not.toHaveBeenCalled();
  });

  it('writes deduplicated, newline-filtered paths to stdin with EOF and tolerates stdin EPIPE errors', async () => {
    const fake = makeFakeChild();
    const stdinChunks: Buffer[] = [];
    fake.stdin.on('data', (c: Buffer) => stdinChunks.push(c));
    setPrCommandScannerSpawnForTesting(
      vi.fn(() => fake.child) as unknown as PrCommandScannerSpawn,
    );

    const p = scanPrCommandsWithRust([
      '/tmp/a.jsonl',
      '/tmp/a.jsonl',
      '/tmp/bad\npath.jsonl',
      '/tmp/bad\rpath.jsonl',
      '/tmp/b.jsonl',
    ]);
    // Must swallow EPIPE emitted on child.stdin without throwing synchronously or aborting a healthy scan
    fake.stdin.emit(
      'error',
      Object.assign(new Error('broken pipe'), { code: 'EPIPE' }),
    );
    fake.stdout.write('{"version":1,"type":"header"}\n');
    fake.stdout.write('{"type":"file","idx":0,"status":"skip"}\n');
    fake.stdout.write(
      '{"type":"file","idx":1,"status":"ok","prompts":["/review 9"]}\n',
    );
    fake.stdout.write('{"type":"done"}\n');
    fake.stdout.end();
    fake.child.emit('close', 0, null);

    const res = await p;
    expect(Buffer.concat(stdinChunks).toString('utf8')).toBe(
      '/tmp/a.jsonl\n/tmp/b.jsonl\n',
    );
    expect(fake.stdin.writableEnded).toBe(true);
    expect(res?.get('/tmp/a.jsonl')).toEqual({ status: 'skip' });
    expect(res?.get('/tmp/b.jsonl')).toEqual({
      status: 'ok',
      prompts: ['/review 9'],
    });
  });

  it('retires binary on all permanent spawn errors (ENOENT/EACCES/ENOEXEC/EPERM) and exit codes (2/126/127), but preserves binary on transient EAGAIN and exit code 1', async () => {
    // Transient EAGAIN -> does NOT retire
    const fakeTransient = makeFakeChild();
    const spawnSpy = vi.fn().mockReturnValueOnce(fakeTransient.child);
    setPrCommandScannerSpawnForTesting(
      spawnSpy as unknown as PrCommandScannerSpawn,
    );
    const p1 = scanPrCommandsWithRust(['/tmp/a.jsonl']);
    const eagain = Object.assign(new Error('resource unavailable'), {
      code: 'EAGAIN',
    });
    fakeTransient.child.emit('error', eagain);
    expect(await p1).toBeNull();

    // Transient exit code 1 -> does NOT retire
    const fakeExit1 = makeFakeChild();
    spawnSpy.mockReturnValueOnce(fakeExit1.child);
    const p2 = scanPrCommandsWithRust(['/tmp/a.jsonl']);
    fakeExit1.stdout.end();
    fakeExit1.child.emit('close', 1, null);
    expect(await p2).toBeNull();
    expect(spawnSpy).toHaveBeenCalledTimes(2);

    // Every permanent spawn error code must retire the binary
    for (const code of ['ENOENT', 'EACCES', 'ENOEXEC', 'EPERM'] as const) {
      resetPrCommandScannerForTesting();
      setPrCommandScannerBinaryResolverForTesting(
        () => '/fake/qwen-session-scan',
      );
      const fake = makeFakeChild();
      const spy = vi.fn().mockReturnValueOnce(fake.child);
      setPrCommandScannerSpawnForTesting(
        spy as unknown as PrCommandScannerSpawn,
      );
      const p = scanPrCommandsWithRust(['/tmp/a.jsonl']);
      fake.child.emit('error', Object.assign(new Error(code), { code }));
      expect(await p).toBeNull();
      expect(await scanPrCommandsWithRust(['/tmp/a.jsonl'])).toBeNull();
      expect(spy).toHaveBeenCalledTimes(1);
    }

    // Every permanent exit code (2, 126, 127) must retire the binary
    for (const exitCode of [2, 126, 127] as const) {
      resetPrCommandScannerForTesting();
      setPrCommandScannerBinaryResolverForTesting(
        () => '/fake/qwen-session-scan',
      );
      const fake = makeFakeChild();
      const spy = vi.fn().mockReturnValueOnce(fake.child);
      setPrCommandScannerSpawnForTesting(
        spy as unknown as PrCommandScannerSpawn,
      );
      const p = scanPrCommandsWithRust(['/tmp/a.jsonl']);
      fake.stderr.write(`exit ${exitCode}\n`);
      fake.stdout.end();
      fake.child.emit('close', exitCode, null);
      expect(await p).toBeNull();
      expect(await scanPrCommandsWithRust(['/tmp/a.jsonl'])).toBeNull();
      expect(spy).toHaveBeenCalledTimes(1);
    }
  });

  it('parses NDJSON frames containing raw U+2028 / U+2029 without splitting lines', async () => {
    const fake = makeFakeChild();
    setPrCommandScannerSpawnForTesting(
      vi.fn(() => fake.child) as unknown as PrCommandScannerSpawn,
    );
    const p = scanPrCommandsWithRust(['/tmp/u2028.jsonl']);
    fake.stdout.write('{"version":1,"type":"header"}\n');
    fake.stdout.write(
      '{"type":"file","idx":0,"status":"ok","prompts":["/review 77\u2028and\u2029more"]}\n',
    );
    fake.stdout.write('{"type":"done"}\n');
    fake.stdout.end();
    fake.child.emit('close', 0, null);

    const res = await p;
    expect(res?.get('/tmp/u2028.jsonl')).toEqual({
      status: 'ok',
      prompts: ['/review 77\u2028and\u2029more'],
    });
  });

  it('preserves multi-byte UTF-8 characters split across stdout Buffer chunks and frames split across chunks', async () => {
    const fake = makeFakeChild();
    setPrCommandScannerSpawnForTesting(
      vi.fn(() => fake.child) as unknown as PrCommandScannerSpawn,
    );
    const p = scanPrCommandsWithRust(['/tmp/split-utf8.jsonl', '/tmp/b.jsonl']);
    const frame0 = Buffer.from(
      '{"type":"file","idx":0,"status":"ok","prompts":["/review 77🚀"]}\n',
      'utf8',
    );
    const emojiIdx = frame0.indexOf(Buffer.from('🚀', 'utf8'));
    expect(emojiIdx).toBeGreaterThan(0);
    const frame1 = Buffer.from(
      '{"type":"file","idx":1,"status":"ok","prompts":["/verify-pr 88"]}\n',
      'utf8',
    );

    fake.stdout.write(Buffer.from('{"version":1,"type":"header"}\n', 'utf8'));
    // Split right in the middle of the 4-byte UTF-8 emoji
    fake.stdout.write(frame0.subarray(0, emojiIdx + 2));
    fake.stdout.write(
      Buffer.concat([frame0.subarray(emojiIdx + 2), frame1.subarray(0, 12)]),
    );
    fake.stdout.write(frame1.subarray(12));
    fake.stdout.write(Buffer.from('{"type":"done"}\n', 'utf8'));
    fake.stdout.end();
    fake.child.emit('close', 0, null);

    const res = await p;
    expect(res?.get('/tmp/split-utf8.jsonl')).toEqual({
      status: 'ok',
      prompts: ['/review 77🚀'],
    });
    expect(res?.get('/tmp/b.jsonl')).toEqual({
      status: 'ok',
      prompts: ['/verify-pr 88'],
    });
  });

  it('aborts and kills the helper when an unterminated stdout frame exceeds 64 MiB (both ASCII and 3-byte CJK) without retiring it', async () => {
    // Gate with fake timers so the 30s inactivity watchdog cannot masquerade as the byte cap
    vi.useFakeTimers();

    // 1. ASCII payload: 9 * 8 MiB = 72 MiB > 64 MiB
    const fakeAscii = makeFakeChild();
    // 2. 3-byte CJK payload: 8 * 9 MiB = 72 MiB bytes (only 24M UTF-16 chars < 64M chars,
    //    so a char-counting guard would NOT trip, whereas the byte ceiling DOES trip)
    const fakeCjk = makeFakeChild();
    const okFake = makeFakeChild();
    const spawnSpy = vi
      .fn()
      .mockReturnValueOnce(fakeAscii.child)
      .mockReturnValueOnce(fakeCjk.child)
      .mockReturnValueOnce(okFake.child);
    setPrCommandScannerSpawnForTesting(
      spawnSpy as unknown as PrCommandScannerSpawn,
    );

    const pAscii = scanPrCommandsWithRust(['/tmp/giant-ascii.jsonl']);
    fakeAscii.stdout.write('{"version":1,"type":"header"}\n');
    const ascii8MiB = Buffer.alloc(8 * 1024 * 1024, 'a');
    for (let i = 0; i < 9; i++) {
      fakeAscii.stdout.write(ascii8MiB);
    }
    expect(await pAscii).toBeNull();
    expect(fakeAscii.kill).toHaveBeenCalledWith('SIGKILL');
    fakeAscii.stdout.end();
    fakeAscii.child.emit('close', 2, null);

    const pCjk = scanPrCommandsWithRust(['/tmp/giant-cjk.jsonl']);
    fakeCjk.stdout.write('{"version":1,"type":"header"}\n');
    const cjk9MiB = Buffer.from('中'.repeat(3 * 1024 * 1024), 'utf8'); // 9 MiB UTF-8, 3M UTF-16 chars
    for (let i = 0; i < 8; i++) {
      fakeCjk.stdout.write(cjk9MiB);
    }
    expect(await pCjk).toBeNull();
    expect(fakeCjk.kill).toHaveBeenCalledWith('SIGKILL');
    fakeCjk.stdout.end();
    fakeCjk.child.emit('close', 2, null);

    // Overflow must not retire the binary
    const pOk = scanPrCommandsWithRust(['/tmp/giant-frame.jsonl']);
    okFake.stdout.write('{"version":1,"type":"header"}\n');
    okFake.stdout.write('{"type":"file","idx":0,"status":"skip"}\n');
    okFake.stdout.write('{"type":"done"}\n');
    okFake.stdout.end();
    okFake.child.emit('close', 0, null);
    expect((await pOk)?.get('/tmp/giant-frame.jsonl')).toEqual({
      status: 'skip',
    });
    expect(spawnSpy).toHaveBeenCalledTimes(3);
  });
});
