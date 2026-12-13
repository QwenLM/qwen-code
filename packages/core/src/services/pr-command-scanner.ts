/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { constants as bufferConstants } from 'node:buffer';
import { spawn } from 'node:child_process';
import { constants as fsConstants, promises as fs } from 'node:fs';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  MAX_EMPTY_STDOUT_LINES,
  SESSION_SCAN_INACTIVITY_TIMEOUT_MS,
  createSessionScanInactivityWatchdog,
  isRustSessionScanDisabled,
  recordSessionScannerOutcome,
  resolveSessionScanner,
} from './session-scanner.js';
import {
  isSessionScannerWorkerEnabled,
  runSessionScannerWorker,
} from './session-scanner-worker.js';

const MAX_STDOUT_LINE_BYTES = 64 * 1024 * 1024;
/**
 * Longest prompt scanned for `/review` or `/verify-pr` commands (UTF-16 code
 * units). Consumed by `session-pr-backfill.ts` and mirrored by
 * `PR_COMMAND_MAX_UTF16_LEN` in `vendor/session-scan/src/pr_commands.rs`.
 */
export const PR_COMMAND_MAX_LENGTH = 16 * 1024;
const PR_COMMAND_PREFIX_RE = /^\s*\/(?:review|verify-pr)/;

export const STREAM_CHUNK_BYTES = 256 * 1024;
// Match V8's string ceiling (~512 MiB) per individual line so any single line
// that `fs.readFile(..., 'utf8')` could decode is also decoded here, while
// multi-hundred-MB files made of normal lines still run in O(chunk) memory.
const MAX_JS_LINE_BYTES = bufferConstants.MAX_STRING_LENGTH;
const REVIEW_MARKER = Buffer.from('/review', 'utf8');
const VERIFY_MARKER = Buffer.from('/verify-pr', 'utf8');
const TAIL_OVERLAP = VERIFY_MARKER.length;

const PERMANENT_SPAWN_ERROR_CODES = new Set([
  'ENOENT',
  'EACCES',
  'ENOEXEC',
  'EPERM',
]);

const debugLogger = createDebugLogger('PR_COMMAND_SCANNER');

const failedPrCommandBinaryPaths = new Set<string>();

function retirePrCommandBinary(binary: string, reason: string): void {
  if (failedPrCommandBinaryPaths.has(binary)) return;
  failedPrCommandBinaryPaths.add(binary);
  debugLogger.warn(
    `Retiring Rust pr-command-scanner helper ${binary} (${reason}); falling back to JS.`,
  );
}

export type PrCommandScannerSpawn = typeof spawn;
let spawnImpl: PrCommandScannerSpawn = spawn;
let resolveBinaryImpl: () => string | undefined = resolveSessionScanner;

export function setPrCommandScannerSpawnForTesting(
  fn: PrCommandScannerSpawn | undefined,
): void {
  spawnImpl = fn ?? spawn;
}

export function setPrCommandScannerBinaryResolverForTesting(
  fn: (() => string | undefined) | undefined,
): void {
  resolveBinaryImpl = fn ?? resolveSessionScanner;
}

export function resetPrCommandScannerForTesting(): void {
  failedPrCommandBinaryPaths.clear();
  spawnImpl = spawn;
  resolveBinaryImpl = resolveSessionScanner;
}

export function isRustPrCommandScanDisabled(): boolean {
  if (isRustSessionScanDisabled()) return true;
  const value = process.env['QWEN_DISABLE_RUST_PR_COMMAND_SCAN']?.trim();
  return value === '1' || value?.toLowerCase() === 'true';
}

function resolvePrCommandScannerBinary(): string | null {
  if (isRustPrCommandScanDisabled()) return null;
  const binary = resolveBinaryImpl();
  if (!binary || failedPrCommandBinaryPaths.has(binary)) return null;
  return binary;
}

export type RustPrCommandFileOutcome =
  | { readonly status: 'ok'; readonly prompts: readonly string[] }
  | { readonly status: 'skip' }
  | { readonly status: 'fallback' };

/**
 * Batch-extracts candidate `/review` and `/verify-pr` command prompts from a
 * set of transcript `.jsonl` paths via the bundled Rust `qwen-session-scan`
 * helper (`scan-pr-commands --files-stdin`).
 *
 * Returns `null` when the helper is disabled, unavailable, times out, or
 * violates the NDJSON protocol so callers fall back to streaming JS.
 * Individual entries may return `{ status: 'fallback' }` (e.g. >4 MiB matching
 * line, lone surrogate, duplicate JSON keys) for per-file JS fallback.
 */
