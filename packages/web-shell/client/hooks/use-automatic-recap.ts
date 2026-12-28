import { useLayoutEffect, useRef } from 'react';
import type {
  DaemonTranscriptBlock,
  DaemonTranscriptStore,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonSessionActions,
  DaemonSessionOwnerGuard,
} from '../daemon/session/types';
import { getLatestUserBlockId } from '../utils/userBlocks';
import {
  assistantBlockRendersAsSystemNotice,
  assistantVisibleTextOf,
} from '../adapters/transcriptToMessages';
import { subscribeTranscriptStore } from './useAppTranscriptSummary';

const AWAY_MS = 180_000;
const RETRY_MS = 300_000;

interface Position {
  blockId: string;
  fingerprint: string;
}

function position(
  blocks: readonly DaemonTranscriptBlock[],
): Position | undefined {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (block.kind !== 'assistant' || block.parentToolCallId) continue;
    if (assistantBlockRendersAsSystemNotice(block)) continue;
    if (block.streaming) return undefined;
    const text = assistantVisibleTextOf(block.text);
    if (!text) continue;
    // Replay can reassign block ids. Keep no answer text in the history.
    let hash = 2166136261;
    for (let j = 0; j < text.length; j++)
      hash = Math.imul(hash ^ text.charCodeAt(j), 16777619);
    return { blockId: block.id, fingerprint: `${text.length}:${hash}` };
  }
  return undefined;
}

interface Visit {
  read?: Position;
  awayAt?: number;
  pending?: { epoch: number; departure?: Position };
  attempt?: { fingerprint: string; retryAt: number };
  success?: string;
}

interface Options {
  sessionKey?: string;
  sessionId?: string;
  enabled: boolean | undefined;
  cached: boolean;
  ready: boolean;
  busy: boolean;
  store: DaemonTranscriptStore;
  ownerGuard: DaemonSessionOwnerGuard;
  request: (options?: {
    trigger: 'automatic';
  }) => ReturnType<DaemonSessionActions['recapSession']>;
  version: { current: number };
  dismiss: () => void;
  show: (text: string) => void;
}

export function useAutomaticRecap({
  sessionKey,
  sessionId,
  enabled,
  cached,
  ready,
  busy,
  store,
  ownerGuard,
  request,
  version,
  dismiss,
  show,
}: Options) {
  const history = useRef(new Map<string, Visit>());
  const inFlight = useRef(new Set<string>());

  useLayoutEffect(() => {
    dismiss();
    if (!sessionKey || !sessionId || enabled === undefined) return;
    const visits = history.current;
    const visit = visits.get(sessionKey) ?? {};
    visits.delete(sessionKey);
    if (!enabled) return;
    if (!cached) visit.awayAt = undefined;
    visits.set(sessionKey, visit);
    if (visits.size > 100) visits.delete(visits.keys().next().value!);
    return () => {
      dismiss();
      visit.pending = undefined;
      if (cached) visit.awayAt ??= Date.now();
      else visits.delete(sessionKey);
    };
  }, [sessionKey, sessionId, cached, enabled, dismiss]);

  useLayoutEffect(() => {
    if (!enabled || !sessionKey || !sessionId) return;
    const visit = history.current.get(sessionKey)!;
    const requests = inFlight.current;
    if ((busy || !ready) && requests.has(sessionKey)) dismiss();
    const blocks = () => store.getSnapshot().blocks;
    const remember = () => {
      // Session switches can reset the store before React commits the new key.
      if (!document.hidden && ready && !visit.pending && blocks().length)
        visit.read = position(blocks());
    };
    const check = () => {
      if (visit.awayAt !== undefined) {
        const elapsed = Date.now() - visit.awayAt;
        visit.awayAt = undefined;
        if (elapsed >= AWAY_MS && (cached || (ready && !busy))) {
          visit.pending = { epoch: version.current, departure: visit.read };
        }
      }
      const pending = visit.pending;
      if (!pending || !ready || busy) return;
      visit.pending = undefined;
      if (pending.epoch !== version.current || requests.has(sessionKey)) return;
      const progress = position(blocks())?.fingerprint;
      const attempt = visit.attempt;
      if (
        !progress ||
        progress === visit.success ||
        (attempt && Date.now() < attempt.retryAt)
      )
        return;
      if (
        progress === pending.departure?.fingerprint &&
        attempt?.fingerprint !== progress
      )
        return;
      const owner = ownerGuard.capture();
      const user = getLatestUserBlockId(blocks());
      requests.add(sessionKey);
      const response = cached ? request({ trigger: 'automatic' }) : request();
      void response
        .catch(() => null)
        .then((result) => {
          requests.delete(sessionKey);
          if (
            pending.epoch !== version.current ||
            !owner.isCurrent() ||
            document.hidden
          )
            return;
          if (!result?.recap?.trim() || result.sessionId !== sessionId) {
            visit.attempt = {
              fingerprint: progress,
              retryAt: Date.now() + RETRY_MS,
            };
            return;
          }
          const latest = blocks();
          if (
            getLatestUserBlockId(latest) !== user ||
            position(latest)?.fingerprint !== progress
          )
            return;
          visit.success = progress;
          visit.attempt = undefined;
          show(result.recap);
        });
    };
    const visibility = () => {
      if (document.hidden) {
        if (visit.awayAt === undefined) {
          dismiss();
          visit.pending = undefined;
          visit.awayAt = Date.now();
          if (ready) visit.read = position(blocks());
        }
      } else {
        check();
        remember();
      }
    };
    visibility();
    document.addEventListener('visibilitychange', visibility);
    const unsubscribe = subscribeTranscriptStore(store, remember);
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      unsubscribe();
    };
  }, [
    sessionKey,
    sessionId,
    enabled,
    cached,
    ready,
    busy,
    store,
    ownerGuard,
    request,
    version,
    dismiss,
    show,
  ]);
}
