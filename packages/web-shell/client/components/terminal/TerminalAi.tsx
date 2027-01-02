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
import type { ShellKind } from '../../hooks/shell-path-escape';
import { useTranscriptRenderMode } from '../../transcriptRenderMode';
import type { ArtifactPanelTab } from '../artifacts/ArtifactPanel';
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

const SHELL_PROMPT_PATTERNS: Record<ShellKind | 'fish', RegExp> = {
  bash: /^(?:[$%]|(?:\[[^\]\r\n]*@[^\]\r\n]*\]|[^\s@]+@[^\s@:]+)(?:[ \t]+[^\s]+|:[^\s]*)?[ \t]*[#$%])(?:[ \t]+|$)/,
  fish: /^(?:[$%]|(?:\[[^\]\r\n]*@[^\]\r\n]*\]|[^\s@]+@[^\s@:]+)(?:[ \t]+[^\s>]+|:[^\s]*)?[ \t]*[>#%$])(?:[ \t]+|$)/,
  powershell:
    /^PS(?:[ \t]+(?:[A-Za-z]:|\\\\|~|\/)(?:[^>|&;"'\r\n ]| [^ />|&;"'\r\n-])*)?>/,
  cmd: /^[A-Za-z]:(?:[^>|&;"'\r\n ]| [^ />|&;"'\r\n-])*>/,
};

const SCRIPT_COMMAND_EXTENSION = /\.(?:exe|com|bat|cmd|ps1|sh)$/i;
const KNOWN_CMDLET =
  /^(?:Get|Set|New|Remove|Start|Stop|Test|Invoke|Restart|Add|Clear|Copy|Move|Rename|Select|Sort|Where|ForEach|Format|Out|Write|Read|Import|Export)-/;

function stripCommandPrompt(
  trimmed: string,
  shell: ShellKind | 'fish',
): string {
  const match = SHELL_PROMPT_PATTERNS[shell].exec(trimmed);
  if (!match) return trimmed;
  const restRaw = trimmed.slice(match[0].length);
  const rest = restRaw.replace(/^[ \t]+/, '');
  if (
    (shell === 'cmd' || shell === 'powershell') &&
    rest &&
    !/^[ \t]/.test(restRaw)
  ) {
    const firstToken = rest.split(/[ \t]/, 1)[0]!;
    const promptPath = match[0].slice(0, -1).replace(/^PS[ \t]+/i, '');
    const lastSegment = promptPath.split('\\').pop() ?? promptPath;
    if (SCRIPT_COMMAND_EXTENSION.test(firstToken)) return rest;
    if (SCRIPT_COMMAND_EXTENSION.test(lastSegment)) return trimmed;
    if (firstToken.includes('.')) return trimmed;
    const depth = promptPath.split('\\').length - 1;
    if (
      depth > 1 &&
      !/[ \t.]/.test(lastSegment) &&
      !KNOWN_CMDLET.test(firstToken)
    )
      return trimmed;
  }
  return rest;
}

export function normalizeTerminalCommand(
  text: string,
  shell: ShellKind | 'fish',
): string {
  return stripCommandPrompt(text.trim(), shell);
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

function isImeComposing(
  event: Pick<KeyboardEvent, 'isComposing' | 'keyCode'>,
): boolean {
  return event.isComposing || event.keyCode === 229;
}

function preserveOverlayFocus(event: {
  target: EventTarget | null;
  preventDefault(): void;
}): void {
  const target = event.target;
  if (
    !(target instanceof Element) ||
    target.closest(
      'button, label, textarea, input, a, select, [role="menuitem"], [contenteditable="true"]',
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
      className="absolute inset-x-2 bottom-2 z-10 flex max-h-[45%] flex-col gap-1 overflow-auto rounded border bg-background p-2 text-xs text-foreground shadow-md"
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
