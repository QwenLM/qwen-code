/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Loader2Icon } from 'lucide-react';
import type { WebShellLanguage } from '../../i18n-language';
import type { PrActionPrecompressTriggerReason } from '../../utils/pr-action-precompress';
import { prPrecompressMessages } from './pr-precompress-messages';
import styles from './PrPrecompressStatusStrip.module.css';

export type PrPrecompressDispatchMode = 'compressed' | 'skipped' | 'fallback';

export interface PrPrecompressStripState {
  readonly targetKey: string;
  readonly actionLabel: string;
  readonly phase: 'compressing' | 'dispatching';
  readonly reason: PrActionPrecompressTriggerReason;
  readonly contextUsageRatio: number;
  readonly dispatchMode?: PrPrecompressDispatchMode;
  readonly pendingAction?: 'skip' | 'cancel';
}

export interface PrPrecompressStatusStripProps {
  readonly state: PrPrecompressStripState;
  readonly language: WebShellLanguage;
  readonly onSkip: () => void;
  readonly onCancel: () => void;
}

function formatUsagePercent(ratio: number): number {
  if (!Number.isFinite(ratio) || ratio < 0) return 0;
  return Math.min(100, Math.round(ratio * 100));
}

export function PrPrecompressStatusStrip({
  state,
  language,
  onSkip,
  onCancel,
}: PrPrecompressStatusStripProps) {
  const copy = prPrecompressMessages[language];
  const percent = formatUsagePercent(state.contextUsageRatio);
  const busy = state.pendingAction !== undefined;

  let message: string;
  if (state.pendingAction === 'cancel') {
    message = copy.cancelling;
  } else if (
    state.pendingAction === 'skip' ||
    state.dispatchMode === 'skipped'
  ) {
    message = copy.skippingAndSending(state.actionLabel);
  } else if (state.phase === 'dispatching') {
    message =
      state.dispatchMode === 'compressed'
        ? copy.dispatching(state.actionLabel)
        : copy.sendingFallback(state.actionLabel);
  } else if (state.reason === 'model_switch_cold_cache') {
    message = copy.compressingModelSwitch(percent, state.actionLabel);
  } else {
    message = copy.compressingContextRatio(percent, state.actionLabel);
  }

  return (
    <div
      className={styles.root}
      data-web-shell-pr-precompress-status=""
      data-phase={state.phase}
      role="status"
      aria-live="polite"
      aria-label={copy.ariaLabel}
    >
      <Loader2Icon
        className={`${styles.spinner} animate-spin`}
        aria-hidden="true"
      />
      <span className={styles.message} title={message}>
        {message}
      </span>
      <span className={styles.actions}>
        {state.phase === 'compressing' && (
          <button
            type="button"
            className={`${styles.action} ${styles.actionPrimary}`}
            data-web-shell-pr-precompress-skip=""
            disabled={busy}
            onClick={onSkip}
          >
            {copy.skipAndSend}
          </button>
        )}
        <button
          type="button"
          className={styles.action}
          data-web-shell-pr-precompress-cancel=""
          disabled={busy}
          onClick={onCancel}
        >
          {copy.cancel}
        </button>
      </span>
    </div>
  );
}
