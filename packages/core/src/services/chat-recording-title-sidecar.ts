/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import type {
  ChatRecord,
  CustomTitleRecordPayload,
} from './chatRecordingService.js';
import {
  extractTitleTimelineFromJsonlFile,
  readSessionTitleSidecar,
  writeSessionTitleSidecar,
  type SessionTitleHistoryEntry,
  type SessionTitleSidecarSource,
} from './session-title-sidecar.js';

export async function readTitleTimelineForRename(
  filePath: string,
  sidecarPath: string,
  currentCustomTitle?: string,
  currentTitleSource?: SessionTitleSidecarSource,
): Promise<SessionTitleHistoryEntry[] | undefined> {
  const existing = readSessionTitleSidecar(sidecarPath);
  const upToDate =
    existing?.source === 'prompt'
      ? !currentCustomTitle
      : existing?.history &&
        existing.displayName === currentCustomTitle &&
        existing.source === currentTitleSource;
  if (upToDate) return [];
  if (!fs.existsSync(filePath)) return [];
  return extractTitleTimelineFromJsonlFile(filePath);
}

export function writeRecordedTitleSidecar(
  sidecarPath: string,
  record: ChatRecord & { systemPayload: Required<CustomTitleRecordPayload> },
  timeline: SessionTitleHistoryEntry[],
): void {
  writeSessionTitleSidecar(
    sidecarPath,
    record.systemPayload.customTitle,
    record.systemPayload.titleSource,
    { timeline, updatedAt: record.timestamp },
  );
}

export function writeRecordedTitleSidecarSafe(
  managedSink: boolean,
  sidecarPath: string,
  record: ChatRecord & { systemPayload: Required<CustomTitleRecordPayload> },
  timeline: SessionTitleHistoryEntry[],
): void {
  if (managedSink) return;
  try {
    writeRecordedTitleSidecar(sidecarPath, record, timeline);
  } catch {
    // Best-effort: a missing sidecar must never fail a rename.
  }
}

export async function prepareTitleTimelineForRename(
  managedSink: boolean,
  writerLeaseRequired: boolean,
  ensureConversationFile: () => string,
  leaseTranscriptPath: string | undefined,
  titleSidecarPath: (filePath: string) => string,
  currentCustomTitle: string | undefined,
  currentTitleSource: SessionTitleSidecarSource | undefined,
  operationTail?: Promise<void>,
): Promise<SessionTitleHistoryEntry[] | undefined> {
  if (managedSink) return undefined;
  const legacyFile = writerLeaseRequired ? undefined : ensureConversationFile();
  const transcriptPath = legacyFile ?? leaseTranscriptPath;
  if (!transcriptPath) return undefined;
  if (operationTail) await operationTail;
  return readTitleTimelineForRename(
    transcriptPath,
    titleSidecarPath(transcriptPath),
    currentCustomTitle,
    currentTitleSource,
  );
}

export async function appendRecordedCustomTitle(params: {
  topologyFenceActive: boolean;
  append: (
    afterWrite: (legacyConversationFile?: string) => void | Promise<void>,
  ) => Promise<void>;
  prepareTimeline: (
    waitForQueue: boolean,
  ) => Promise<SessionTitleHistoryEntry[] | undefined>;
  writeSidecar: (
    filePath: string | undefined,
    timeline: SessionTitleHistoryEntry[],
  ) => void;
}): Promise<void> {
  if (params.topologyFenceActive) {
    await params.append(async (filePath) => {
      const timeline = await params.prepareTimeline(false);
      if (timeline) params.writeSidecar(filePath, timeline);
    });
    return;
  }
  const timeline = await params.prepareTimeline(true);
  await params.append((filePath) => {
    if (timeline) params.writeSidecar(filePath, timeline);
  });
}
