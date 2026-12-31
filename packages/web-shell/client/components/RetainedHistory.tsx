/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DaemonHttpError,
  createDaemonTranscriptState,
  normalizeDaemonEvent,
  reduceDaemonTranscriptEvents,
  type DaemonClient,
  type DaemonTranscriptBlock,
  type DaemonUiEvent,
} from '@qwen-code/sdk/daemon';
import { transcriptBlocksToLocalizedMessages } from '../adapters/localizedMessages';
import {
  WEB_SHELL_HISTORY_PAGE_SIZE,
  WEB_SHELL_MAX_TRANSCRIPT_BLOCKS,
} from '../constants/sessions';
import { useI18n } from '../i18n';
import { McpAppReadOnlyContext } from '../mcpAppHostContext';
import { TranscriptRenderModeProvider } from '../transcriptRenderMode';
import { MessageList } from './MessageList';
import { Button } from './ui/button';
import styles from './TranscriptViewport.module.css';

type Props = {
  client: DaemonClient;
  workspaceCwd: string;
  sessionId: string;
};

type LoadedHistory = {
  client: DaemonClient;
  events: DaemonUiEvent[];
  eventBytes: number;
  blocks: DaemonTranscriptBlock[];
  cursor?: string;
};

const MAX_RETAINED_HISTORY_BYTES = 128 * 1024 * 1024;
const MAX_RETAINED_HISTORY_EVENTS = 20_000;

class TerminalHistoryError extends Error {}

function isTerminalHistoryError(error: unknown): boolean {
  if (error instanceof TerminalHistoryError) return true;
  if (!(error instanceof DaemonHttpError)) return false;
  if (error.status === 400) return true;
  const body = error.body;
  const record =
    typeof body === 'object' && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : undefined;
  const code = record?.['code'];
  if (error.status === 413) {
    if (code === 'transcript_page_too_large') return true;
    if (code === 'transcript_too_large') return record?.['retryable'] !== true;
  }
  return (
    error.status === 409 &&
    (code === 'session_archived' || code === 'session_conflict')
  );
}

function blockIdentityKeys(block: DaemonTranscriptBlock): string[] {
  if (block.segmentId) return [`segment:${block.kind}:${block.segmentId}`];
  const keys: string[] = [];
  if (
    block.kind === 'tool' &&
    'toolCallId' in block &&
    typeof block.toolCallId === 'string' &&
    block.toolCallId
  ) {
    keys.push(`tool:${block.toolCallId}`);
  }
  for (const recordId of block.sourceRecordIds ?? []) {
    keys.push(`record:${block.kind}:${recordId}`);
  }
  if (
    'eventId' in block &&
    block.eventId !== undefined &&
    block.eventId !== null
  ) {
    keys.push(`event:${block.kind}:${block.eventId}`);
  }
  if (keys.length === 0) {
    const promptId =
      'promptId' in block && typeof block.promptId === 'string'
        ? block.promptId
        : '';
    const text =
      'text' in block && typeof block.text === 'string' ? block.text : '';
    keys.push(`fallback:${block.kind}:${promptId}:${text}`);
  }
  return keys;
}

