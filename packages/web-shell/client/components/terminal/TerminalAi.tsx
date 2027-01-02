/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import type { Terminal } from '@xterm/xterm';
import { useI18n } from '../../i18n';
import { terminalAi } from '../../i18n/terminal-ai';
import { useCopiedFlash } from '../../hooks/useCopiedFlash';
import type { ShellKind } from '../../hooks/shell-path-escape';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../../utils/clipboard';
import { useTranscriptRenderMode } from '../../transcriptRenderMode';
import type { ArtifactPanelTab } from '../artifacts/ArtifactPanel';
import { isCommandPrefix } from '../composer/shell-mode-input';
import type { TableComposer } from '../table-selection/TableSelectionAction';
import { escapeSqlPromptText } from '../table-selection/selection';
import { Button } from '../ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';

export interface Targets {
  tabs: Array<{ id: string; title: string }>;
  current?: string;
  stage(command: string, id?: string): void;
}
export const TerminalTargets = createContext<Targets | undefined>(undefined);

export interface TerminalBridge {
  composer: TableComposer;
  cwd: string;
  sessionId?: string;
  revision?: number;
  command?: string;
  editCommand?: (command: string) => void;
  dismiss(): void;
}

export function isSafeTerminalCommand(text: string): boolean {
  return !!text.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text);
}

