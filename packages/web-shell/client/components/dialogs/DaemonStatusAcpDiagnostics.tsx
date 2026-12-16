/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonStatusReport } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { formatCount, formatPathTail } from './daemon-status-format';
import { Card, Row } from './daemon-status-ui';
import styles from './DaemonStatusDialog.module.css';

type FullStatus = NonNullable<DaemonStatusReport['full']>;
type AcpConnection = FullStatus['acpConnections'][number];
type AcpMount = NonNullable<FullStatus['acpMounts']>[number];

/**
 * Resolve the workspace id used for full diagnostics requests. When no
 * workspace list has been observed yet (for example the summary request
 * failed), keep the explicit selection instead of silently dropping back to
 * primary; once a list is known, untrusted or missing ids are cleared.
 */
export function resolveDiagnosticsWorkspaceId(
  workspaceId: string | undefined,
  workspaces: DaemonStatusReport['workspaces'] | undefined,
): string | undefined {
  if (workspaceId === undefined) return undefined;
  if (workspaces === undefined) return workspaceId;
  return workspaces.some(
    (workspace) => workspace.id === workspaceId && workspace.trusted,
  )
    ? workspaceId
    : undefined;
}

function connectionBacklogFrames(connection: AcpConnection): number {
  return (
    (connection.bufferedConnectionFrames ?? 0) +
    (connection.bufferedSessionFrames ?? 0) +
    (connection.pendingDeliveryFrames ?? 0)
  );
}

function mountLabel(
  report: DaemonStatusReport,
  mount: AcpMount,
  unnamed: string,
): { label: string; cwd?: string } {
  const workspace = report.workspaces?.find((candidate) =>
    mount.workspaceId
      ? candidate.id === mount.workspaceId
      : mount.primary && candidate.primary,
  );
  if (workspace) {
    return {
      label: workspace.displayName ?? formatPathTail(workspace.cwd),
      cwd: workspace.cwd,
    };
  }
  return {
    label: mount.workspaceId ?? unnamed,
  };
}

