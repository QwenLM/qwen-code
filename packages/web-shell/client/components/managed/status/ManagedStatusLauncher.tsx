/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useState, type ReactNode } from 'react';
import { ActivityIcon } from 'lucide-react';
import { Button } from '../../ui/button';
import type { ManagedAgentProvider } from '../managed-agent-provider';
import {
  deriveStatusAlerts,
  resolveEffectiveStatusLevel,
} from './managed-status-format';
import {
  interpolateStatusMessage,
  useManagedStatusMessages,
} from './managed-status-messages';
import type { ManagedStatusTab } from './managed-status-types';
import { ManagedStatusDialog } from './ManagedStatusDialog';
import { useManagedStatusSummary } from './use-managed-status';
import styles from './ManagedStatus.module.css';

export interface ManagedStatusSidebarSlot {
  footer: ReactNode;
  collapsed: ReactNode;
  mobileAlert?: ReactNode;
  dialog: ReactNode;
}

export function useManagedStatusLauncher({
  enabled,
  provider,
  clientId,
  onSelectSession,
}: {
  enabled: boolean;
  provider: ManagedAgentProvider | undefined;
  clientId: string;
  onSelectSession?: (sessionId: string) => void;
}): ManagedStatusSidebarSlot | undefined {
  const msg = useManagedStatusMessages();
  const [open, setOpen] = useState(false);
  const [initialTab, setInitialTab] = useState<ManagedStatusTab>('overview');

  const statusProvider = provider?.status;
  const active = enabled && Boolean(statusProvider);

  const { summary, error, unsupported } = useManagedStatusSummary({
    statusProvider,
    clientId,
    enabled: active,
    suspended: open,
  });

  const openDialog = useCallback((tab: ManagedStatusTab) => {
    setInitialTab(tab);
    setOpen(true);
  }, []);

  if (!active || unsupported || !provider) {
    return undefined;
  }

  const level = resolveEffectiveStatusLevel(summary, error);
  const alerts = deriveStatusAlerts(summary, error, msg);
  const primaryAlert = alerts[0];
  const activeTurns = summary?.quotas.activeTurns.used;
  const activeTurnLabel =
    activeTurns !== undefined
      ? summary?.quotas.activeTurns.limit != null
        ? `${activeTurns}/${summary.quotas.activeTurns.limit}`
        : interpolateStatusMessage(msg.activeTurnsCompact, {
            count: activeTurns,
          })
      : undefined;

  const alertBar = primaryAlert ? (
    <button
      type="button"
      className={`${styles.alertBar} ${primaryAlert.level === 'error' ? styles.alertBarError : ''}`}
      onClick={() => openDialog(primaryAlert.targetTab)}
      data-managed-status-alert-bar={primaryAlert.targetTab}
    >
      <span
        className={`${styles.statusDot} ${styles[`dot_${primaryAlert.level}`]}`}
        aria-hidden="true"
      />
      <span className={styles.alertBarText}>{primaryAlert.message}</span>
      <span>{msg.alertOpenAction}</span>
    </button>
  ) : null;

  const mobileAlert = primaryAlert ? (
    <button
      type="button"
      className={`${styles.alertBar} ${styles.mobileAlertBar} ${primaryAlert.level === 'error' ? styles.alertBarError : ''}`}
      onClick={() => openDialog(primaryAlert.targetTab)}
      data-managed-status-mobile-alert={primaryAlert.targetTab}
    >
      <span
        className={`${styles.statusDot} ${styles[`dot_${primaryAlert.level}`]}`}
        aria-hidden="true"
      />
      <span className={styles.alertBarText}>{primaryAlert.message}</span>
      <span>{msg.alertOpenAction}</span>
    </button>
  ) : undefined;

  const footer = (
    <div className={styles.sidebarSection} data-managed-status-sidebar-entry>
      {alertBar}
      <button
        type="button"
        className={styles.sidebarTrigger}
        onClick={() => openDialog('overview')}
        data-managed-status-trigger
        data-managed-status-level={level}
      >
        <span className={styles.sidebarTriggerLeft}>
          <span
            className={`${styles.statusDot} ${styles[`dot_${level}`]}`}
            aria-hidden="true"
          />
          <span>{msg.serviceStatus}</span>
        </span>
        {activeTurnLabel && (
          <span className={styles.sidebarTriggerMeta}>{activeTurnLabel}</span>
        )}
      </button>
    </div>
  );

  const collapsed = (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      onClick={() => openDialog(primaryAlert?.targetTab ?? 'overview')}
      aria-label={msg.serviceStatus}
      title={primaryAlert ? primaryAlert.message : msg.serviceStatus}
      data-managed-status-collapsed-trigger
      data-managed-status-level={level}
    >
      <ActivityIcon className="size-4" aria-hidden="true" />
    </Button>
  );

  const dialog = (
    <ManagedStatusDialog
      open={open}
      onOpenChange={setOpen}
      provider={provider}
      clientId={clientId}
      initialTab={initialTab}
      initialSummary={summary}
      onSelectSession={onSelectSession}
    />
  );

  return { footer, collapsed, mobileAlert, dialog };
}

export function ManagedStatusEmbeddedEntry({
  provider,
  clientId,
  onSelectSession,
}: {
  provider: ManagedAgentProvider;
  clientId: string;
  onSelectSession?: (sessionId: string) => void;
}) {
  const slot = useManagedStatusLauncher({
    enabled: Boolean(provider.status),
    provider,
    clientId,
    onSelectSession,
  });
  if (!slot) return null;
  return (
    <>
      {slot.footer}
      {slot.dialog}
    </>
  );
}
