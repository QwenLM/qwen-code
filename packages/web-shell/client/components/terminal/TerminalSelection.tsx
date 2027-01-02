/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Terminal } from '@xterm/xterm';
import { useI18n } from '../../i18n';
import { terminalAi } from '../../i18n/terminal-ai';
import { TerminalLinks, type TerminalLinkActions } from './TerminalLinks';
import { useCopiedFlash } from '../../hooks/useCopiedFlash';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../../utils/clipboard';
import { isCommandPrefix } from '../composer/shell-mode-input';
import { escapeSqlPromptText } from '../table-selection/selection';
import type { TableComposer } from '../table-selection/TableSelectionAction';
import { Button } from '../ui/button';
import { isImeComposing, preserveOverlayFocus } from './terminal-overlay';

const TERMINAL_KEY_CODES: Record<string, number> = {
  Backspace: 8,
  Enter: 13,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Delete: 46,
  Home: 36,
  End: 35,
  Insert: 45,
  PageUp: 33,
  PageDown: 34,
  F1: 112,
  F2: 113,
  F3: 114,
  F4: 115,
  F5: 116,
  F6: 117,
  F7: 118,
  F8: 119,
  F9: 120,
  F10: 121,
  F11: 122,
  F12: 123,
};
const TERMINAL_FORWARD_KEYS = new Set(Object.keys(TERMINAL_KEY_CODES));
const TERMINAL_CONTROL_KEY_CODES: Record<string, number> = {
  '\\': 220,
  ']': 221,
  '[': 219,
};
const TERMINAL_CODE_KEY_CODES: Record<string, number> = {
  Space: 32,
  Digit0: 48,
  Digit1: 49,
  Digit2: 50,
  Digit3: 51,
  Digit4: 52,
  Digit5: 53,
  Digit6: 54,
  Digit7: 55,
  Digit8: 56,
  Digit9: 57,
  Semicolon: 186,
  Equal: 187,
  Comma: 188,
  Minus: 189,
  Period: 190,
  Slash: 191,
  Backquote: 192,
  BracketLeft: 219,
  Backslash: 220,
  BracketRight: 221,
  Quote: 222,
};

function copyModifierState(target: KeyboardEvent, source: KeyboardEvent): void {
  if (typeof source.getModifierState !== 'function') return;
  Object.defineProperty(target, 'getModifierState', {
    value: (key: string) => source.getModifierState(key),
  });
}

function forwardTerminalKey(term: Terminal, native: KeyboardEvent): boolean {
  const textarea = term.textarea;
  if (!textarea || isImeComposing(native)) return false;
  const codeKey =
    native.code.length === 4 && native.code.startsWith('Key')
      ? native.code.charCodeAt(3)
      : 0;
  const letterKey =
    native.key.length === 1 && /^[a-z]$/i.test(native.key)
      ? native.key.toUpperCase().charCodeAt(0)
      : 0;
  const ctrlPrintable =
    native.ctrlKey &&
    !native.altKey &&
    !native.metaKey &&
    native.key.length === 1 &&
    (!native.shiftKey || native.key === '_' || native.key === '@');
  const ctrlCode =
    codeKey ||
    letterKey ||
    TERMINAL_CODE_KEY_CODES[native.code] ||
    TERMINAL_CONTROL_KEY_CODES[native.key] ||
    0;
  const plainPrintable =
    native.key.length === 1 &&
    !native.ctrlKey &&
    !native.altKey &&
    !native.metaKey;
  const specialKey = TERMINAL_FORWARD_KEYS.has(native.key) && !native.metaKey;
  const altKeyChar =
    native.key.length === 1 && native.altKey && !native.metaKey;
  const altGraphChar = altKeyChar && native.getModifierState('AltGraph');
  if (!plainPrintable && !specialKey && !ctrlPrintable && !altKeyChar)
    return false;
  const keyCode =
    native.keyCode ||
    TERMINAL_KEY_CODES[native.key] ||
    (ctrlPrintable ? ctrlCode : 0);
  const pressable =
    native.key.length === 1 &&
    !native.metaKey &&
    (!native.ctrlKey || native.altKey);
  if (!keyCode && !pressable) return false;
  const init: KeyboardEventInit = {
    key: native.key,
    code: native.code,
    bubbles: true,
    cancelable: true,
    ctrlKey: altGraphChar ? false : native.ctrlKey,
    shiftKey: native.shiftKey,
    altKey: altGraphChar ? false : native.altKey,
    metaKey: native.metaKey,
    repeat: native.repeat,
  };
  const down = new KeyboardEvent('keydown', init);
  copyModifierState(down, native);
  if (keyCode) {
    Object.defineProperty(down, 'keyCode', { get: () => keyCode });
    Object.defineProperty(down, 'which', { get: () => keyCode });
  }
  textarea.dispatchEvent(down);
  if (!down.defaultPrevented && pressable) {
    const press = new KeyboardEvent('keypress', init);
    copyModifierState(press, native);
    const pressCode = native.key.charCodeAt(0);
    for (const prop of ['keyCode', 'which', 'charCode'] as const) {
      const value = prop === 'charCode' ? pressCode : keyCode;
      if (value) Object.defineProperty(press, prop, { get: () => value });
    }
    textarea.dispatchEvent(press);
  }
  return true;
}

