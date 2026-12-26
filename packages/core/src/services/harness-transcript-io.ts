/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import * as path from 'node:path';
import {
  parseHarnessTranscriptJsonl,
  sanitizeHarnessPath,
  sniffTranscriptFormatFromText,
  type ProjectedHarnessMetadata,
  type TranscriptFormat,
} from '@qwen-code/acp-protocol/transcript/index.js';
import type { ChatRecord, TitleSource } from './chatRecordingService.js';
import { openSyncNoFollow } from '../utils/no-follow-open.js';
import { LITE_READ_BUF_SIZE } from '../utils/sessionStorageUtils.js';
import { openRegularTranscriptFileWithStat } from './session-transcript-prefix-hash.js';

const HARNESS_FULL_META_THRESHOLD = LITE_READ_BUF_SIZE * 2;

export interface HarnessTranscriptHeadMeta {
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly gitBranch?: string;
  readonly startTime?: string;
  readonly firstPrompt?: string;
  readonly lastPrompt?: string;
  readonly lastUserPromptAt?: string;
  readonly title?: string;
  readonly titleSource?: TitleSource;
  readonly model?: string;
  readonly mtimeMs: number;
  readonly size: number;
}

export interface HarnessTranscriptFullRead {
  readonly records: ChatRecord[];
  readonly metadata: ProjectedHarnessMetadata;
  readonly complete: boolean;
  readonly stats: fs.Stats;
}

export function getHarnessProjectDir(
  runtimeBaseDir: string,
  projectRoot: string,
): string {
  return path.join(
    runtimeBaseDir,
    'projects',
    sanitizeHarnessPath(projectRoot),
  );
}

export function getHarnessSessionFilePath(
  runtimeBaseDir: string,
  projectRoot: string,
  sessionId: string,
): string {
  return path.join(
    getHarnessProjectDir(runtimeBaseDir, projectRoot),
    `${sessionId}.jsonl`,
  );
}

export function isLegacyChatsDirPath(filePath: string): boolean {
  const dir = path.dirname(filePath);
  const parent = path.basename(dir);
  if (parent === 'chats') return true;
  return parent === 'archive' && path.basename(path.dirname(dir)) === 'chats';
}

