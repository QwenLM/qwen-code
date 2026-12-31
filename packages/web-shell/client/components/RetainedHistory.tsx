/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  createDaemonTranscriptState,
  normalizeDaemonEvent,
  reduceDaemonTranscriptEvents,
  type DaemonClient,
  type DaemonEvent,
} from '@qwen-code/sdk/daemon';
import { transcriptBlocksToLocalizedMessages } from '../adapters/localizedMessages';
import { WEB_SHELL_HISTORY_PAGE_SIZE } from '../constants/sessions';
import {
  WebShellCustomizationProvider,
  useWebShellCustomization,
} from '../customization';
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
  const { collapseCompletedTurns } = useWebShellCustomization();
  const [history, setHistory] = useState<{
    client: DaemonClient;
    events: DaemonEvent[];
    cursor?: string;
  }>();
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>(
    'loading',
  );
  const cursors = useRef(new Set<string>());
  const cursor = useRef<string | undefined>(undefined);
  const pending = useRef<Promise<void> | undefined>(undefined);
  const load = useCallback(() => {
    if (pending.current) return pending.current;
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
          throw new Error('Invalid transcript page');
        }
        if (next) cursors.current.add(next);
        cursor.current = next;
        setHistory((previous) => ({
          client,
          cursor: next,
          events: [...page.events, ...(previous?.events ?? [])],
        }));
        setStatus('ready');
      })
      .catch((error: unknown) => {
        if (pending.current !== request) return;
        setStatus('error');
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
    setHistory(undefined);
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
    // Trim-free: the default 1000-block/128MB window would silently drop the
    // oldest loaded pages once the user pages far enough back.
    const { blocks } = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({
        maxBlocks: Number.MAX_SAFE_INTEGER,
        maxRetainedBytes: Number.POSITIVE_INFINITY,
      }),
      current.events.flatMap((event) => normalizeDaemonEvent(event)),
    );
    return transcriptBlocksToLocalizedMessages(blocks, t, false, {
      assumePriorConversation: !!current.cursor,
    });
  }, [current, t]);

  return (
    <div
      className={`${styles.root} flex min-h-0 min-w-0 flex-1 flex-col`}
      data-retained-history
    >
      {messages.length ? (
        <McpAppReadOnlyContext.Provider value>
          <TranscriptRenderModeProvider value="readonly">
            <WebShellCustomizationProvider value={{ collapseCompletedTurns }}>
              <MessageList
                messages={messages}
                pendingApproval={null}
                hideSessionTimeline
                hasOlderHistory={!!current?.cursor}
                historyBoundary={current?.cursor}
                loadingOlderHistory={status === 'loading'}
                historyPaginationError={status === 'error'}
                onLoadOlderHistory={load}
              />
            </WebShellCustomizationProvider>
          </TranscriptRenderModeProvider>
        </McpAppReadOnlyContext.Provider>
      ) : (
        <div className="m-auto p-3 text-sm text-muted-foreground" role="status">
          {status === 'loading'
            ? t('common.loading')
            : status === 'error'
              ? t('session.loadFailed')
              : !current?.cursor && t('copy.noOutput')}
          {status !== 'loading' && (status === 'error' || current?.cursor) && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void load().catch(() => {})}
            >
              {t(status === 'error' ? 'history.retry' : 'history.loadEarlier')}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
