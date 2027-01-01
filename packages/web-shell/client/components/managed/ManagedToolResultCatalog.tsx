/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo } from 'react';
import type { Message } from '../../adapters/types';
import { useI18n } from '../../i18n';
import { shelfMessages } from '../messages/result-shelf-messages';
import {
  localizeToolDisplayName,
  sanitizeControlChars,
} from '../messages/toolFormatting';
import { Badge } from '../ui/badge';
import { projectManagedToolResultCatalog } from './managed-tool-result-catalog';
import { ManagedToolResultBadges } from './ManagedToolResultSummary';

export function ManagedToolResultCatalog({
  messages,
  sessionId,
  onOpenResult,
  active = true,
  transcriptState,
}: {
  messages: readonly Message[];
  sessionId: string;
  onOpenResult: (itemId: string) => void;
  active?: boolean;
  transcriptState?: 'loading' | 'ready' | 'error';
}) {
  const { language, t } = useI18n();
  const shelf = shelfMessages[language];
  const entries = useMemo(
    () => (active ? projectManagedToolResultCatalog(messages, sessionId) : []),
    [active, messages, sessionId],
  );
  if (!active) return null;
  if (entries.length === 0) {
    if (transcriptState === 'loading') return null;
    return (
      <section className="min-w-0" aria-label={shelf.title}>
        <p className="text-sm text-muted-foreground">{shelf.empty}</p>
      </section>
    );
  }
  return (
    <section className="min-w-0" aria-label={shelf.title}>
      <ul className="flex min-w-0 flex-col gap-2">
        {entries.map((entry) => {
          const toolLabel = entry.toolTitle
            ? sanitizeControlChars(entry.toolTitle)
            : localizeToolDisplayName(entry.toolName, t);
          return (
            <li key={entry.id} className="min-w-0">
              <button
                type="button"
                className="flex w-full min-w-0 flex-col items-start gap-2 rounded-md border px-3 py-2 text-start break-words transition-colors pointer-coarse:min-h-11 [overflow-wrap:anywhere] hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-managed-result-catalog-item={entry.result.item_id}
                onClick={() => onOpenResult(entry.result.item_id)}
              >
                <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                  <span className="font-medium">{toolLabel}</span>
                  <span className="text-muted-foreground">
                    {t('managed.result.catalog.itemId')}: {entry.result.item_id}
                  </span>
                  <span className="text-muted-foreground">
                    {t('managed.result.catalog.turnId')}: {entry.result.turn_id}
                  </span>
                </span>
                <span className="flex flex-wrap items-center gap-2">
                  <ManagedToolResultBadges result={entry.result} />
                  {entry.result.reason_code && (
                    <Badge variant="destructive">
                      {t('managed.result.catalog.reasonCode')}:{' '}
                      {entry.result.reason_code}
                    </Badge>
                  )}
                  <Badge variant="outline">
                    {t(
                      entry.hasStdoutArtifact
                        ? 'managed.result.catalog.stdoutArtifact'
                        : 'managed.result.catalog.noStdoutArtifact',
                    )}
                  </Badge>
                </span>
                <span className="sr-only">{t('managed.result.view')}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
