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
  blocks: DaemonTranscriptBlock[];
  cursor?: string;
};

const MAX_RETAINED_HISTORY_BYTES = 128 * 1024 * 1024;

class TerminalHistoryError extends Error {}

function isTerminalHistoryError(error: unknown): boolean {
  if (error instanceof TerminalHistoryError) return true;
  if (!(error instanceof DaemonHttpError)) return false;
  if (
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 429
  ) {
    return true;
  }
  return false;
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
  const nextOrdinal = useRef(1);
  const retainedBytes = useRef(0);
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
        const pageState = createDaemonTranscriptState({
          maxBlocks: Number.MAX_SAFE_INTEGER,
          maxRetainedBytes: Number.POSITIVE_INFINITY,
        });
        pageState.nextOrdinal = nextOrdinal.current;
        const reduced = reduceDaemonTranscriptEvents(pageState, freshEvents);
        const blocks = [...reduced.blocks, ...(previous?.blocks ?? [])];
        if (
          previous &&
          (blocks.length > WEB_SHELL_MAX_TRANSCRIPT_BLOCKS ||
            retainedBytes.current + reduced.retainedBytes >
              MAX_RETAINED_HISTORY_BYTES)
        ) {
          capacityReachedRef.current = true;
          setCapacityReached(true);
          setStatus('ready');
          return;
        }
        nextOrdinal.current = reduced.nextOrdinal;
        retainedBytes.current += reduced.retainedBytes;
        if (next) cursors.current.add(next);
        cursor.current = next;
        const nextHistory: LoadedHistory = { client, blocks, cursor: next };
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
    nextOrdinal.current = 1;
    retainedBytes.current = 0;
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
              onLoadOlderHistory={
                status === 'error' && terminalError ? undefined : load
              }
            />
          </TranscriptRenderModeProvider>
        </McpAppReadOnlyContext.Provider>
      ) : (
        <div className="m-auto p-3 text-sm text-muted-foreground" role="status">
          {status === 'loading'
            ? t('common.loading')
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
