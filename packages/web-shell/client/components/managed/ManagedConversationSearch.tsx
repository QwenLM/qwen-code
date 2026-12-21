/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { ChevronDownIcon, ChevronUpIcon, SearchIcon } from 'lucide-react';
import type { Message } from '../../adapters/types';
import {
  compileConversationSearchPattern,
  findConversationSearchMatch,
  type ConversationSearchMatch,
} from '../../utils/conversation-search-snippet';
import { useConversationSearchI18n } from '../conversation-search-i18n';
import { DialogShell } from '../dialogs/DialogShell';
import type { MessageListHandle } from '../MessageList';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionEvent,
} from './managed-agent-provider';
import {
  managedEventsToMessages,
  mergeManagedEvents,
} from './managed-session-messages';

export const MANAGED_CONVERSATION_SEARCH_MAX_RESULTS = 200;
export const MANAGED_CONVERSATION_SEARCH_MAX_OLDER_PAGES = 20;
export const MANAGED_CONVERSATION_SEARCH_PAGE_LIMIT = 100;
export const MANAGED_CONVERSATION_SEARCH_DEBOUNCE_MS = 250;

interface ManagedSearchResult extends ConversationSearchMatch {
  readonly key: string;
  readonly messageId: string;
  readonly role: 'user' | 'assistant';
}

interface OlderScanState {
  readonly hits: readonly ManagedSearchResult[];
  readonly truncated: boolean;
  readonly pageLimitReached: boolean;
}

interface PendingLocate {
  readonly intent: number;
  readonly hit: ManagedSearchResult;
  readonly loadsStarted: number;
  readonly stage: 'ready' | 'loading' | 'settled';
  readonly cursorBefore?: string;
  readonly failed?: boolean;
}

export interface ManagedConversationSearchProps {
  readonly active?: boolean;
  readonly sessionId: string | undefined;
  readonly provider: Pick<ManagedAgentProvider, 'getTranscript'>;
  readonly clientId: string;
  readonly messages: readonly Message[];
  readonly olderCursor?: string;
  readonly loadingOlder?: boolean;
  readonly loadOlder?: () => Promise<void>;
  readonly truncatedLabel: string;
  readonly messageListRef: RefObject<MessageListHandle | null>;
  readonly triggerClassName?: string;
  readonly onOpenChange?: (open: boolean) => void;
}

interface SearchHitCacheEntry {
  readonly content: string;
  readonly role: 'user' | 'assistant';
  readonly hit: ManagedSearchResult | null;
}

type SearchHitCache = Map<string, SearchHitCacheEntry>;

function extractSearchResults(
  messages: readonly Message[],
  pattern: RegExp,
  cache: SearchHitCache,
): ManagedSearchResult[] {
  const hits: ManagedSearchResult[] = [];
  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    const cached = cache.get(message.id);
    let hit: ManagedSearchResult | null;
    if (
      cached &&
      cached.content === message.content &&
      cached.role === message.role
    ) {
      hit = cached.hit;
    } else {
      const match = findConversationSearchMatch(message.content, pattern);
      hit = match
        ? {
            key: message.id,
            messageId: message.id,
            role: message.role,
            ...match,
          }
        : null;
      cache.set(message.id, {
        content: message.content,
        role: message.role,
        hit,
      });
    }
    if (hit) hits.push(hit);
  }
  return hits;
}

function toSearchMatch(result: ManagedSearchResult): ConversationSearchMatch {
  return {
    snippet: result.snippet,
    matchStart: result.matchStart,
    matchEnd: result.matchEnd,
  };
}

