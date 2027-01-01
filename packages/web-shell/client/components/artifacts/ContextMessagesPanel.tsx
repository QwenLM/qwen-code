/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { DaemonSessionActions } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { CopyValueButton } from '../tasks/CopyValueButton';
import { Button } from '../ui/button';
import { contextMessagesMessages } from './context-messages-messages';

type ReadMessages = NonNullable<
  DaemonSessionActions['getContextUsageMessages']
>;
type ReadItem = NonNullable<DaemonSessionActions['getContextUsageItem']>;
type MessagesStatus = Awaited<ReturnType<ReadMessages>>;
type MessageItem = Awaited<ReturnType<ReadItem>>['item'];
type Entry = MessagesStatus['entries'][number];
type Filter = 'all' | 'compressed' | 'reminder' | 'tool' | 'user_model';
type Sort = 'order' | 'tokens_desc';

const FILTERS: readonly Filter[] = [
  'all',
  'compressed',
  'reminder',
  'tool',
  'user_model',
];

const PAGE_SIZE = 50;

export interface ContextMessagesPanelTab {
  id: string;
  kind: 'context_messages';
  title: string;
  sessionId: string;
  readMessages?: DaemonSessionActions['getContextUsageMessages'];
  readItem?: DaemonSessionActions['getContextUsageItem'];
  closeWithPane?: boolean;
}

export function ContextMessagesTabPanel({
  tab,
}: {
  tab: ContextMessagesPanelTab;
}) {
  return (
    <ContextMessagesPanel
      sessionId={tab.sessionId}
      readMessages={tab.readMessages}
      readItem={tab.readItem}
    />
  );
}

