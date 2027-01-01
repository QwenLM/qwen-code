import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { McpAppSessionContext } from '../../mcpAppHostContext';
import { useI18n } from '../../i18n';
import { writeClipboardText } from '../../utils/clipboard';
import { serializeRowsAsTsv } from '../artifacts/delimited-table-parser';
import { resultSelection } from '../table-selection/result';
import { escapeSqlPromptText } from '../table-selection/selection';
import {
  TableSelectionAction,
  useTableComposer,
} from '../table-selection/TableSelectionAction';
import { isCommandPrefix } from '../composer/shell-mode-input';
import { ExecutionMetadata, SqlResultPreview } from './SqlResultPreview';
import { sqlResultMessages } from './sql-result-messages';
import { Button } from '../ui/button';
import {
  dataResultSource,
  type DataResult,
  resultTsv,
  spreadsheetCell,
} from './data-result';
import { dataResultMessages } from './data-result-messages';
import { sanitizeControlChars } from './toolFormatting';

type View = 'rows' | 'fields' | 'sql' | 'original';

function selectedRange(region: HTMLElement): Range | undefined {
  // Shadow hosts retarget document selection endpoints; use the root's
  // selection or composed ranges before resolving the selected table cells.
  // Without either API the range stays retargeted and copy preserves the
  // browser's native behavior, without the formula-prefix guard.
  const root = region.getRootNode();
  const shadowRoot = root instanceof ShadowRoot ? root : undefined;
  const shadowSelection = shadowRoot
    ? ((
        shadowRoot as ShadowRoot & {
          getSelection?: () => Selection | null;
        }
      ).getSelection?.() ?? null)
    : null;
  const selection = shadowSelection ?? region.ownerDocument.getSelection();
  if (!selection) return undefined;
  if (shadowRoot) {
    const composed = (
      selection as Selection & {
        getComposedRanges?: (options: {
          shadowRoots: ShadowRoot[];
        }) => StaticRange[];
      }
    ).getComposedRanges?.({ shadowRoots: [shadowRoot] })[0];
    if (composed) {
      const range = region.ownerDocument.createRange();
      range.setStart(composed.startContainer, composed.startOffset);
      range.setEnd(composed.endContainer, composed.endOffset);
      return range;
    }
  }
  return selection.rangeCount > 0 ? selection.getRangeAt(0) : undefined;
}

function selectedTableTsv(
  region: HTMLElement,
  range: Range,
): string | undefined {
  // A flat selection string cannot distinguish embedded tabs from cell
  // separators, so intersect the range with each cell before sanitizing.
  if (range.collapsed) return undefined;
  const table = region.querySelector('table');
  if (!table) return undefined;
  const doc = region.ownerDocument;
  const selectedRows: Array<Map<number, string>> = [];
  let minColumn = Number.POSITIVE_INFINITY;
  let maxColumn = -1;
  for (const row of Array.from(table.rows)) {
    if (row.hasAttribute('data-result-empty')) continue;
    const rowValues = new Map<number, string>();
    Array.from(row.cells).forEach((cell, column) => {
      if (!range.intersectsNode(cell)) return;
      const contents = doc.createRange();
      contents.selectNodeContents(cell);
      const cellRange = doc.createRange();
      cellRange.selectNode(cell);
      const startsAtCell =
        range.compareBoundaryPoints(Range.START_TO_START, contents) < 0;
      const endsAtCell =
        range.compareBoundaryPoints(Range.END_TO_END, contents) > 0;
      const intersection = doc.createRange();
      intersection.setStart(
        startsAtCell ? contents.startContainer : range.startContainer,
        startsAtCell ? contents.startOffset : range.startOffset,
      );
      intersection.setEnd(
        endsAtCell ? contents.endContainer : range.endContainer,
        endsAtCell ? contents.endOffset : range.endOffset,
      );
      const contained =
        range.compareBoundaryPoints(Range.START_TO_START, cellRange) <= 0 &&
        range.compareBoundaryPoints(Range.END_TO_END, cellRange) >= 0;
      const text = intersection.toString();
      if (text === '' && !contained) return;
      rowValues.set(column, spreadsheetCell(text));
      minColumn = Math.min(minColumn, column);
      maxColumn = Math.max(maxColumn, column);
    });
    if (rowValues.size > 0) selectedRows.push(rowValues);
  }
  if (selectedRows.length === 0) return undefined;
  const columns = maxColumn - minColumn + 1;
  return serializeRowsAsTsv(
    selectedRows.map((rowValues) =>
      Array.from({ length: columns }, (_, offset) =>
        rowValues.has(minColumn + offset)
          ? rowValues.get(minColumn + offset)!
          : '',
      ),
    ),
    columns,
  );
}

