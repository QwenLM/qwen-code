/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  forwardRef,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { useI18n } from '../../../i18n';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../../../utils/clipboard';
import { Button } from '../../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../../ui/dialog';
import type { ManagedAgentProvider } from '../managed-agent-provider';
import {
  buildSanitizedSupportBundle,
  formatStatusTime,
  resolveEffectiveStatusLevel,
} from './managed-status-format';
import {
  interpolateStatusMessage,
  useManagedStatusMessages,
} from './managed-status-messages';
import type {
  ManagedStatusIncidentItem,
  ManagedStatusLevel,
  ManagedStatusSummary,
  ManagedStatusTab,
} from './managed-status-types';
import {
  MANAGED_STATUS_OPEN_TAB_POLL_MS,
  useManagedStatusSummary,
} from './use-managed-status';
import { ManagedStatusOverviewTab } from './ManagedStatusOverviewTab';
import type { ManagedStatusRetryStore } from './managed-status-retry-store';
import { ManagedStatusUsageTab } from './ManagedStatusUsageTab';
import { ManagedStatusPerformanceTab } from './ManagedStatusPerformanceTab';
import { ManagedStatusDiagnosticsTab } from './ManagedStatusDiagnosticsTab';
import styles from './ManagedStatus.module.css';

export interface ManagedStatusDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  provider: ManagedAgentProvider;
  clientId: string;
  initialTab?: ManagedStatusTab;
  initialSummary?: ManagedStatusSummary;
  onSelectSession?: (sessionId: string) => void;
}

const TABS: readonly ManagedStatusTab[] = [
  'overview',
  'usage',
  'performance',
  'diagnostics',
];

function levelText(
  level: ManagedStatusLevel,
  msg: ReturnType<typeof useManagedStatusMessages>,
): string {
  switch (level) {
    case 'ok':
      return msg.levelOk;
    case 'warning':
      return msg.levelWarning;
    case 'error':
      return msg.levelError;
    default:
      return msg.levelUnavailable;
  }
}

export const ManagedStatusDialog = forwardRef<
  HTMLDivElement,
  ManagedStatusDialogProps