export function ContextMessagesPanel({
  sessionId,
  readMessages,
  readItem,
}: {
  sessionId: string;
  readMessages?: ReadMessages;
  readItem?: ReadItem;
}) {
  const { t, language } = useI18n();
  const copy = contextMessagesMessages[language] ?? contextMessagesMessages.en!;
  const [filter, setFilter] = useState<Filter>('all');
  const [sort, setSort] = useState<Sort>('order');
  const [status, setStatus] = useState<MessagesStatus | null>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<'load' | 'stale' | null>(null);
  const [selected, setSelected] = useState<{
    index: number;
    part?: number;
    item?: MessageItem;
    loading: boolean;
    failed: boolean;
  } | null>(null);
  const requestRef = useRef(0);
  const detailRef = useRef(0);

  const loadFirst = useCallback(async () => {
    if (!readMessages) {
      setStatus(null);
      setEntries([]);
      return;
    }
    const id = ++requestRef.current;
    setLoading(true);
    setLoadingMore(false);
    setError(null);
    setSelected(null);
    detailRef.current += 1;
    try {
      const next = await readMessages({
        offset: 0,
        limit: PAGE_SIZE,
        sort,
        filter,
      });
      if (id !== requestRef.current) return;
      if (next.sessionId !== sessionId) {
        setStatus(null);
        setEntries([]);
        setError('load');
        return;
      }
      setStatus(next);
      setEntries(next.entries);
    } catch {
      if (id !== requestRef.current) return;
      setStatus(null);
      setEntries([]);
      setError('load');
    } finally {
      if (id === requestRef.current) setLoading(false);
    }
  }, [filter, readMessages, sessionId, sort]);

  useEffect(() => {
    void loadFirst();
  }, [loadFirst]);

  useEffect(
    () => () => {
      requestRef.current += 1;
      detailRef.current += 1;
    },
    [],
  );

  const loadMore = async () => {
    if (!readMessages || !status || loading || loadingMore) return;
    const id = ++requestRef.current;
    setLoadingMore(true);
    setError(null);
    try {
      const next = await readMessages({
        offset: entries.length,
        limit: PAGE_SIZE,
        sort,
        filter,
      });
      if (id !== requestRef.current) return;
      if (
        next.sessionId !== sessionId ||
        next.snapshotRevision !== status.snapshotRevision
      ) {
        setError('stale');
        return;
      }
      setStatus((previous) =>
        previous
          ? {
              ...previous,
              hasMore: next.hasMore,
              filteredEntries: next.filteredEntries,
              totalEntries: next.totalEntries,
              totalEstimatedTokens: next.totalEstimatedTokens,
            }
          : next,
      );
      setEntries((current) => [...current, ...next.entries]);
    } catch {
      if (id === requestRef.current) setError('stale');
    } finally {
      if (id === requestRef.current) setLoadingMore(false);
    }
  };

  const fetchItem = async (index: number, part?: number) => {
    if (!readItem) return;
    const id = ++detailRef.current;
    setSelected({ index, part, loading: true, failed: false });
    try {
      const next = await readItem({
        category: 'messages',
        itemKey: String(index),
        ...(part !== undefined ? { part: String(part) } : {}),
        ...(status?.snapshotRevision
          ? { snapshotRevision: status.snapshotRevision }
          : {}),
      });
      if (id !== detailRef.current) return;
      const item = next.item;
      const matches =
        next.sessionId === sessionId &&
        item.category === 'messages' &&
        item.itemKey === String(index) &&
        (part !== undefined
          ? item.part === String(part)
          : item.part === undefined);
      setSelected({
        index,
        part,
        ...(matches ? { item } : {}),
        loading: false,
        failed: !matches,
      });
    } catch {
      if (id !== detailRef.current) return;
      setSelected({ index, part, loading: false, failed: true });
    }
  };

  const toggleEntry = (index: number) => {
    if (selected?.index === index) {
      detailRef.current += 1;
      setSelected(null);
      return;
    }
    void fetchItem(index);
  };

  if (!readMessages || !readItem) {
    return (
      <section className="flex h-full min-h-0 flex-col gap-2 p-3 text-sm">
        <strong>{copy.title}</strong>
        <div role="status">{copy.unavailable}</div>
      </section>
    );
  }

  return (
    <section className="flex h-full min-h-0 flex-col gap-3 p-3 text-sm">
      <header className="flex flex-wrap items-center gap-2">
        <strong>{copy.title}</strong>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={loading}
          onClick={() => void loadFirst()}
        >
          {t('common.refresh')}
        </Button>
      </header>
      <p className="text-xs text-muted-foreground" role="note">
        {copy.banner}
      </p>
      {status && (
        <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
          <span>
            {copy.entries}: {status.filteredEntries} / {status.totalEntries}
          </span>
          <span>
            {copy.totalTokens}: ≈ {status.totalEstimatedTokens}{' '}
            {t('contextUsage.tokens')}
          </span>
          {status.compressedPrefixCount > 0 && (
            <span>
              {copy.compressedPrefix}: {status.compressedPrefixCount}
            </span>
          )}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <div
          className="flex flex-wrap gap-1"
          role="group"
          aria-label={copy.filterLabel}
        >
          {FILTERS.map((value) => (
            <Button
              key={value}
              type="button"
              size="sm"
              variant={filter === value ? 'outline' : 'ghost'}
              aria-pressed={filter === value}
              onClick={() => setFilter(value)}
            >
              {copy.filters[value]}
            </Button>
          ))}
        </div>
        <div
          className="flex flex-wrap gap-1"
          role="group"
          aria-label={copy.sortLabel}
        >
          {(['order', 'tokens_desc'] as const).map((value) => (
            <Button
              key={value}
              type="button"
              size="sm"
              variant={sort === value ? 'outline' : 'ghost'}
              aria-pressed={sort === value}
              onClick={() => setSort(value)}
            >
              {copy.sorts[value]}
            </Button>
          ))}
        </div>
      </div>
      {error && (
        <div
          role={error === 'load' ? 'alert' : 'status'}
          className="flex flex-wrap items-center gap-2 text-xs"
        >
          <span>{error === 'load' ? copy.unavailable : copy.stale}</span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void loadFirst()}
          >
            {error === 'load' ? copy.retry : t('common.refresh')}
          </Button>
        </div>
      )}
      {loading ? (
        <div role="status">{t('common.loading')}</div>
      ) : entries.length === 0 && !error ? (
        <div role="status">{copy.empty}</div>
      ) : (
        <ul className="flex min-h-0 flex-1 flex-col gap-2 overflow-auto">
          {entries.map((entry) => {
            const active = selected?.index === entry.index;
            const billedDelta =
              entry.estimatedTokens - entry.messagesBilledTokens;
            return (
              <li
                key={entry.index}
                className="rounded border border-border/60 p-2"
              >
                <button
                  type="button"
                  className="flex w-full flex-wrap items-center gap-2 text-left"
                  aria-expanded={active}
                  onClick={() => toggleEntry(entry.index)}
                >
                  <span className="font-mono text-xs text-muted-foreground">
                    #{entry.index}
                  </span>
                  <span>{copy.kinds[entry.kind]}</span>
                  <span className="text-xs text-muted-foreground">
                    {entry.role}
                  </span>
                  <span className="text-xs">
                    ≈ {entry.estimatedTokens} {t('contextUsage.tokens')}
                  </span>
                  {billedDelta > 0 && (
                    <span className="text-xs text-muted-foreground">
                      ({copy.billedSkills})
                    </span>
                  )}
                  {entry.hasMedia && (
                    <span className="text-xs text-muted-foreground">
                      {copy.media}
                    </span>
                  )}
                  <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                    {entry.previewText}
                  </span>
                </button>
                {active && (
                  <div className="mt-2 flex flex-col gap-2 border-t border-border/60 pt-2">
                    {entry.parts.length > 0 && (
                      <div className="flex flex-wrap gap-1">
                        <Button
                          type="button"
                          size="sm"
                          aria-pressed={selected.part === undefined}
                          variant={
                            selected.part === undefined ? 'outline' : 'ghost'
                          }
                          onClick={() => void fetchItem(entry.index)}
                        >
                          {copy.showAllParts}
                        </Button>
                        {entry.parts.map((part) => (
                          <Button
                            key={part.partIndex}
                            type="button"
                            size="sm"
                            aria-pressed={selected.part === part.partIndex}
                            variant={
                              selected.part === part.partIndex
                                ? 'outline'
                                : 'ghost'
                            }
                            onClick={() =>
                              void fetchItem(entry.index, part.partIndex)
                            }
                          >
                            {part.partIndex}: {copy.parts[part.kind]} · ≈{' '}
                            {part.estimatedTokens}
                          </Button>
                        ))}
                      </div>
                    )}
                    {selected.loading ? (
                      <div role="status" className="text-xs">
                        {t('common.loading')}
                      </div>
                    ) : selected.failed ? (
                      <div
                        className="flex flex-wrap items-center gap-2 text-xs"
                        role="status"
                      >
                        <span>{copy.unavailable}</span>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => void loadFirst()}
                        >
                          {t('common.refresh')}
                        </Button>
                      </div>
                    ) : selected.item ? (
                      <>
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <span>
                            {selected.item.title} · ≈{' '}
                            {selected.item.estimatedTokens}{' '}
                            {t('contextUsage.tokens')}
                          </span>
                          <CopyValueButton
                            value={selected.item.content}
                            label={selected.item.title}
                          />
                        </div>
                        {selected.item.subtitle && (
                          <div className="text-xs text-muted-foreground">
                            {selected.item.subtitle}
                          </div>
                        )}
                        {selected.item.note && (
                          <div className="text-xs text-muted-foreground">
                            {selected.item.note}
                          </div>
                        )}
                        {selected.item.truncated && (
                          <div role="status" className="text-xs">
                            {copy.truncated}: {selected.item.byteLength} /{' '}
                            {selected.item.totalBytes}
                          </div>
                        )}
                        <pre
                          dir="auto"
                          className="max-h-80 overflow-auto rounded bg-muted/40 p-2 font-mono text-xs whitespace-pre-wrap break-words select-text"
                        >
                          {selected.item.content}
                        </pre>
                      </>
                    ) : null}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {status?.hasMore && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={loading || loadingMore}
          onClick={() => void loadMore()}
        >
          {loadingMore ? t('common.loading') : copy.loadMore}
        </Button>
      )}
    </section>
  );
}