export function isRegularTranscriptFileSync(filePath: string): boolean {
  try {
    const stats = fs.lstatSync(filePath);
    return stats.isFile() && !stats.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Resolves the active transcript path for read-only consumers, preferring a
 * new-format Harness file under `projects/<harnessBucket>/<id>.jsonl` when it
 * exists over the legacy `projects/<legacyBucket>/chats/<id>.jsonl`.
 */
export function resolveActiveTranscriptPathSync(
  chatsDir: string,
  harnessProjectDir: string,
  sessionId: string,
): { readonly filePath: string; readonly isHarnessLocation: boolean } {
  const harnessPath = path.join(harnessProjectDir, `${sessionId}.jsonl`);
  if (isRegularTranscriptFileSync(harnessPath)) {
    return { filePath: harnessPath, isHarnessLocation: true };
  }
  return {
    filePath: path.join(chatsDir, `${sessionId}.jsonl`),
    isHarnessLocation: false,
  };
}

export function sniffTranscriptFileFormatSync(
  filePath: string,
  scratchBuffer?: Buffer,
): TranscriptFormat {
  let fd: number | undefined;
  try {
    const stats = fs.lstatSync(filePath);
    if (!stats.isFile() || stats.isSymbolicLink() || stats.size === 0) {
      return 'unknown';
    }
    fd = openSyncNoFollow(filePath);
    const length = Math.min(stats.size, LITE_READ_BUF_SIZE);
    const buf =
      scratchBuffer && scratchBuffer.length >= length
        ? scratchBuffer
        : Buffer.allocUnsafe(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, 0);
    if (bytesRead <= 0) return 'unknown';
    const headFormat = sniffTranscriptFormatFromText(
      buf.toString('utf8', 0, bytesRead),
    );
    if (headFormat !== 'unknown' || stats.size <= LITE_READ_BUF_SIZE) {
      return headFormat;
    }
    const tailOffset = stats.size - LITE_READ_BUF_SIZE;
    const tailBytes = fs.readSync(fd, buf, 0, LITE_READ_BUF_SIZE, tailOffset);
    if (tailBytes <= 0) return 'unknown';
    return sniffTranscriptFormatFromText(
      dropLeadingPartialLine(buf.toString('utf8', 0, tailBytes)),
    );
  } catch {
    return 'unknown';
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

export async function sniffTranscriptFileFormatAsync(
  filePath: string,
  signal?: AbortSignal,
): Promise<TranscriptFormat> {
  let handle: FileHandle | undefined;
  try {
    const opened = await openRegularTranscriptFileWithStat(filePath, {
      signal,
      allowUnverifiableIdentityFallback: true,
    });
    if (!opened) return 'unknown';
    handle = opened.handle;
    if (opened.stats.size === 0) return 'unknown';
    const length = Math.min(opened.stats.size, LITE_READ_BUF_SIZE);
    const buf = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buf, 0, length, 0);
    if (bytesRead <= 0) return 'unknown';
    const headFormat = sniffTranscriptFormatFromText(
      buf.toString('utf8', 0, bytesRead),
    );
    if (headFormat !== 'unknown' || opened.stats.size <= LITE_READ_BUF_SIZE) {
      return headFormat;
    }
    const tailOffset = opened.stats.size - LITE_READ_BUF_SIZE;
    const tailRes = await handle.read(buf, 0, LITE_READ_BUF_SIZE, tailOffset);
    signal?.throwIfAborted();
    if (tailRes.bytesRead <= 0) return 'unknown';
    return sniffTranscriptFormatFromText(
      dropLeadingPartialLine(buf.toString('utf8', 0, tailRes.bytesRead)),
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    return 'unknown';
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function sniffHeadOrTailFormat(
  headText: string,
  tailText: string | undefined,
): TranscriptFormat {
  const headFormat = sniffTranscriptFormatFromText(headText);
  if (headFormat !== 'unknown' || tailText === undefined) {
    return headFormat;
  }
  return sniffTranscriptFormatFromText(tailText);
}

function buildHeadTailMeta(
  headText: string,
  tailText: string | undefined,
  mtimeMs: number,
  size: number,
): HarnessTranscriptHeadMeta | undefined {
  if (sniffHeadOrTailFormat(headText, tailText) !== 'harness') {
    return undefined;
  }

  const headProjected = parseHarnessTranscriptJsonl(headText, {
    fallbackTimestampIso: new Date(mtimeMs).toISOString(),
  });
  const headMeta = headProjected.metadata;

  if (tailText === undefined) {
    return {
      ...headMeta,
      mtimeMs,
      size,
    };
  }

  const tailProjected = parseHarnessTranscriptJsonl(tailText, {
    fallbackTimestampIso: new Date(mtimeMs).toISOString(),
  });
  const tailMeta = tailProjected.metadata;

  const title = tailMeta.title ?? headMeta.title;
  const titleSource =
    tailMeta.title !== undefined ? tailMeta.titleSource : headMeta.titleSource;

  return {
    sessionId: headMeta.sessionId ?? tailMeta.sessionId,
    cwd: headMeta.cwd ?? tailMeta.cwd,
    gitBranch: headMeta.gitBranch ?? tailMeta.gitBranch,
    startTime: headMeta.startTime ?? tailMeta.startTime,
    firstPrompt:
      headMeta.firstPrompt ?? tailMeta.lastPrompt ?? tailMeta.firstPrompt,
    lastPrompt: tailMeta.lastPrompt ?? headMeta.lastPrompt,
    lastUserPromptAt: tailMeta.lastUserPromptAt ?? headMeta.lastUserPromptAt,
    ...(title !== undefined ? { title } : {}),
    ...(titleSource !== undefined ? { titleSource } : {}),
    model: tailMeta.model ?? headMeta.model,
    mtimeMs,
    size,
  };
}

function dropTrailingPartialLine(text: string): string {
  const lastNewline = text.lastIndexOf('\n');
  return lastNewline >= 0 ? text.slice(0, lastNewline + 1) : text;
}

function dropLeadingPartialLine(text: string): string {
  const firstNewline = text.indexOf('\n');
  return firstNewline >= 0 ? text.slice(firstNewline + 1) : '';
}

export function readHarnessTranscriptMetaSync(
  filePath: string,
  scratchBuffer?: Buffer,
): HarnessTranscriptHeadMeta | undefined {
  let fd: number | undefined;
  try {
    const stats = fs.lstatSync(filePath);
    if (!stats.isFile() || stats.isSymbolicLink() || stats.size === 0) {
      return undefined;
    }
    fd = openSyncNoFollow(filePath);
    if (stats.size <= HARNESS_FULL_META_THRESHOLD) {
      const buf =
        scratchBuffer && scratchBuffer.length >= stats.size
          ? scratchBuffer
          : Buffer.allocUnsafe(stats.size);
      const bytesRead = fs.readSync(fd, buf, 0, stats.size, 0);
      if (bytesRead <= 0) return undefined;
      return buildHeadTailMeta(
        buf.toString('utf8', 0, bytesRead),
        undefined,
        stats.mtimeMs,
        stats.size,
      );
    }

    const buf =
      scratchBuffer && scratchBuffer.length >= LITE_READ_BUF_SIZE
        ? scratchBuffer
        : Buffer.allocUnsafe(LITE_READ_BUF_SIZE);
    const headBytes = fs.readSync(fd, buf, 0, LITE_READ_BUF_SIZE, 0);
    if (headBytes <= 0) return undefined;
    const headText = dropTrailingPartialLine(
      buf.toString('utf8', 0, headBytes),
    );

    const tailOffset = stats.size - LITE_READ_BUF_SIZE;
    const tailBytes = fs.readSync(fd, buf, 0, LITE_READ_BUF_SIZE, tailOffset);
    const tailText =
      tailBytes > 0
        ? dropLeadingPartialLine(buf.toString('utf8', 0, tailBytes))
        : undefined;

    return buildHeadTailMeta(headText, tailText, stats.mtimeMs, stats.size);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

export async function readHarnessTranscriptMetaAsync(
  filePath: string,
  options: {
    signal?: AbortSignal;
    scratchBuffer?: Buffer;
    throwOnReadError?: boolean;
  } = {},
): Promise<HarnessTranscriptHeadMeta | undefined> {
  const { signal, scratchBuffer, throwOnReadError } = options;
  let handle: FileHandle | undefined;
  try {
    const opened = await openRegularTranscriptFileWithStat(filePath, {
      signal,
      allowUnverifiableIdentityFallback: true,
    });
    if (!opened) return undefined;
    handle = opened.handle;
    if (opened.stats.size === 0) return undefined;
    const { size, mtimeMs } = opened.stats;

    if (size <= HARNESS_FULL_META_THRESHOLD) {
      const buf =
        scratchBuffer && scratchBuffer.length >= size
          ? scratchBuffer
          : Buffer.allocUnsafe(size);
      const { bytesRead } = await handle.read(buf, 0, size, 0);
      signal?.throwIfAborted();
      if (bytesRead <= 0) return undefined;
      return buildHeadTailMeta(
        buf.toString('utf8', 0, bytesRead),
        undefined,
        mtimeMs,
        size,
      );
    }

    const buf =
      scratchBuffer && scratchBuffer.length >= LITE_READ_BUF_SIZE
        ? scratchBuffer
        : Buffer.allocUnsafe(LITE_READ_BUF_SIZE);
    const headRes = await handle.read(buf, 0, LITE_READ_BUF_SIZE, 0);
    signal?.throwIfAborted();
    if (headRes.bytesRead <= 0) return undefined;
    const headText = dropTrailingPartialLine(
      buf.toString('utf8', 0, headRes.bytesRead),
    );

    const tailOffset = size - LITE_READ_BUF_SIZE;
    const tailRes = await handle.read(buf, 0, LITE_READ_BUF_SIZE, tailOffset);
    signal?.throwIfAborted();
    const tailText =
      tailRes.bytesRead > 0
        ? dropLeadingPartialLine(buf.toString('utf8', 0, tailRes.bytesRead))
        : undefined;

    return buildHeadTailMeta(headText, tailText, mtimeMs, size);
  } catch (error) {
    if (signal?.aborted) throw error;
    if (throwOnReadError) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw error;
      }
    }
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function readExactRange(
  handle: FileHandle,
  length: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(
      buf,
      offset,
      length - offset,
      offset,
    );
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return offset === length ? buf : buf.subarray(0, offset);
}

/**
 * Pure-JS reader for a Harness transcript file. Returns `undefined` when the
 * file is missing, empty, or NOT in Harness format (so legacy and managed
 * callers keep their existing pipelines untouched).
 */
export async function readHarnessTranscriptFullAsync(
  filePath: string,
  options: {
    fallbackSessionId?: string;
    fallbackCwd?: string;
    snapshotSize?: number;
    maxBytes?: number;
    signal?: AbortSignal;
    onTooLarge?: (size: number, maxBytes: number) => Error;
  } = {},
): Promise<HarnessTranscriptFullRead | undefined> {
  const { signal } = options;
  let handle: FileHandle | undefined;
  try {
    const opened = await openRegularTranscriptFileWithStat(filePath, {
      signal,
      allowUnverifiableIdentityFallback: true,
    });
    if (!opened) return undefined;
    handle = opened.handle;
    const { stats } = opened;
    if (stats.size === 0) return undefined;

    const readSize =
      options.snapshotSize !== undefined
        ? Math.min(options.snapshotSize, stats.size)
        : stats.size;
    if (readSize === 0) return undefined;

    // Sniff head first before allocating or enforcing large-file read budgets.
    const headLen = Math.min(readSize, LITE_READ_BUF_SIZE);
    const headBuf = await readExactRange(handle, headLen, signal);
    const headText = headBuf.toString('utf8');
    let format = sniffTranscriptFormatFromText(headText);
    if (format === 'unknown' && readSize > headBuf.length) {
      const tailOffset = readSize - LITE_READ_BUF_SIZE;
      const tailBuf = Buffer.allocUnsafe(LITE_READ_BUF_SIZE);
      const tailRes = await handle.read(
        tailBuf,
        0,
        LITE_READ_BUF_SIZE,
        tailOffset,
      );
      signal?.throwIfAborted();
      if (tailRes.bytesRead > 0) {
        format = sniffTranscriptFormatFromText(
          dropLeadingPartialLine(
            tailBuf.toString('utf8', 0, tailRes.bytesRead),
          ),
        );
      }
    }

    const canDeferredSniffLongSingleLine =
      format === 'unknown' &&
      readSize > headBuf.length &&
      !headBuf.includes(0x0a) &&
      headText
        .replace(/^\uFEFF/, '')
        .trimStart()
        .startsWith('{');

    if (format !== 'harness' && !canDeferredSniffLongSingleLine) {
      return undefined;
    }

    if (options.maxBytes !== undefined && readSize > options.maxBytes) {
      if (format !== 'harness') {
        return undefined;
      }
      if (options.onTooLarge) {
        throw options.onTooLarge(readSize, options.maxBytes);
      }
      throw new Error(
        `Harness transcript exceeds maxBytes (${readSize} > ${options.maxBytes})`,
      );
    }

    let fullText: string;
    if (readSize <= headBuf.length) {
      fullText = headText;
    } else {
      const fullBuf = Buffer.allocUnsafe(readSize);
      headBuf.copy(fullBuf, 0);
      let offset = headBuf.length;
      while (offset < readSize) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(
          fullBuf,
          offset,
          readSize - offset,
          offset,
        );
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      fullText = fullBuf.toString('utf8', 0, offset);
    }

    if (
      canDeferredSniffLongSingleLine &&
      sniffTranscriptFormatFromText(fullText) !== 'harness'
    ) {
      return undefined;
    }

    const projected = parseHarnessTranscriptJsonl(fullText, {
      ...(options.fallbackSessionId
        ? { fallbackSessionId: options.fallbackSessionId }
        : {}),
      ...(options.fallbackCwd ? { fallbackCwd: options.fallbackCwd } : {}),
      fallbackTimestampIso: new Date(stats.mtimeMs).toISOString(),
    });

    return {
      records: projected.records as unknown as ChatRecord[],
      metadata: projected.metadata,
      complete: projected.complete,
      stats,
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
