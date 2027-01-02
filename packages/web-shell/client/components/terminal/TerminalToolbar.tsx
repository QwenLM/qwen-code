/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { Terminal } from '@xterm/xterm';
import type {
  SearchAddon as Search,
  ISearchResultChangeEvent,
} from '@xterm/addon-search';
import {
  ArrowDown,
  ArrowUp,
  CaseSensitive,
  ClipboardPaste,
  Copy,
  Eraser,
  Regex,
  Search as Find,
  X,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { writeClipboardText } from '../../utils/clipboard';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { TerminalMobileKeys } from './TerminalMobileKeys';

interface Props {
  term: Terminal;
  SearchAddon: typeof Search;
  cwd?: string;
  active: boolean;
  touch: boolean;
  status: string;
  scopeRef?: React.RefObject<HTMLElement | null>;
  onOverlayCopied?: () => void;
  children: ReactNode;
}

function sanitizePaste(text: string) {
  let sanitized = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      code === 0x1b &&
      (text.startsWith('[200~', i + 1) || text.startsWith('[201~', i + 1))
    ) {
      i += 5;
      continue;
    }
    if (
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      (code >= 0x20 && code <= 0x7e) ||
      code >= 0xa0
    ) {
      sanitized += text[i];
    }
  }
  return sanitized;
}