export async function scanPrCommandsWithRust(
  filePaths: readonly string[],
): Promise<Map<string, RustPrCommandFileOutcome> | null> {
  if (filePaths.length === 0) return null;
  const binary = resolvePrCommandScannerBinary();
  if (!binary) return null;

  const eligible: string[] = [];
  const seen = new Set<string>();
  for (const filePath of filePaths) {
    if (
      !filePath ||
      filePath.includes('\n') ||
      filePath.includes('\r') ||
      seen.has(filePath)
    ) {
      continue;
    }
    seen.add(filePath);
    eligible.push(filePath);
  }
  if (eligible.length === 0) return null;

  if (spawnImpl === spawn && isSessionScannerWorkerEnabled()) {
    const workerResults = new Map<string, RustPrCommandFileOutcome>();
    let sawHeader = false;
    let sawDone = false;
    let emptyLineCount = 0;
    let protocolError = false;
    let pendingLine = '';
    const abortController = new AbortController();

    const handleWorkerLine = (rawLine: string): void => {
      if (protocolError) return;
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (!line) {
        emptyLineCount += 1;
        if (emptyLineCount > MAX_EMPTY_STDOUT_LINES) {
          protocolError = true;
          abortController.abort();
        }
        return;
      }
      if (Buffer.byteLength(line, 'utf8') > MAX_STDOUT_LINE_BYTES) {
        protocolError = true;
        abortController.abort();
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        protocolError = true;
        abortController.abort();
        return;
      }
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        protocolError = true;
        abortController.abort();
        return;
      }
      const obj = parsed as Record<string, unknown>;
      const type = obj['type'];
      if (type === 'header') {
        if (sawHeader || sawDone || obj['version'] !== 1) {
          protocolError = true;
          abortController.abort();
          return;
        }
        sawHeader = true;
        return;
      }
      if (type === 'done') {
        if (!sawHeader || sawDone) {
          protocolError = true;
          abortController.abort();
          return;
        }
        sawDone = true;
        return;
      }
      if (type === 'file') {
        if (!sawHeader || sawDone) {
          protocolError = true;
          abortController.abort();
          return;
        }
        const idx = obj['idx'];
        if (
          typeof idx !== 'number' ||
          !Number.isInteger(idx) ||
          idx < 0 ||
          idx >= eligible.length
        ) {
          protocolError = true;
          abortController.abort();
          return;
        }
        const filePath = eligible[idx]!;
        if (workerResults.has(filePath)) {
          protocolError = true;
          abortController.abort();
          return;
        }
        const status = obj['status'];
        if (status === 'skip' || status === 'fallback') {
          workerResults.set(filePath, { status });
          return;
        }
        if (status === 'ok') {
          const prompts = obj['prompts'];
          if (
            !Array.isArray(prompts) ||
            !prompts.every((item) => typeof item === 'string')
          ) {
            protocolError = true;
            abortController.abort();
            return;
          }
          workerResults.set(filePath, { status: 'ok', prompts });
          return;
        }
      }
      protocolError = true;
      abortController.abort();
    };

    const workerResult = await runSessionScannerWorker({
      binaryPath: binary,
      op: 'scan-pr-commands',
      args: ['--files-stdin'],
      stdin: `${eligible.join('\n')}\n`,
      stream: true,
      timeoutMs: SESSION_SCAN_INACTIVITY_TIMEOUT_MS,
      signal: abortController.signal,
      onChunk: (text) => {
        if (protocolError) return;
        let offset = 0;
        while (offset < text.length && !protocolError) {
          const nl = text.indexOf('\n', offset);
          if (nl === -1) {
            pendingLine += text.slice(offset);
            if (
              Buffer.byteLength(pendingLine, 'utf8') > MAX_STDOUT_LINE_BYTES
            ) {
              protocolError = true;
              abortController.abort();
            }
            return;
          }
          const segment = text.slice(offset, nl);
          const full = pendingLine ? pendingLine + segment : segment;
          pendingLine = '';
          handleWorkerLine(full);
          offset = nl + 1;
        }
      },
    });
    if (!protocolError && pendingLine) {
      handleWorkerLine(pendingLine);
      pendingLine = '';
    }
    if (workerResult.kind === 'ok' && !protocolError && sawHeader && sawDone) {
      recordSessionScannerOutcome(binary, 'healthy');
      return workerResults;
    }
    if (workerResult.kind === 'error') {
      if (workerResult.exitCode === 2) {
        retirePrCommandBinary(binary, `exit code 2: ${workerResult.message}`);
      }
      recordSessionScannerOutcome(binary, 'healthy');
      return null;
    }
    if (workerResult.kind === 'fallback' && workerResult.reason === 'timeout') {
      recordSessionScannerOutcome(binary, 'healthy');
      return null;
    }
    // Worker unavailable / busy / crashed / oversized: fall back to one-shot.
  }

  return new Promise<Map<string, RustPrCommandFileOutcome> | null>(
    (resolve) => {
      let settled = false;
      const results = new Map<string, RustPrCommandFileOutcome>();
      let sawHeader = false;
      let sawDone = false;
      let emptyLineCount = 0;
      let protocolError = false;
      let timedOut = false;

      const child = spawnImpl(binary, ['scan-pr-commands', '--files-stdin'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });

      const stderrChunks: string[] = [];
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        if (stderrChunks.length < 8) stderrChunks.push(chunk);
      });

      const watchdog = createSessionScanInactivityWatchdog(
        'scan-pr-commands',
        child,
        () => {
          timedOut = true;
          recordSessionScannerOutcome(binary, 'healthy');
          const stderrText = stderrChunks.join('').trim();
          if (stderrText) {
            debugLogger.debug(
              `Rust scan-pr-commands timeout stderr: ${stderrText}`,
            );
          }
          finish(null);
        },
        debugLogger,
      );

      const finish = (
        value: Map<string, RustPrCommandFileOutcome> | null,
      ): void => {
        if (settled) return;
        settled = true;
        watchdog.clear();
        resolve(value);
      };

      const failProtocol = (reason: string): void => {
        if (protocolError || settled) return;
        protocolError = true;
        recordSessionScannerOutcome(binary, 'healthy');
        const stderrText = stderrChunks.join('').trim();
        debugLogger.debug(
          `Rust scan-pr-commands protocol abort (${reason})${stderrText ? `: ${stderrText}` : ''}; falling back to JS.`,
        );
        child.kill('SIGKILL');
        finish(null);
      };

      child.stdin?.on('error', () => {
        // Child may exit early before consuming stdin; close handler decides outcome.
      });
      child.stdin?.end(`${eligible.join('\n')}\n`);

      const handleLine = (rawLine: string): void => {
        if (settled || protocolError) return;
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        if (!line) {
          emptyLineCount += 1;
          if (emptyLineCount > MAX_EMPTY_STDOUT_LINES) {
            failProtocol('empty-line flood');
          }
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          failProtocol('malformed JSON frame');
          return;
        }
        if (
          typeof parsed !== 'object' ||
          parsed === null ||
          Array.isArray(parsed)
        ) {
          failProtocol('non-object frame');
          return;
        }
        const obj = parsed as Record<string, unknown>;
        const type = obj['type'];
        if (type === 'header') {
          if (sawHeader || sawDone || obj['version'] !== 1) {
            failProtocol('invalid header frame');
            return;
          }
          sawHeader = true;
          watchdog.reset();
          return;
        }
        if (type === 'done') {
          if (!sawHeader || sawDone) {
            failProtocol('unexpected done frame');
            return;
          }
          sawDone = true;
          watchdog.reset();
          return;
        }
        if (type === 'file') {
          if (!sawHeader || sawDone) {
            failProtocol('file frame outside header..done');
            return;
          }
          const idx = obj['idx'];
          if (
            typeof idx !== 'number' ||
            !Number.isInteger(idx) ||
            idx < 0 ||
            idx >= eligible.length
          ) {
            failProtocol('out-of-range file idx');
            return;
          }
          const filePath = eligible[idx]!;
          if (results.has(filePath)) {
            failProtocol('duplicate file idx');
            return;
          }
          const status = obj['status'];
          if (status === 'skip' || status === 'fallback') {
            results.set(filePath, { status });
            watchdog.reset();
            return;
          }
          if (status === 'ok') {
            const prompts = obj['prompts'];
            if (
              !Array.isArray(prompts) ||
              !prompts.every((item) => typeof item === 'string')
            ) {
              failProtocol('invalid prompts array');
              return;
            }
            results.set(filePath, { status: 'ok', prompts });
            watchdog.reset();
            return;
          }
          failProtocol('unknown file status');
          return;
        }
        failProtocol('unknown frame type');
      };

      // Split raw UTF-8 Buffer chunks strictly on 0x0A (`\n`) rather than
      // `readline.createInterface` so raw U+2028 / U+2029 cannot bisect a
      // frame, multi-byte UTF-8 split across chunks decodes intact, frame
      // assembly stays O(n), and `MAX_STDOUT_LINE_BYTES` enforces a true byte
      // ceiling across ASCII and multi-byte text alike.
      let sawStdout = false;
      let pendingLineChunks: Buffer[] = [];
      let pendingLineBytes = 0;
      child.stdout?.on('data', (rawChunk: Buffer | string) => {
        if (settled || protocolError) return;
        if (rawChunk.length > 0) sawStdout = true;
        const chunk = Buffer.isBuffer(rawChunk)
          ? rawChunk
          : Buffer.from(rawChunk, 'utf8');
        let start = 0;
        let nl = chunk.indexOf(0x0a, start);
        while (nl !== -1) {
          const seg = chunk.subarray(start, nl);
          if (pendingLineChunks.length === 0) {
            if (seg.length > MAX_STDOUT_LINE_BYTES) {
              failProtocol('stdout frame exceeded byte cap');
              return;
            }
            handleLine(seg.toString('utf8'));
          } else {
            const totalBytes = pendingLineBytes + seg.length;
            if (totalBytes > MAX_STDOUT_LINE_BYTES) {
              failProtocol('stdout frame exceeded byte cap');
              return;
            }
            pendingLineChunks.push(Buffer.from(seg));
            const full = Buffer.concat(pendingLineChunks, totalBytes);
            pendingLineChunks = [];
            pendingLineBytes = 0;
            handleLine(full.toString('utf8'));
          }
          if (settled || protocolError) return;
          start = nl + 1;
          nl = chunk.indexOf(0x0a, start);
        }
        if (start < chunk.length) {
          const rem = chunk.subarray(start);
          if (pendingLineBytes + rem.length > MAX_STDOUT_LINE_BYTES) {
            failProtocol('unterminated stdout frame exceeded byte cap');
            return;
          }
          pendingLineChunks.push(Buffer.from(rem));
          pendingLineBytes += rem.length;
        }
      });
      child.stdout?.on('end', () => {
        if (settled || protocolError) return;
        if (pendingLineBytes > 0) {
          const full = Buffer.concat(pendingLineChunks, pendingLineBytes);
          pendingLineChunks = [];
          pendingLineBytes = 0;
          handleLine(full.toString('utf8'));
        }
      });

      child.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code && PERMANENT_SPAWN_ERROR_CODES.has(err.code)) {
          retirePrCommandBinary(binary, `spawn error ${err.code}`);
        } else {
          debugLogger.debug(
            `Rust scan-pr-commands spawn error: ${err.message}`,
          );
        }
        recordSessionScannerOutcome(binary, 'healthy');
        finish(null);
      });

      child.on('close', (code, signal) => {
        if (settled || timedOut || protocolError) {
          finish(null);
          return;
        }
        if (code === 2 || code === 126 || code === 127) {
          retirePrCommandBinary(
            binary,
            `exit code ${code}${stderrChunks.length ? `: ${stderrChunks.join('').trim()}` : ''}`,
          );
          recordSessionScannerOutcome(binary, 'healthy');
          finish(null);
          return;
        }
        if (code !== 0 || signal !== null || !sawHeader || !sawDone) {
          if (signal === 'SIGKILL' && !sawStdout) {
            recordSessionScannerOutcome(
              binary,
              'sigkill-empty',
              'scan-pr-commands',
            );
          } else {
            recordSessionScannerOutcome(binary, 'healthy');
          }
          debugLogger.debug(
            `Rust scan-pr-commands fallback (code=${code}, signal=${signal}, done=${sawDone})`,
          );
          finish(null);
          return;
        }
        recordSessionScannerOutcome(binary, 'healthy');
        finish(results);
      });
    },
  );
}

