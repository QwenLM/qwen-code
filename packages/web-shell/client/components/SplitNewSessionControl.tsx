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
}

export function SplitNewSessionControl({
  workspaces,
  disabled,
  creating,
  onCreateSession,
}: SplitNewSessionControlProps) {
  const { t } = useI18n();
  const [menuOpen, setMenuOpen] = useState(false);
  const selectedWorkspaceRef = useRef(false);
  const multiWorkspace = workspaces.length > 1;

  useEffect(() => {
    if ((disabled || !multiWorkspace) && menuOpen) {
      setMenuOpen(false);
    }
  }, [disabled, menuOpen, multiWorkspace]);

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
      <span
        className="sr-only"
        role="status"
        aria-live="polite"
        data-testid="split-new-session-status"
      >
        {creating ? label : ''}
      </span>
      <DropdownMenu open={menuOpen && !disabled} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className={styles.button}
            data-testid="split-new-session"
            disabled={disabled}
            aria-busy={creating || undefined}
            aria-label={
              creating ? label : t('splitView.newSessionSelectWorkspace')
            }
            title={creating ? label : t('splitView.newSessionSelectWorkspace')}
          >
            <SquarePlus size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>{label}</span>
            <ChevronDown size={13} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          onCloseAutoFocus={(event) => {
            // A deliberate workspace choice transfers focus to the new pane;
            // do not restore the trigger over that handoff. Cancellation still
            // uses the normal trigger-restoration behavior.
            if (selectedWorkspaceRef.current) {
              event.preventDefault();
              selectedWorkspaceRef.current = false;
            }
          }}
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
                selectedWorkspaceRef.current = true;
                setMenuOpen(false);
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