export function preserveBlockIds(
  previous: readonly DaemonTranscriptBlock[],
  next: readonly DaemonTranscriptBlock[],
  allocateFallbackId: () => string,
): DaemonTranscriptBlock[] {
  if (previous.length === 0) return [...next];
  const oldIds = new Set<string>();
  const queues = new Map<string, string[]>();
  for (const block of previous) {
    oldIds.add(block.id);
    for (const key of blockIdentityKeys(block)) {
      const queue = queues.get(key);
      if (queue) queue.push(block.id);
      else queues.set(key, [block.id]);
    }
  }
  const usedOld = new Set<string>();
  const candidateByIndex: Array<string | undefined> = [];
  next.forEach((block, index) => {
    for (const key of blockIdentityKeys(block)) {
      const queue = queues.get(key);
      if (!queue) continue;
      while (queue.length) {
        const oldId = queue.shift()!;
        if (!usedOld.has(oldId)) {
          candidateByIndex[index] = oldId;
          usedOld.add(oldId);
          break;
        }
      }
      if (candidateByIndex[index]) break;
    }
  });
  const used = new Set(usedOld);
  const idByNextId = new Map<string, string>();
  const remapped = next.map((block, index) => {
    let finalId = candidateByIndex[index];
    if (!finalId) {
      if (block.id && !used.has(block.id) && !oldIds.has(block.id)) {
        finalId = block.id;
      } else {
        do {
          finalId = allocateFallbackId();
        } while (used.has(finalId) || oldIds.has(finalId));
      }
    }
    used.add(finalId);
    idByNextId.set(block.id, finalId);
    return { ...block, id: finalId };
  });
  return remapped.map((block) => {
    if ('parentBlockId' in block && typeof block.parentBlockId === 'string') {
      const nextParent = idByNextId.get(block.parentBlockId);
      if (nextParent) return { ...block, parentBlockId: nextParent };
    }
    return block;
  });
}

function estimateEventsBytes(events: readonly DaemonUiEvent[]): number {
  if (events.length === 0) return 0;
  try {
    return JSON.stringify(events).length * 2;
  } catch {
    return events.length * 512;
  }
}

export function RetainedHistory(props: Props) {
  return (
    <Reader
      key={JSON.stringify([props.workspaceCwd, props.sessionId])}
      {...props}
    />
  );
}

