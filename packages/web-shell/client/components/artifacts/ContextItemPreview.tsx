/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import type { DaemonSessionActions } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { formatContextTokens } from '../../utils/formatTokenCount';
import { CopyValueButton } from '../tasks/CopyValueButton';
import { Button } from '../ui/button';
import type { ContextInspectRequest } from './contextUsageView';
import { inspectorMessages } from './context-inspector-messages';

type ReadItem = NonNullable<DaemonSessionActions['getContextUsageItem']>;
type Item = Awaited<ReturnType<ReadItem>>['item'];
export type OpenContextPreview = (
  request: ContextInspectRequest,
  sessionId: string,
  read: ReadItem,
  closeWithPane?: boolean,
) => void;

export function createContextPreview(
  request: ContextInspectRequest,
  sessionId: string,
  read: ReadItem,
  closeWithPane = false,
) {
  const { category, itemKey, part } = request;
  let failed = false;
  async function load() {
    try {
      const status = await read({ category, itemKey, ...(part && { part }) });
      const item = status.item;
      if (
        status.sessionId === sessionId &&
        item.category === category &&
        item.itemKey === itemKey &&
        (item.part ?? 'all') === (part ?? 'all')
      ) {
        failed = false;
        return item;
      }
    } catch {
      // Never expose raw daemon errors in a prompt preview.
    }
    failed = true;
    result = undefined;
    return null;
  }
  // Keep just this tab's latest request across focus changes and StrictMode remounts.
  let result: ReturnType<typeof load> | undefined;
  return {
    request,
    sessionId,
    closeWithPane,
    get failed() {
      return failed;
    },
    read() {
      return (result ??= load());
    },
    invalidate() {
      failed = false;
      result = undefined;
    },
  };
}

export function ContextItemPreview({
  preview,
}: {
  preview: ReturnType<typeof createContextPreview>;
}) {
  const { t, language } = useI18n();
  const messages = inspectorMessages[language];
  const [revision, setRevision] = useState(0);
  const [item, setItem] = useState<Item | null>();
  useEffect(() => {
    let active = true;
    setItem(undefined);
    void preview.read().then((value) => {
      if (active) setItem(value);
    });
    return () => {
      active = false;
    };
  }, [preview, revision]);
  const { category } = preview.request;
  return (
    <section className="flex h-full min-h-0 flex-col gap-2 p-3 text-sm break-words">
      <header className="flex flex-wrap items-center gap-2">
        <strong>{messages.preview}</strong>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={item === undefined}
          onClick={() => {
            setItem(undefined);
            preview.invalidate();
            setRevision((v) => v + 1);
          }}
        >
          {t('common.refresh')}
        </Button>
        {item && <CopyValueButton value={item.content} label={item.title} />}
      </header>
      {item === undefined ? (
        <div role="status">{t('common.loading')}</div>
      ) : !item ? (
        <div role="status">{messages.unavailable}</div>
      ) : (
        <>
          <div>
            {t(
              `contextUsage.${category === 'memoryFiles' ? 'autoMemory' : category}`,
            )}
            {category !== 'systemPrompt' &&
              category !== 'memoryFiles' &&
              ` · ${item.title}`}
            {' · '}
            {messages.formats[item.format]} · ≈{' '}
            {formatContextTokens(item.estimatedTokens)}{' '}
            {t('contextUsage.tokens')}
          </div>
          {item.note && (
            <div className="text-muted-foreground">{item.note}</div>
          )}
          {item.truncated && (
            <div role="status">
              {messages.truncated}:{' '}
              {item.truncation === 'elided'
                ? `≥ ${item.byteLength}`
                : `${item.byteLength} / ${item.totalBytes ?? item.byteLength}`}
            </div>
          )}
          <pre
            dir="auto"
            className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words font-mono text-xs select-text"
          >
            {item.content}
          </pre>
        </>
      )}
    </section>
  );
}
