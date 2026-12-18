/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useId, useRef, useState } from 'react';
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
  disabledTitle?: string;
  /** Returns whether creation succeeded, waiting for the pane handoff if needed. */
  onCreateSession: (workspaceCwd?: string) => boolean | Promise<boolean>;
}

export function SplitNewSessionControl({
  workspaces,
  disabled,
  creating,
  disabledTitle,
  onCreateSession,
}: SplitNewSessionControlProps) {
  const { t } = useI18n();
  const primaryTagId = useId();
  const [menuOpen, setMenuOpen] = useState(false);
  const selectedWorkspaceRef = useRef(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const multiWorkspace = workspaces.length > 1;

  useEffect(() => {
    if ((disabled || !multiWorkspace) && menuOpen) {
      setMenuOpen(false);
    }
  }, [disabled, menuOpen, multiWorkspace]);

  const [failedFocus, setFailedFocus] = useState(false);
  useEffect(() => {
    if (creating || menuOpen || !failedFocus) return;
    setFailedFocus(false);
    if (!disabled) triggerRef.current?.focus();
  }, [creating, disabled, menuOpen, failedFocus]);

  const label = creating
    ? t('splitView.newSessionCreating')
    : t('splitView.newSession');

  const selectWorkspace = async (workspaceCwd?: string) => {
    let created = false;
    try {
      created = await onCreateSession(workspaceCwd);
    } finally {
      if (!created) setFailedFocus(true);
    }
  };

  if (!multiWorkspace) {
    return (
      <div className={styles.wrap}>
        <button
          ref={triggerRef}
          type="button"
          className={styles.button}
          data-testid="split-new-session"
          disabled={disabled}
          aria-busy={creating || undefined}
          title={disabledTitle ?? t('splitView.newSession')}
          onClick={() => void selectWorkspace(workspaces[0]?.cwd)}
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
            ref={triggerRef}
            type="button"
            className={styles.button}
            data-testid="split-new-session"
            disabled={disabled}
            aria-busy={creating || undefined}
            aria-label={
              creating ? label : t('splitView.newSessionSelectWorkspace')
            }
            title={
              creating
                ? label
                : (disabledTitle ?? t('splitView.newSessionSelectWorkspace'))
            }
          >
            <SquarePlus size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>{label}</span>
            <ChevronDown size={13} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          onCloseAutoFocus={(event) => {
            // Leave focus free to move to the newly created composer on success.
            // Cancellation still uses the normal trigger-restoration behavior;
            // a failed creation restores it explicitly after the busy state settles.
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
              aria-label={itemLabel}
              aria-describedby={ws.primary ? primaryTagId : undefined}
              onSelect={() => {
                selectedWorkspaceRef.current = true;
                setMenuOpen(false);
                void selectWorkspace(ws.cwd);
              }}
            >
              <span className={styles.menuItemName}>{itemLabel}</span>
              {ws.primary && (
                <span id={primaryTagId} className={styles.menuItemTag}>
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
