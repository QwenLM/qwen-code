/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import type { Terminal } from '@xterm/xterm';
import { useI18n } from '../../i18n';
import { terminalAi } from '../../i18n/terminal-ai';
import { TerminalLinks, type TerminalLinkActions } from './TerminalLinks';
import { useCopiedFlash } from '../../hooks/useCopiedFlash';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../../utils/clipboard';
import { useTranscriptRenderMode } from '../../transcriptRenderMode';
import type { ArtifactPanelTab } from '../artifacts/ArtifactPanel';
import { isCommandPrefix } from '../composer/shell-mode-input';
import type { TableComposer } from '../table-selection/TableSelectionAction';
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

export function normalizeTerminalCommand(text: string): string {
  return text.replace(/^[ \t]*(?:PS[^>\r\n]*>|[$>%])[ \t]+/, '');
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
};
const TERMINAL_FORWARD_KEYS = new Set(Object.keys(TERMINAL_KEY_CODES));

function forwardTerminalKey(term: Terminal, native: KeyboardEvent): boolean {
  const textarea = term.textarea;
  if (!textarea || native.isComposing) return false;
  const ctrlC =
    native.ctrlKey &&
    !native.shiftKey &&
    !native.altKey &&
    !native.metaKey &&
    native.key.toLowerCase() === 'c';
  const plain =
    !native.ctrlKey &&
    !native.metaKey &&
    !native.altKey &&
    (native.key.length === 1 || TERMINAL_FORWARD_KEYS.has(native.key));
  if (!plain && !ctrlC) return false;
  const keyCode =
    native.keyCode ||
    TERMINAL_KEY_CODES[native.key] ||
    (native.key.length === 1 ? native.key.toUpperCase().charCodeAt(0) : 0);
  if (!keyCode) return false;
  const init: KeyboardEventInit = {
    key: native.key,
    code: native.code,
    bubbles: true,
    cancelable: true,
    ctrlKey: native.ctrlKey,
    shiftKey: native.shiftKey,
    altKey: native.altKey,
    metaKey: native.metaKey,
    repeat: native.repeat,
  };
  const down = new KeyboardEvent('keydown', init);
  Object.defineProperty(down, 'keyCode', { get: () => keyCode });
  Object.defineProperty(down, 'which', { get: () => keyCode });
  textarea.dispatchEvent(down);
  if (
    !down.defaultPrevented &&
    plain &&
    !native.ctrlKey &&
    native.key.length === 1
  ) {
    const press = new KeyboardEvent('keypress', init);
    for (const prop of ['keyCode', 'which', 'charCode'] as const) {
      Object.defineProperty(press, prop, { get: () => keyCode });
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
      className="absolute inset-x-2 bottom-2 z-10 flex max-h-[45%] flex-col gap-1 overflow-auto rounded border bg-background p-2 text-xs text-foreground shadow-md"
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
        event.stopPropagation();
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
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
  links,
}: {
  term: Terminal;
  composer?: TableComposer;
  links?: TerminalLinkActions;
}) {
  const { language, t } = useI18n();
  const m = terminalAi[language];
  const [selection, setSelection] = useState('');
  const [blocked, setBlocked] = useState<
    'draft' | 'prefix' | 'unavailable' | undefined
  >(undefined);
  const [copied, flash] = useCopiedFlash();
  const sectionRef = useRef<HTMLElement>(null);
  const copyButtonRef = useRef<HTMLButtonElement>(null);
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
    const quote = excerpt
      .split(/\r\n?|\n/)
      .map((line) => `> ${line}`)
      .join('\n');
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
      className={`absolute inset-x-2 z-10 max-h-[40%] overflow-auto rounded border bg-background p-2 text-xs text-foreground shadow-md ${above ? 'top-2' : 'bottom-2'}`}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.preventDefault();
          term.clearSelection();
          setSelection('');
          setBlocked(undefined);
          term.focus();
          return;
        }
        if (event.key === 'Tab' || event.nativeEvent.isComposing) return;
        const target = event.target;
        const onButton =
          target instanceof HTMLElement && target.closest('button') !== null;
        const onLinkAction =
          target instanceof HTMLElement &&
          target.closest('[data-terminal-link-action]') !== null;
        if (
          onButton &&
          (event.key === ' ' || (event.key === 'Enter' && onLinkAction))
        )
          return;
        if (forwardTerminalKey(term, event.nativeEvent)) {
          event.preventDefault();
          event.stopPropagation();
          term.focus();
        }
      }}
    >
      <pre dir="ltr" className="whitespace-pre-wrap break-all">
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
              .then(() => flash())
              .catch(warnClipboardWriteFailure)
          }
        >
          {t(copied ? 'code.copied' : 'code.copy')}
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
