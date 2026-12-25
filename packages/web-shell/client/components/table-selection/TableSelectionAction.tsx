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
  type ReactNode,
  type RefObject,
} from 'react';
import { MessageSquarePlusIcon } from 'lucide-react';
import type { EditorHandle } from '../../hooks/useComposerCore';
import { useI18n } from '../../i18n';
import { useTranscriptRenderMode } from '../../transcriptRenderMode';
import { hidden } from '../../utils/dom-visibility';
import { TableChartAction } from '../table-analysis/TableChartAction';
import { Button } from '../ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import { selectionMessages } from './messages';
import {
  selectionRevision,
  selectionTag,
  type TableSelection,
} from './selection';

export interface TableComposer {
  scope: string;
  editor: RefObject<Pick<
    EditorHandle,
    'getText' | 'isShellMode' | 'addTags' | 'focus'
  > | null>;
  enabled: boolean;
  isCurrent: () => boolean;
  reveal?: (focus: () => void) => void;
  analysis?: {
    Panel: typeof import('../table-analysis/TableAnalysisPanel').TableAnalysisPanel;
    destination: HTMLElement | 'drawer' | 'preview';
    dismiss: { current: (() => void) | undefined };
  };
}

const TableComposerContext = createContext<TableComposer | undefined>(
  undefined,
);
const TableScopeContext = createContext<string | undefined>(undefined);
export const MarkdownSourceContext = createContext<
  Pick<TableSelection, 'path' | 'version'> | undefined
>(undefined);

// Only the action needs the live editor. A new host callback must not re-render every grid.
export function TableComposerProvider({
  value,
  blocked,
  children,
}: {
  value?: TableComposer;
  blocked?: boolean;
  children: ReactNode;
}) {
  return (
    <TableScopeContext.Provider value={value?.scope}>
      <TableComposerContext.Provider value={blocked ? undefined : value}>
        {children}
      </TableComposerContext.Provider>
    </TableScopeContext.Provider>
  );
}

function useTableSelectionScope() {
  const scope = useContext(TableScopeContext);
  return useTranscriptRenderMode() === 'interactive' ? scope : undefined;
}

export function useTableSelectionReset(reset: () => void) {
  const scope = useTableSelectionScope();
  const previous = useRef(scope);
  useLayoutEffect(() => {
    if (previous.current === scope) return;
    previous.current = scope;
    reset();
  }, [scope, reset]);
  return scope;
}

export function TableSelectionAction({
  selection,
  onAdded,
  inlineMessageRow,
}: {
  selection?: TableSelection;
  inlineMessageRow?: string;
  onAdded?: (focus: () => void) => void;
}) {
  const target = useContext(TableComposerContext);
  const file = useContext(MarkdownSourceContext);
  const scope = useTableSelectionScope();
  const { language } = useI18n();
  const [blocked, setBlocked] = useState(false);
  if (
    !scope ||
    !target?.enabled ||
    !selection?.rowCount ||
    !selection.columns.length
  )
    return null;
  const messages = selectionMessages[language];
  const label = selection.filtered ? messages.filtered : messages.add;
  const resolveSelection = (button: HTMLElement): TableSelection => {
    if (selection.source !== 'Markdown') return selection;
    const messageRow =
      inlineMessageRow ??
      button.closest<HTMLElement>('[data-message-row-key]')?.dataset
        .messageRowKey;
    return { ...selection, ...file, messageRow };
  };
  const add = (snapshot: TableSelection) => {
    const editor = target.editor.current;
    if (
      !target.isCurrent() ||
      !editor ||
      editor.isShellMode() ||
      /^\s*[!/]/.test(editor.getText())
    )
      return;
    editor.addTags([selectionTag(snapshot, language)], { placement: 'top' });
    const focus = () => {
      if (target.isCurrent() && target.editor.current === editor)
        editor.focus();
    };
    return () => {
      if (!target.isCurrent() || target.editor.current !== editor) return;
      target.reveal?.(focus);
      if (onAdded) onAdded(focus);
      else requestAnimationFrame(focus);
    };
  };
  const button = (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="h-7 shrink-0 gap-1 px-2 text-xs [@media(any-pointer:coarse)]:h-9"
      data-table-add=""
      aria-label={label}
      onClick={({ currentTarget }) => {
        if (hidden(currentTarget)) return;
        const reveal = add(resolveSelection(currentTarget));
        if (reveal) reveal();
        else setBlocked(true);
      }}
      onBlur={() => setBlocked(false)}
    >
      <MessageSquarePlusIcon aria-hidden="true" className="size-3.5" />
      <span>{label}</span>
    </Button>
  );
  return (
    <>
      {selection.source === 'Markdown' ? (
        <Tooltip>
          <TooltipTrigger asChild>{button}</TooltipTrigger>
          <TooltipContent side="top">{label}</TooltipContent>
        </Tooltip>
      ) : (
        button
      )}
      {selection.source !== 'XLSX' &&
        (selection.filtered ||
          (selection.rowCount > 1 && selection.columns.length > 1)) && (
          <TableChartAction
            key={JSON.stringify([
              scope,
              selection.source,
              file?.path ?? selection.path,
              file?.version ?? selection.version,
              inlineMessageRow ?? selection.messageRow,
              selection.filtered,
              selection.previewTruncated,
              selection.search,
              selection.sort,
              selection.filters,
              selection.rowCount,
              selection.columns,
              selection.dataRevision ??
                selectionRevision([
                  selection.sourceRow,
                  selection.heading,
                  selection.value,
                ]),
            ])}
            analysis={onAdded ? undefined : target.analysis}
            resolveSelection={resolveSelection}
            isCurrent={target.isCurrent}
            onAdd={add}
          />
        )}
      {blocked && (
        <span role="status" className="text-xs text-muted-foreground">
          {messages.blocked}
        </span>
      )}
    </>
  );
}
