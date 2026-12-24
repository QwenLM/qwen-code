/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChartColumnIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { useInteractionBlocker } from '../../interactionBlockContext';
import type { TableSelection } from '../table-selection/selection';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from '../ui/dialog';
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
  resolveSelection,
  isCurrent,
  onAdd,
}: {
  resolveSelection: (button: HTMLElement) => TableSelection;
  isCurrent: () => boolean;
  onAdd: (point: TableSelection) => (() => void) | undefined;
}) {
  const afterClose = useRef<(() => void) | undefined>(undefined);
  const { language } = useI18n();
  const label = chartMessages[language].chart;
  const trigger = useRef<HTMLButtonElement>(null);
  const [button, setButton] = useState<HTMLButtonElement | null>(null);
  const open = !!button && isCurrent();
  const register = useInteractionBlocker();
  useEffect(() => {
    if (button) return register();
  }, [button, register]);

  // A kept-alive tab can hide its trigger without hiding the portaled dialog.
  // Radix itself sets aria-hidden on the background while the dialog is open.
  useLayoutEffect(() => {
    if (!button) return;
    const check = () => {
      if (hidden(button) || !isCurrent()) setButton(null);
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
  }, [button, isCurrent, open]);

  const onOpenChange = (open: boolean) => {
    const element = trigger.current;
    setButton(
      open && element && isCurrent() && !hidden(element) ? element : null,
    );
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>
        <Button
          ref={trigger}
          data-web-shell-table-chart-trigger=""
          type="button"
          variant="outline"
          size="sm"
          className="h-7 gap-1 px-2 text-xs [@media(any-pointer:coarse)]:h-9"
        >
          <ChartColumnIcon aria-hidden="true" className="size-3.5" />
          {label}
        </Button>
      </DialogTrigger>
      <DialogContent
        data-web-shell-table-chart-dialog=""
        className="grid-cols-1 gap-2 sm:max-w-2xl"
        aria-describedby={undefined}
        onCloseAutoFocus={(event) => {
          const reveal = afterClose.current;
          afterClose.current = undefined;
          if (!trigger.current || hidden(trigger.current) || !isCurrent()) {
            event.preventDefault();
          } else if (reveal) {
            event.preventDefault();
            reveal();
          }
        }}
        onKeyDown={handleShadowDialogTab}
        onMouseDown={(event) => event.stopPropagation()}
        overlayProps={{ onMouseDown: (event) => event.stopPropagation() }}
      >
        <DialogTitle className="m-0! pe-8 text-base!">{label}</DialogTitle>
        {open && (
          <TableChart
            selection={resolveSelection(button)}
            onAdd={(point) => {
              if (hidden(button) || !isCurrent() || afterClose.current)
                return 'unavailable' as const;
              const reveal = onAdd(point);
              if (!reveal) return false;
              afterClose.current = reveal;
              setButton(null);
              return true;
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
