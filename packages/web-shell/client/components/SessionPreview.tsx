/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  WebShellCustomizationProvider,
  useWebShellCustomization,
} from '../customization';
import { useI18n } from '../i18n';
import { McpAppReadOnlyContext } from '../mcpAppHostContext';
import { TranscriptRenderModeProvider } from '../transcriptRenderMode';
import { MessageList } from './MessageList';
import type { SessionSnapshot } from './session-reading';
import { Button } from './ui/button';
import styles from './TranscriptViewport.module.css';

export function SessionPreview({
  snapshot,
  onRetry,
}: {
  snapshot: SessionSnapshot;
  onRetry?: () => void;
}) {
  const { t } = useI18n();
  const { collapseCompletedTurns } = useWebShellCustomization();
  return (
    <div
      className={`${styles.root} relative flex min-h-0 flex-1`}
      data-session-preview
    >
      <div
        className="flex min-h-0 min-w-0 flex-1 flex-col"
        ref={(node) => {
          node?.setAttribute('inert', '');
        }}
      >
        <McpAppReadOnlyContext.Provider value>
          <TranscriptRenderModeProvider value="readonly">
            <WebShellCustomizationProvider value={{ collapseCompletedTurns }}>
              <MessageList
                messages={snapshot.messages}
                sessionReading={{ initial: snapshot.position }}
                pendingApproval={null}
                hideSessionTimeline
              />
            </WebShellCustomizationProvider>
          </TranscriptRenderModeProvider>
        </McpAppReadOnlyContext.Provider>
      </div>
      {onRetry ? (
        <div
          role="alert"
          className="absolute left-1/2 top-2 z-10 -translate-x-1/2 rounded-lg border bg-background px-3 py-1 text-xs text-muted-foreground"
        >
          {t('session.loadFailed')}{' '}
          <Button variant="ghost" size="sm" onClick={onRetry}>
            {t('history.retry')}
          </Button>
        </div>
      ) : (
        <span className="sr-only" role="status">
          {t('common.loading')}
        </span>
      )}
    </div>
  );
}
