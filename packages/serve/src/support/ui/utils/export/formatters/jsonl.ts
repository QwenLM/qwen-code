/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ExportSessionData } from '../types.js';

const JSONL_CHUNK_TARGET_CHARS = 64 * 1024;

function buildJsonlMetadataRecord(
  sessionData: ExportSessionData,
): Record<string, unknown> {
  const sourceMetadata = sessionData.metadata;
  const metadata: Record<string, unknown> = {
    type: 'session_metadata',
    sessionId: sessionData.sessionId,
    startTime: sessionData.startTime,
  };

  if (sourceMetadata?.exportTime) {
    metadata['exportTime'] = sourceMetadata.exportTime;
  }
  if (sourceMetadata?.cwd) {
    metadata['cwd'] = sourceMetadata.cwd;
  }
  if (sourceMetadata?.gitRepo) {
    metadata['gitRepo'] = sourceMetadata.gitRepo;
  }
  if (sourceMetadata?.gitBranch) {
    metadata['gitBranch'] = sourceMetadata.gitBranch;
  }
  if (sourceMetadata?.model) {
    metadata['model'] = sourceMetadata.model;
  }
  if (sourceMetadata?.channel) {
    metadata['channel'] = sourceMetadata.channel;
  }
  if (sourceMetadata?.promptCount !== undefined) {
    metadata['promptCount'] = sourceMetadata.promptCount;
  }
  if (sourceMetadata?.contextUsagePercent !== undefined) {
    metadata['contextUsagePercent'] = sourceMetadata.contextUsagePercent;
  }
  if (sourceMetadata?.contextWindowSize !== undefined) {
    metadata['contextWindowSize'] = sourceMetadata.contextWindowSize;
  }
  if (sourceMetadata?.totalTokens !== undefined) {
    metadata['totalTokens'] = sourceMetadata.totalTokens;
  }
  if (sourceMetadata?.filesWritten !== undefined) {
    metadata['filesWritten'] = sourceMetadata.filesWritten;
  }
  if (sourceMetadata?.linesAdded !== undefined) {
    metadata['linesAdded'] = sourceMetadata.linesAdded;
  }
  if (sourceMetadata?.linesRemoved !== undefined) {
    metadata['linesRemoved'] = sourceMetadata.linesRemoved;
  }
  if (sourceMetadata?.uniqueFiles && sourceMetadata.uniqueFiles.length > 0) {
    metadata['uniqueFiles'] = sourceMetadata.uniqueFiles;
  }
  return metadata;
}

/**
 * Streams JSONL export in bounded chunks without allocating the entire output
 * string in V8 heap. Byte-for-byte identical to {@link toJsonl}.
 */
export function* iterateJsonlChunks(
  sessionData: ExportSessionData,
): Generator<string> {
  let buffer = JSON.stringify(buildJsonlMetadataRecord(sessionData));
  for (const message of sessionData.messages) {
    buffer += `\n${JSON.stringify(message)}`;
    if (buffer.length >= JSONL_CHUNK_TARGET_CHARS) {
      yield buffer;
      buffer = '';
    }
  }
  if (buffer.length > 0) {
    yield buffer;
  }
}

/**
 * Converts ExportSessionData to JSONL (JSON Lines) format.
 * Each message is output as a separate JSON object on its own line.
 */
export function toJsonl(sessionData: ExportSessionData): string {
  const lines: string[] = [
    JSON.stringify(buildJsonlMetadataRecord(sessionData)),
  ];
  for (const message of sessionData.messages) {
    lines.push(JSON.stringify(message));
  }
  return lines.join('\n');
}