// ---------- Streaming JS fallback ----------

export function extractPrCommandPromptFromLine(
  line: string,
): string | undefined {
  if (!line.includes('/review') && !line.includes('/verify-pr')) {
    return undefined;
  }
  let record: {
    type?: string;
    subtype?: string;
    systemPayload?: { phase?: string; rawCommand?: string };
    message?: {
      parts?: Array<{ text?: string; functionResponse?: unknown }>;
    };
  };
  try {
    record = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!record || typeof record !== 'object') return undefined;
  let prompt: string | undefined;
  if (
    record.type === 'system' &&
    record.subtype === 'slash_command' &&
    record.systemPayload?.phase === 'invocation' &&
    typeof record.systemPayload.rawCommand === 'string'
  ) {
    prompt = record.systemPayload.rawCommand;
  } else if (record.type === 'user') {
    const firstPart = record.message?.parts?.[0];
    if (typeof firstPart?.text === 'string' && !firstPart.functionResponse) {
      prompt = firstPart.text;
    }
  }
  if (
    prompt === undefined ||
    prompt.length > PR_COMMAND_MAX_LENGTH ||
    !PR_COMMAND_PREFIX_RE.test(prompt)
  ) {
    return undefined;
  }
  return prompt;
}

function bufferHasPrMarker(buf: Buffer): boolean {
  return buf.includes(REVIEW_MARKER) || buf.includes(VERIFY_MARKER);
}

