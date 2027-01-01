/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useSyncExternalStore } from 'react';
import {
  getPrAttentionAckVersion,
  subscribePrAttentionAck,
} from '../utils/prAttention';
import type { CompactPrStatus } from './SessionPrBadge';

const noSubscription = () => () => {};
const inactiveVersion = () => 0;

export function useStackPrAttention(enabled = true) {
  return useSyncExternalStore(
    enabled ? subscribePrAttentionAck : noSubscription,
    enabled ? getPrAttentionAckVersion : inactiveVersion,
    getPrAttentionAckVersion,
  );
}

export function stackMemberSummary(name: string, status?: CompactPrStatus) {
  return status?.summary ? `${name} · ${status.summary}` : name;
}

export function StackPrStatusLabel({
  status,
  className,
  overview,
}: {
  status?: CompactPrStatus;
  className: string;
  overview?: boolean;
}) {
  if (!status?.statusLabel) return null;
  return (
    <span
      className={`${className} font-normal ${status.statusToneClass ?? ''}`}
      data-web-shell-overview-stack-pr-status={overview ? '' : undefined}
      data-pr-tone={status.statusTone}
    >
      {status.statusLabel}
    </span>
  );
}

export function StackPrSignal({
  status,
  interactive,
  className,
  sideBar,
}: {
  status?: CompactPrStatus;
  interactive: boolean;
  className: string;
  sideBar?: boolean;
}) {
  const signal = status?.blockingSignal;
  return (
    <>
      {signal && (
        <span
          className={className}
          data-web-shell-overview-side-stack-signal={
            sideBar ? signal.kind : undefined
          }
          data-web-shell-session-details-stack-signal={
            sideBar ? undefined : signal.kind
          }
          data-pr-tone={signal.tone}
          aria-hidden="true"
        />
      )}
      {!interactive && status?.summary && (
        <span className="sr-only">{` · ${status.summary}`}</span>
      )}
    </>
  );
}
