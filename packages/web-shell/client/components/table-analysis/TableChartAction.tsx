/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ChartColumnIcon,
  PanelRightIcon,
  SigmaIcon,
  TablePropertiesIcon,
} from 'lucide-react';
import { useIsLargeScreen } from '../../hooks/useIsLargeScreen';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import { useI18n } from '../../i18n';
import { useInteractionBlocker } from '../../interactionBlockContext';
import { hidden, parent } from '../../utils/dom-visibility';
import {
  isDataResultSelection,
  type TableSelection,
} from '../table-selection/selection';
import type { TableComposer } from '../table-selection/TableSelectionAction';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from '../ui/dialog';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '../ui/tooltip';
import { chartSample, sameSample, type ChartSample } from './chart-data';
import { chartMessages, statisticsLabel } from './messages';
import type { AnalysisDraft } from './AnalysisQuickActions';
import { handleShadowDialogTab } from './shadow-dialog-tab';
import { SampleScope, TableChart } from './TableChart';

export function TableChartAction({
  analysis,
  canChart,
  resolveSelection,
  isCurrent,
  onAdd,
  selection,
  locate,
}: {
  canChart: boolean;
  selection: TableSelection;
  locate?: TableSelection['locate'];
  analysis?: TableComposer['analysis'];
  resolveSelection: (button: HTMLElement) => TableSelection;
  isCurrent: () => boolean;
  onAdd?: (point: TableSelection | AnalysisDraft) => (() => void) | undefined;
}) {
  const afterClose = useRef<(() => void) | undefined>(undefined);
  const { language } = useI18n();
  const m = chartMessages[language];
  const narrow = useIsLargeScreen('(max-width: 767px)');
  const pending = useRef<'profile' | 'chart' | undefined>(undefined);
  const trigger = useRef<HTMLButtonElement>(null);
  const profileTrigger = useRef<HTMLButtonElement>(null);
  const panelClose = useRef<HTMLButtonElement>(null);
  const [chart, setChart] = useState<{
    button: HTMLButtonElement;
    selection: TableSelection;
    panel?: ChartSample;
    profile: boolean;
    entry: number;
  } | null>(null);
  const panel = chart?.panel;
  // A non-chartable Markdown selection uses object identity to avoid a full-table hash.
  if (
    chart?.profile &&
    panel &&
    !canChart &&
    chart.selection.source === 'Markdown' &&
    isCurrent()
  ) {
    const current = resolveSelection(chart.button);
    if (current.dataRevision !== chart.selection.dataRevision) {
      setChart(
        sameSample(panel, chartSample(current))
          ? { ...chart, selection: current }
          : null,
      );
    }
  }
  const button = chart?.button ?? null;
  const compact = narrow && canChart && !!analysis;
  const isCurrentRef = useRef(isCurrent);
  useLayoutEffect(() => {
    isCurrentRef.current = isCurrent;
  });
  const TableAnalysisPanel = analysis?.Panel;
  const preview = analysis?.destination === 'preview';
  const destination =
    analysis?.destination === 'preview'
      ? button?.closest<HTMLElement>('[data-web-shell-delimited-preview]')
      : analysis?.destination;
  const matchesSelection = () =>
    chart?.selection.rowCount === selection.rowCount &&
    chart.selection.filtered === selection.filtered &&
    chart.selection.startRow === selection.startRow &&
    chart.selection.dataRevision === selection.dataRevision &&
    chart.selection.columns.join() === selection.columns.join();
  const sameRange = matchesSelection();
  const open =
    !!chart &&
    isCurrent() &&
    (sameRange ||
      (!!panel &&
        !chart.profile &&
        destination !== 'drawer' &&
        !preview &&
        !!chart.selection.viewRevision &&
        chart.selection.viewRevision() === selection.viewRevision?.()));
  const register = useInteractionBlocker();
  const modal = open && (!panel || destination === 'drawer');
  useEffect(() => {
    if (modal) return register();
  }, [modal, register]);

  const dismiss = analysis?.dismiss;
  useLayoutEffect(() => {
    if (!panel || !dismiss) return;
    const release = () => setChart(null);
    dismiss.current = release;
    return () => {
      if (dismiss.current === release) dismiss.current = undefined;
    };
  }, [panel, dismiss]);

  // A kept-alive tab can hide its trigger without hiding the portaled dialog.
  // Radix itself sets aria-hidden on the background while the dialog is open.
  useLayoutEffect(() => {
    if (!button) return;
    const current =
      (chart?.profile && !compact) || !canChart
        ? profileTrigger.current
        : trigger.current;
    if (open && chart && current && button !== current) {
      setChart({ ...chart, button: current });
      return;
    }
    if (!open) {
      setChart(null);
      return;
    }
    const check = () => {
      if (hidden(button) || !isCurrentRef.current() || (panel && !destination))
        setChart(null);
    };
    check();
    const observer = new MutationObserver(check);
    for (let node: HTMLElement | null = button; node; node = parent(node)) {
      observer.observe(node, {
        attributeFilter: [
          'hidden',
          'inert',
          'style',
          'class',
          'data-pane-hidden',
        ],
      });
    }
    return () => observer.disconnect();
  }, [button, open, panel, destination, compact, chart, canChart]);

  useLayoutEffect(() => {
    if (chart?.profile) panelClose.current?.focus({ preventScroll: true });
  }, [chart?.profile, chart?.entry, destination]);

  const launch = (profile: boolean) => {
    const element =
      profile && !compact ? profileTrigger.current : trigger.current;
    if (!element || !isCurrentRef.current() || hidden(element)) return;
    dismiss?.current?.();
    const snapshot = resolveSelection(element);
    setChart({
      button: element,
      selection: { ...snapshot, columns: [...snapshot.columns] },
      profile,
      entry: (chart?.entry ?? 0) + 1,
      panel: profile ? chartSample(snapshot) : undefined,
    });
  };
  const onOpenChange = (nextOpen: boolean) => {
    if (nextOpen) launch(false);
    else setChart(null);
  };
  const restore = () => {
    const reveal = afterClose.current;
    afterClose.current = undefined;
    const element = button;
    if (!element || hidden(element) || !isCurrentRef.current()) return;
    if (reveal) reveal();
    else element.focus();
  };
  const onCloseAutoFocus = (event: Event) => {
    event.preventDefault();
    // The viewer's focus trap and the composer's unblock effects have now released focus.
    if (panelClose.current) panelClose.current.focus({ preventScroll: true });
    else restore();
  };
  const closePanel = () => {
    setChart(null);
    if (destination !== 'drawer') restore();
  };
  const available = () =>
    chart &&
    !hidden(chart.button) &&
    isCurrentRef.current() &&
    !afterClose.current;
  const finish = (reveal: () => void) => {
    afterClose.current = reveal;
    if (panel) closePanel();
    else setChart(null);
  };
  const add = (draft: TableSelection | AnalysisDraft) => {
    if (!matchesSelection() || !available()) return 'unavailable' as const;
    const reveal = onAdd?.(draft);
    if (!reveal) return false;
    finish(reveal);
    return true;
  };
  const stats = statisticsLabel[language];
  const actionProps = {
    'data-table-analysis-action': '',
    'data-web-shell-analysis-active': panel ? '' : undefined,
    type: 'button',
    variant: 'outline',
    size: 'sm',
    className:
      'h-7 shrink-0 gap-1 px-2 text-xs [@media(any-pointer:coarse)]:h-9',
  } as const;
  const canExport = () => !!available() && matchesSelection();
  const renderPanel = (
    sample: ChartSample,
    content?: React.ReactNode,
    snapshot?: () => string,
  ) =>
    panel &&
    destination &&
    TableAnalysisPanel && (
      <TableAnalysisPanel
        key={chart?.profile ? chart.entry : 'chart'}
        scope={
          chart?.profile && (
            <SampleScope selection={chart.selection} sample={panel} />
          )
        }
        destination={destination}
        preview={preview}
        closeRef={panelClose}
        sample={panel}
        source={selection.source}
        canReport={(recheck) =>
          canExport() &&
          (!recheck ||
            (!!button &&
              sameSample(panel, chartSample(resolveSelection(button)))))
        }
        snapshot={snapshot}
        valid={sameSample(panel, sample)}
        onInvalidate={() => setChart(null)}
        onClose={closePanel}
        onCloseAutoFocus={onCloseAutoFocus}
      >
        {content}
      </TableAnalysisPanel>
    );
  return (
    <Dialog open={open && !panel} onOpenChange={onOpenChange}>
      {compact ? (
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button
              {...actionProps}
              ref={trigger}
              data-web-shell-analysis-menu=""
              data-web-shell-table-chart-trigger=""
              aria-label={m.panel}
            >
              <TablePropertiesIcon aria-hidden className="size-3.5" />
              <span>{m.panel}</span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            className="w-max"
            onMouseDown={(event) => event.stopPropagation()}
            onCloseAutoFocus={(event) => {
              const action = pending.current;
              pending.current = undefined;
              if (!action || !compact) return;
              event.preventDefault();
              launch(action === 'profile');
            }}
          >
            <DropdownMenuItem
              className="min-h-10"
              onSelect={() => {
                pending.current = 'profile';
              }}
            >
              <SigmaIcon aria-hidden />
              {stats}
            </DropdownMenuItem>
            <DropdownMenuItem
              className="min-h-10"
              onSelect={() => {
                pending.current = 'chart';
              }}
            >
              <ChartColumnIcon aria-hidden />
              {m.chart}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <TooltipProvider delayDuration={300}>
          {analysis && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  {...actionProps}
                  ref={profileTrigger}
                  data-web-shell-profile-trigger=""
                  aria-label={stats}
                  onClick={() => launch(true)}
                >
                  <SigmaIcon aria-hidden className="size-3.5" />
                  <span>{stats}</span>
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">{stats}</TooltipContent>
            </Tooltip>
          )}
          {canChart && (
            <Tooltip>
              <TooltipTrigger asChild>
                <DialogTrigger asChild>
                  <Button
                    {...actionProps}
                    ref={trigger}
                    data-web-shell-table-chart-trigger=""
                    aria-label={m.chart}
                  >
                    <ChartColumnIcon aria-hidden="true" className="size-3.5" />
                    <span>{m.chart}</span>
                  </Button>
                </DialogTrigger>
              </TooltipTrigger>
              <TooltipContent side="top">{m.chart}</TooltipContent>
            </Tooltip>
          )}
        </TooltipProvider>
      )}
      {open && chart?.profile && panel && renderPanel(panel)}
      {open && chart && !chart.profile && (
        <TableChart
          selection={chart.selection}
          canExport={canExport}
          onAdd={sameRange && onAdd ? add : undefined}
          onDraft={
            sameRange && onAdd ? (draft) => add(draft) === true : undefined
          }
          highlighted={(index) => {
            const offset =
              (chart.selection.startRow ?? 0) +
              index -
              (selection.startRow ?? 0);
            return (
              !isDataResultSelection(selection.source) &&
              !selection.filtered &&
              offset >= 0 &&
              offset < selection.rowCount
            );
          }}
          onLocate={
            locate &&
            ((row, column) => {
              if (available()) finish(() => locate(row, column));
            })
          }
        >
          {(chartNode, sample, snapshot) =>
            panel ? (
              renderPanel(sample, chartNode, snapshot)
            ) : (
              <DialogContent
                data-web-shell-table-chart-dialog=""
                className="grid-cols-1 gap-2 sm:max-w-2xl"
                aria-describedby={undefined}
                onCloseAutoFocus={onCloseAutoFocus}
                onKeyDown={handleShadowDialogTab}
                onMouseDown={(event) => event.stopPropagation()}
                overlayProps={{
                  onMouseDown: (event) => event.stopPropagation(),
                }}
              >
                <div className="flex flex-wrap items-center justify-between gap-1 pe-8">
                  <DialogTitle className="m-0! text-base!">
                    {m.chart}
                  </DialogTitle>
                  {destination && (
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      data-web-shell-analysis-open=""
                      className="h-9"
                      onClick={() => {
                        if (
                          chart &&
                          isCurrentRef.current() &&
                          !hidden(chart.button)
                        )
                          setChart({ ...chart, panel: sample });
                      }}
                    >
                      <PanelRightIcon aria-hidden />
                      {m.openPanel}
                    </Button>
                  )}
                </div>
                {chartNode}
              </DialogContent>
            )
          }
        </TableChart>
      )}
    </Dialog>
  );
}
