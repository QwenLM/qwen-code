/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { type RefObject, useLayoutEffect, useRef, useState } from 'react';
import { XIcon } from 'lucide-react';
import type {
  DaemonChannelEventsSnapshot,
  DaemonChannelRuntimeState,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { getShadowAwareActiveElement, isFocusUnclaimed } from '../../utils/dom';
import { Alert, AlertAction, AlertDescription, AlertTitle } from '../ui/alert';
import { Button } from '../ui/button';
import { saveCheckMessages } from './channel-save-check-messages';

export interface SavedChannel {
  workspaceCwd: string;
  name: string;
  type: string;
  outboundOnly?: boolean;
  trigger: HTMLButtonElement | null;
  at: number;
}

export function ChannelSaveCheck({
  saved,
  ambiguous,
  fallbackFocus,
  state,
  journal,
  activityTime,
  journalLoading,
  unavailable: readUnavailable,
  onDismiss,
}: {
  saved: SavedChannel;
  ambiguous: boolean;
  fallbackFocus: RefObject<HTMLHeadingElement | null>;
  state?: DaemonChannelRuntimeState['state'];
  journal?: DaemonChannelEventsSnapshot;
  activityTime: (at: string) => number | undefined;
  journalLoading: boolean;
  unavailable: boolean;
  onDismiss: () => void;
}) {
  const { language, t } = useI18n();
  const copy = saveCheckMessages[language];
  const close = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const button = close.current;
    const heading = fallbackFocus.current;
    const frame = window.requestAnimationFrame(() => {
      if (!button) return;
      const active = getShadowAwareActiveElement(button);
      if (
        (!active || active !== saved.trigger) &&
        !isFocusUnclaimed(button.getRootNode())
      )
        return;
      button.focus({ preventScroll: true });
      button.closest('[role="status"]')?.scrollIntoView?.({ block: 'nearest' });
    });
    return () => {
      window.cancelAnimationFrame(frame);
      if (button && getShadowAwareActiveElement(button) === button) {
        heading?.focus({ preventScroll: true });
      }
    };
  }, [saved, fallbackFocus]);
  const sendOnly = saved.outboundOnly || saved.type.endsWith('-webhook');
  // No server save timestamp: use the first fresh read as a conservative
  // watermark. Keep observations even when the shared window rolls over.
  const [progress, setProgress] = useState({
    last: journal,
    pending: journalLoading,
    ambiguous: false,
    ready: false,
    excluded: new Set<string>(),
    received: false,
    sent: false,
  });
  // A colliding channel can leave records in the journal after its removal.
  // Keep this check unavailable until the next save establishes a new baseline.
  const unavailable = readUnavailable || progress.ambiguous;
  if (ambiguous && !progress.ambiguous) {
    setProgress({ ...progress, ambiguous: true });
  } else if (
    !progress.ambiguous &&
    !journalLoading &&
    (progress.pending || progress.last !== journal)
  ) {
    const next = { ...progress, last: journal, pending: false };
    if (journal && !progress.pending) {
      const now = Date.now();
      next.excluded = new Set();
      for (const event of journal.events) {
        if (event.channel !== saved.name) continue;
        const at = activityTime(event.at);
        if (at === undefined || at <= saved.at) continue;
        const key = `${at}:${event.type}:${event.outcome}`;
        if (
          unavailable ||
          !progress.ready ||
          at > now ||
          progress.excluded.has(key)
        ) {
          next.excluded.add(key);
          continue;
        }
        if (event.type === 'inbound' && event.outcome === 'accepted')
          next.received = true;
        if (event.type === 'outbound' && event.outcome === 'posted')
          next.sent = true;
      }
      if (!unavailable) next.ready = true;
    }
    setProgress(next);
  }
  const { received, sent, ready } = progress;

  let next: string | undefined;
  if (!state || state === 'starting') next = copy.refresh;
  else if (state === 'stopped') next = copy.start;
  else if (state !== 'connected') next = copy.inspect;
  else if (ready && !unavailable && journal) {
    if (!sendOnly && !received) next = copy.message;
    else if (!sent) next = copy.destination;
  }
  return (
    <Alert role="status" className="scroll-mt-4 [overflow-wrap:anywhere]">
      <AlertTitle>
        {copy.saved} · <bdi>{saved.name}</bdi>
        {state &&
          ` · ${t(sendOnly && state === 'connected' ? 'channels.status.readyToSend' : `channels.status.${state}`)}`}
      </AlertTitle>
      <AlertDescription>
        {next && <div>{next}</div>}
        {unavailable || (!journal && !journalLoading) ? (
          <div>{copy.unavailable}</div>
        ) : !ready ? (
          state === 'connected' && <div>{t('common.loading')}</div>
        ) : (
          <>
            {!sendOnly && received && <div>{copy.received}</div>}
            {sent && <div>{copy.sent}</div>}
          </>
        )}
      </AlertDescription>
      <AlertAction>
        <Button
          ref={close}
          variant="ghost"
          size="icon-sm"
          aria-label={t('common.close')}
          onClick={onDismiss}
        >
          <XIcon />
        </Button>
      </AlertAction>
    </Alert>
  );
}
