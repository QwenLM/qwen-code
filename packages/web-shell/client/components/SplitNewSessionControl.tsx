/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import { ChevronDown, SquarePlus } from 'lucide-react';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { useI18n } from '../i18n';
import {
  disambiguateWorkspaceLabels,
  workspaceLabel,
} from '../utils/workspace';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from './ui/dropdown-menu';
import styles from './SplitNewSessionControl.module.css';

export interface SplitNewSessionControlProps {
  /** Trusted ordinary workspaces eligible for spawning a new pane session. */
  workspaces: readonly DaemonWorkspaceCapability[];
  disabled: boolean;
  creating: boolean;
  onCreateSession: (workspaceCwd?: string) => void;
  /** Optional open-state notification so SplitView defers Escape while open. */
  onMenuOpenChange?: (open: boolean) => void;
}

export function SplitNewSessionControl({
  workspaces,
  disabled,
  creating,
  onCreateSession,
  onMenuOpenChange,
}: SplitNewSessionControlProps) {
  const { t } = useI18n();
  const [menuOpen, setMenuOpen] = useState(false);
  const multiWorkspace = workspaces.length > 1;
  const onMenuOpenChangeRef = useRef(onMenuOpenChange);
  onMenuOpenChangeRef.current = onMenuOpenChange;

  const updateOpen = (next: boolean) => {
    setMenuOpen(next);
    onMenuOpenChangeRef.current?.(next);
  };

  useEffect(() => {
    if ((disabled || !multiWorkspace) && menuOpen) {
      setMenuOpen(false);
      onMenuOpenChangeRef.current?.(false);
    }
  }, [disabled, menuOpen, multiWorkspace]);

  useEffect(
    () => () => {
      onMenuOpenChangeRef.current?.(false);
    },
    [],
  );

  const label = creating
    ? t('splitView.newSessionCreating')
    : t('splitView.newSession');

  if (!multiWorkspace) {
    return (
      <div className={styles.wrap}>
        <button
          type="button"
          className={styles.button}
          data-testid="split-new-session"
          disabled={disabled}
          aria-busy={creating || undefined}
          title={t('splitView.newSession')}
          onClick={() => onCreateSession(workspaces[0]?.cwd)}
        >
          <SquarePlus size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>{label}</span>
        </button>
      </div>
    );
  }

  return (
    <div className={styles.wrap}>
      <DropdownMenu open={menuOpen && !disabled} onOpenChange={updateOpen}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className={styles.button}
            data-testid="split-new-session"
            disabled={disabled}
            aria-busy={creating || undefined}
            aria-label={t('splitView.newSessionSelectWorkspace')}
            title={t('splitView.newSessionSelectWorkspace')}
          >
            <SquarePlus size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>{label}</span>
            <ChevronDown size={13} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          sideOffset={6}
          className={styles.menu}
          aria-label={t('splitView.newSessionSelectWorkspace')}
          data-testid="split-new-session-menu"
        >
          {disambiguateWorkspaceLabels(
            workspaces.map((ws) => ({
              ws,
              cwd: ws.cwd,
              label: workspaceLabel(ws),
            })),
          ).map(({ ws, label: itemLabel }) => (
            <DropdownMenuItem
              key={ws.cwd}
              className={styles.menuItem}
              title={ws.cwd}
              onSelect={() => {
                updateOpen(false);
                onCreateSession(ws.cwd);
              }}
            >
              <span className={styles.menuItemName}>{itemLabel}</span>
              {ws.primary && (
                <span className={styles.menuItemTag}>
                  {t('channels.workspace.primary')}
                </span>
              )}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
