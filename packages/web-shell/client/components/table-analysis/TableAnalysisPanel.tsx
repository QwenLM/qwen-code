/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useEffect,
  useLayoutEffect,
  useRef,
  type ReactNode,
  type Ref,
} from 'react';
import { createPortal } from 'react-dom';
import { XIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  isImeComposingEscape,
  useOverlayLayer,
} from '../overlays/overlay-stack';
import { RIGHT_PANEL_DRAWER_WIDTH_CLASSES } from '../right-panel/RightPanelShell';
import { Button } from '../ui/button';
import { Drawer, DrawerContent, DrawerTitle } from '../ui/drawer';
import type { ChartSample } from './chart-data';
import { useAnalysisReport } from './AnalysisReport';
import type { TableSelection } from '../table-selection/selection';
import { ColumnProfile } from './ColumnProfile';
import { chartMessages } from './messages';
import { handleShadowDialogTab } from './shadow-dialog-tab';

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || target.tagName === 'TEXTAREA') return true;
  if (target.tagName !== 'INPUT') return target.tagName === 'SELECT';
  return !['checkbox', 'radio'].includes((target as HTMLInputElement).type);
}

export function TableAnalysisPanel({
  destination,
  preview,
  closeRef,
  sample,
  source,
  canReport,
  snapshot,
  valid,
  onInvalidate,
  onClose,
  onCloseAutoFocus,
  children,
  scope,
}: {
  destination: HTMLElement | 'drawer';
  preview: boolean;
  closeRef: Ref<HTMLButtonElement>;
  sample: ChartSample;
  source: TableSelection['source'];
  canReport: (recheck?: boolean) => boolean;
  snapshot?: () => string;
  valid: boolean;
  onInvalidate: () => void;
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
  children: ReactNode;
  scope?: ReactNode;
}) {
  const { language, isRtl, t } = useI18n();
  const title = chartMessages[language].panel;
  const drawer = destination === 'drawer';
  const insideDrawer =
    !drawer && preview && !!destination.closest('[data-slot="drawer-content"]');
  // Keep the draft on the panel when resizing replaces the dock portal with a drawer.
  const report = useAnalysisReport({
    sample,
    source,
    snapshot,
    canReport,
    onInvalidate,
  });
  const sectionRef = useRef<HTMLElement>(null);
  const closeHandlerRef = useRef(onClose);
  closeHandlerRef.current = onClose;
  // A closing Radix tooltip can capture Escape on the document before React
  // receives it; close from window capture while focus is inside the panel.
  useEffect(() => {
    const onKeyDownCapture = (event: KeyboardEvent) => {
      const section = sectionRef.current;
      if (
        !section ||
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        isImeComposingEscape(event) ||
        !event.composedPath().includes(section)
      )
        return;
      event.stopPropagation();
      // Stop the drawer's document capture even when the shadow host is the target.
      if (isEditableTarget(event.composedPath()[0])) return;
      event.preventDefault();
      closeHandlerRef.current();
    };
    window.addEventListener('keydown', onKeyDownCapture, true);
    return () => window.removeEventListener('keydown', onKeyDownCapture, true);
  }, []);
  // The containing file drawer delegates Escape before the event reaches the chart.
  useOverlayLayer({
    band: 'modal',
    active: insideDrawer || drawer,
    preserveImeEscape: true,
    onEscape: onClose,
  });
  useLayoutEffect(() => {
    if (!valid) onInvalidate();
  }, [valid, onInvalidate]);
  useLayoutEffect(() => {
    if (!preview || drawer) return;
    const grid = destination.querySelector<HTMLElement>(
      '[data-web-shell-delimited-scroll]',
    );
    if (!grid) return;
    // Keep virtual rows measurable; display:none would reset their scroll offsets.
    grid.inert = true;
    return () => {
      grid.inert = false;
    };
  }, [preview, drawer, destination]);
  if (!valid) return null;
  const panel = (
    <section
      ref={sectionRef}
      data-web-shell-analysis-panel={
        preview ? 'preview' : drawer ? 'drawer' : 'dock'
      }
      data-keyboard-scope=""
      aria-label={title}
      className={`flex min-w-0 flex-col bg-background text-sm text-foreground ${
        preview
          ? 'col-start-1 row-start-4 min-h-[12rem]'
          : drawer
            ? 'min-h-0 flex-1'
            : 'w-[min(440px,34%)] shrink-0 border-s pt-[var(--web-shell-desktop-titlebar-height,0px)]'
      }`}
      onMouseDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === 'Tab' && (insideDrawer || drawer)) return;
        event.stopPropagation();
        if (isEditableTarget(event.target)) return;
        if (
          event.key === 'Escape' &&
          !event.defaultPrevented &&
          !isImeComposingEscape(event.nativeEvent)
        ) {
          event.preventDefault();
          onClose();
        }
      }}
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-2">
        {drawer ? (
          <DrawerTitle>{title}</DrawerTitle>
        ) : (
          <span className="font-medium">{title}</span>
        )}
        <Button
          ref={closeRef}
          type="button"
          size="icon"
          variant="ghost"
          aria-label={t('dialog.close')}
          data-web-shell-analysis-close=""
          onClick={onClose}
        >
          <XIcon aria-hidden />
        </Button>
      </div>
      <div
        className="min-h-0 flex-1 overflow-auto overscroll-contain p-3"
        data-vaul-no-drag=""
      >
        {scope && (
          <div className="mb-2 text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {scope}
          </div>
        )}
        <ColumnProfile sample={sample} defaultOpen={!!scope} />
        {children}
        {report}
      </div>
    </section>
  );
  if (!drawer) return createPortal(panel, destination);
  return (
    <Drawer
      open
      autoFocus
      direction={isRtl ? 'left' : 'right'}
      shouldScaleBackground={false}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DrawerContent
        className={RIGHT_PANEL_DRAWER_WIDTH_CLASSES}
        aria-describedby={undefined}
        onCloseAutoFocus={onCloseAutoFocus}
        onKeyDown={handleShadowDialogTab}
        overlayProps={{ onMouseDown: (event) => event.stopPropagation() }}
      >
        {panel}
      </DrawerContent>
    </Drawer>
  );
}
