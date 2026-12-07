/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import * as fs from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  isRustSessionScanDisabled,
  resolveSessionScanner,
} from './session-scanner.js';

const PR_COMMAND_SCAN_INACTIVITY_TIMEOUT_MS = 30_000;
const MAX_EMPTY_STDOUT_LINES = 1024;
const MAX_STDOUT_LINE_CHARS = 64 * 1024 * 1024;
const PR_COMMAND_MAX_LENGTH = 16 * 1024;
const PR_COMMAND_PREFIX_RE = /^\s*\/(?:review|verify-pr)/;

const STREAM_CHUNK_BYTES = 256 * 1024;
const MAX_JS_LINE_BYTES = 64 * 1024 * 1024;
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

function createInactivityWatchdog(
  child: ReturnType<PrCommandScannerSpawn>,
  onTimeout: () => void,
): { reset: () => void; clear: () => void } {
  let cleared = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (): void => {
    timer = setTimeout(() => {
      if (cleared) return;
      cleared = true;
      timer = undefined;
      debugLogger.warn(
        `Rust scan-pr-commands stalled for ${PR_COMMAND_SCAN_INACTIVITY_TIMEOUT_MS}ms; falling back to JS.`,
      );
      child.kill('SIGKILL');
      onTimeout();
    }, PR_COMMAND_SCAN_INACTIVITY_TIMEOUT_MS);
  };
  arm();
  return {
    reset: () => {
      if (cleared) return;
      if (timer !== undefined) clearTimeout(timer);
      arm();
    },
    clear: () => {
      cleared = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}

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

      const watchdog = createInactivityWatchdog(child, () => {
        timedOut = true;
        finish(null);
      });

      const finish = (
        value: Map<string, RustPrCommandFileOutcome> | null,
      ): void => {
        if (settled) return;
        settled = true;
        watchdog.clear();
        resolve(value);
      };

      const failProtocol = (): void => {
        if (protocolError || settled) return;
        protocolError = true;
        child.kill('SIGKILL');
        finish(null);
      };

      const stderrChunks: string[] = [];
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        if (stderrChunks.length < 8) stderrChunks.push(chunk);
      });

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
            failProtocol();
          }
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          failProtocol();
          return;
        }
        if (
          typeof parsed !== 'object' ||
          parsed === null ||
          Array.isArray(parsed)
        ) {
          failProtocol();
          return;
        }
        const obj = parsed as Record<string, unknown>;
        const type = obj['type'];
        if (type === 'header') {
          if (sawHeader || sawDone || obj['version'] !== 1) {
            failProtocol();
            return;
          }
          sawHeader = true;
          watchdog.reset();
          return;
        }
        if (type === 'done') {
          if (!sawHeader || sawDone) {
            failProtocol();
            return;
          }
          sawDone = true;
          watchdog.reset();
          return;
        }
        if (type === 'file') {
          if (!sawHeader || sawDone) {
            failProtocol();
            return;
          }
          const idx = obj['idx'];
          if (
            typeof idx !== 'number' ||
            !Number.isInteger(idx) ||
            idx < 0 ||
            idx >= eligible.length
          ) {
            failProtocol();
            return;
          }
          const filePath = eligible[idx]!;
          if (results.has(filePath)) {
            failProtocol();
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
              failProtocol();
              return;
            }
            results.set(filePath, { status: 'ok', prompts });
            watchdog.reset();
            return;
          }
          failProtocol();
          return;
        }
        failProtocol();
      };

      // Split strictly on `\n` rather than `readline.createInterface` so raw
      // U+2028 / U+2029 inside user prompts cannot bisect an NDJSON frame on
      // newer Node versions.
      const decoder = new StringDecoder('utf8');
      let stdoutBuf = '';
      child.stdout?.on('data', (chunk: Buffer | string) => {
        if (settled || protocolError) return;
        stdoutBuf += typeof chunk === 'string' ? chunk : decoder.write(chunk);
        let start = 0;
        let nl = stdoutBuf.indexOf('\n', start);
        while (nl !== -1) {
          handleLine(stdoutBuf.slice(start, nl));
          if (settled || protocolError) return;
          start = nl + 1;
          nl = stdoutBuf.indexOf('\n', start);
        }
        if (start > 0) {
          stdoutBuf = stdoutBuf.slice(start);
        }
        if (stdoutBuf.length > MAX_STDOUT_LINE_CHARS) {
          failProtocol();
        }
      });
      child.stdout?.on('end', () => {
        if (settled || protocolError) return;
        stdoutBuf += decoder.end();
        if (stdoutBuf.length > 0) {
          handleLine(stdoutBuf);
          stdoutBuf = '';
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
          finish(null);
          return;
        }
        if (code !== 0 || signal !== null || !sawHeader || !sawDone) {
          debugLogger.debug(
            `Rust scan-pr-commands fallback (code=${code}, signal=${signal}, done=${sawDone})`,
          );
          finish(null);
          return;
        }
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
    let tailOverlap: Buffer = Buffer.alloc(0);

    const processLineBuffer = (buf: Buffer): void => {
      if (!bufferHasPrMarker(buf)) return;
      const prompt = extractPrCommandPromptFromLine(buf.toString('utf8'));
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
          discardingLongLine = false;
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
            discardingLongLine = false;
            tailOverlap = Buffer.alloc(0);
          } else if (pendingChunks.length === 0) {
            processLineBuffer(seg);
          } else {
            if (
              pendingBytes + seg.length <= MAX_JS_LINE_BYTES &&
              (pendingHasMarker ||
                bufferHasPrMarker(seg) ||
                boundaryHasPrMarker(tailOverlap, seg))
            ) {
              pendingChunks.push(Buffer.from(seg));
              processLineBuffer(
                Buffer.concat(pendingChunks, pendingBytes + seg.length),
              );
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
            tailOverlap = nextTailOverlap(tailOverlap, seg);
          } else if (pendingBytes + seg.length > MAX_JS_LINE_BYTES) {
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

    if (!discardingLongLine && pendingChunks.length > 0 && pendingHasMarker) {
      processLineBuffer(Buffer.concat(pendingChunks, pendingBytes));
    }
    return prompts;
  } catch {
    return [];
  } finally {
    await handle.close();
  }
}
