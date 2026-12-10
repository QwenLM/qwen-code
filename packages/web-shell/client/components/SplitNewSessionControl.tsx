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
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const multiWorkspace = workspaces.length > 1;

  useEffect(() => {
    if (disabled && menuOpen) setMenuOpen(false);
  }, [disabled, menuOpen]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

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
    <div className={styles.wrap} ref={wrapRef}>
      <button
        type="button"
        className={styles.button}
        data-testid="split-new-session"
        disabled={disabled}
        aria-busy={creating || undefined}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-label={t('splitView.newSessionSelectWorkspace')}
        title={t('splitView.newSessionSelectWorkspace')}
        onClick={() => setMenuOpen((open) => !open)}
      >
        <SquarePlus size={14} strokeWidth={1.75} aria-hidden="true" />
        <span>{label}</span>
        <ChevronDown size={13} strokeWidth={1.75} aria-hidden="true" />
      </button>
      {menuOpen && (
        <ul
          className={styles.menu}
          role="menu"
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
            <li key={ws.cwd} role="none">
              <button
                type="button"
                role="menuitem"
                className={styles.menuItem}
                title={ws.cwd}
                onClick={() => {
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
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