function CopyResult({ label, text }: { label: string; text: () => string }) {
  const { t } = useI18n();
  const [status, setStatus] = useState<'pending' | 'copied' | 'copyFailed'>();
  const copy = async () => {
    setStatus('pending');
    try {
      await writeClipboardText(text());
      setStatus('copied');
    } catch {
      setStatus('copyFailed');
    }
  };
  return (
    <div className="ms-auto flex flex-wrap items-center gap-2">
      <span role="status" className="text-muted-foreground">
        {status && status !== 'pending' && t(`trajectory.inspector.${status}`)}
      </span>
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-disabled={status === 'pending'}
        onClick={() => {
          if (status !== 'pending') void copy();
        }}
      >
        {label}
      </Button>
    </div>
  );
}

export const SqlDraftSession = createContext<string | undefined>(undefined);

function CardSql({ result }: { result: DataResult }) {
  const session = useContext(SqlDraftSession);
  const source = useContext(McpAppSessionContext);
  const target = useTableComposer();
  const scope = target?.scope;
  const editor = target?.editor.current;
  const { language } = useI18n();
  const [blocked, setBlocked] = useState(false);
  const draft = useMemo(
    () =>
      session &&
      session === source &&
      target &&
      editor?.insertText &&
      target.isCurrent()
        ? (text: string) => {
            if (
              !target.enabled ||
              target.scope !== scope ||
              !target.isCurrent() ||
              target.editor.current !== editor ||
              !editor.insertText ||
              editor.isShellMode()
            ) {
              setBlocked(true);
              return;
            }
            const original = editor.getText();
            if (isCommandPrefix(original)) {
              setBlocked(true);
              return;
            }
            setBlocked(false);
            const separator = text.indexOf('\n\n');
            const safeText =
              separator < 0
                ? escapeSqlPromptText(text)
                : text.slice(0, separator + 2) +
                  escapeSqlPromptText(text.slice(separator + 2));
            editor.insertText(
              (original && !original.endsWith('\n') ? '\n' : '') + safeText,
              { position: 'end', suppressSessionSuggestion: true },
            );
            const focus = () => {
              if (target.isCurrent() && target.editor.current === editor)
                editor.focus();
            };
            if (target.reveal) {
              target.reveal(focus);
              requestAnimationFrame(focus);
            } else focus();
          }
        : undefined,
    [editor, scope, session, source, target],
  );
  useEffect(() => {
    if (!blocked) return;
    if (
      !draft ||
      !target ||
      !editor ||
      target.editor.current !== editor ||
      (target.enabled &&
        target.scope === scope &&
        target.isCurrent() &&
        editor.insertText &&
        !editor.isShellMode() &&
        !isCommandPrefix(editor.getText()))
    ) {
      setBlocked(false);
    }
  }, [blocked, draft, editor, scope, target]);
  return (
    <div
      className="min-w-0 space-y-2"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setBlocked(false);
        }
      }}
    >
      <SqlResultPreview result={result} onDraft={draft} />
      {blocked && draft && (
        <p role="status">{sqlResultMessages[language].blocked}</p>
      )}
    </div>
  );
}