const SHELL_PROMPT_PATTERNS: Record<ShellKind | 'fish', RegExp> = {
  bash: /^(?:[$%]|(?:\[[A-Za-z0-9._-]+@[^\]\r\n]*\]|[A-Za-z0-9._-]+@[A-Za-z0-9._-]+)(?:[ \t]+[^\s]+[ \t]*[#$%]|:[^\s]*[ \t]*[$%]|:[^\s]*[#$%]|[ \t]*[#$%]))(?:[ \t]+|$)/,
  fish: /^(?:[$%]|(?:\[[A-Za-z0-9._-]+@[^\]\r\n]*\]|[A-Za-z0-9._-]+@[A-Za-z0-9._-]+)(?:[ \t]+[^\s>]+[ \t]*[>#%$]|:[^\s]*[>#%$]|[ \t]*[>#%$]))(?:[ \t]+|$)/,
  powershell:
    /^PS(?:[ \t]+(?:[A-Za-z]:|\\\\|~|\/)(?:[^>|<>;"\r\n ]| [^ />|<>;"\r\n-])*)?>/i,
  cmd: /^(?:[A-Za-z]:|\\\\[^\\\s>|<>;"'\r\n]+\\[^\\\s>|<>;"'\r\n]+)(?:[^>|<>;"\r\n ]| [^ />|<>;"\r\n-])*>/,
};

export interface ResolvedTerminalCommand {
  command: string;
  stageable: boolean;
}

function resolveCommandPrompt(
  trimmed: string,
  shell: ShellKind | 'fish',
): ResolvedTerminalCommand {
  const match = SHELL_PROMPT_PATTERNS[shell].exec(trimmed);
  if (!match) return { command: trimmed, stageable: true };
  const restRaw = trimmed.slice(match[0].length);
  const hadSpace = /^[ \t]/.test(restRaw);
  const rest = restRaw.replace(/^[ \t]+/, '');
  if (!rest) return { command: '', stageable: true };
  if (shell === 'bash' || shell === 'fish') {
    return { command: rest, stageable: true };
  }
  const tokens = rest.split(/[ \t]+/);
  const firstToken = tokens[0]!;
  const secondToken = tokens[1];
  const promptPath = match[0].slice(0, -1).replace(/^PS[ \t]+/i, '');
  const lastSegment = promptPath.split('\\').pop() ?? promptPath;
  const relativePath = promptPath
    .replace(/^[A-Za-z]:/, '')
    .replace(/^\\\\[^\\]+\\[^\\]+/, '')
    .replace(/^~/, '');
  const nestedPath = relativePath.split(/[\\/]+/).filter(Boolean).length > 1;
  if (
    (firstToken.includes('.') && !/^\.{1,2}[\\/]/.test(firstToken)) ||
    /\.(?:exe|com|bat|cmd|ps1|sh)$/i.test(lastSegment) ||
    /[<>|&]/.test(rest) ||
    (secondToken !== undefined && !hadSpace && /^[/-]/.test(secondToken)) ||
    (!hadSpace && (tokens.length === 1 || nestedPath))
  ) {
    return { command: trimmed, stageable: false };
  }
  return { command: rest, stageable: true };
}

export function resolveTerminalCommand(
  text: string,
  shell: ShellKind | 'fish',
): ResolvedTerminalCommand {
  return resolveCommandPrompt(text.trim(), shell);
}

export function normalizeTerminalCommand(
  text: string,
  shell: ShellKind | 'fish',
): string {
  return resolveTerminalCommand(text, shell).command;
}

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

function isImeComposing(
  event: Pick<KeyboardEvent, 'isComposing' | 'keyCode'>,
): boolean {
  return event.isComposing || event.keyCode === 229;
}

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

export function terminalAiComposer(
  composer: TableComposer | undefined,
  {
    webTerminalAvailable,
    dialogOpen,
    restoring,
    restoredSessionKey,
    sessionKey,
  }: {
    webTerminalAvailable: boolean;
    dialogOpen: boolean;
    restoring: boolean;
    restoredSessionKey: string | undefined;
    sessionKey: string | undefined;
  },
): TableComposer | undefined {
  return webTerminalAvailable &&
    composer &&
    sessionKey !== undefined &&
    restoredSessionKey === sessionKey &&
    !dialogOpen &&
    !restoring
    ? composer
    : undefined;
}

export function useTerminalAi(
  composer: TableComposer | undefined,
  cwd: string | undefined,
  tabs: ArtifactPanelTab[],
  current: string | undefined,
  create: () => string | undefined,
  select: (id: string) => void,
  sessionId?: string,
) {
  const [draft, setDraft] = useState<{
    scope: string;
    cwd: string;
    id: string;
    command: string;
    revision: number;
  }>();
  const revisionRef = useRef(0);
  const editedCommandRef = useRef<
    { revision: number; command: string } | undefined
  >(undefined);
  const targets = tabs.filter(
    (tab) =>
      tab.kind === 'terminal' &&
      tab.workspaceCwd === cwd &&
      !tab.unavailable &&
      tab.sessionId === sessionId,
  );
  const active = targets.find((tab) => tab.id === current);
  const ownerMatches =
    !!cwd &&
    !!draft &&
    (!composer ||
      (draft.scope === composer.scope &&
        draft.cwd === cwd &&
        draft.id === active?.id));
  useLayoutEffect(() => {
    if (draft && !ownerMatches) setDraft(undefined);
  }, [draft, ownerMatches]);
  if (!composer || !cwd) return {};
  const valid = !!draft && ownerMatches;
  const menu: Targets = {
    tabs: targets,
    current,
    stage(command, id) {
      if (
        !composer.isCurrent() ||
        (id && !targets.some((tab) => tab.id === id))
      )
        return;
      if (id) select(id);
      const targetId = id ?? create();
      if (!targetId) return;
      const revision = ++revisionRef.current;
      editedCommandRef.current = { revision, command };
      setDraft({ scope: composer.scope, cwd, id: targetId, command, revision });
    },
  };
  const edited =
    draft && editedCommandRef.current?.revision === draft.revision
      ? editedCommandRef.current.command
      : draft?.command;
  const panel: TerminalBridge = {
    composer,
    cwd,
    sessionId,
    revision: valid && draft ? draft.revision : undefined,
    command: valid && draft ? edited : undefined,
    editCommand: (command) => {
      if (!draft) return;
      editedCommandRef.current = { revision: draft.revision, command };
    },
    dismiss: () => setDraft(undefined),
  };
  return { menu, panel };
}

export function TerminalCommand({
  command,
  className,
}: {
  command: string;
  className: string;
}) {
  const menu = useContext(TerminalTargets);
  const { language } = useI18n();
  const m = terminalAi[language];
  const interactive = useTranscriptRenderMode() === 'interactive';
  const triggerRef = useRef<HTMLButtonElement>(null);
  const stagedRef = useRef(false);
  if (!interactive || !menu || !isSafeTerminalCommand(command)) return null;
  const stage = (id?: string) => {
    stagedRef.current = true;
    menu.stage(command, id);
  };
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger ref={triggerRef} className={className}>
        {m['terminal.ai.target']}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        onCloseAutoFocus={(event) => {
          if (!stagedRef.current) return;
          stagedRef.current = false;
          event.preventDefault();
          requestAnimationFrame(() => {
            const active = document.activeElement;
            if (!active || active === document.body)
              triggerRef.current?.focus();
          });
        }}
      >
        {menu.tabs.map((tab) => (
          <DropdownMenuItem key={tab.id} onSelect={() => stage(tab.id)}>
            {tab.title}
            {tab.id === menu.current ? ` (${m['terminal.ai.current']})` : ''}
          </DropdownMenuItem>
        ))}
        <DropdownMenuItem onSelect={() => stage()}>
          {m['terminal.ai.new']}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function preserveOverlayFocus(event: {
  target: EventTarget | null;
  preventDefault(): void;
}): void {
  const target = event.target;
  if (
    !(target instanceof Element) ||
    target.closest(
      'button, label, textarea, input, a, select, [role="menuitem"], [contenteditable="true"], [data-terminal-selection-excerpt]',
    ) === null
  ) {
    event.preventDefault();
  }
}

export function TerminalPreview({
  bridge,
  term,
  fill,
  focusTerminal,
}: {
  bridge: TerminalBridge;
  term: Terminal | null;
  fill: (text: string) => boolean;
  focusTerminal?: () => void;
}) {
  const { language, t } = useI18n();
  const m = terminalAi[language];
  const [text, setText] = useState(bridge.command ?? '');
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const refocusFrame = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    inputRef.current?.focus();
  }, []);
  const refocus = () => {
    if (refocusFrame.current !== undefined)
      cancelAnimationFrame(refocusFrame.current);
    refocusFrame.current = requestAnimationFrame(() => {
      refocusFrame.current = undefined;
      inputRef.current?.focus();
    });
  };
  const dismiss = () => {
    bridge.dismiss();
    if (focusTerminal) focusTerminal();
    else term?.focus();
  };
  const safe = isSafeTerminalCommand(text);
  return (
    <section
      className="absolute left-2 right-2 z-10 flex flex-col gap-1 overflow-auto rounded border bg-background p-2 text-xs text-foreground shadow-md"
      style={{ bottom: 'calc(var(--spacing) * 2)', maxHeight: '45%' }}
      onMouseDown={preserveOverlayFocus}
      onBlur={(event) => {
        const next = event.relatedTarget;
        if (
          next instanceof Element &&
          next.closest(
            '[data-slot="dropdown-menu-content"][data-state="closed"]',
          )
        ) {
          refocus();
        }
      }}
      onKeyDown={(event) => {
        if (event.key === 'Tab') return;
        event.stopPropagation();
        if (event.key === 'Escape' && !isImeComposing(event.nativeEvent)) {
          event.preventDefault();
          dismiss();
        }
      }}
    >
      <label>
        {m['terminal.ai.check']}
        <textarea
          ref={inputRef}
          dir="ltr"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          className="block w-full rounded border bg-background p-1 font-mono"
          rows={2}
          value={text}
          onChange={(e) => {
            const next = e.target.value;
            setText(next);
            bridge.editCommand?.(next);
          }}
        />
      </label>
      <div className="flex flex-wrap gap-1">
        <Button
          type="button"
          size="sm"
          disabled={!safe || !term}
          onClick={() => {
            if (safe && term && bridge.composer.isCurrent() && fill(text))
              dismiss();
          }}
        >
          {m['terminal.ai.fill']}
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={dismiss}>
          {t('common.cancel')}
        </Button>
      </div>
    </section>
  );
}

export function TerminalSelection({
  term,
  composer,
  copiedSignal = 0,
}: {
  term: Terminal;
  composer: TableComposer;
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
  function escapeTerminalPromptText(text: string): string {
    return text.replace(
      /(?!(?:\u200c|\u200d))[@\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
      escapeSqlPromptText,
    );
  }
  function add(ask: boolean) {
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
    const quote = escapeTerminalPromptText(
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
      aria-label={m['terminal.ai.warning']}
      className={`absolute left-2 right-2 z-10 flex flex-col overflow-auto rounded border bg-background p-2 text-xs text-foreground shadow-md ${above ? 'top-2' : ''}`}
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
        style={{ flex: '1 1 auto', minHeight: '0px', overflow: 'auto' }}
      >
        {excerpt}
      </pre>
      <p style={{ flexShrink: 0 }}>
        {m['terminal.ai.warning']}{' '}
        {selection.length > excerpt.length && m['terminal.ai.clip']}
      </p>
      <div className="flex flex-wrap gap-1" style={{ flexShrink: 0 }}>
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
      </div>
      {blockedMessage && (
        <p role="alert" style={{ flexShrink: 0 }}>
          {blockedMessage}
        </p>
      )}
    </section>
  );
}