function boundaryHasPrMarker(prevTail: Buffer, next: Buffer): boolean {
  if (prevTail.length === 0 || next.length === 0) return false;
  const pSlice =
    prevTail.length > TAIL_OVERLAP
      ? prevTail.subarray(prevTail.length - TAIL_OVERLAP)
      : prevTail;
  const nSlice =
    next.length > TAIL_OVERLAP ? next.subarray(0, TAIL_OVERLAP) : next;
  return bufferHasPrMarker(Buffer.concat([pSlice, nSlice]));
}

function nextTailOverlap(prev: Buffer, seg: Buffer): Buffer {
  if (seg.length >= TAIL_OVERLAP) {
    return Buffer.from(seg.subarray(seg.length - TAIL_OVERLAP));
  }
  if (prev.length === 0) {
    return Buffer.from(seg);
  }
  const needFromPrev = Math.min(prev.length, TAIL_OVERLAP - seg.length);
  return Buffer.concat([prev.subarray(prev.length - needFromPrev), seg]);
}

/**
 * Streaming 256 KiB JS fallback for extracting candidate `/review` and
 * `/verify-pr` command prompts from a transcript `.jsonl` file.
 *
 * Avoids whole-file `fs.readFile(..., 'utf8')`, so transcripts larger than
 * V8's 512 MiB string ceiling succeed in bounded memory without blocking the
 * event loop. Refuses symlinks and non-regular files (e.g. FIFOs) to match
 * the Rust helper's safety contract.
 */
