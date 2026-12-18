/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChatRecord } from './chatRecordingService.js';

export interface SessionCreationMetadata {
  parentSessionId?: string;
  personInitiated?: true;
  sourceType?: string;
  sourceId?: string;
}

/**
 * Extracts creation metadata from the records already read for the listing.
 * The parent record is written before any prompt so it fits in the head window.
 */
export function extractCreationMetadataFromRecords(
  records: ChatRecord[],
): SessionCreationMetadata {
  let parentSessionId: string | undefined;
  let personInitiated: true | undefined;
  let sourceType: string | undefined;
  let sourceId: string | undefined;
  for (const record of records) {
    if (record.type === 'system' && record.subtype === 'parent_session') {
      const payload = record.systemPayload as
        | { parentSessionId?: unknown; personInitiated?: unknown }
        | undefined;
      if (
        parentSessionId === undefined &&
        typeof payload?.parentSessionId === 'string'
      ) {
        parentSessionId = payload.parentSessionId;
        if (payload.personInitiated === true) personInitiated = true;
      }
    }
    if (record.type === 'system' && record.subtype === 'session_source') {
      const payload = record.systemPayload as
        | { sourceType?: unknown; sourceId?: unknown }
        | undefined;
      if (sourceType === undefined && typeof payload?.sourceType === 'string') {
        sourceType = payload.sourceType;
        sourceId =
          typeof payload.sourceId === 'string' ? payload.sourceId : undefined;
      }
    }
  }
  return {
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(personInitiated ? { personInitiated } : {}),
    ...(sourceType ? { sourceType } : {}),
    ...(sourceId !== undefined ? { sourceId } : {}),
  };
}

export function extractSessionSourceFromTail(
  tail: string,
  firstSegmentIsPartial: boolean,
): { sourceType?: string; sourceId?: string } {
  const lines = tail.split('\n');
  const start = firstSegmentIsPartial ? 1 : 0;
  for (let i = lines.length - 1; i >= start; i--) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    let record: ChatRecord;
    try {
      record = JSON.parse(trimmed) as ChatRecord;
    } catch {
      continue;
    }
    if (record.type !== 'system' || record.subtype !== 'session_source') {
      continue;
    }
    const payload = record.systemPayload as
      | { sourceType?: unknown; sourceId?: unknown }
      | undefined;
    if (typeof payload?.sourceType !== 'string') continue;
    return {
      sourceType: payload.sourceType,
      ...(typeof payload.sourceId === 'string'
        ? { sourceId: payload.sourceId }
        : {}),
    };
  }
  return {};
}
