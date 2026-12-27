/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import { CheckIcon, CopyIcon, Maximize2Icon, XIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../../utils/clipboard';
import { TableSelectionAction } from '../table-selection/TableSelectionAction';
import { DelimitedSelectionBar } from '../table-selection/SelectionBar';
import type { TableSelection } from '../table-selection/selection';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';

export interface InspectedSpreadsheetCell {
  address: string;
  columnName?: string;
  text: string;
  formula?: string;
  uncalculated?: boolean;
}

const COPY_CONFIRMED_MS = 1500;

export function SpreadsheetCellInspector({
  cell,
  selection,
  onClear,
}: {
  cell?: InspectedSpreadsheetCell;
  selection?: TableSelection;
  onClear?: () => void;
}) {
  const { t } = useI18n();
  const [copiedKind, setCopiedKind] = useState<'value' | 'formula' | null>(
    null,
  );
  const [expanded, setExpanded] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const copyGenRef = useRef(0);

  useEffect(() => {
    copyGenRef.current += 1;
    setCopiedKind(null);
    setExpanded(false);
    if (timerRef.current !== undefined) {
      clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
  }, [cell?.address, cell?.text, cell?.formula]);

  useEffect(
    () => () => {
      copyGenRef.current += 1;
      if (timerRef.current !== undefined) {
        clearTimeout(timerRef.current);
      }
    },
    [],
  );

  const handleCopy = (kind: 'value' | 'formula', value: string) => {
    const gen = ++copyGenRef.current;
    void writeClipboardText(value)
      .then(() => {
        if (copyGenRef.current !== gen) return;
        setCopiedKind(kind);
        if (timerRef.current !== undefined) {
          clearTimeout(timerRef.current);
        }
        timerRef.current = setTimeout(() => {
          timerRef.current = undefined;
          if (copyGenRef.current === gen) {
            setCopiedKind(null);
          }
        }, COPY_CONFIRMED_MS);
      })
      .catch(warnClipboardWriteFailure);
  };

  const singleLinePreview = cell?.text.replace(/\r?\n/g, ' ↵ ') ?? '';
  const hasFormula = Boolean(cell?.formula);
  const hasValue = Boolean(cell && !cell.uncalculated && cell.text.length > 0);
  const canInspectFull = Boolean(
    cell && (cell.text.length > 0 || cell.formula),
  );

  return (
    <div
      data-web-shell-spreadsheet-inspector
      role="region"
      aria-label={t('spreadsheet.inspectorLabel')}
      className="flex min-h-9 min-w-0 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border bg-muted/30 px-2.5 py-1.5 text-xs text-foreground"
    >
      {!cell ? (
        <div className="flex min-w-0 flex-1 items-center gap-2 text-muted-foreground">
          <span
            aria-hidden="true"
            className="inline-flex shrink-0 items-center rounded border border-border/80 bg-background px-1.5 py-0.5 font-mono text-[11px] italic text-muted-foreground"
          >
            fx
          </span>
          <span className="truncate">
            {t('spreadsheet.formulaBarPlaceholder')}
          </span>
        </div>
      ) : (
        <>
          <div className="flex shrink-0 items-center gap-1.5">
            <span
              data-web-shell-cell-address
              aria-label={t('spreadsheet.cellAddress', {
                address: cell.address,
              })}
              className="inline-flex shrink-0 items-center rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] font-medium text-foreground"
            >
              {cell.address}
            </span>
            {cell.columnName && cell.columnName !== cell.address && (
              <span
                className="max-w-28 shrink-0 truncate text-muted-foreground"
                title={cell.columnName}
                aria-label={cell.columnName}
              >
                {cell.columnName}
              </span>
            )}
          </div>

          <div className="flex min-w-0 flex-1 basis-36 items-center gap-1.5 overflow-hidden">
            {hasFormula ? (
              <>
                <span
                  aria-hidden="true"
                  className="inline-flex shrink-0 items-center rounded bg-muted px-1 py-0.5 font-mono text-[11px] italic text-muted-foreground"
                >
                  fx
                </span>
                <span
                  data-web-shell-cell-formula
                  dir="ltr"
                  className="min-w-0 truncate text-left font-mono text-foreground"
                  title={`=${cell.formula}`}
                  aria-label={`=${cell.formula}`}
                >
                  ={cell.formula}
                </span>
                <span
                  aria-hidden="true"
                  className="shrink-0 text-muted-foreground"
                >
                  ·
                </span>
                <span
                  data-web-shell-cell-value
                  dir="ltr"
                  className="max-w-44 shrink-0 truncate text-left text-muted-foreground"
                  title={
                    cell.uncalculated
                      ? t('excel.notCalculated')
                      : cell.text || t('spreadsheet.emptyCell')
                  }
                  aria-label={
                    cell.uncalculated
                      ? t('excel.notCalculated')
                      : cell.text || t('spreadsheet.emptyCell')
                  }
                >
                  {cell.uncalculated
                    ? t('excel.notCalculated')
                    : cell.text || t('spreadsheet.emptyCell')}
                </span>
              </>
            ) : cell.text ? (
              <span
                data-web-shell-cell-value
                dir="ltr"
                className="min-w-0 truncate text-left text-foreground"
                title={cell.text}
                aria-label={cell.text}
              >
                {singleLinePreview}
              </span>
            ) : (
              <span
                data-web-shell-cell-value
                className="italic text-muted-foreground"
              >
                {t('spreadsheet.emptyCell')}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {hasValue && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 gap-1 px-2 text-xs [@media(any-pointer:coarse)]:h-8"
                aria-label={
                  copiedKind === 'value'
                    ? t('spreadsheet.copied')
                    : t('spreadsheet.copyValue')
                }
                onClick={() => handleCopy('value', cell.text)}
              >
                {copiedKind === 'value' ? (
                  <CheckIcon className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <CopyIcon className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>
                  {copiedKind === 'value'
                    ? t('spreadsheet.copied')
                    : hasFormula
                      ? t('spreadsheet.copyValue')
                      : t('common.copy')}
                </span>
              </Button>
            )}
            {hasFormula && cell.formula && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 gap-1 px-2 text-xs [@media(any-pointer:coarse)]:h-8"
                aria-label={
                  copiedKind === 'formula'
                    ? t('spreadsheet.copied')
                    : t('spreadsheet.copyFormula')
                }
                onClick={() => handleCopy('formula', `=${cell.formula}`)}
              >
                {copiedKind === 'formula' ? (
                  <CheckIcon className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <CopyIcon className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>
                  {copiedKind === 'formula'
                    ? t('spreadsheet.copied')
                    : t('spreadsheet.copyFormula')}
                </span>
              </Button>
            )}
            {canInspectFull && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="h-7 w-7 [@media(any-pointer:coarse)]:h-8 [@media(any-pointer:coarse)]:w-8"
                aria-label={t('spreadsheet.expandCell')}
                title={t('spreadsheet.expandCell')}
                onClick={() => setExpanded(true)}
              >
                <Maximize2Icon className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            )}
            {onClear && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="h-7 w-7 [@media(any-pointer:coarse)]:h-8 [@media(any-pointer:coarse)]:w-8"
                aria-label={t('spreadsheet.clearSelection')}
                title={t('spreadsheet.clearSelection')}
                onClick={onClear}
              >
                <XIcon className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            )}
          </div>

          <Dialog open={expanded} onOpenChange={setExpanded}>
            <DialogContent className="sm:max-w-lg">
              <DialogHeader>
                <DialogTitle>
                  {t('spreadsheet.cellDetailTitle', { address: cell.address })}
                </DialogTitle>
                {cell.columnName && cell.columnName !== cell.address ? (
                  <DialogDescription>{cell.columnName}</DialogDescription>
                ) : (
                  <DialogDescription className="sr-only">
                    {t('spreadsheet.inspectorLabel')}
                  </DialogDescription>
                )}
              </DialogHeader>
              <div className="space-y-3">
                {hasFormula && cell.formula && (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-muted-foreground">
                        {t('spreadsheet.formulaLabel')}
                      </span>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 gap-1 px-2 text-xs"
                        onClick={() =>
                          handleCopy('formula', `=${cell.formula}`)
                        }
                      >
                        {copiedKind === 'formula' ? (
                          <CheckIcon
                            className="h-3.5 w-3.5"
                            aria-hidden="true"
                          />
                        ) : (
                          <CopyIcon
                            className="h-3.5 w-3.5"
                            aria-hidden="true"
                          />
                        )}
                        {copiedKind === 'formula'
                          ? t('spreadsheet.copied')
                          : t('spreadsheet.copyFormula')}
                      </Button>
                    </div>
                    <pre
                      dir="ltr"
                      className="max-h-40 overflow-auto rounded-md border border-border bg-muted/50 p-2.5 text-left font-mono text-xs whitespace-pre-wrap break-words text-foreground"
                    >
                      ={cell.formula}
                    </pre>
                  </div>
                )}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-muted-foreground">
                      {t('spreadsheet.valueLabel')}
                    </span>
                    {hasValue && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 gap-1 px-2 text-xs"
                        onClick={() => handleCopy('value', cell.text)}
                      >
                        {copiedKind === 'value' ? (
                          <CheckIcon
                            className="h-3.5 w-3.5"
                            aria-hidden="true"
                          />
                        ) : (
                          <CopyIcon
                            className="h-3.5 w-3.5"
                            aria-hidden="true"
                          />
                        )}
                        {copiedKind === 'value'
                          ? t('spreadsheet.copied')
                          : t('spreadsheet.copyValue')}
                      </Button>
                    )}
                  </div>
                  <pre
                    dir="ltr"
                    className="max-h-72 overflow-auto rounded-md border border-border bg-card p-2.5 text-left font-mono text-xs whitespace-pre-wrap break-words text-foreground"
                  >
                    {cell.uncalculated
                      ? t('excel.notCalculated')
                      : cell.text || t('spreadsheet.emptyCell')}
                  </pre>
                </div>
              </div>
            </DialogContent>
          </Dialog>
        </>
      )}
      {selection && <TableSelectionAction selection={selection} />}
      {selection &&
        (selection.source === 'CSV' || selection.source === 'TSV') &&
        !selection.filtered &&
        selection.rowCount * selection.columns.length > 1 && (
          <DelimitedSelectionBar selection={selection} />
        )}
    </div>
  );
}