export function ManagedConversationSearch({
  active = true,
  sessionId,
  provider,
  clientId,
  messages,
  olderCursor,
  loadingOlder = false,
  loadOlder,
  truncatedLabel,
  messageListRef,
  triggerClassName,
  onOpenChange,
}: ManagedConversationSearchProps) {
  const t = useConversationSearchI18n();
  const [openSessionId, setOpenSessionId] = useState<string>();
  const [query, setQuery] = useState('');
  const [scanned, setScanned] = useState<OlderScanState>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [selectedKey, setSelectedKey] = useState<string>();
  const [pendingLocate, setPendingLocate] = useState<PendingLocate>();
  const [locateError, setLocateError] = useState(false);
  const resultListId = useId();
  const navigationIntent = useRef(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const activeOptionRef = useRef<HTMLButtonElement | null>(null);
  const searchCacheRef = useRef<{
    key: string;
    pattern: RegExp | undefined;
    entries: SearchHitCache;
  }>({
    key: '',
    pattern: undefined,
    entries: new Map(),
  });
  const olderCursorRef = useRef(olderCursor);
  olderCursorRef.current = olderCursor;
  const loadedIds = useMemo(
    () => new Set(messages.map((message) => message.id)),
    [messages],
  );
  const loadedIdsRef = useRef<ReadonlySet<string>>(loadedIds);
  loadedIdsRef.current = loadedIds;
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  const isOpen = active && Boolean(sessionId) && openSessionId === sessionId;
  const needle = query.trim();
  const hasOlderHistory = Boolean(olderCursor);
  const locating = pendingLocate !== undefined;
  const hasSearchableMessages = useMemo(
    () =>
      messages.some(
        (message) => message.role === 'user' || message.role === 'assistant',
      ),
    [messages],
  );

  const previousSessionIdRef = useRef(sessionId);
  useEffect(() => {
    const sessionChanged = previousSessionIdRef.current !== sessionId;
    previousSessionIdRef.current = sessionId;
    if (!active || sessionChanged) {
      navigationIntent.current += 1;
      setOpenSessionId(undefined);
      setQuery('');
      setScanned(undefined);
      setLoading(false);
      setError(false);
      setSelectedKey(undefined);
      setPendingLocate(undefined);
      setLocateError(false);
    }
  }, [active, sessionId]);

  const notifiedOpenRef = useRef(false);
  useEffect(() => {
    if (isOpen || notifiedOpenRef.current) {
      notifiedOpenRef.current = isOpen;
      onOpenChangeRef.current?.(isOpen);
    }
  }, [isOpen]);
  useEffect(
    () => () => {
      navigationIntent.current += 1;
      if (notifiedOpenRef.current) {
        notifiedOpenRef.current = false;
        onOpenChangeRef.current?.(false);
      }
    },
    [],
  );

  const wasOpenSessionRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const previousOpenSession = wasOpenSessionRef.current;
    wasOpenSessionRef.current = isOpen ? sessionId : undefined;
    if (
      !previousOpenSession ||
      isOpen ||
      !active ||
      previousOpenSession !== sessionId
    ) {
      return;
    }
    const frame = requestAnimationFrame(() => {
      trigger.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [active, isOpen, sessionId]);

  useEffect(() => {
    navigationIntent.current += 1;
    setPendingLocate(undefined);
    setLocateError(false);
    setSelectedKey(undefined);
  }, [isOpen, needle]);

  useEffect(() => {
    setScanned(undefined);
    setError(false);
    if (!isOpen || !sessionId || !needle || !hasOlderHistory) {
      setLoading(false);
      return;
    }
    const abort = new AbortController();
    setLoading(true);
    const timer = setTimeout(() => {
      void (async () => {
        let cursor = olderCursorRef.current;
        if (!cursor) {
          if (!abort.signal.aborted) setLoading(false);
          return;
        }
        const seenCursors = new Set<string>();
        let accumulatedEvents: ManagedAgentSessionEvent[] = [];
        let itemPages = false;
        let pagesScanned = 0;
        const pattern = compileConversationSearchPattern(needle);
        if (!pattern) {
          if (!abort.signal.aborted) setLoading(false);
          return;
        }
        const hitCache: SearchHitCache = new Map();
        try {
          while (cursor && !abort.signal.aborted) {
            if (
              seenCursors.has(cursor) ||
              pagesScanned >= MANAGED_CONVERSATION_SEARCH_MAX_OLDER_PAGES
            ) {
              break;
            }
            seenCursors.add(cursor);
            const page = await provider.getTranscript(sessionId, {
              clientId,
              before: cursor,
              limit: MANAGED_CONVERSATION_SEARCH_PAGE_LIMIT,
              signal: abort.signal,
            });
            if (abort.signal.aborted) return;
            pagesScanned += 1;
            if (page.history === 'items') itemPages = true;
            accumulatedEvents = mergeManagedEvents(
              accumulatedEvents,
              page.events,
              itemPages,
            );
            const projected = managedEventsToMessages(
              accumulatedEvents,
              truncatedLabel,
            );
            const allHits = extractSearchResults(projected, pattern, hitCache);
            const unloadedHits = allHits.filter(
              (hit) => !loadedIdsRef.current.has(hit.messageId),
            );
            const nextCursor = page.olderCursor;
            const reachedHitCap =
              unloadedHits.length > MANAGED_CONVERSATION_SEARCH_MAX_RESULTS ||
              (unloadedHits.length >= MANAGED_CONVERSATION_SEARCH_MAX_RESULTS &&
                Boolean(nextCursor));
            const reachedPageCap =
              !reachedHitCap &&
              nextCursor !== undefined &&
              nextCursor.length > 0 &&
              (pagesScanned >= MANAGED_CONVERSATION_SEARCH_MAX_OLDER_PAGES ||
                seenCursors.has(nextCursor));
            const hits = unloadedHits.slice(
              0,
              MANAGED_CONVERSATION_SEARCH_MAX_RESULTS,
            );
            setScanned({
              hits,
              truncated: reachedHitCap,
              pageLimitReached: reachedPageCap,
            });
            if (!nextCursor || reachedHitCap || reachedPageCap) break;
            cursor = nextCursor;
          }
        } catch {
          if (!abort.signal.aborted) setError(true);
        } finally {
          if (!abort.signal.aborted) setLoading(false);
        }
      })();
    }, MANAGED_CONVERSATION_SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [
    clientId,
    hasOlderHistory,
    isOpen,
    needle,
    provider,
    retry,
    sessionId,
    truncatedLabel,
  ]);

  const { results, truncated } = useMemo(() => {
    const cacheKey =
      isOpen && needle ? `${sessionId ?? ''}\u0000${needle}` : '';
    if (searchCacheRef.current.key !== cacheKey) {
      searchCacheRef.current = {
        key: cacheKey,
        pattern: cacheKey
          ? compileConversationSearchPattern(needle)
          : undefined,
        entries: new Map(),
      };
    }
    if (!cacheKey) {
      return {
        results: [] as ManagedSearchResult[],
        truncated: false,
      };
    }
    const { pattern, entries } = searchCacheRef.current;
    if (!pattern) {
      return {
        results: [] as ManagedSearchResult[],
        truncated: false,
      };
    }
    const live = extractSearchResults(messages, pattern, entries);
    const older = (scanned?.hits ?? []).filter(
      (hit) => !loadedIds.has(hit.messageId),
    );
    const combined = [...older, ...live];
    return {
      results: combined.slice(0, MANAGED_CONVERSATION_SEARCH_MAX_RESULTS),
      truncated:
        Boolean(scanned?.truncated) ||
        combined.length > MANAGED_CONVERSATION_SEARCH_MAX_RESULTS,
    };
  }, [isOpen, loadedIds, messages, needle, scanned, sessionId]);

  useEffect(() => {
    setSelectedKey((current) =>
      results.some((result) => result.key === current)
        ? current
        : results[0]?.key,
    );
  }, [results]);

  const activeIndex = Math.max(
    0,
    results.findIndex((result) => result.key === selectedKey),
  );
  const activeResult = results[activeIndex];
  const activeDescendant = activeResult
    ? `${resultListId}-${activeIndex}`
    : undefined;
  const activeResultKey = activeResult?.key;
  const scrollRequest =
    isOpen && activeDescendant
      ? `${activeDescendant}\u0000${activeResultKey ?? ''}\u0000${needle}`
      : undefined;

  useEffect(() => {
    if (!scrollRequest) return;
    activeOptionRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [scrollRequest]);

  useEffect(() => {
    if (!pendingLocate) return;
    if (!isOpen || pendingLocate.intent !== navigationIntent.current) {
      setPendingLocate(undefined);
      return;
    }
    if (
      messages.some((message) => message.id === pendingLocate.hit.messageId)
    ) {
      const found = messageListRef.current?.scrollToMessage(
        pendingLocate.hit.messageId,
        undefined,
        toSearchMatch(pendingLocate.hit),
      );
      setPendingLocate(undefined);
      if (found) setOpenSessionId(undefined);
      else setLocateError(true);
      return;
    }
    if (pendingLocate.stage === 'loading' || loadingOlder) return;
    if (pendingLocate.stage === 'settled') {
      if (pendingLocate.failed || olderCursor === pendingLocate.cursorBefore) {
        setPendingLocate(undefined);
        setLocateError(true);
        return;
      }
    }
    if (
      !olderCursor ||
      !loadOlder ||
      pendingLocate.loadsStarted >= MANAGED_CONVERSATION_SEARCH_MAX_OLDER_PAGES
    ) {
      setPendingLocate(undefined);
      setLocateError(true);
      return;
    }
    const nextLoads = pendingLocate.loadsStarted + 1;
    const intent = pendingLocate.intent;
    setPendingLocate({
      ...pendingLocate,
      stage: 'loading',
      loadsStarted: nextLoads,
      cursorBefore: olderCursor,
      failed: false,
    });
    let settled = false;
    const finish = (failed: boolean) => {
      if (settled) return;
      settled = true;
      if (intent !== navigationIntent.current) return;
      setPendingLocate((current) =>
        current &&
        current.intent === intent &&
        current.loadsStarted === nextLoads
          ? { ...current, stage: 'settled', failed }
          : current,
      );
    };
    try {
      void Promise.resolve(loadOlder()).then(
        () => finish(false),
        () => finish(true),
      );
    } catch {
      finish(true);
    }
  }, [
    isOpen,
    loadOlder,
    loadingOlder,
    messageListRef,
    messages,
    olderCursor,
    pendingLocate,
  ]);

  const choose = (result: ManagedSearchResult) => {
    const intent = ++navigationIntent.current;
    setLocateError(false);
    if (messages.some((message) => message.id === result.messageId)) {
      const found = messageListRef.current?.scrollToMessage(
        result.messageId,
        undefined,
        toSearchMatch(result),
      );
      setPendingLocate(undefined);
      if (found) setOpenSessionId(undefined);
      else setLocateError(true);
      return;
    }
    if (!olderCursor || !loadOlder) {
      setPendingLocate(undefined);
      setLocateError(true);
      return;
    }
    setPendingLocate({
      intent,
      hit: result,
      loadsStarted: 0,
      stage: 'ready',
    });
  };

  const title = t('chat.searchConversation');
  const showTrigger =
    active &&
    Boolean(sessionId) &&
    (hasSearchableMessages || hasOlderHistory || isOpen);

  if (!showTrigger && !isOpen) return null;

  return (
    <>
      {showTrigger && (
        <button
          ref={trigger}
          type="button"
          className={triggerClassName}
          data-managed-conversation-search-trigger
          aria-label={title}
          title={title}
          onClick={() => setOpenSessionId(sessionId)}
        >
          <SearchIcon
            width={14}
            height={14}
            strokeWidth={1.8}
            aria-hidden="true"
          />
        </button>
      )}
      {isOpen && (
        <DialogShell
          title={title}
          aria-busy={locating || undefined}
          onClose={() => {
            navigationIntent.current += 1;
            setPendingLocate(undefined);
            setOpenSessionId(undefined);
          }}
        >
          <div
            className="-mx-2 -mt-1 flex h-[min(480px,60dvh)] min-h-0 flex-col gap-3 overflow-hidden px-2 pt-1 font-sans"
            data-conversation-search
          >
            <Input
              autoFocus
              type="search"
              role="combobox"
              aria-expanded="true"
              aria-autocomplete="list"
              aria-controls={resultListId}
              aria-activedescendant={activeDescendant}
              value={query}
              aria-label={title}
              placeholder={t('chat.searchConversationPlaceholder')}
              className="min-h-11 shrink-0"
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229)
                  return;
                if (
                  event.metaKey ||
                  event.ctrlKey ||
                  event.altKey ||
                  event.shiftKey
                )
                  return;
                if (
                  event.key === 'Enter' &&
                  results[activeIndex] &&
                  !locating
                ) {
                  event.preventDefault();
                  choose(results[activeIndex]);
                }
                if (
                  (event.key === 'ArrowDown' || event.key === 'ArrowUp') &&
                  results.length
                ) {
                  event.preventDefault();
                  setSelectedKey(
                    results[
                      (activeIndex +
                        (event.key === 'ArrowDown' ? 1 : results.length - 1)) %
                        results.length
                    ]!.key,
                  );
                }
              }}
            />
            <div className="flex min-h-11 shrink-0 items-center justify-between gap-2">
              <p
                role="status"
                className="min-w-0 text-sm text-muted-foreground"
              >
                {loading || locating
                  ? t('chat.searchingConversation')
                  : !needle
                    ? t('chat.searchConversationHint')
                    : results.length
                      ? t('chat.searchResultPosition', {
                          current: activeIndex + 1,
                          total: results.length,
                        })
                      : !error && !scanned?.pageLimitReached
                        ? t('chat.searchNoResults')
                        : ''}
              </p>
              {results.length > 0 && (
                <div className="flex shrink-0 gap-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="min-h-11 min-w-11"
                    aria-label={t('chat.searchPrevious')}
                    onClick={() =>
                      setSelectedKey(
                        results[
                          (activeIndex + results.length - 1) % results.length
                        ]!.key,
                      )
                    }
                  >
                    <ChevronUpIcon />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="min-h-11 min-w-11"
                    aria-label={t('chat.searchNext')}
                    onClick={() =>
                      setSelectedKey(
                        results[(activeIndex + 1) % results.length]!.key,
                      )
                    }
                  >
                    <ChevronDownIcon />
                  </Button>
                </div>
              )}
            </div>
            {truncated && (
              <p className="text-sm text-muted-foreground">
                {t('chat.searchResultsLimited', { count: results.length })}
              </p>
            )}
            {!loading && !error && scanned?.pageLimitReached && (
              <p
                className="text-sm text-muted-foreground"
                data-managed-search-partial
              >
                {t('chat.searchFailed')}
              </p>
            )}
            {error && (
              <div
                role="alert"
                className="flex items-center justify-between gap-2 text-sm"
              >
                <span>{t('chat.searchFailed')}</span>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setRetry((value) => value + 1)}
                >
                  {t('common.retry')}
                </Button>
              </div>
            )}
            {locateError && (
              <p role="alert" className="text-sm text-destructive">
                {t('chat.searchLocateFailed')}
              </p>
            )}
            <ol
              id={resultListId}
              role="listbox"
              className="min-h-0 flex-1 overflow-y-auto"
              aria-label={t('chat.searchResults')}
            >
              {results.map((result, index) => (
                <li key={result.key} role="none">
                  <button
                    id={`${resultListId}-${index}`}
                    type="button"
                    role="option"
                    aria-selected={index === activeIndex}
                    disabled={locating}
                    aria-current={index === activeIndex ? 'true' : undefined}
                    className={`w-full min-w-0 rounded-lg p-3 text-start text-sm whitespace-pre-wrap break-words [overflow-wrap:anywhere] hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring ${index === activeIndex ? 'bg-muted' : ''}`}
                    ref={index === activeIndex ? activeOptionRef : null}
                    onClick={() => {
                      setSelectedKey(result.key);
                      choose(result);
                    }}
                  >
                    <span className="mb-1 block text-xs text-muted-foreground">
                      {t(
                        result.role === 'user'
                          ? 'chat.searchUser'
                          : 'chat.searchAssistant',
                      )}
                    </span>
                    {result.snippet.slice(0, result.matchStart)}
                    <mark className="rounded bg-primary/20 text-foreground">
                      {result.snippet.slice(result.matchStart, result.matchEnd)}
                    </mark>
                    {result.snippet.slice(result.matchEnd)}
                  </button>
                </li>
              ))}
            </ol>
          </div>
        </DialogShell>
      )}
    </>
  );
}
