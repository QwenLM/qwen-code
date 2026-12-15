/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
} from 'react';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import type { DaemonTranscriptHistory } from '@qwen-code/web-shell/daemon-react-sdk';
import { WEB_SHELL_HISTORICAL_MAX_PAGES } from '../constants/sessions';
import type { DaemonConnectionState } from '../daemon/session/types';
import type {
  SessionReading,
  SessionSnapshot,
} from '../components/session-reading';
import { McpAppGeneratedUiOwnerContext } from '../mcpAppHostContext';

const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;

function estimateBytes(value: unknown, depth = 0): number {
  if (depth > 32) return MAX_SNAPSHOT_BYTES + 1;
  if (typeof value === 'string') return value.length * 2;
  if (!value || typeof value !== 'object') return 16;
  if (value instanceof Blob) return value.size;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer)
    return value.byteLength;
  let bytes = 64;
  for (const key in value) {
    bytes +=
      key.length * 2 +
      estimateBytes((value as Record<string, unknown>)[key], depth + 1);
    if (bytes > MAX_SNAPSHOT_BYTES) break;
  }
  return bytes;
}

export class RecentSessions {
  private entries = new Map<
    string,
    { context: string; snapshot: SessionSnapshot; bytes: number }
  >();

  constructor(readonly scopeId: string | undefined) {}

  get(id: string, context: string) {
    const entry = this.entries.get(id);
    return entry?.context === context ? entry.snapshot : undefined;
  }

  forget(id?: string) {
    if (id === undefined) this.entries.clear();
    else this.entries.delete(id);
  }

  save(id: string, context: string, snapshot: SessionSnapshot) {
    this.entries.delete(id);
    const bytes =
      estimateBytes(snapshot.messages) +
      estimateBytes([...snapshot.position.folds]);
    if (bytes > MAX_SNAPSHOT_BYTES) return;
    this.entries.set(id, { context, snapshot, bytes });
    let total = 0;
    for (const entry of this.entries.values()) total += entry.bytes;
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= 5 && total <= MAX_TOTAL_BYTES) break;
      this.entries.delete(key);
      total -= entry.bytes;
    }
  }
}

export function returnedReplyRecord(
  blocks: readonly DaemonTranscriptBlock[],
  tail: string | undefined,
) {
  if (!tail) return undefined;
  let found = false;
  let reply: string | undefined;
  for (const block of blocks) {
    const ids = block.sourceRecordIds;
    if (ids?.includes(tail)) {
      if (found) return undefined;
      found = true;
    } else if (
      found &&
      block.kind === 'assistant' &&
      !block.streaming &&
      !block.parentToolCallId &&
      !block.backgroundTurn &&
      !block.meta?.['source'] &&
      ids?.length === 1 &&
      block.text.trim()
    ) {
      reply = ids[0];
    }
  }
  return reply;
}

export function useRecentSession(
  connection: DaemonConnectionState,
  blocks: readonly DaemonTranscriptBlock[],
  history: DaemonTranscriptHistory,
) {
  // The provider scopes this identity to the daemon URL, credential and workspace.
  const owner = useContext(McpAppGeneratedUiOwnerContext);
  const scopeId = owner?.scopeId;
  const subscribe = owner?.subscribeInvalidation;
  const cache = useMemo(() => new RecentSessions(scopeId), [scopeId]);
  const { sessionId, workspaceCwd, sessionContext, status, loadingTranscript } =
    connection;
  const context = JSON.stringify([sessionContext?.kind, workspaceCwd]);
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const visit = useMemo(() => {
    if (!cache.scopeId || !sessionId) return undefined;
    const preview = cache.get(sessionId, context);
    const reading: SessionReading = {
      initial: preview?.position,
      save: (snapshot) => cache.save(sessionId, context, snapshot),
    };
    return {
      reading,
      preview,
      pages: 0,
      replyOnReturn: undefined as string | undefined,
    };
  }, [cache, context, sessionId]);

  useLayoutEffect(
    () =>
      subscribe?.((event) => {
        // New session clears the attachment but keeps its persisted history.
        if (
          event.scopeId !== cache.scopeId ||
          event.reason === 'cleared' ||
          event.reason === 'policy'
        ) {
          return;
        }
        cache.forget(event.sessionId);
        if (visit && (!event.sessionId || event.sessionId === sessionId)) {
          // A terminal event can arrive before React unmounts the outgoing list.
          visit.replyOnReturn = undefined;
          visit.reading.save = undefined;
          visit.preview = undefined;
          refresh();
        }
      }),
    [cache, visit, sessionId, subscribe],
  );

  const ready = status === 'connected' && !loadingTranscript;
  const record = visit?.preview?.position.anchor?.recordId;
  const needsHistory =
    ready &&
    record &&
    history.hasMore &&
    !history.capacityReached &&
    !history.paginationError &&
    blocks.length > 0 &&
    !blocks.some((block) => block.sourceRecordIds?.includes(record)) &&
    (history.loading || visit.pages < WEB_SHELL_HISTORICAL_MAX_PAGES);
  useEffect(() => {
    if (!needsHistory || history.loading || !visit) return;
    visit.pages++;
    void history.loadMore({ restorePosition: true }).catch(() => undefined);
  }, [history, needsHistory, visit]);

  const showPreview = !ready || needsHistory;
  const replyOnReturn =
    visit?.preview && !showPreview
      ? returnedReplyRecord(blocks, visit.preview.tailRecordId)
      : visit?.replyOnReturn;
  useLayoutEffect(() => {
    if (!visit?.preview || !sessionId) return;
    if (showPreview) {
      cache.save(sessionId, context, visit.preview);
    } else {
      cache.forget(sessionId);
      visit.replyOnReturn = replyOnReturn;
      visit.preview = undefined;
      visit.reading.initial = undefined;
    }
  }, [cache, context, sessionId, showPreview, visit, replyOnReturn]);

  return {
    replyOnReturn,
    reading: ready && blocks.length ? visit?.reading : undefined,
    preview: showPreview ? visit?.preview : undefined,
  };
}