export function TerminalSelection({
  term,
  composer,
  links,
  copiedSignal = 0,
}: {
  term: Terminal;
  composer?: TableComposer;
  links?: TerminalLinkActions;
  copiedSignal?: number;
}) {
  const { language, t } = useI18n();
  const m = terminalAi[language];
  const [selection, setSelection] = useState('');
  const [blocked, setBlocked] = useState<
    'draft' | 'prefix' | 'unavailable' | undefined
  >(undefined);
  const [copied, flash] = useCopiedFlash();
  const [copiedSelection, setCopiedSelection] = useState<string>();
  const sectionRef = useRef<HTMLElement>(null);
  const copyButtonRef = useRef<HTMLButtonElement>(null);
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const lastCopiedSignal = useRef(copiedSignal);
  useEffect(() => {
    setCopiedSelection(undefined);
  }, [selection]);
  useEffect(() => {
    if (copiedSignal === lastCopiedSignal.current) return;
    lastCopiedSignal.current = copiedSignal;
    setCopiedSelection(selectionRef.current);
    flash();
  }, [copiedSignal, flash]);
  useLayoutEffect(() => {
    let hadSelection = false;
    const update = () => {
      const next = term.getSelection();
      const cleared = hadSelection && !next && !term.hasSelection();
      hadSelection = !!next;
      if (!next && sectionRef.current?.contains(document.activeElement))
        term.focus();
      // xterm's clearSelection leaves its last reported coordinates cached.
      if (cleared) term.select(0, 0, 0);
      setSelection(next);
      setBlocked(undefined);
    };
    update();
    const listener = term.onSelectionChange(update);
    const terminalElement = term.element;
    const focusActions = (event: KeyboardEvent) => {
      const copy = copyButtonRef.current;
      if (
        !copy ||
        event.target !== term.textarea ||
        event.defaultPrevented ||
        event.key !== 'Tab' ||
        event.shiftKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.isComposing
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      copy.focus();
    };
    // Capture Tab before xterm can send it to the shell.
    terminalElement?.addEventListener('keydown', focusActions, true);
    return () => {
      listener.dispose();
      terminalElement?.removeEventListener('keydown', focusActions, true);
    };
  }, [term]);
  if (!selection) return null;
  const excerpt = selection.slice(0, 4096).replace(/[\uD800-\uDBFF]$/u, '');
  function add(ask: boolean) {
    if (!composer) return;
    const editor = composer.editor.current;
    if (editor?.isShellMode()) {
      setBlocked('draft');
      return;
    }
    if (!composer.enabled || !composer.isCurrent() || !editor?.insertText) {
      setBlocked('unavailable');
      return;
    }
    const original = editor.getText();
    if (isCommandPrefix(original)) {
      setBlocked('prefix');
      return;
    }
    setBlocked(undefined);
    const prefix = original ? '\n' : '';
    const quote = escapeSqlPromptText(
      excerpt
        .split(/\r\n?|\n/)
        .map((line) => `> ${line}`)
        .join('\n'),
    );
    editor.insertText(
      prefix + (ask ? m['terminal.ai.prompt'] + '\n' : '') + quote + '\n',
      { position: 'end', suppressSessionSuggestion: true },
    );
    term.clearSelection();
    const focus = () => {
      if (composer.isCurrent() && composer.editor.current === editor)
        editor.focus();
    };
    if (composer.reveal) {
      composer.reveal(focus);
      requestAnimationFrame(focus);
    } else focus();
  }
  // Resizing xterm to make room for actions clears its selection.
  const end = term.getSelectionPosition()?.end.y;
  const above =
    end !== undefined && end - term.buffer.active.viewportY >= term.rows / 2;
  const blockedMessage =
    blocked === 'prefix'
      ? m['terminal.ai.blockedPrefix']
      : blocked === 'draft'
        ? m['terminal.ai.blocked']
        : blocked === 'unavailable'
          ? m['terminal.ai.blockedUnavailable']
          : undefined;
  return (
    <section
      ref={sectionRef}
      aria-label={
        composer ? m['terminal.ai.warning'] : t('artifact.selectionMenuLabel')
      }
      className={`absolute left-2 right-2 z-10 overflow-auto rounded border bg-background p-2 text-xs text-foreground shadow-md ${above ? 'top-2' : ''}`}
      style={{
        maxHeight: '40%',
        ...(above ? {} : { bottom: 'calc(var(--spacing) * 2)' }),
      }}
      onMouseDown={preserveOverlayFocus}
      onKeyDown={(event) => {
        if (event.key === 'Tab') return;
        if (event.key === 'Escape' && !isImeComposing(event.nativeEvent)) {
          event.preventDefault();
          event.stopPropagation();
          term.clearSelection();
          setSelection('');
          setBlocked(undefined);
          term.focus();
          return;
        }
        if (isImeComposing(event.nativeEvent)) {
          event.stopPropagation();
          return;
        }
        const target = event.target;
        if (
          target instanceof HTMLElement &&
          target.dataset.terminalSelectionExcerpt === 'true'
        ) {
          event.stopPropagation();
          return;
        }
        const onButton =
          target instanceof HTMLElement && target.closest('button') !== null;
        if (
          onButton &&
          !event.ctrlKey &&
          !event.altKey &&
          !event.metaKey &&
          (event.key === ' ' || event.key === 'Enter')
        ) {
          event.stopPropagation();
          return;
        }
        if (forwardTerminalKey(term, event.nativeEvent)) {
          event.preventDefault();
          event.stopPropagation();
          term.focus();
        }
      }}
    >
      <pre
        dir="ltr"
        tabIndex={0}
        data-terminal-selection-excerpt="true"
        className="whitespace-pre-wrap break-all"
      >
        {excerpt}
      </pre>
      {composer && (
        <p>
          {m['terminal.ai.warning']}{' '}
          {selection.length > excerpt.length && m['terminal.ai.clip']}
        </p>
      )}
      <div className="flex flex-wrap gap-1">
        <Button
          ref={copyButtonRef}
          type="button"
          variant="outline"
          size="sm"
          onClick={() =>
            void writeClipboardText(selection)
              .then(() => {
                setCopiedSelection(selection);
                flash();
              })
              .catch(warnClipboardWriteFailure)
          }
        >
          {copied && copiedSelection === selection
            ? t('code.copied')
            : t('code.copy')}
        </Button>
        {composer && (
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => add(false)}
            >
              {m['terminal.ai.add']}
            </Button>
            <Button type="button" size="sm" onClick={() => add(true)}>
              {m['terminal.ai.ask']}
            </Button>
          </>
        )}
        {links && (
          <TerminalLinks selection={selection} term={term} links={links} />
        )}
      </div>
      {composer && blockedMessage && <p role="alert">{blockedMessage}</p>}
    </section>
  );
}
