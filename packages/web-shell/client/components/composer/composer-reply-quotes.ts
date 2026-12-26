/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import type { DaemonInputAnnotation } from '@qwen-code/sdk/daemon';
import type { WebShellComposerTag } from '../../customization';
import {
  createInputAnnotationsFromComposerTags,
  type InlineTagPlacement,
} from '../../utils/composerTag';
import {
  exceedsExpandedPromptLength,
  expandPromptWithReplyQuotes,
  isSameReplyQuote,
  MAX_QUOTED_PROMPT_LENGTH,
  MAX_REPLY_QUOTES_PER_MESSAGE,
  parseReplyQuotesFromMessage,
  parseStoredReplyQuotes,
  type ReplyQuote,
} from '../../utils/reply-quote';
import { SLASH_COMMAND_PATTERN } from '../../utils/slash-command-action';
import { startsWithShellBang } from './shell-mode-input';

const MAX_REPLY_QUOTE_DRAFT_SESSIONS = 64;
const REPLY_QUOTE_DRAFT_SUFFIX = ':reply-quotes';
const EMPTY_QUOTES: ReplyQuote[] = [];
const composerReplyQuoteDrafts = new Map<string, ReplyQuote[]>();

function replyQuoteDraftStorageKey(storageKey: string): string {
  return `${storageKey}${REPLY_QUOTE_DRAFT_SUFFIX}`;
}

function areSameReplyQuotes(
  left: readonly ReplyQuote[],
  right: readonly ReplyQuote[],
): boolean {
  return (
    left === right ||
    (left.length === right.length &&
      left.every((quote, index) => isSameReplyQuote(quote, right[index]!)))
  );
}

export function loadReplyQuoteDraft(
  storageKey: string | undefined,
): ReplyQuote[] {
  if (!storageKey) return EMPTY_QUOTES;
  const stored = composerReplyQuoteDrafts.get(storageKey);
  if (stored && stored.length > 0) return [...stored];
  try {
    const raw =
      typeof localStorage === 'undefined'
        ? null
        : localStorage.getItem(replyQuoteDraftStorageKey(storageKey));
    if (!raw) return EMPTY_QUOTES;
    const parsed = parseStoredReplyQuotes(JSON.parse(raw));
    if (parsed.length === 0) return EMPTY_QUOTES;
    saveReplyQuoteDraft(storageKey, parsed);
    return [...parsed];
  } catch {
    return EMPTY_QUOTES;
  }
}

export function saveReplyQuoteDraft(
  storageKey: string | undefined,
  quotes: readonly ReplyQuote[],
): void {
  if (!storageKey) return;
  try {
    const key = replyQuoteDraftStorageKey(storageKey);
    if (quotes.length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify([...quotes]));
  } catch {
    // Keep the in-memory draft map working when storage is unavailable.
  }
  if (quotes.length === 0) {
    composerReplyQuoteDrafts.delete(storageKey);
    return;
  }
  composerReplyQuoteDrafts.delete(storageKey);
  composerReplyQuoteDrafts.set(storageKey, [...quotes]);
  if (composerReplyQuoteDrafts.size > MAX_REPLY_QUOTE_DRAFT_SESSIONS) {
    const oldestKey = composerReplyQuoteDrafts.keys().next().value;
    if (oldestKey !== undefined) composerReplyQuoteDrafts.delete(oldestKey);
  }
}

export function migrateReplyQuoteDraft(
  previousKey: string | undefined,
  nextKey: string | undefined,
  currentQuotes?: readonly ReplyQuote[],
): void {
  if (!nextKey || previousKey === nextKey) return;
  const quotes =
    currentQuotes ??
    (previousKey ? loadReplyQuoteDraft(previousKey) : EMPTY_QUOTES);
  saveReplyQuoteDraft(nextKey, quotes);
  if (previousKey) saveReplyQuoteDraft(previousKey, EMPTY_QUOTES);
}

export interface BuildSubmittedPromptOptions {
  text: string;
  tags: readonly WebShellComposerTag[];
  normalizedInlineTags: readonly InlineTagPlacement[];
  isShellMode: boolean;
  forceSlash: boolean;
  slashCommandNames?: ReadonlySet<string>;
  slashCommandHandled?: boolean;
  shellCommandEnabled?: boolean;
  activeReplyQuotes: readonly ReplyQuote[];
  restoredInputAnnotations: readonly DaemonInputAnnotation[];
  buildBasePrompt: (
    text: string,
    tags: readonly WebShellComposerTag[],
  ) => string;
  emitTooLong: (current: number, max: number) => void;
}