export function TerminalToolbar({
  term,
  SearchAddon,
  cwd,
  active,
  touch,
  status,
  scopeRef,
  onOverlayCopied,
  children,
}: Props) {
  const { t } = useI18n();
  const [searching, setSearching] = useState(false);
  const [preview, setPreview] = useState('');
  const [feedback, setFeedback] = useState<{
    key: string;
    id: number;
  } | null>(null);
  const [selected, setSelected] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const generation = useRef(0);
  const focusSearch = useRef(false);
  const feedbackSeq = useRef(0);
  const [composing, setComposing] = useState(false);
  const writable = active && status === 'connected';
  const acceptsAuxInput = writable && !composing;
  const acceptsPaste = acceptsAuxInput && !(touch && (searching || preview));
  const clipboardReadAvailable =
    typeof navigator !== 'undefined' &&
    typeof navigator.clipboard?.readText === 'function';

  useLayoutEffect(() => {
    const element = term.element;
    if (!touch || !element) return;
    const start = () => {
      invalidatePaste();
      setComposing(true);
    };
    const end = () => setComposing(false);
    element.addEventListener('compositionstart', start, true);
    element.addEventListener('compositionend', end, true);
    element.addEventListener('blur', end, true);
    return () => {
      element.removeEventListener('compositionstart', start, true);
      element.removeEventListener('compositionend', end, true);
      element.removeEventListener('blur', end, true);
      end();
    };
  }, [term, touch]);

  useLayoutEffect(() => {
    setSelected(false);
    const listener = term.onSelectionChange(() =>
      setSelected(term.hasSelection()),
    );
    return () => listener.dispose();
  }, [term]);

  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(null), 2000);
    return () => clearTimeout(timer);
  }, [feedback]);

  useLayoutEffect(() => {
    setPreview('');
    return invalidatePaste;
  }, [term, writable]);

  function invalidatePaste() {
    generation.current++;
  }

  function notifyFeedback(key: string) {
    feedbackSeq.current += 1;
    setFeedback({ key, id: feedbackSeq.current });
  }

  async function copy(
    text: string,
    options: { feedback?: boolean; refocus?: boolean } = {},
  ) {
    if (!text) return;
    const keepOverlayFocus =
      typeof document !== 'undefined' &&
      document.activeElement instanceof Element &&
      document.activeElement.closest('[data-terminal-ai]') !== null;
    const write = writeClipboardText(text);
    if (!searching && options.refocus !== false && !keepOverlayFocus)
      term.focus();
    try {
      await write;
      if (options.feedback !== false) notifyFeedback('terminal.surface.copied');
      else onOverlayCopied?.();
    } catch {
      notifyFeedback('terminal.surface.clipboard');
    }
  }

  function paste(rawText: string) {
    const text = sanitizePaste(rawText);
    if (!acceptsPaste || !text) return;
    if (/[\r\n]/.test(text)) {
      setPreview(text);
      return;
    }
    if (preview) return;
    term.paste(text);
    if (!touch) term.focus();
  }

  async function readClipboard() {
    if (!acceptsPaste) return;
    const request = ++generation.current;
    try {
      const text = await navigator.clipboard.readText();
      if (request === generation.current) paste(text);
    } catch {
      if (request === generation.current)
        notifyFeedback('terminal.surface.clipboard');
    }
  }

  function openSearch() {
    setSearching(true);
    if (touch) invalidatePaste();
    if (touch && preview) {
      cancel.current?.focus();
      return;
    }
    if (touch) input.current?.focus();
    input.current?.select();
    focusSearch.current = input.current === null;
  }

  useLayoutEffect(() => {
    const element = term.element;
    if (!element || !active) return;
    const terminalElement = element;
    const scope = scopeRef?.current ?? terminalElement;
    function key(event: KeyboardEvent) {
      if (
        event.isComposing ||
        event.altKey ||
        !(event.metaKey || (event.ctrlKey && event.shiftKey)) ||
        (event.target instanceof Element &&
          event.target.closest('[data-terminal-ai] textarea'))
      )
        return;
      const target = event.target;
      const targetNode = target instanceof Node ? target : null;
      const insideTerminal =
        targetNode !== null && terminalElement.contains(targetNode);
      const textEntryOutsideTerminal =
        !insideTerminal &&
        target instanceof HTMLElement &&
        target.closest('input, textarea, [contenteditable="true"]') !== null;
      const inOverlay =
        target instanceof Element &&
        target.closest('[data-terminal-ai]') !== null;
      const selection = window.getSelection();
      const domSelectionOutsideTerminal =
        !insideTerminal &&
        selection !== null &&
        !selection.isCollapsed &&
        selection.anchorNode !== null &&
        !terminalElement.contains(selection.anchorNode);
      const canCopyTerminalSelection =
        insideTerminal ||
        (inOverlay && term.hasSelection()) ||
        (!textEntryOutsideTerminal &&
          !domSelectionOutsideTerminal &&
          term.hasSelection());
      const letter = event.key.toLowerCase();
      if (letter === 'f' || event.code === 'KeyF') {
        openSearch();
      } else if (
        canCopyTerminalSelection &&
        (letter === 'c' || event.code === 'KeyC')
      ) {
        void copy(term.getSelection(), {
          feedback: !inOverlay,
          refocus: !inOverlay,
        });
      } else {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
    }
    function clipboard(event: ClipboardEvent) {
      event.preventDefault();
      event.stopPropagation();
      generation.current++;
      paste(event.clipboardData?.getData('text/plain') ?? '');
    }
    scope.addEventListener('keydown', key, true);
    element.addEventListener('paste', clipboard, true);
    return () => {
      scope.removeEventListener('keydown', key, true);
      element.removeEventListener('paste', clipboard, true);
    };
  });

  useLayoutEffect(() => {
    if (touch) {
      if (preview) {
        cancel.current?.focus();
        return;
      }
      if (searching && active && focusSearch.current) input.current?.focus();
      focusSearch.current = false;
      return;
    }
    if (searching && active) input.current?.focus();
    else if (preview) cancel.current?.focus();
  }, [preview, searching, active, term, touch]);

  function closeSearch() {
    term.clearSelection();
    setSearching(false);
    if (!preview) term.focus();
  }

  function close() {
    if (preview) {
      setPreview('');
      if (searching) focusSearch.current = true;
      term.focus();
    } else {
      closeSearch();
    }
  }

  return (
    <div
      className="max-h-[60%] overflow-auto border-b border-border bg-background px-2 py-1 text-xs text-foreground"
      style={touch ? { touchAction: 'pan-y' } : undefined}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.preventDefault();
          close();
        }
      }}
    >
      <div className="flex flex-wrap items-center gap-1">
        {children}
        {cwd && (
          <Button
            variant="ghost"
            size="xs"
            className={`${touch ? 'h-[44px]' : ''} min-w-0 flex-1 basis-28 justify-start text-muted-foreground`}
            title={cwd}
            aria-label={`${t('terminal.surface.copyPath')}: ${cwd}`}
            onClick={() => void copy(cwd)}
          >
            {t('terminal.surface.cwd')}{' '}
            <bdi dir="ltr" className="truncate">
              {cwd}
            </bdi>
            <Copy />
          </Button>
        )}
        <div className="flex items-center">
          <Button
            size="icon-sm"
            variant="ghost"
            className={touch ? 'size-[44px]' : undefined}
            title={t('terminal.surface.search')}
            aria-label={t('terminal.surface.search')}
            aria-expanded={searching}
            onClick={() => (searching ? closeSearch() : openSearch())}
          >
            <Find />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            className={touch ? 'size-[44px]' : undefined}
            title={t('terminal.surface.copy')}
            aria-label={t('terminal.surface.copy')}
            disabled={!selected}
            onClick={() => void copy(term.getSelection())}
          >
            <Copy />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            className={touch ? 'size-[44px]' : undefined}
            title={t('terminal.surface.paste')}
            aria-label={t('terminal.surface.paste')}
            disabled={!acceptsPaste || !!preview || !clipboardReadAvailable}
            onClick={() => void readClipboard()}
          >
            <ClipboardPaste />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            className={touch ? 'size-[44px]' : undefined}
            title={t('terminal.surface.clear')}
            aria-label={t('terminal.surface.clear')}
            onClick={() => {
              term.clear();
              term.clearSelection();
              setSearching(false);
              term.focus();
            }}
          >
            <Eraser />
          </Button>
        </div>
      </div>
      {touch && (
        <TerminalMobileKeys term={term} disabled={!acceptsPaste || !!preview} />
      )}
      {feedback && <div role="status">{t(feedback.key)}</div>}
      {searching && (
        <TerminalSearch
          term={term}
          SearchAddon={SearchAddon}
          input={input}
          close={closeSearch}
          touch={touch}
        />
      )}
      {preview && (
        <div role="group" aria-label={t('terminal.surface.preview')}>
          {t('terminal.surface.preview')}
          <pre
            dir="ltr"
            className="max-h-24 overflow-auto whitespace-pre-wrap break-all bg-muted p-1"
          >
            {preview}
          </pre>
          <Button
            ref={cancel}
            size="sm"
            variant="outline"
            className={touch ? 'h-[44px]' : undefined}
            onClick={close}
          >
            {t('common.cancel')}
          </Button>
          <Button
            size="sm"
            className={touch ? 'h-[44px]' : undefined}
            disabled={!acceptsAuxInput}
            onClick={() => {
              if (acceptsAuxInput) term.paste(preview);
              close();
            }}
          >
            {t('terminal.surface.paste')}
          </Button>
        </div>
      )}
    </div>
  );
}