export function DataResultCard({
  result,
  original,
}: {
  result: DataResult;
  original: string;
}) {
  const { language } = useI18n();
  const m = dataResultMessages[language];
  const [view, setView] = useState<View>('rows');
  const {
    columns,
    rows,
    totalRows,
    truncated,
    source,
    revision,
    resultId,
    displaySql,
    execution,
  } = result;
  const resultSource = dataResultSource(original) ?? 'data-result/v1';
  const hasLabelRow =
    source ||
    resultId ||
    revision ||
    (execution && Object.keys(execution).length > 0);
  const labels = {
    rows: m.rows,
    fields: m.fields,
    sql: 'SQL',
    original: m.original,
  };
  const fields = view === 'fields';
  const headers = fields ? [m.name, m.type] : columns.map(({ name }) => name);
  const values = fields ? columns.map(({ name, type }) => [name, type]) : rows;
  const sql = view === 'sql' && !!displaySql;
  return (
    <div className="min-w-0 space-y-2 text-xs text-foreground [overflow-wrap:anywhere]">
      {!sql && (
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 tabular-nums">
          {(truncated || totalRows !== undefined) && (
            <strong>{truncated ? m.preview : m.complete}</strong>
          )}
          <span>
            {m.shown}:{' '}
            <bdi dir="ltr">
              {rows.length}
              {totalRows !== undefined && ` / ${totalRows}`}
            </bdi>
          </span>
          {totalRows === undefined && <span>{m.unknown}</span>}
        </div>
      )}
      {!sql && hasLabelRow && (
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-muted-foreground">
          {source && (
            <span>
              {m.source}: <bdi>{sanitizeControlChars(source)}</bdi>
            </span>
          )}
          {resultId && (
            <span>
              ID: <bdi>{sanitizeControlChars(resultId)}</bdi>
            </span>
          )}
          {revision && (
            <span>
              {m.revision}: <bdi>{sanitizeControlChars(revision)}</bdi>
            </span>
          )}
          <ExecutionMetadata execution={execution} />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-1">
        {(['rows', 'fields', 'sql', 'original'] as const).map(
          (key) =>
            (key !== 'sql' || displaySql) && (
              <Button
                type="button"
                key={key}
                variant={view === key ? 'secondary' : 'ghost'}
                size="sm"
                aria-pressed={view === key}
                className="aria-pressed:underline aria-pressed:underline-offset-4"
                onClick={() => setView(key)}
              >
                {labels[key]}
              </Button>
            ),
        )}
        {view === 'rows' && rows.length > 0 && (
          <TableSelectionAction
            key={original}
            selection={resultSelection(result, resultSource)}
          />
        )}
        {(view === 'rows' || fields) && (
          <CopyResult
            key={view}
            label={fields ? m.copyFields : m.copyRows}
            text={() => resultTsv(result, fields, [m.name, m.type])}
          />
        )}
      </div>
      {view === 'sql' ? (
        <CardSql key={original} result={result} />
      ) : (
        <div
          key={view}
          tabIndex={0}
          role="region"
          aria-label={labels[view]}
          onCopy={(event) => {
            if (view !== 'rows' && !fields) return;
            const region = event.currentTarget;
            const range = selectedRange(region);
            if (
              !range ||
              !region.contains(range.startContainer) ||
              !region.contains(range.endContainer)
            )
              return;
            const tsv = selectedTableTsv(region, range);
            if (tsv === undefined) return;
            event.preventDefault();
            event.clipboardData.setData('text/plain', tsv);
          }}
          className="max-h-72 overflow-auto rounded-md border border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {view === 'original' ? (
            <pre dir="ltr" className="m-0 whitespace-pre-wrap p-2 font-mono">
              {sanitizeControlChars(original)}
            </pre>
          ) : (
            <table
              className="w-full border-collapse text-start tabular-nums"
              aria-label={labels[view]}
            >
              <thead className="sticky top-0 bg-muted">
                <tr>
                  {headers.map((header, i) => (
                    <th
                      key={i}
                      scope="col"
                      className="min-w-16 px-2 py-1.5 text-start font-medium"
                    >
                      <bdi className="block max-w-60 truncate">
                        {sanitizeControlChars(header)}
                      </bdi>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {values.length === 0 && (
                  <tr data-result-empty>
                    <td
                      colSpan={headers.length}
                      className="p-3 text-center text-muted-foreground"
                    >
                      {m.empty}
                    </td>
                  </tr>
                )}
                {values.map((row, i) => (
                  <tr
                    className="border-t border-border hover:bg-muted/50"
                    key={i}
                  >
                    {row.map((value, j) => (
                      <td
                        className="max-w-80 whitespace-pre-wrap px-2 py-1.5 align-top"
                        key={j}
                      >
                        {value === null ? (
                          <i className="text-muted-foreground">NULL</i>
                        ) : (
                          <bdi>{sanitizeControlChars(String(value))}</bdi>
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </div>
  );
}