function Reader({ client, workspaceCwd, sessionId }: Props) {
  const { t } = useI18n();
  const [history, setHistory] = useState<LoadedHistory>();
  const historyRef = useRef<LoadedHistory | undefined>(undefined);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>(
    'loading',
  );
  const [terminalError, setTerminalError] = useState(false);
  const [capacityReached, setCapacityReached] = useState(false);
  const capacityReachedRef = useRef(false);
  const cursors = useRef(new Set<string>());
  const cursor = useRef<string | undefined>(undefined);
  const fallbackOrdinal = useRef(1);
  const pending = useRef<Promise<void> | undefined>(undefined);

  const load = useCallback(() => {
    if (pending.current) return pending.current;
    if (capacityReachedRef.current) return Promise.resolve();
    setStatus('loading');
    const request = client
      .workspaceByCwd(workspaceCwd)
      .getSessionTranscriptPage(sessionId, {
        ...(cursor.current
          ? { cursor: cursor.current }
          : { direction: 'backward' }),
        limit: WEB_SHELL_HISTORY_PAGE_SIZE,
      })
      .then((page) => {
        if (pending.current !== request) return;
        if (!page || typeof page !== 'object' || !Array.isArray(page.events)) {
          throw new TerminalHistoryError('Invalid transcript page');
        }
        const next = page.hasMore ? page.nextCursor : undefined;
        if (
          page.sessionId !== sessionId ||
          page.partial ||
          page.replayError ||
          (page.hasMore && (!next || cursors.current.has(next)))
        ) {
          throw new TerminalHistoryError('Invalid transcript page');
        }
        const normalized: DaemonUiEvent[] = [];
        for (const event of page.events) {
          try {
            normalized.push(...normalizeDaemonEvent(event));
          } catch {
            // Skip malformed records so one bad event cannot crash the reader.
          }
        }
        const previous =
          historyRef.current?.client === client
            ? historyRef.current
            : undefined;
        const existingRecords = new Set<string>();
        for (const block of previous?.blocks ?? []) {
          for (const recordId of block.sourceRecordIds ?? []) {
            existingRecords.add(recordId);
          }
        }
        const freshEvents =
          existingRecords.size === 0
            ? normalized
            : normalized.filter(
                (event) =>
                  !event.sourceRecordIds?.some((recordId) =>
                    existingRecords.has(recordId),
                  ),
              );
        const nextEvents = [...freshEvents, ...(previous?.events ?? [])];
        const nextEventBytes =
          (previous?.eventBytes ?? 0) + estimateEventsBytes(freshEvents);
        const fullState = createDaemonTranscriptState({
          maxBlocks: Number.MAX_SAFE_INTEGER,
          maxRetainedBytes: Number.POSITIVE_INFINITY,
        });
        const full = reduceDaemonTranscriptEvents(fullState, nextEvents);
        const nextBlocks = preserveBlockIds(
          previous?.blocks ?? [],
          full.blocks,
          () => `retained-${fallbackOrdinal.current++}`,
        );
        if (
          nextBlocks.length > WEB_SHELL_MAX_TRANSCRIPT_BLOCKS ||
          nextEvents.length > MAX_RETAINED_HISTORY_EVENTS ||
          full.retainedBytes + nextEventBytes > MAX_RETAINED_HISTORY_BYTES
        ) {
          capacityReachedRef.current = true;
          setCapacityReached(true);
          setStatus('ready');
          return;
        }
        if (next) cursors.current.add(next);
        cursor.current = next;
        const nextHistory: LoadedHistory = {
          client,
          events: nextEvents,
          eventBytes: nextEventBytes,
          blocks: nextBlocks,
          cursor: next,
        };
        historyRef.current = nextHistory;
        setHistory(nextHistory);
        setTerminalError(false);
        setStatus('ready');
      })
      .catch((error: unknown) => {
        if (pending.current !== request) return;
        setStatus('error');
        setTerminalError(isTerminalHistoryError(error));
        throw error;
      })
      .finally(() => {
        if (pending.current === request) pending.current = undefined;
      });
    pending.current = request;
    return request;
  }, [client, workspaceCwd, sessionId]);

  useEffect(() => {
    cursors.current.clear();
    cursor.current = undefined;
    fallbackOrdinal.current = 1;
    historyRef.current = undefined;
    capacityReachedRef.current = false;
    setHistory(undefined);
    setCapacityReached(false);
    setTerminalError(false);
    setStatus('loading');
    // StrictMode replays mount effects before the first microtask.
    let active = true;
    queueMicrotask(() => {
      if (active) void load().catch(() => {});
    });
    return () => {
      active = false;
      pending.current = undefined;
    };
  }, [load]);

  const current = history?.client === client ? history : undefined;
  const messages = useMemo(() => {
    if (!current) return [];
    return transcriptBlocksToLocalizedMessages(current.blocks, t, false, {
      assumePriorConversation: !!current.cursor,
    });
  }, [current, t]);

  const noMoreOlder = terminalError || capacityReached;

  return (
    <div
      className={`${styles.root} flex min-h-0 min-w-0 flex-1 flex-col`}
      data-retained-history
    >
      {messages.length ? (
        <McpAppReadOnlyContext.Provider value>
          <TranscriptRenderModeProvider value="readonly">
            <MessageList
              messages={messages}
              pendingApproval={null}
              hideSessionTimeline
              workspaceCwd={workspaceCwd}
              sourceSessionId={sessionId}
              hasOlderHistory={!!current?.cursor && !noMoreOlder}
              historyBoundary={current?.cursor}
              loadingOlderHistory={status === 'loading'}
              historyPaginationError={status === 'error'}
              historyCapacityReached={capacityReached}
              onLoadOlderHistory={noMoreOlder ? undefined : load}
            />
          </TranscriptRenderModeProvider>
        </McpAppReadOnlyContext.Provider>
      ) : (
        <div className="m-auto p-3 text-sm text-muted-foreground" role="status">
          {status === 'loading'
            ? t('common.loading')
            : capacityReached
              ? t('history.capacityReached')
              : status === 'error'
                ? t('session.loadFailed')
                : !current?.cursor && t('copy.noOutput')}
          {status !== 'loading' &&
            !terminalError &&
            !capacityReached &&
            (status === 'error' || current?.cursor) && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => void load().catch(() => {})}
              >
                {t(
                  status === 'error' ? 'history.retry' : 'history.loadEarlier',
                )}
              </Button>
            )}
        </div>
      )}
    </div>
  );
}
