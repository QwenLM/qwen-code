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
  type ReactNode,
  type RefObject,
} from 'react';
import { MessageSquarePlusIcon } from 'lucide-react';
import type { EditorHandle } from '../../hooks/useComposerCore';
import { useI18n } from '../../i18n';
import { useTranscriptRenderMode } from '../../transcriptRenderMode';
import { hidden } from '../../utils/dom-visibility';
import type { AnalysisDraft } from '../table-analysis/AnalysisQuickActions';
import { TableChartAction } from '../table-analysis/TableChartAction';
import { isCommandPrefix } from '../composer/shell-mode-input';
import { Button } from '../ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import { selectionMessages } from './messages';
import {
  isChartEligible,
  isDataResultSelection,
  selectionRevision,
  selectionTag,
  type TableSelection,
} from './selection';

export interface TableComposer {
  scope: string;
  openReport?: (
    blocks: import('../table-analysis/session-report').Block[],
  ) => void;
  editor: RefObject<
    | (Pick<EditorHandle, 'getText' | 'isShellMode' | 'addTags' | 'focus'> &
        Partial<Pick<EditorHandle, 'insertText'>>)
    | null
  >;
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

export function useTableTarget() {
  const target = useContext(TableComposerContext);
  const scope = useTableSelectionScope();
  return scope && target?.scope === scope ? target : undefined;
}

export function useTableComposer() {
  const target = useTableTarget();
  return target?.enabled ? target : undefined;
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
  viewColumns,
  locate,
}: {
  viewColumns?: number[];
  locate?: TableSelection['locate'];
  selection?: TableSelection;
  inlineMessageRow?: string;
  onAdded?: (focus: () => void) => void;
}) {
  const target = useTableTarget();
  const file = useContext(MarkdownSourceContext);
  const scope = target?.scope;
  const { language } = useI18n();
  const [blocked, setBlocked] = useState(false);
  const result =
    selection !== undefined && isDataResultSelection(selection.source);
  const [missingEditor, setMissingEditor] = useState(true);
  // The sibling composer may attach its handle later in the same commit.
  useEffect(() => {
    if (result) setMissingEditor(!target?.editor.current);
  }, [result, target, selection]);
  if (
    (result && missingEditor) ||
    !target ||
    (!target.enabled && !target.openReport) ||
    !selection?.rowCount ||
    !selection.columns.length
  )
    return null;
  const messages = selectionMessages[language];
  const label = result
    ? messages.reference
    : selection.filtered
      ? messages.filtered
      : messages.add;
  const analysis =
    onAdded ||
    ((selection.source === 'Markdown' || result) &&
      target.analysis?.destination === 'preview')
      ? undefined
      : target.analysis;
  const canChart = result || isChartEligible(selection);
  const resolveSelection = (button: HTMLElement): TableSelection => {
    if (selection.source !== 'Markdown') return selection;
    const messageRow =
      inlineMessageRow ??
      button.closest<HTMLElement>('[data-message-row-key]')?.dataset
        .messageRowKey;
    return { ...selection, ...file, messageRow };
  };
  const add = (snapshot: TableSelection | AnalysisDraft) => {
    const editor = target.editor.current;
    if (
      !target.enabled ||
      target.scope !== scope ||
      !target.isCurrent() ||
      !editor ||
      editor.isShellMode()
    )
      return;
    const original = editor.getText();
    if (isCommandPrefix(original)) return;
    if ('tag' in snapshot) {
      if (!editor.insertText) return;
      const suffix =
        (original && !original.endsWith('\n') ? '\n' : '') + snapshot.text;
      editor.insertText(suffix, {
        position: 'end',
        suppressSessionSuggestion: true,
      });
      if (editor.getText() !== original + suffix) return;
      editor.addTags([snapshot.tag], { placement: 'top' });
    } else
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
      {!target.enabled ? null : selection.source === 'Markdown' ? (
        <Tooltip>
          <TooltipTrigger asChild>{button}</TooltipTrigger>
          <TooltipContent side="top">{label}</TooltipContent>
        </Tooltip>
      ) : (
        button
      )}
      {selection.source !== 'XLSX' && (canChart || analysis) && (
        <TableChartAction
          canChart={canChart}
          selection={selection}
          locate={locate ?? selection.locate}
          key={JSON.stringify([
            scope,
            selection.source,
            file?.path ?? selection.path,
            file?.version ?? selection.version,
            inlineMessageRow ?? selection.messageRow,
            selection.totalRows,
            selection.totalColumns,
            selection.result?.returnedRows ?? selection.returnedRows,
            selection.filteredRows,
            selection.previewTruncated,
            selection.search,
            selection.sort,
            selection.filters,
            viewColumns ?? [
              selection.filtered,
              selection.rowCount,
              selection.columns,
              result
                ? null
                : (selection.dataRevision ??
                  selectionRevision([
                    selection.sourceRow,
                    selection.heading,
                    selection.value,
                  ])),
            ],
          ])}
          analysis={analysis}
          resolveSelection={resolveSelection}
          isCurrent={
            result
              ? () => !!target.editor.current && target.isCurrent()
              : target.isCurrent
          }
          onAdd={target.enabled ? add : undefined}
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