export type BuildSubmittedPromptResult =
  | { exceeded: true }
  | {
      exceeded: false;
      promptText: string;
      inputAnnotations: DaemonInputAnnotation[];
      draftInputAnnotations?: DaemonInputAnnotation[];
      draftReplyQuotes: readonly ReplyQuote[];
      quotesExpanded: boolean;
    };

export function buildSubmittedPromptAndAnnotations({
  text,
  tags,
  normalizedInlineTags,
  isShellMode,
  forceSlash,
  slashCommandNames,
  slashCommandHandled,
  shellCommandEnabled = true,
  activeReplyQuotes,
  restoredInputAnnotations,
  buildBasePrompt,
  emitTooLong,
}: BuildSubmittedPromptOptions): BuildSubmittedPromptResult {
  const basePrompt = buildBasePrompt(text, tags);
  const basePromptText =
    isShellMode && basePrompt ? `!${basePrompt}` : basePrompt;
  const slashCommandName = !isShellMode
    ? SLASH_COMMAND_PATTERN.exec(basePromptText.trimStart())?.[1]
    : undefined;
  const isSlashCommand =
    slashCommandName !== undefined &&
    (slashCommandHandled === true ||
      (slashCommandNames?.has(slashCommandName.toLowerCase()) ?? false));
  const isShellBangPrompt =
    shellCommandEnabled &&
    !/[\r\n]/.test(basePromptText) &&
    startsWithShellBang(basePromptText);
  const usesQuotes =
    activeReplyQuotes.length > 0 && !isSlashCommand && !isShellBangPrompt;
  const promptText = usesQuotes
    ? expandPromptWithReplyQuotes(activeReplyQuotes, basePromptText)
    : basePromptText;
  const quotePrefixLength = promptText.length - basePromptText.length;
  if (
    usesQuotes &&
    exceedsExpandedPromptLength(promptText, MAX_QUOTED_PROMPT_LENGTH)
  ) {
    emitTooLong(promptText.length, MAX_QUOTED_PROMPT_LENGTH);
    return { exceeded: true };
  }

  // Resolve inline/top tag annotations against `basePromptText` first so quoted
  // excerpts cannot hijack tag matching, then shift every offset past the
  // prepended quote prefix.
  const basePromptPrefixLength = basePromptText.length - text.length;
  const generated = createInputAnnotationsFromComposerTags(
    basePromptText,
    tags,
    normalizedInlineTags.map((placement) => ({
      start: placement.start + basePromptPrefixLength,
      end: placement.end + basePromptPrefixLength,
      tag: placement.tag,
    })),
  );
  const baseAnnotations = [...generated];
  const seen = new Set(
    generated.map((a) => `${a.start}:${a.end}:${a.text}:${a.reference.id}`),
  );
  for (const annotation of restoredInputAnnotations) {
    if (forceSlash) break;
    const adjusted = {
      ...annotation,
      start: annotation.start + basePromptPrefixLength,
      end: annotation.end + basePromptPrefixLength,
    };
    if (
      annotation.start < 0 ||
      adjusted.end > basePromptText.length ||
      basePromptText.slice(adjusted.start, adjusted.end) !== annotation.text
    ) {
      continue;
    }
    const key = `${adjusted.start}:${adjusted.end}:${adjusted.text}:${adjusted.reference.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    baseAnnotations.push(adjusted);
  }

  const draftInputAnnotations =
    basePromptPrefixLength > 0 || quotePrefixLength > 0
      ? baseAnnotations
          .filter((annotation) => annotation.start >= basePromptPrefixLength)
          .map((annotation) => ({
            ...annotation,
            start: annotation.start - basePromptPrefixLength,
            end: annotation.end - basePromptPrefixLength,
          }))
      : undefined;
  const inputAnnotations =
    quotePrefixLength > 0
      ? baseAnnotations.map((annotation) => ({
          ...annotation,
          start: annotation.start + quotePrefixLength,
          end: annotation.end + quotePrefixLength,
        }))
      : baseAnnotations;
  inputAnnotations.sort((left, right) => left.start - right.start);

  return {
    exceeded: false,
    promptText,
    inputAnnotations,
    ...(draftInputAnnotations ? { draftInputAnnotations } : {}),
    draftReplyQuotes: activeReplyQuotes,
    quotesExpanded: usesQuotes,
  };
}

interface UseComposerReplyQuotesOptions {
  initialStorageKey: string | undefined;
  draftIdentityRef: MutableRefObject<{ storageKey?: string }>;
  disabledRef: MutableRefObject<boolean>;
  shellModeRef: MutableRefObject<boolean>;
  setShellMode: (enabled: boolean) => void;
  focus: () => void;
  emitNotice: (tone: 'warning' | 'error', message: string) => void;
  publishDraftContentRef: MutableRefObject<() => void>;
  markDraftEdited: (storageKey: string | undefined) => void;
  historyBrowseActiveRef: MutableRefObject<boolean>;
  searchModeRef: MutableRefObject<boolean>;
  scheduleDraftSaveRef: MutableRefObject<() => void>;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function useComposerReplyQuotes({
  initialStorageKey,
  draftIdentityRef,
  disabledRef,
  shellModeRef,
  setShellMode,
  focus,
  emitNotice,
  publishDraftContentRef,
  markDraftEdited,
  historyBrowseActiveRef,
  searchModeRef,
  scheduleDraftSaveRef,
  t,
}: UseComposerReplyQuotesOptions) {
  const handleDraftEdited = useCallback(
    (key: string | undefined) => {
      markDraftEdited(key);
      if (historyBrowseActiveRef.current) {
        historyBrowseActiveRef.current = false;
        scheduleDraftSaveRef.current();
      }
    },
    [historyBrowseActiveRef, markDraftEdited, scheduleDraftSaveRef],
  );
  const [replyQuotes, setReplyQuotesState] = useState<ReplyQuote[]>(() =>
    loadReplyQuoteDraft(initialStorageKey),
  );
  const replyQuotesRef = useRef<ReplyQuote[]>([]);
  replyQuotesRef.current = replyQuotes;
  const replyQuotesRevisionRef = useRef(0);
  const focusRef = useRef(focus);
  focusRef.current = focus;
  const emitNoticeRef = useRef(emitNotice);
  emitNoticeRef.current = emitNotice;
  const tRef = useRef(t);
  tRef.current = t;

  const setReplyQuotes = useCallback<typeof setReplyQuotesState>(
    (update) => {
      const key = draftIdentityRef.current.storageKey;
      handleDraftEdited(key);
      const previous = replyQuotesRef.current;
      const rawNext = typeof update === 'function' ? update(previous) : update;
      const next = rawNext.length === 0 ? EMPTY_QUOTES : rawNext;
      if (!areSameReplyQuotes(previous, next)) {
        replyQuotesRevisionRef.current += 1;
      }
      replyQuotesRef.current = next;
      if (!historyBrowseActiveRef.current && !searchModeRef.current) {
        saveReplyQuoteDraft(key, next);
      }
      setReplyQuotesState(next);
      publishDraftContentRef.current();
    },
    [
      draftIdentityRef,
      handleDraftEdited,
      historyBrowseActiveRef,
      publishDraftContentRef,
      searchModeRef,
    ],
  );

  const persistReplyQuotes = useCallback(() => {
    saveReplyQuoteDraft(
      draftIdentityRef.current.storageKey,
      replyQuotesRef.current,
    );
  }, [draftIdentityRef]);

  const replaceReplyQuotes = useCallback(
    (quotes: readonly ReplyQuote[]) => {
      const current = replyQuotesRef.current;
      if (quotes.length === 0 && current.length === 0) return;
      const next = quotes.length === 0 ? EMPTY_QUOTES : [...quotes];
      if (!areSameReplyQuotes(current, next)) {
        replyQuotesRevisionRef.current += 1;
      }
      replyQuotesRef.current = next;
      if (!historyBrowseActiveRef.current && !searchModeRef.current) {
        saveReplyQuoteDraft(draftIdentityRef.current.storageKey, next);
      }
      setReplyQuotesState(next);
    },
    [draftIdentityRef, historyBrowseActiveRef, searchModeRef],
  );

  const decodeHistory = useCallback(
    (text: string, allowQuotes = !shellModeRef.current): string => {
      if (!allowQuotes) return text;
      if (!text.startsWith('> [')) {
        replaceReplyQuotes([]);
        return text;
      }
      const parsed = parseReplyQuotesFromMessage(text);
      if (parsed.quotes.length === 0) {
        replaceReplyQuotes([]);
        return text;
      }
      replaceReplyQuotes(parsed.quotes);
      return parsed.body;
    },
    [replaceReplyQuotes, shellModeRef],
  );

  const encodeHistory = useCallback(
    (text: string, includeQuotes = !shellModeRef.current): string => {
      const quotes = includeQuotes ? replyQuotesRef.current : [];
      return quotes.length > 0
        ? expandPromptWithReplyQuotes(quotes, text)
        : text;
    },
    [shellModeRef],
  );

  const addReplyQuote = useCallback(
    (quote: ReplyQuote) => {
      if (disabledRef.current) return;
      if (shellModeRef.current) setShellMode(false);
      const current = replyQuotesRef.current;
      if (current.some((existing) => isSameReplyQuote(existing, quote))) {
        focusRef.current();
        return;
      }
      if (current.length >= MAX_REPLY_QUOTES_PER_MESSAGE) {
        emitNoticeRef.current(
          'warning',
          tRef.current('replyQuote.limitReached', {
            max: MAX_REPLY_QUOTES_PER_MESSAGE,
          }),
        );
        focusRef.current();
        return;
      }
      setReplyQuotes([...current, quote]);
      focusRef.current();
    },
    [disabledRef, focusRef, setReplyQuotes, setShellMode, shellModeRef],
  );

  const removeReplyQuote = useCallback(
    (index: number) => {
      if (disabledRef.current) return;
      setReplyQuotes((current) => current.filter((_, i) => i !== index));
    },
    [disabledRef, setReplyQuotes],
  );

  const restoreReplyQuotes = useCallback(
    (quotes: readonly ReplyQuote[]) => {
      if (quotes.length === 0) return;
      if (shellModeRef.current) setShellMode(false);
      setReplyQuotes((current) => {
        const next = [...current];
        for (const quote of quotes) {
          if (next.length >= MAX_REPLY_QUOTES_PER_MESSAGE) break;
          if (!next.some((existing) => isSameReplyQuote(existing, quote))) {
            next.push(quote);
          }
        }
        return next;
      });
    },
    [setReplyQuotes, setShellMode, shellModeRef],
  );

  const decodeInput = useCallback(
    (text: string): string => {
      if (!text.startsWith('> [')) return text;
      const parsed = parseReplyQuotesFromMessage(text);
      if (parsed.quotes.length === 0) return text;
      restoreReplyQuotes(parsed.quotes);
      return parsed.body;
    },
    [restoreReplyQuotes],
  );

  const canAcceptInputQuotes = useCallback(
    (text: string, clearExisting: boolean): boolean => {
      if (!text.startsWith('> [')) return true;
      const parsed = parseReplyQuotesFromMessage(text);
      if (parsed.quotes.length === 0) return true;
      const next = clearExisting ? [] : [...replyQuotesRef.current];
      for (const quote of parsed.quotes) {
        if (!next.some((existing) => isSameReplyQuote(existing, quote))) {
          next.push(quote);
        }
      }
      if (next.length <= MAX_REPLY_QUOTES_PER_MESSAGE) return true;
      emitNoticeRef.current(
        'warning',
        tRef.current('replyQuote.limitReached', {
          max: MAX_REPLY_QUOTES_PER_MESSAGE,
        }),
      );
      return false;
    },
    [],
  );

  const restoredPromptQuoteOffsetRef = useRef(0);
  const prepareRestore = useCallback(
    (text: string, allowQuotes: boolean): string => {
      if (!allowQuotes || !text.startsWith('> [')) {
        restoredPromptQuoteOffsetRef.current = 0;
        return text;
      }
      const parsed = parseReplyQuotesFromMessage(text);
      if (parsed.quotes.length === 0) {
        restoredPromptQuoteOffsetRef.current = 0;
        return text;
      }
      restoreReplyQuotes(parsed.quotes);
      restoredPromptQuoteOffsetRef.current = parsed.bodyStartOffset;
      return parsed.body;
    },
    [restoreReplyQuotes],
  );
  const consumeRestoredAnnotations = useCallback(
    <T extends { start: number; end: number }>(
      annotations: readonly T[],
    ): T[] => {
      const offset = restoredPromptQuoteOffsetRef.current;
      restoredPromptQuoteOffsetRef.current = 0;
      if (offset <= 0) return annotations as T[];
      return annotations
        .filter((annotation) => annotation.start >= offset)
        .map((annotation) => ({
          ...annotation,
          start: annotation.start - offset,
          end: annotation.end - offset,
        }));
    },
    [],
  );

  const clearReplyQuotes = useCallback(
    (primaryKey?: string, secondaryKey?: string, skip = false) => {
      if (skip) return;
      saveReplyQuoteDraft(
        primaryKey ?? draftIdentityRef.current.storageKey,
        EMPTY_QUOTES,
      );
      saveReplyQuoteDraft(secondaryKey, EMPTY_QUOTES);
      setReplyQuotes(EMPTY_QUOTES);
    },
    [draftIdentityRef, setReplyQuotes],
  );

  const switchReplyQuotes = useCallback(
    (
      previousKey: string | undefined,
      nextKey: string | undefined,
      savePrevious: boolean,
      transferDraftToTarget: boolean,
      carryCurrentDraft: boolean,
    ) => {
      if (savePrevious) {
        saveReplyQuoteDraft(
          previousKey,
          transferDraftToTarget ? [] : replyQuotesRef.current,
        );
      }
      if (carryCurrentDraft) {
        saveReplyQuoteDraft(nextKey, replyQuotesRef.current);
      } else {
        replaceReplyQuotes(loadReplyQuoteDraft(nextKey));
      }
    },
    [replaceReplyQuotes],
  );

  const buildSubmission = useCallback(
    (
      text: string,
      tags: readonly WebShellComposerTag[],
      normalizedInlineTags: readonly InlineTagPlacement[],
      isShellMode: boolean,
      forceSlash: boolean,
      slashCommandNames: ReadonlySet<string>,
      slashCommandHandled: boolean,
      shellCommandEnabled: boolean,
      useDraftQuotes: boolean,
      restoredInputAnnotations: readonly DaemonInputAnnotation[],
      buildBasePrompt: (
        text: string,
        tags: readonly WebShellComposerTag[],
      ) => string,
    ): BuildSubmittedPromptResult =>
      buildSubmittedPromptAndAnnotations({
        text,
        tags,
        normalizedInlineTags,
        isShellMode,
        forceSlash,
        slashCommandNames,
        slashCommandHandled,
        shellCommandEnabled,
        activeReplyQuotes:
          useDraftQuotes && !isShellMode && !forceSlash
            ? replyQuotesRef.current
            : [],
        restoredInputAnnotations,
        buildBasePrompt,
        emitTooLong: (current, max) =>
          emitNoticeRef.current(
            'error',
            tRef.current('replyQuote.promptTooLong', { current, max }),
          ),
      }),
    [],
  );

  const hasActiveQuotes = useCallback(
    (isShellMode: boolean, useDraftQuotes: boolean) =>
      useDraftQuotes && !isShellMode && replyQuotesRef.current.length > 0,
    [],
  );

  const getReplyQuotes = useCallback(() => replyQuotesRef.current, []);

  return useMemo(
    () => ({
      replyQuotes,
      replyQuotesRef,
      replyQuotesRevisionRef,
      replaceReplyQuotes,
      persistReplyQuotes,
      addReplyQuote,
      restoreReplyQuotes,
      removeReplyQuote,
      clearReplyQuotes,
      switchReplyQuotes,
      prepareRestore,
      consumeRestoredAnnotations,
      hasActiveQuotes,
      buildSubmission,
      getReplyQuotes,
      decodeHistory,
      encodeHistory,
      decodeInput,
      canAcceptInputQuotes,
      publicApi: { replyQuotes, addReplyQuote, removeReplyQuote },
    }),
    [
      addReplyQuote,
      buildSubmission,
      canAcceptInputQuotes,
      clearReplyQuotes,
      consumeRestoredAnnotations,
      decodeInput,
      decodeHistory,
      encodeHistory,
      getReplyQuotes,
      hasActiveQuotes,
      persistReplyQuotes,
      prepareRestore,
      removeReplyQuote,
      replaceReplyQuotes,
      replyQuotes,
      restoreReplyQuotes,
      switchReplyQuotes,
    ],
  );
}