export async function extractPrCommandPromptsStreaming(
  filePath: string,
): Promise<string[]> {
  let lmeta: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    lmeta = await fs.lstat(filePath);
  } catch {
    return [];
  }
  if (lmeta.isSymbolicLink() || !lmeta.isFile()) {
    debugLogger.debug(
      `Skipped non-regular or symlinked PR command transcript: ${filePath}`,
    );
    return [];
  }

  let handle: fs.FileHandle;
  try {
    const flags =
      fsConstants.O_RDONLY |
      (fsConstants.O_NOFOLLOW ?? 0) |
      (fsConstants.O_NONBLOCK ?? 0);
    handle = await fs.open(filePath, flags);
  } catch {
    return [];
  }

  const prompts: string[] = [];
  try {
    const fmeta = await handle.stat();
    if (
      !fmeta.isFile() ||
      (process.platform !== 'win32' &&
        (fmeta.dev !== lmeta.dev || fmeta.ino !== lmeta.ino))
    ) {
      return [];
    }

    const readBuf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let pendingChunks: Buffer[] = [];
    let pendingBytes = 0;
    let pendingHasMarker = false;
    let discardingLongLine = false;
    let discardedLineHasMarker = false;
    let discardedLineBytes = 0;
    let tailOverlap: Buffer = Buffer.alloc(0);

    const warnOversizedLine = (bytes: number): void => {
      debugLogger.warn(
        `Skipped oversized PR command transcript line (${bytes} bytes > ${MAX_JS_LINE_BYTES}) in ${filePath}.`,
      );
    };

    const processLineBuffer = (buf: Buffer): void => {
      if (!bufferHasPrMarker(buf)) return;
      let lineStr: string;
      try {
        lineStr = buf.toString('utf8');
      } catch {
        warnOversizedLine(buf.length);
        return;
      }
      const prompt = extractPrCommandPromptFromLine(lineStr);
      if (prompt !== undefined) {
        prompts.push(prompt);
      }
    };

    for (;;) {
      const { bytesRead } = await handle.read(readBuf, 0, readBuf.length, null);
      if (bytesRead === 0) break;
      const chunk = readBuf.subarray(0, bytesRead);

      const chunkMayMatch =
        bufferHasPrMarker(chunk) || boundaryHasPrMarker(tailOverlap, chunk);
      if (!chunkMayMatch && (discardingLongLine || !pendingHasMarker)) {
        const lastNl = chunk.lastIndexOf(0x0a);
        if (lastNl !== -1) {
          if (discardingLongLine && discardedLineHasMarker) {
            const firstNl = chunk.indexOf(0x0a);
            warnOversizedLine(
              discardedLineBytes + (firstNl === -1 ? 0 : firstNl),
            );
          }
          discardingLongLine = false;
          discardedLineHasMarker = false;
          discardedLineBytes = 0;
          pendingChunks = [];
          pendingBytes = 0;
          pendingHasMarker = false;
          const rem = chunk.subarray(lastNl + 1);
          if (rem.length > 0) {
            pendingChunks.push(Buffer.from(rem));
            pendingBytes = rem.length;
            tailOverlap = nextTailOverlap(Buffer.alloc(0), rem);
          } else {
            tailOverlap = Buffer.alloc(0);
          }
          continue;
        }
      }

      let start = 0;
      while (start < chunk.length) {
        const nl = chunk.indexOf(0x0a, start);
        if (nl !== -1) {
          const seg = chunk.subarray(start, nl);
          if (discardingLongLine) {
            if (
              discardedLineHasMarker ||
              bufferHasPrMarker(seg) ||
              boundaryHasPrMarker(tailOverlap, seg)
            ) {
              warnOversizedLine(discardedLineBytes + seg.length);
            }
            discardingLongLine = false;
            discardedLineHasMarker = false;
            discardedLineBytes = 0;
            tailOverlap = Buffer.alloc(0);
          } else if (pendingChunks.length === 0) {
            processLineBuffer(seg);
          } else {
            const totalLineBytes = pendingBytes + seg.length;
            const lineHasMarker =
              pendingHasMarker ||
              bufferHasPrMarker(seg) ||
              boundaryHasPrMarker(tailOverlap, seg);
            if (totalLineBytes <= MAX_JS_LINE_BYTES) {
              if (lineHasMarker) {
                pendingChunks.push(Buffer.from(seg));
                processLineBuffer(Buffer.concat(pendingChunks, totalLineBytes));
              }
            } else if (lineHasMarker) {
              warnOversizedLine(totalLineBytes);
            }
            pendingChunks = [];
            pendingBytes = 0;
            pendingHasMarker = false;
            tailOverlap = Buffer.alloc(0);
          }
          start = nl + 1;
        } else {
          const seg = chunk.subarray(start);
          if (discardingLongLine) {
            if (
              !discardedLineHasMarker &&
              (bufferHasPrMarker(seg) || boundaryHasPrMarker(tailOverlap, seg))
            ) {
              discardedLineHasMarker = true;
            }
            discardedLineBytes += seg.length;
            tailOverlap = nextTailOverlap(tailOverlap, seg);
          } else if (pendingBytes + seg.length > MAX_JS_LINE_BYTES) {
            discardedLineHasMarker =
              pendingHasMarker ||
              bufferHasPrMarker(seg) ||
              boundaryHasPrMarker(tailOverlap, seg);
            discardedLineBytes = pendingBytes + seg.length;
            pendingChunks = [];
            pendingBytes = 0;
            pendingHasMarker = false;
            discardingLongLine = true;
            tailOverlap = nextTailOverlap(tailOverlap, seg);
          } else {
            if (
              !pendingHasMarker &&
              (bufferHasPrMarker(seg) || boundaryHasPrMarker(tailOverlap, seg))
            ) {
              pendingHasMarker = true;
            }
            pendingChunks.push(Buffer.from(seg));
            pendingBytes += seg.length;
            tailOverlap = nextTailOverlap(tailOverlap, seg);
          }
          break;
        }
      }
    }

    if (discardingLongLine && discardedLineHasMarker) {
      warnOversizedLine(discardedLineBytes);
    } else if (
      !discardingLongLine &&
      pendingChunks.length > 0 &&
      pendingHasMarker
    ) {
      processLineBuffer(Buffer.concat(pendingChunks, pendingBytes));
    }
    return prompts;
  } catch {
    return [];
  } finally {
    await handle.close().catch(() => {});
  }
}