export function DaemonStatusAcpDiagnosticsCard({
  report,
}: {
  report: DaemonStatusReport;
}) {
  const { t } = useI18n();
  const full = report.full;
  if (!full) return null;
  const mounts = full.acpMounts;
  const backlogConnections = full.acpConnections.filter(
    (connection) => connectionBacklogFrames(connection) > 0,
  );
  const totalBacklogFrames = backlogConnections.reduce(
    (sum, connection) => sum + connectionBacklogFrames(connection),
    0,
  );

  return (
    <Card title={t('daemon.full.acpMounts.title')}>
      <Row
        label={t('daemon.full.acpMounts.connectionsTotal')}
        value={full.acpConnections.length}
      />
      {mounts === undefined ? null : mounts.length === 0 ? (
        <div className={styles.empty}>{t('daemon.full.acpMounts.empty')}</div>
      ) : (
        <ul className={styles.itemList} data-daemon-acp-mounts="">
          {mounts.map((mount, index) => {
            const { label, cwd } = mountLabel(
              report,
              mount,
              t('daemon.full.acpMounts.unnamed'),
            );
            const guardFailures = mount.preAttachGuardFailures;
            return (
              <li
                key={`${mount.workspaceId ?? 'unknown'}-${index}`}
                className={styles.itemRow}
                data-daemon-acp-mount=""
              >
                <div className={styles.itemHead}>
                  <span className={styles.itemName}>{label}</span>
                  <span className={styles.badgeGroup}>
                    {mount.primary && (
                      <span className={`${styles.badge} ${styles.levelOk}`}>
                        {t('daemon.workspaces.primary')}
                      </span>
                    )}
                    {guardFailures > 0 && (
                      <span className={`${styles.badge} ${styles.levelError}`}>
                        {t('daemon.full.acpMounts.guardFailures')}:{' '}
                        {formatCount(guardFailures)}
                      </span>
                    )}
                  </span>
                </div>
                {cwd && (
                  <div className={styles.itemPath} title={cwd}>
                    <bdi>{cwd}</bdi>
                  </div>
                )}
                <div className={styles.itemMeta}>
                  {mount.activeAcpChildren !== undefined && (
                    <span>
                      {t('daemon.full.acpMounts.children')}:{' '}
                      {formatCount(mount.activeAcpChildren)}
                    </span>
                  )}
                  <span>
                    {t('daemon.full.acpMounts.connections')}:{' '}
                    {formatCount(mount.connectionCount)}
                  </span>
                  <span>
                    {t('daemon.full.acpMounts.wsStreams')}:{' '}
                    {formatCount(mount.wsStreams)}
                  </span>
                  {guardFailures === 0 && (
                    <span>
                      {t('daemon.full.acpMounts.guardFailures')}:{' '}
                      {formatCount(guardFailures)}
                    </span>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {backlogConnections.length > 0 && (
        <div className={styles.subSection}>
          <Row
            label={t('daemon.full.acpMounts.backlog')}
            value={`${formatCount(backlogConnections.length)} (${formatCount(totalBacklogFrames)})`}
            valueClassName={`${styles.rowValue} ${styles.warningValue}`}
          />
          <ul className={styles.itemList}>
            {backlogConnections.slice(0, 6).map((connection, index) => {
              const id =
                connection.connectionIdPrefix ??
                connection.workspaceId ??
                `#${index + 1}`;
              const cwd = connection.workspaceCwd;
              return (
                <li
                  key={`${id}-${index}`}
                  className={styles.itemRow}
                  data-daemon-acp-backlog-connection=""
                >
                  <div className={styles.itemHead}>
                    <span className={styles.itemName}>
                      <bdi dir="ltr">{id}</bdi>
                    </span>
                    {connection.primary && (
                      <span className={`${styles.badge} ${styles.levelOk}`}>
                        {t('daemon.workspaces.primary')}
                      </span>
                    )}
                  </div>
                  {cwd && (
                    <div className={styles.itemPath} title={cwd}>
                      <bdi>{cwd}</bdi>
                    </div>
                  )}
                  <div className={styles.itemMeta}>
                    {(connection.bufferedConnectionFrames ?? 0) > 0 && (
                      <span>
                        {t('daemon.full.acpMounts.bufferedConnectionFrames')}:{' '}
                        {formatCount(connection.bufferedConnectionFrames ?? 0)}
                      </span>
                    )}
                    {(connection.bufferedSessionFrames ?? 0) > 0 && (
                      <span>
                        {t('daemon.full.acpMounts.bufferedSessionFrames')}:{' '}
                        {formatCount(connection.bufferedSessionFrames ?? 0)}
                      </span>
                    )}
                    {(connection.pendingDeliveryFrames ?? 0) > 0 && (
                      <span>
                        {t('daemon.full.acpMounts.pendingDeliveryFrames')}:{' '}
                        {formatCount(connection.pendingDeliveryFrames ?? 0)}
                      </span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </Card>
  );
}

export function DaemonStatusWorkspaceDiagnosticsSwitch({
  workspaces,
  selectedWorkspaceId,
  onSelectWorkspace,
  loading,
  error,
  workspaceTarget,
  fullLoaded,
}: {
  workspaces: NonNullable<DaemonStatusReport['workspaces']>;
  selectedWorkspaceId?: string;
  onSelectWorkspace: (workspaceId?: string) => void;
  loading: boolean;
  error?: Error;
  workspaceTarget?: FullStatus['workspaceTarget'];
  fullLoaded: boolean;
}) {
  const { t } = useI18n();
  if (workspaces.length <= 1) return null;
  const primary = workspaces.find((workspace) => workspace.primary);
  const selected = selectedWorkspaceId
    ? workspaces.find((workspace) => workspace.id === selectedWorkspaceId)
    : primary;
  const matchingTarget =
    workspaceTarget &&
    (selectedWorkspaceId === undefined
      ? workspaceTarget.primary
      : workspaceTarget.id === selectedWorkspaceId)
      ? workspaceTarget
      : undefined;
  const targetCwd = matchingTarget?.cwd ?? selected?.cwd;
  const targetName =
    matchingTarget?.displayName ??
    selected?.displayName ??
    (targetCwd ? formatPathTail(targetCwd) : undefined);
  const errorStatus =
    error && typeof error === 'object' && 'status' in error
      ? Number((error as { status?: unknown }).status)
      : undefined;
  const unsupported =
    !loading &&
    ((error !== undefined && errorStatus === 400) ||
      (error === undefined &&
        fullLoaded &&
        selectedWorkspaceId !== undefined &&
        workspaceTarget === undefined));

  return (
    <div className={styles.workspaceSwitch} data-daemon-workspace-switch="">
      <label className={styles.workspaceSwitchField}>
        <span className={styles.rowLabel}>
          {t('daemon.full.workspace.selectorLabel')}
        </span>
        <select
          className={styles.workspaceSelect}
          value={selectedWorkspaceId ?? ''}
          aria-label={t('daemon.full.workspace.selectorLabel')}
          data-daemon-workspace-diagnostics-select=""
          onChange={(event) => {
            const value = event.target.value;
            onSelectWorkspace(value === '' ? undefined : value);
          }}
        >
          {workspaces.map((workspace) => {
            const name =
              workspace.displayName ??
              (workspace.cwd ? formatPathTail(workspace.cwd) : workspace.id);
            const tags = [
              workspace.primary ? t('daemon.workspaces.primary') : null,
              !workspace.trusted ? t('daemon.workspaces.untrusted') : null,
            ].filter(Boolean);
            return (
              <option
                key={workspace.id}
                value={workspace.primary ? '' : workspace.id}
                disabled={!workspace.trusted}
                title={
                  !workspace.trusted
                    ? t('daemon.full.workspace.untrustedDisabled')
                    : workspace.cwd
                }
              >
                {tags.length > 0 ? `${name} (${tags.join(' · ')})` : name}
              </option>
            );
          })}
        </select>
      </label>
      {(targetCwd || targetName || matchingTarget) && (
        <div className={styles.workspaceTarget}>
          <span className={styles.rowLabel}>
            {t('daemon.full.workspace.target')}
          </span>
          {targetName && (
            <span className={styles.workspaceTargetName}>
              {targetName}
              {matchingTarget?.primary && (
                <span className={`${styles.badge} ${styles.levelOk}`}>
                  {t('daemon.workspaces.primary')}
                </span>
              )}
            </span>
          )}
          {targetCwd && (
            <span className={styles.pathValue} title={targetCwd}>
              <bdi>{targetCwd}</bdi>
            </span>
          )}
        </div>
      )}
      {loading && (
        <div className={styles.mutedMeta} data-daemon-workspace-loading="">
          {t('daemon.full.workspace.switching')}
        </div>
      )}
      {unsupported && (
        <div className={styles.subWarning} data-daemon-workspace-unsupported="">
          {t('daemon.full.workspace.notSupported')}
        </div>
      )}
      {error && !unsupported && (
        <div className={styles.refreshError} data-daemon-workspace-error="">
          {t('daemon.full.workspace.loadFailed')}: {error.message}
        </div>
      )}
    </div>
  );
}
