/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { HardDriveIcon } from 'lucide-react';
import type {
  DaemonCleanupSnapshot,
  DaemonDiskSpaceSnapshot,
} from '../../daemon/index.js';
import { useI18n, type WebShellLanguage } from '../../i18n.js';
import { useCopiedFlash } from '../../hooks/useCopiedFlash';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../../utils/clipboard';
import {
  formatDiskBytes,
  formatDiskDiagnosticsText,
  formatDiskInodes,
  formatDiskReasonLabel,
  formatDiskRoleLabel,
  formatPercent,
  getDiskFreshness,
  type DaemonDiskCopy,
} from './daemon-disk-copy';
import { DaemonCleanupStatusSummary } from './DaemonCleanupSection';
import styles from './DaemonStatusDialog.module.css';

export interface DiskSpaceDiagnosticsCardProps {
  readonly diskSpace: DaemonDiskSpaceSnapshot;
  readonly language: WebShellLanguage;
  readonly copy: DaemonDiskCopy;
  readonly cleanup?: DaemonCleanupSnapshot;
  readonly onOpenWorktrees?: () => void;
}

export function DiskSpaceDiagnosticsCard({
  diskSpace,
  language,
  copy,
  cleanup,
  onOpenWorktrees,
}: DiskSpaceDiagnosticsCardProps) {
  const { t } = useI18n();
  const [copied, flashCopied] = useCopiedFlash();
  const isCritical = diskSpace.level === 'critical';
  // The rendered card must show the same freshness evidence as its copied text:
  // carried figures are otherwise indistinguishable from a live reading.
  const freshness = getDiskFreshness(diskSpace);

  const handleCopy = () => {
    void writeClipboardText(formatDiskDiagnosticsText(diskSpace)).then(
      flashCopied,
      warnClipboardWriteFailure,
    );
  };

  return (
    <section
      className={`${styles.card} ${styles.overloadCard} ${
        isCritical ? styles.diskCardCritical : ''
      }`}
      data-daemon-disk-card
      data-level={diskSpace.level}
    >
      <div className={styles.overloadHeader}>
        <div className={styles.overloadHeading}>
          <HardDriveIcon
            size={16}
            strokeWidth={1.75}
            className={
              isCritical ? styles.diskIconCritical : styles.overloadIcon
            }
            aria-hidden="true"
          />
          <h3 className={styles.overloadTitle}>{copy.cardTitle}</h3>
          <span
            className={`${styles.badge} ${
              isCritical ? styles.levelError : styles.levelWarning
            }`}
          >
            {isCritical ? copy.levelCritical : copy.levelWarning}
          </span>
        </div>
        <div className={styles.overloadActions}>
          {onOpenWorktrees && (
            <button
              type="button"
              className={styles.refreshButton}
              onClick={onOpenWorktrees}
              data-daemon-cleanup-open-worktrees
            >
              {t('daemon.cleanup.worktreesShortcut')}
            </button>
          )}
          <button
            type="button"
            className={styles.refreshButton}
            onClick={handleCopy}
          >
            {copied ? copy.copied : copy.copyAction}
          </button>
        </div>
      </div>

      <p className={styles.overloadImpact}>{copy.advisoryNote}</p>

      {cleanup && <DaemonCleanupStatusSummary cleanup={cleanup} />}

      <div
        className={styles.diskMountMeta}
        data-disk-freshness={freshness.state.kind}
      >
        {copy.cardFreshness(freshness.state)}
      </div>

      {diskSpace.mounts.length > 0 && (
        <div className={styles.overloadSlowSection}>
          <div className={styles.overloadSubTitle}>{copy.mountsHeading}</div>
          <div className={styles.slowRoutesWrap}>
            <table className={styles.slowRoutesTable}>
              <thead>
                <tr>
                  <th>{copy.colMount}</th>
                  <th className={styles.slowRoutesNum}>{copy.colSpace}</th>
                  <th className={styles.slowRoutesNum}>{copy.colInodes}</th>
                  <th className={styles.slowRoutesNum}>{copy.colThresholds}</th>
                </tr>
              </thead>
              <tbody>
                {diskSpace.mounts.map((mount) => {
                  const reasonLabel = formatDiskReasonLabel(mount.reason, copy);
                  const roleLabels = mount.roles
                    .map((role) => formatDiskRoleLabel(role, copy))
                    .join(' · ');
                  const spaceText = copy.freeOf(
                    formatDiskBytes(mount.freeBytes),
                    formatDiskBytes(mount.totalBytes),
                    formatPercent(mount.freeRatio),
                  );
                  const inodeText =
                    mount.freeInodes !== null &&
                    mount.totalInodes !== null &&
                    mount.freeInodeRatio !== null
                      ? copy.freeOf(
                          formatDiskInodes(mount.freeInodes, language),
                          formatDiskInodes(mount.totalInodes, language),
                          formatPercent(mount.freeInodeRatio),
                        )
                      : copy.inodeNotReported;
                  const byteThresholdText = copy.thresholdSummary(
                    formatDiskBytes(mount.warnEnterBytes),
                    formatDiskBytes(mount.critEnterBytes),
                  );
                  const inodeThresholdText =
                    mount.warnEnterInodes !== null &&
                    mount.critEnterInodes !== null
                      ? copy.thresholdSummary(
                          formatDiskInodes(mount.warnEnterInodes, language),
                          formatDiskInodes(mount.critEnterInodes, language),
                        )
                      : null;
                  const showTargetPaths =
                    mount.paths.length > 1 ||
                    (mount.paths.length === 1 &&
                      mount.paths[0] !== mount.probePath);
                  return (
                    <tr
                      key={mount.deviceKey}
                      data-disk-mount-level={mount.level}
                    >
                      <td>
                        <div className={styles.diskMountPath}>
                          {mount.probePath}
                        </div>
                        {mount.sampledAtMs !== undefined &&
                          mount.sampledAtMs < freshness.tickAtMs && (
                            <div
                              className={styles.diskMountMeta}
                              data-disk-mount-stale
                            >
                              {copy.mountLastReading(
                                new Date(mount.sampledAtMs).toISOString(),
                              )}
                            </div>
                          )}
                        <div className={styles.diskMountMeta}>
                          <span>{roleLabels}</span>
                          {reasonLabel && (
                            <span
                              className={`${styles.badge} ${
                                mount.level === 'critical'
                                  ? styles.levelError
                                  : styles.levelWarning
                              }`}
                            >
                              {reasonLabel}
                            </span>
                          )}
                        </div>
                        {showTargetPaths && (
                          <div className={styles.diskMountTargets}>
                            {mount.paths.map((targetPath) => (
                              <span
                                key={targetPath}
                                className={styles.diskMountPath}
                              >
                                {targetPath}
                              </span>
                            ))}
                          </div>
                        )}
                      </td>
                      <td className={styles.slowRoutesNum}>{spaceText}</td>
                      <td className={styles.slowRoutesNum}>
                        <div>{inodeText}</div>
                        {mount.inodesSampledAtMs !== undefined &&
                          mount.sampledAtMs !== undefined &&
                          mount.inodesSampledAtMs < mount.sampledAtMs && (
                            <div
                              className={styles.diskMountMeta}
                              data-disk-mount-inodes-stale
                            >
                              {copy.mountInodesLastReading(
                                new Date(mount.inodesSampledAtMs).toISOString(),
                              )}
                            </div>
                          )}
                      </td>
                      <td className={styles.slowRoutesNum}>
                        {mount.reason === 'inodes' && inodeThresholdText ? (
                          <div>{inodeThresholdText}</div>
                        ) : (
                          <>
                            <div>{byteThresholdText}</div>
                            {mount.reason === 'both' && inodeThresholdText && (
                              <div className={styles.diskMountMeta}>
                                {inodeThresholdText}
                              </div>
                            )}
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}
