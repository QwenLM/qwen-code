/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { useLayoutEffect, useState } from 'react';
import { EllipsisIcon } from 'lucide-react';
import { useI18n } from '../i18n';
import { Button } from '../components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../components/ui/dropdown-menu';
import styles from './GeneratedUiCardMenu.module.css';

export function GeneratedUiCardMenu({
  overlay,
  getSignal,
  resetNotice,
  onReset,
}: {
  overlay: boolean;
  getSignal: () => AbortSignal;
  resetNotice: string;
  onReset: () => void;
}) {
  const { t } = useI18n();
  const [openSignal, setOpenSignal] = useState<AbortSignal>();
  // The menu is portaled outside the card and would stay open when the
  // retained iframe moves to hidden parking.
  useLayoutEffect(() => {
    if (!openSignal) return;
    const close = () => setOpenSignal(undefined);
    if (openSignal.aborted) {
      close();
      return;
    }
    openSignal.addEventListener('abort', close, { once: true });
    return () => openSignal.removeEventListener('abort', close);
  }, [openSignal]);

  return (
    <div className={overlay ? styles.menu : styles.menuRow}>
      <DropdownMenu
        open={!!openSignal && !openSignal.aborted}
        onOpenChange={(open) => {
          const signal = open ? getSignal() : undefined;
          setOpenSignal(signal?.aborted ? undefined : signal);
        }}
      >
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t('sidebar.moreActions')}
          >
            <EllipsisIcon />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          onCloseAutoFocus={(event) => {
            if (getSignal().aborted) event.preventDefault();
          }}
        >
          <DropdownMenuItem title={resetNotice} onSelect={onReset}>
            {t('mcpApp.generatedUi.reset')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