>(function ManagedStatusDialog(
  {
    open,
    onOpenChange,
    provider,
    clientId,
    initialTab = 'overview',
    initialSummary,
    onSelectSession,
  },
  ref,
) {
  const { language } = useI18n();
  const msg = useManagedStatusMessages();
  const [tab, setTab] = useState<ManagedStatusTab>(initialTab);
  const [workspaceId, setWorkspaceId] = useState<string>('');
  const [bundleOpen, setBundleOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [incidents, setIncidents] = useState<
    readonly ManagedStatusIncidentItem[]
  >([]);
  const [knownWorkspaces, setKnownWorkspaces] = useState<
    ReadonlyArray<{ workspaceId: string; displayName: string }>
  >([]);
  const [pendingRetries] = useState<ManagedStatusRetryStore>(() => new Map());
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    if (open) {
      setTab(initialTab);
      setBundleOpen(false);
    }
    setIncidents([]);
  }, [initialTab, open]);

  useEffect(() => {
    setIncidents([]);
  }, [workspaceId]);

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const statusProvider = provider.status;
  const scopedSummary = useManagedStatusSummary({
    statusProvider,
    clientId,
    workspaceId: workspaceId || undefined,
    enabled: open && Boolean(statusProvider),
    suspended: !open || tab !== 'overview',
    pollIntervalMs: MANAGED_STATUS_OPEN_TAB_POLL_MS,
  });

  const hasFreshSummary =
    scopedSummary.summary !== undefined &&
    scopedSummary.summaryScope === workspaceId;
  const activeSummary = hasFreshSummary
    ? scopedSummary.summary
    : scopedSummary.summary === undefined &&
        !workspaceId &&
        !scopedSummary.unsupported
      ? initialSummary
      : undefined;
  const awaitingScopeSummary =
    !hasFreshSummary &&
    activeSummary === undefined &&
    scopedSummary.error === null &&
    !scopedSummary.unsupported;

  // Preserve the union of authorized workspaces so selecting a single workspace
  // does not drop sibling options from the scope picker.
  useEffect(() => {
    const incoming = activeSummary?.workspaces ?? [];
    if (incoming.length === 0) return;
    setKnownWorkspaces((prev) => {
      const byId = new Map(prev.map((w) => [w.workspaceId, w.displayName]));
      let changed = false;
      for (const ws of incoming) {
        if (byId.get(ws.workspaceId) !== ws.displayName) {
          byId.set(ws.workspaceId, ws.displayName);
          changed = true;
        }
      }
      if (!changed) return prev;
      return Array.from(byId, ([id, displayName]) => ({
        workspaceId: id,
        displayName,
      }));
    });
  }, [activeSummary]);

  const effectiveLevel = resolveEffectiveStatusLevel(
    activeSummary,
    scopedSummary.error,
  );

  const supportBundleJson = useMemo(() => {
    if (!activeSummary) return '';
    return JSON.stringify(
      buildSanitizedSupportBundle({
        summary: activeSummary,
        workspaceId: workspaceId || undefined,
        incidents,
      }),
      null,
      2,
    );
  }, [activeSummary, incidents, workspaceId]);

  const handleCopySupportBundle = useCallback(() => {
    if (!supportBundleJson) return;
    void writeClipboardText(supportBundleJson)
      .then(() => {
        setCopied(true);
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => setCopied(false), 1800);
      })
      .catch(warnClipboardWriteFailure);
  }, [supportBundleJson]);

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const index = TABS.indexOf(tab);
    if (index < 0) return;
    const rtl = Boolean(event.currentTarget.closest('[dir="rtl"]'));
    const forward = rtl ? -1 : 1;
    let next: number;
    if (event.key === 'ArrowRight') {
      next = (index + forward + TABS.length) % TABS.length;
    } else if (event.key === 'ArrowLeft') {
      next = (index - forward + TABS.length) % TABS.length;
    } else if (event.key === 'Home') {
      next = 0;
    } else if (event.key === 'End') {
      next = TABS.length - 1;
    } else {
      return;
    }
    event.preventDefault();
    setTab(TABS[next]!);
    tabRefs.current[next]?.focus();
  };

  if (!statusProvider) return null;

  const tabLabels: Record<ManagedStatusTab, string> = {
    overview: msg.tabOverview,
    usage: msg.tabUsage,
    performance: msg.tabPerformance,
    diagnostics: msg.tabDiagnostics,
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        ref={ref}
        className={styles.dialogContent}
        data-managed-status-dialog
      >
        <DialogHeader className={styles.headerRow}>
          <div>
            <DialogTitle className={styles.headerMeta}>
              <span>{msg.serviceStatus}</span>
              <span
                className={`${styles.levelBadge} ${styles[`level_${effectiveLevel}`]}`}
                data-managed-status-level={effectiveLevel}
              >
                <span
                  className={`${styles.statusDot} ${styles[`dot_${effectiveLevel}`]}`}
                  aria-hidden="true"
                />
                {levelText(effectiveLevel, msg)}
              </span>
            </DialogTitle>
            <DialogDescription>{msg.dialogSubtitle}</DialogDescription>
          </div>
          {activeSummary && (
            <span className={styles.itemMeta}>
              {interpolateStatusMessage(msg.lastUpdated, {
                time: formatStatusTime(activeSummary.capturedAt, language),
              })}
            </span>
          )}
        </DialogHeader>

        <div className={styles.toolbar}>
          <select
            aria-label={msg.workspaceScopeLabel}
            className={styles.workspaceSelect}
            value={workspaceId}
            onChange={(event) => setWorkspaceId(event.target.value)}
            data-managed-status-workspace-select
          >
            <option value="">{msg.allWorkspaces}</option>
            {knownWorkspaces.map((ws) => (
              <option key={ws.workspaceId} value={ws.workspaceId}>
                {ws.displayName}
              </option>
            ))}
          </select>

          <div className={styles.toolbarEnd}>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!activeSummary}
              onClick={() => setBundleOpen((prev) => !prev)}
            >
              {bundleOpen ? msg.hideSupportBundle : msg.previewSupportBundle}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!activeSummary}
              onClick={handleCopySupportBundle}
            >
              {copied ? msg.copied : msg.copySupportBundle}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={scopedSummary.loading}
              onClick={() => void scopedSummary.refresh()}
            >
              {scopedSummary.loading ? msg.refreshing : msg.refresh}
            </Button>
          </div>
        </div>

        {bundleOpen && activeSummary && (
          <section
            className={styles.supportBundleBox}
            aria-label={msg.supportBundleTitle}
            data-managed-support-bundle
          >
            <div className={styles.itemHead}>
              <h4 className={styles.cardTitle}>{msg.supportBundleTitle}</h4>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleCopySupportBundle}
              >
                {copied ? msg.copied : msg.copy}
              </Button>
            </div>
            <div className={styles.itemMeta}>{msg.supportBundleRedaction}</div>
            <pre className={styles.supportBundlePre}>{supportBundleJson}</pre>
          </section>
        )}

        <div
          className={styles.tabs}
          role="tablist"
          aria-label={msg.serviceStatus}
        >
          {TABS.map((key, index) => {
            const activeTab = tab === key;
            return (
              <button
                key={key}
                ref={(el) => {
                  tabRefs.current[index] = el;
                }}
                type="button"
                role="tab"
                id={`managed-status-tab-${key}`}
                aria-selected={activeTab}
                aria-controls={`managed-status-panel-${key}`}
                tabIndex={activeTab ? 0 : -1}
                className={`${styles.tab} ${activeTab ? styles.tabActive : ''}`}
                onClick={() => setTab(key)}
                onKeyDown={handleTabKeyDown}
                data-managed-status-tab={key}
              >
                {tabLabels[key]}
              </button>
            );
          })}
        </div>

        <div
          className={styles.scrollBody}
          role="tabpanel"
          id={`managed-status-panel-${tab}`}
          aria-labelledby={`managed-status-tab-${tab}`}
        >
          {tab === 'overview' && (
            <ManagedStatusOverviewTab
              provider={provider}
              clientId={clientId}
              summary={activeSummary}
              pendingRetries={pendingRetries}
              scopeComplete={!workspaceId && hasFreshSummary}
              summaryIsAuthoritative={hasFreshSummary}
              loading={scopedSummary.loading || awaitingScopeSummary}
              error={scopedSummary.error}
              onRefresh={() => void scopedSummary.refresh()}
              onNavigateTab={setTab}
            />
          )}
          {tab === 'usage' && (
            <ManagedStatusUsageTab
              statusProvider={statusProvider}
              clientId={clientId}
              workspaceId={workspaceId || undefined}
              active={open && tab === 'usage'}
            />
          )}
          {tab === 'performance' && (
            <ManagedStatusPerformanceTab
              statusProvider={statusProvider}
              clientId={clientId}
              workspaceId={workspaceId || undefined}
              active={open && tab === 'performance'}
            />
          )}
          {tab === 'diagnostics' && (
            <ManagedStatusDiagnosticsTab
              provider={provider}
              statusProvider={statusProvider}
              clientId={clientId}
              workspaceId={workspaceId || undefined}
              active={open && tab === 'diagnostics'}
              onSelectSession={
                onSelectSession
                  ? (sessionId) => {
                      onOpenChange(false);
                      onSelectSession(sessionId);
                    }
                  : undefined
              }
              onIncidentsChange={setIncidents}
            />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
});