function TerminalSearch({
  term,
  SearchAddon,
  input,
  close,
  touch,
}: Pick<Props, 'term' | 'SearchAddon'> & {
  input: React.Ref<HTMLInputElement>;
  close(): void;
  touch: boolean;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [regex, setRegex] = useState(false);
  const [caseSensitive, setCase] = useState(false);
  const [result, setResult] = useState<ISearchResultChangeEvent>();
  const [invalid, setInvalid] = useState(false);
  const addon = useRef<Search | null>(null);
  useLayoutEffect(() => {
    const search = new SearchAddon();
    addon.current = search;
    term.loadAddon(search);
    const listener = search.onDidChangeResults(setResult);
    return () => {
      listener.dispose();
      search.dispose();
      addon.current = null;
    };
  }, [term, SearchAddon]);

  function find(previous = false, incremental = false) {
    const search = addon.current;
    if (!search) return;
    setInvalid(false);
    if (!query) {
      search.clearDecorations();
      term.clearSelection();
      setResult(undefined);
      return;
    }
    if (regex) {
      try {
        new RegExp(query);
      } catch {
        search.clearDecorations();
        term.clearSelection();
        setInvalid(true);
        return;
      }
    }
    const options = {
      regex,
      caseSensitive,
      incremental,
      decorations: {
        matchBorder: '#b68a2c',
        activeMatchBorder: '#438aff',
        matchOverviewRuler: '#b68a2c',
        activeMatchColorOverviewRuler: '#438aff',
      },
    };
    if (previous) search.findPrevious(query, options);
    else search.findNext(query, options);
  }
  useEffect(() => {
    // xterm caches highlights by query; toggling options can keep the same text.
    addon.current?.clearDecorations();
    find(false, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [term, query, regex, caseSensitive]);
  return (
    <div
      className="flex flex-wrap items-center gap-1"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
    >
      <Input
        ref={input}
        className={`${touch ? 'h-[44px]' : 'h-7'} flex-1 basis-24`}
        aria-label={t('terminal.surface.search')}
        placeholder={t('terminal.surface.search')}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault();
            find(event.shiftKey);
          }
        }}
      />
      <span role="status" dir="ltr" className="tabular-nums">
        {invalid
          ? t('terminal.surface.invalid')
          : result && result.resultIndex < 0 && result.resultCount
            ? `${result.resultCount}+`
            : `${(result?.resultIndex ?? -1) + 1}/${result?.resultCount ?? 0}`}
      </span>
      <div className="flex">
        <Button
          variant={caseSensitive ? 'secondary' : 'ghost'}
          size="icon-sm"
          className={touch ? 'size-[44px]' : undefined}
          aria-pressed={caseSensitive}
          aria-label={t('terminal.surface.case')}
          title={t('terminal.surface.case')}
          onClick={() => setCase(!caseSensitive)}
        >
          <CaseSensitive />
        </Button>
        <Button
          variant={regex ? 'secondary' : 'ghost'}
          size="icon-sm"
          className={touch ? 'size-[44px]' : undefined}
          aria-pressed={regex}
          aria-label={t('terminal.surface.regex')}
          title={t('terminal.surface.regex')}
          onClick={() => setRegex(!regex)}
        >
          <Regex />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          className={touch ? 'size-[44px]' : undefined}
          disabled={!query || invalid}
          aria-label={t('terminal.surface.previous')}
          title={t('terminal.surface.previous')}
          onClick={() => find(true)}
        >
          <ArrowUp />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          className={touch ? 'size-[44px]' : undefined}
          disabled={!query || invalid}
          aria-label={t('terminal.surface.next')}
          title={t('terminal.surface.next')}
          onClick={() => find()}
        >
          <ArrowDown />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          className={touch ? 'size-[44px]' : undefined}
          aria-label={t('common.close')}
          title={t('common.close')}
          onClick={close}
        >
          <X />
        </Button>
      </div>
    </div>
  );
}
