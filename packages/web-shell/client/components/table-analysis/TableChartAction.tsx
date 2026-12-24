/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChartColumnIcon, PanelRightIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { useInteractionBlocker } from '../../interactionBlockContext';
import type { TableSelection } from '../table-selection/selection';
import type { TableComposer } from '../table-selection/TableSelectionAction';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from '../ui/dialog';
import { sameSample, type ChartSample } from './chart-data';
import { chartMessages } from './messages';
import { handleShadowDialogTab } from './shadow-dialog-tab';
import { TableChart } from './TableChart';

function parent(element: HTMLElement) {
  const root = element.getRootNode();
  return (
    element.parentElement ??
    (root instanceof ShadowRoot && root.host instanceof HTMLElement
      ? root.host
      : null)
  );
}

function hidden(button: HTMLElement) {
  if (!button.isConnected) return true;
  for (let node: HTMLElement | null = button; node; node = parent(node)) {
    if (node.matches('[hidden], [inert], [data-pane-hidden]')) return true;
    if (!button.checkVisibility && getComputedStyle(node).display === 'none')
      return true;
  }
  if (button.checkVisibility)
    return !button.checkVisibility({ visibilityProperty: true });
  return getComputedStyle(button).visibility === 'hidden';
}

export function TableChartAction({
  analysis,
  resolveSelection,
  isCurrent,
  onAdd,
}: {
  analysis?: TableComposer['analysis'];
  resolveSelection: (button: HTMLElement) => TableSelection;
  isCurrent: () => boolean;
  onAdd: (point: TableSelection) => (() => void) | undefined;
}) {
  const afterClose = useRef<(() => void) | undefined>(undefined);
  const { language } = useI18n();
  const m = chartMessages[language];
  const trigger = useRef<HTMLButtonElement>(null);
  const panelClose = useRef<HTMLButtonElement>(null);
  const [button, setButton] = useState<HTMLButtonElement | null>(null);
  const [panel, setPanel] = useState<ChartSample>();
  const TableAnalysisPanel = analysis?.Panel;
  const preview = analysis?.destination === 'preview';
  const destination =
    analysis?.destination === 'preview'
      ? button?.closest<HTMLElement>('[data-web-shell-delimited-preview]')
      : analysis?.destination;
  const open = !!button && isCurrent();
  const register = useInteractionBlocker();
  const modal = open && (!panel || destination === 'drawer');
  useEffect(() => {
    if (modal) return register();
  }, [modal, register]);

  const dismiss = analysis?.dismiss;
  useLayoutEffect(() => {
    if (!panel || !dismiss) return;
    const release = () => setButton(null);
    dismiss.current = release;
    return () => {
      if (dismiss.current === release) dismiss.current = undefined;
    };
  }, [panel, dismiss]);

  // A kept-alive tab can hide its trigger without hiding the portaled dialog.
  // Radix itself sets aria-hidden on the background while the dialog is open.
  useLayoutEffect(() => {
    if (!button) return;
    const check = () => {
      if (hidden(button) || !isCurrent() || (panel && !destination))
        setButton(null);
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
  }, [button, isCurrent, open, panel, destination]);

  if (!button && panel) setPanel(undefined);
  const onOpenChange = (show: boolean) => {
    const element = trigger.current;
    if (show && element && isCurrent() && !hidden(element)) {
      dismiss?.current?.();
      setPanel(undefined);
      setButton(element);
    } else setButton(null);
  };
  const restore = () => {
    const reveal = afterClose.current;
    afterClose.current = undefined;
    const element = trigger.current;
    if (!element || hidden(element) || !isCurrent()) return;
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
    setButton(null);
    if (destination !== 'drawer') restore();
  };
  return (
    <Dialog open={open && !panel} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>
        <Button
          ref={trigger}
          data-web-shell-table-chart-trigger=""
          data-web-shell-analysis-active={panel ? '' : undefined}
          type="button"
          variant="outline"
          size="sm"
          className="h-7 gap-1 px-2 text-xs [@media(any-pointer:coarse)]:h-9"
        >
          <ChartColumnIcon aria-hidden="true" className="size-3.5" />
          {m.chart}
        </Button>
      </DialogTrigger>
      {open && (
        <TableChart
          selection={resolveSelection(button)}
          onAdd={(point) => {
            if (hidden(button) || !isCurrent() || afterClose.current)
              return 'unavailable' as const;
            const reveal = onAdd(point);
            if (!reveal) return false;
            afterClose.current = reveal;
            if (panel) closePanel();
            else setButton(null);
            return true;
          }}
        >
          {(chart, sample) =>
            panel ? (
              destination &&
              TableAnalysisPanel && (
                <TableAnalysisPanel
                  destination={destination}
                  preview={preview}
                  closeRef={panelClose}
                  sample={panel}
                  valid={sameSample(panel, sample)}
                  onInvalidate={() => setButton(null)}
                  onClose={closePanel}
                  onCloseAutoFocus={onCloseAutoFocus}
                >
                  {chart}
                </TableAnalysisPanel>
              )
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
                        if (isCurrent() && !hidden(button)) setPanel(sample);
                      }}
                    >
                      <PanelRightIcon aria-hidden />
                      {m.openPanel}
                    </Button>
                  )}
                </div>
                {chart}
              </DialogContent>
            )
          }
        </TableChart>
      )}
    </Dialog>
  );
}
