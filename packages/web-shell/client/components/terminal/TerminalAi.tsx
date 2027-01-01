/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useContext, useLayoutEffect, useState } from 'react';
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

interface Targets {
  tabs: Array<{ id: string; title: string }>;
  current?: string;
  stage(command: string, id?: string): void;
}
export const TerminalTargets = createContext<Targets | undefined>(undefined);

export interface TerminalBridge {
  composer: TableComposer;
  cwd: string;
  command?: string;
  dismiss(): void;
}

export function useTerminalAi(
  composer: TableComposer | undefined,
  cwd: string | undefined,
  tabs: ArtifactPanelTab[],
  current: string | undefined,
  create: () => string,
  select: (id: string) => void,
) {
  const [draft, setDraft] = useState<{
    scope: string;
    cwd: string;
    id: string;
    command: string;
  }>();
  const targets = tabs.filter(
    (tab) =>
      tab.kind === 'terminal' && tab.workspaceCwd === cwd && !tab.unavailable,
  );
  const active = targets.find((tab) => tab.id === current);
  const valid =
    composer &&
    cwd &&
    draft &&
    draft.scope === composer.scope &&
    draft.cwd === cwd &&
    draft.id === active?.id;
  useLayoutEffect(() => {
    if (draft && !valid) setDraft(undefined);
  }, [draft, valid]);
  if (!composer || !cwd) return {};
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
      setDraft({ scope: composer.scope, cwd, id: id ?? create(), command });
    },
  };
  const panel: TerminalBridge = {
    composer,
    cwd,
    command: valid ? draft.command : undefined,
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
  if (!interactive || !menu || !command.trim()) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger className={className}>
        {m['terminal.ai.target']}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {menu.tabs.map((tab) => (
          <DropdownMenuItem
            key={tab.id}
            onSelect={() => menu.stage(command, tab.id)}
          >
            {tab.title}
            {tab.id === menu.current ? ` (${m['terminal.ai.current']})` : ''}
          </DropdownMenuItem>
        ))}
        <DropdownMenuItem onSelect={() => menu.stage(command)}>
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
}: {
  bridge: TerminalBridge;
  term: Terminal | null;
  fill: (text: string) => boolean;
}) {
  const { language, t } = useI18n();
  const m = terminalAi[language];
  const [text, setText] = useState(bridge.command ?? '');
  const safe = !!text.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text);
  return (
    <section className="flex max-h-[45%] flex-col gap-1 overflow-auto bg-background p-2 text-xs text-foreground">
      <label>
        {m['terminal.ai.check']}
        <textarea
          dir="ltr"
          className="block w-full rounded border bg-background p-1 font-mono"
          rows={2}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.stopPropagation()}
        />
      </label>
      <div className="flex flex-wrap gap-1">
        <Button
          type="button"
          size="sm"
          disabled={!safe || !term}
          onClick={() => {
            if (safe && term && bridge.composer.isCurrent() && fill(text))
              bridge.dismiss();
          }}
        >
          {m['terminal.ai.fill']}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={bridge.dismiss}
        >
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
  const [blocked, setBlocked] = useState(false);
  const [copied, flash] = useCopiedFlash();
  useLayoutEffect(() => {
    const update = () => {
      setSelection(term.getSelection());
      setBlocked(false);
    };
    update();
    const listener = term.onSelectionChange(update);
    return () => listener.dispose();
  }, [term]);
  if (!selection) return null;
  const excerpt = selection.slice(0, 4096).replace(/[\uD800-\uDBFF]$/u, '');
  function add(ask: boolean) {
    if (!composer) return;
    const editor = composer.editor.current;
    if (
      !composer.enabled ||
      !composer.isCurrent() ||
      !editor?.insertText ||
      editor.isShellMode() ||
      isCommandPrefix(editor.getText())
    ) {
      setBlocked(true);
      return;
    }
    const prefix = editor.getText() ? '\n' : '';
    const quote = excerpt
      .split(/\r\n?|\n/)
      .map((line) => `> ${line}`)
      .join('\n');
    editor.insertText(
      prefix + (ask ? m['terminal.ai.prompt'] + '\n' : '') + quote + '\n',
      { position: 'end', suppressSessionSuggestion: true },
    );
    term.clearSelection();
    composer.reveal?.(() => {
      if (composer.isCurrent() && composer.editor.current === editor)
        editor.focus();
    });
  }
  // Resizing xterm to make room for actions clears its selection.
  const end = term.getSelectionPosition()?.end.y;
  const above =
    end !== undefined && end - term.buffer.active.viewportY >= term.rows / 2;
  return (
    <section
      style={
        above
          ? undefined
          : {
              bottom:
                'calc(0.5rem + var(--web-shell-visual-viewport-inset-bottom, 0px))',
            }
      }
      className={`absolute inset-x-2 z-10 max-h-[40%] overflow-auto rounded border bg-background p-2 text-xs text-foreground shadow-md ${above ? 'top-2' : 'bottom-2'}`}
    >
      <pre className="truncate">{excerpt.slice(0, 120)}</pre>
      {composer && (
        <p>
          {m['terminal.ai.warning']}{' '}
          {selection.length > excerpt.length && m['terminal.ai.clip']}
        </p>
      )}
      <div className="flex flex-wrap gap-1">
        <Button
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
      {blocked && composer && <p role="alert">{m['terminal.ai.blocked']}</p>}
    </section>
  );
}
