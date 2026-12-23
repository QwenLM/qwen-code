/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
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

/** The host's own card actions, out of sight until the card is hovered. */
export function GeneratedUiCardMenu({
  resetNotice,
  onReset,
}: {
  resetNotice: string;
  onReset: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className={styles.menu}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t('sidebar.moreActions')}
          >
            <EllipsisIcon />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem title={resetNotice} onSelect={onReset}>
            {t('mcpApp.generatedUi.reset')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
