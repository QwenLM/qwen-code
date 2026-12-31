/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import { ChevronDownIcon } from 'lucide-react';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../ui/collapsible';
import styles from './ChannelEditorDialog.module.css';

export function ChannelEditorPanel({
  title,
  open,
  onOpenChange,
  children,
  badge,
  keepMounted,
}: {
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
  badge?: string;
  keepMounted?: boolean;
}) {
  return (
    <Collapsible asChild open={open} onOpenChange={onOpenChange}>
      <section className={styles.settingsPanel}>
        <h3 className={styles.settingsPanelTitle}>
          <CollapsibleTrigger className={styles.advancedTrigger}>
            <ChevronDownIcon
              size={15}
              className={styles.advancedChevron}
              aria-hidden="true"
            />
            <span>{title}</span>
            {!open && badge ? (
              <span className={styles.advancedBadge}>{badge}</span>
            ) : null}
          </CollapsibleTrigger>
        </h3>
        <CollapsibleContent
          forceMount={keepMounted || undefined}
          className={styles.advancedContent}
        >
          {children}
        </CollapsibleContent>
      </section>
    </Collapsible>
  );
}
