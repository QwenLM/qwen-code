/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import * as jsonl from '../utils/jsonl-utils.js';
import type { ChatRecord } from './chatRecordingService.js';
import {
  SessionTranscriptChangedError,
  SessionTranscriptIdentityUnavailableError,
} from './session-writer-lease.js';

export const MAX_MAINTAINABLE_FIRST_RECORD_CODE_UNITS = 1024 * 1024;

export async function copyTranscriptWithCwd(
  sourcePath: string,
  destinationPath: string,
  cwd: string,
): Promise<void> {
  const source = await fs.promises.open(
    sourcePath,
    fs.constants.O_RDONLY |
      (process.platform === 'win32'
        ? 0
        : (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)),
  );
  try {
    const sourceStats = await source.stat();
    if (!sourceStats.isFile()) throw new SessionTranscriptChangedError();
    const first = await findFirstMaintainableRecord(source, sourcePath);
    if (!first) throw new SessionTranscriptIdentityUnavailableError();
    const written = await fs.promises.open(destinationPath, 'wx+', 0o600);
    try {
      const buffer = Buffer.allocUnsafe(64 * 1024);
      const copyRange = async (from: number, to: number) => {
        for (let position = from; position < to; ) {
          const length = Math.min(to - position, buffer.length);
          const { bytesRead } = await source.read(buffer, 0, length, position);
          if (bytesRead === 0) throw new SessionTranscriptChangedError();
          await written.writeFile(buffer.subarray(0, bytesRead));
          position += bytesRead;
        }
      };
      await copyRange(0, first.start);
      await written.writeFile(JSON.stringify({ ...first.record, cwd }));
      await copyRange(first.end, sourceStats.size);
      const rewritten = await findFirstMaintainableRecord(
        written,
        destinationPath,
      );
      if (
        rewritten?.record.sessionId !== first.record.sessionId ||
        rewritten?.record.cwd !== cwd
      ) {
        throw new SessionTranscriptIdentityUnavailableError();
      }
      // Session lists order by modification time; a move is not activity.
      await written.utimes(sourceStats.atime, sourceStats.mtime);
      await written.sync();
    } finally {
      await written.close();
    }
  } finally {
    await source.close();
  }
}

export async function findFirstMaintainableRecord(
  handle: FileHandle,
  filePath: string,
): Promise<
  { record: Partial<ChatRecord>; start: number; end: number } | undefined
> {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const decoder = new TextDecoder();
  let lineOffset = 0;
  let lineLength = 0;
  let lineCodeUnits = 0;
  let chunks: Buffer[] = [];
  const parseLine = (bytes: Buffer) => {
    const decoded = bytes.toString('utf8');
    const trimmed = decoded.trim();
    if (!trimmed) return undefined;
    const trimOffset = decoded.length - decoded.trimStart().length;
    let first: { start: number; end: number } | undefined;
    const { records } = jsonl.parseLineTolerantWithIntegrity<
      Partial<ChatRecord>
    >(trimmed, filePath, (start, end) => {
      first ??= { start: start + trimOffset, end: end + trimOffset };
    });
    const record = records[0];
    if (!first || !record) return undefined;
    // An invalid UTF-8 sequence may decode to a replacement character with
    // a different byte length. Count ASCII braces in both views instead.
    const braceOffset = (character: '{' | '}', offset: number) => {
      let position = -1;
      for (
        let index = decoded.indexOf(character);
        index !== -1 && index <= offset;
        index = decoded.indexOf(character, index + 1)
      ) {
        position = bytes.indexOf(character, position + 1);
      }
      return position;
    };
    return {
      record,
      start: lineOffset + braceOffset('{', first.start),
      end: lineOffset + braceOffset('}', first.end - 1) + 1,
    };
  };

  for (let position = 0; ; ) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) return parseLine(Buffer.concat(chunks, lineLength));
    const chunk = buffer.subarray(0, bytesRead);
    let segmentStart = 0;
    while (segmentStart < chunk.length) {
      const newline = chunk.indexOf(0x0a, segmentStart);
      const segment = chunk.subarray(
        segmentStart,
        newline < 0 ? undefined : newline,
      );
      lineLength += segment.length;
      if (newline < 0) {
        chunks.push(Buffer.from(segment));
        lineCodeUnits += decoder.decode(segment, { stream: true }).length;
        if (lineCodeUnits > MAX_MAINTAINABLE_FIRST_RECORD_CODE_UNITS) {
          const prefix = Buffer.concat(chunks, lineLength)
            .toString('utf8')
            .trimStart();
          if (!prefix || prefix.startsWith('{')) {
            throw new SessionTranscriptIdentityUnavailableError();
          }
          return undefined;
        }
        break;
      }
      const first = parseLine(
        chunks.length === 0
          ? segment
          : Buffer.concat([...chunks, segment], lineLength),
      );
      if (first) return first;
      if (chunks.length > 0) decoder.decode();
      lineOffset += lineLength + 1;
      lineLength = 0;
      lineCodeUnits = 0;
      chunks = [];
      segmentStart = newline + 1;
    }
    position += bytesRead;
  }
}
