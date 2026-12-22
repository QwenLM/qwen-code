/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Loader2Icon, RotateCwIcon } from 'lucide-react';
import { useI18n } from '../../../i18n';
import type { ChannelRecoveryTarget } from './daemon-ops-model';
import styles from './DaemonOps.module.css';

export interface ChannelRecoveryFeedback {
  status: 'busy' | 'ok' | 'partial' | 'empty' | 'error';
  message?: string;
}

interface ChannelRecoveryActionProps {
  target: ChannelRecoveryTarget;
  variant: 'retry' | 'restart';
  feedback?: ChannelRecoveryFeedback;
  onTrigger: (target: ChannelRecoveryTarget) => void;
}

export function ChannelRecoveryAction({
  target,
  variant,
  feedback,
  onTrigger,
}: ChannelRecoveryActionProps) {
  const { t } = useI18n();
  const busy = feedback?.status === 'busy';
  const label = busy
    ? t('daemonOps.channel.restarting')
    : variant === 'retry'
      ? t('daemonOps.channel.retry')
      : t('daemonOps.channel.restart');

  return (
    <div
      className={styles.channelActionWrap}
      data-testid={`channel-recovery-${target.key}`}
    >
      <button
        type="button"
        className={`${styles.opButton} ${variant === 'retry' ? styles.opButtonWarn : ''}`}
        disabled={busy}
        onClick={() => onTrigger(target)}
      >
        {busy ? (
          <Loader2Icon size={12} className={styles.spin} aria-hidden="true" />
        ) : (
          <RotateCwIcon size={12} aria-hidden="true" />
        )}
        <span>{label}</span>
      </button>
      {feedback?.message && feedback.status === 'ok' && (
        <span className={styles.feedbackOk} role="status">
          {feedback.message}
        </span>
      )}
      {feedback?.message &&
        (feedback.status === 'partial' || feedback.status === 'empty') && (
          <span className={styles.feedbackWarn} role="status">
            {feedback.message}
          </span>
        )}
      {feedback?.message && feedback.status === 'error' && (
        <span className={styles.feedbackError} role="alert">
          {feedback.message}
        </span>
      )}
    </div>
  );
}
