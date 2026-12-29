/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  ACK_STORAGE_KEY,
  applyAckToEngineState,
  createInitialEventInboxEngineState,
  INBOX_ACKS_CHANGED_EVENT,
  isEventAcked,
  pruneInboxAckMap,
  prAttentionHandled,
  readInboxAckMap,
  writeInboxAckMap,
  type EventInboxAckMap,
  type EventInboxEngineState,
} from './event-inbox-model';
import type { EventInboxItem } from './event-inbox-types';

function sameAckMap(
  left: Readonly<EventInboxAckMap>,
  right: Readonly<EventInboxAckMap>,
): boolean {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    const a = left[key];
    const b = right[key];
    if (
      !b ||
      a.fingerprint !== b.fingerprint ||
      a.ackedAt !== b.ackedAt ||
      a.correlationKey !== b.correlationKey ||
      a.handledKeys?.join('\0') !== b.handledKeys?.join('\0')
    ) {
      return false;
    }
  }
  return true;
}

export function restorableIds(
  state: EventInboxEngineState,
  current: EventInboxAckMap,
  patch: EventInboxAckMap,
) {
  return Object.keys(patch).filter((id) => {
    const raw = state.rawActiveById[id];
    return raw && current[id] === patch[id] && isEventAcked(raw, current);
  });
}

export function useInboxLocalActions() {
  const [ackMap, setAckMap] = useState(readInboxAckMap);
  const [engineState, setEngineState] = useState(
    createInitialEventInboxEngineState,
  );
  const current = useRef({ ackMap, engineState });
  current.current = { ackMap, engineState };

  const save = useCallback((map: EventInboxAckMap) => {
    const pruned = pruneInboxAckMap(map);
    current.current.ackMap = pruned;
    setAckMap(pruned);
    writeInboxAckMap(pruned);
  }, []);

  // Reconcile from the shared store, preserving entry identity for unchanged
  // acks so Undo's identity guard keeps working across tabs.
  const syncFromStore = useCallback(() => {
    const previous = current.current.ackMap;
    const stored = readInboxAckMap();
    const next: EventInboxAckMap = {};
    for (const key of Object.keys(stored)) {
      const entry = stored[key]!;
      const prev = Object.prototype.hasOwnProperty.call(previous, key)
        ? previous[key]
        : undefined;
      next[key] =
        prev &&
        prev.fingerprint === entry.fingerprint &&
        prev.ackedAt === entry.ackedAt
          ? prev
          : entry;
    }
    if (!sameAckMap(previous, next)) {
      current.current.ackMap = next;
      setAckMap(next);
    }
    return current.current.ackMap;
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== ACK_STORAGE_KEY) return;
      syncFromStore();
    };
    window.addEventListener(INBOX_ACKS_CHANGED_EVENT, syncFromStore);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(INBOX_ACKS_CHANGED_EVENT, syncFromStore);
      window.removeEventListener('storage', onStorage);
    };
  }, [syncFromStore]);

  const mark = useCallback(
    (items: readonly EventInboxItem[]): EventInboxAckMap => {
      const { engineState: state } = current.current;
      const map = syncFromStore();
      const { nextState, ackPatch } = applyAckToEngineState(
        state,
        items.filter(
          (item) =>
            state.rawActiveById[item.id]?.fingerprint === item.fingerprint &&
            !isEventAcked(item, map),
        ),
        Date.now(),
      );
      if (nextState === state) return {};
      const enrichedPatch = { ...ackPatch };
      for (const item of items) {
        if (item.kind !== 'pr_attention' || !item.prAttention?.reliable)
          continue;
        const ack = enrichedPatch[item.id];
        if (!ack) continue;
        enrichedPatch[item.id] = {
          ...ack,
          correlationKey: item.prAttention.correlationKey,
          handledKeys: [...item.prAttention.currentKeys],
        };
      }
      current.current.engineState = nextState;
      setEngineState(nextState);
      save(pruneInboxAckMap({ ...map, ...enrichedPatch }));
      return enrichedPatch;
    },
    [save, syncFromStore],
  );

  const rollbackAck = useCallback(
    (patch: EventInboxAckMap): string[] => {
      const { engineState: state } = current.current;
      const map = syncFromStore();
      const ids = restorableIds(state, map, patch);
      if (ids.length === 0) return [];
      const next = { ...map };
      for (const id of ids) delete next[id];
      save(next);
      return ids;
    },
    [save, syncFromStore],
  );

  const clear = useCallback(() => {
    save({});
  }, [save]);

  return {
    engineState,
    setEngineState,
    ackMap,
    mark,
    rollbackAck,
    clear,
    restoreButton: (item: EventInboxItem, onRestored?: (id: string) => void) =>
      engineState.rawActiveById[item.id] === item &&
      (isEventAcked(item, ackMap) || prAttentionHandled(item, ackMap)) && (
        <RestoreButton
          onRestore={() => {
            if (
              item.prAttention?.reliable &&
              prAttentionHandled(item, ackMap)
            ) {
              const currentMap = syncFromStore();
              const next = { ...currentMap };
              for (const [id, entry] of Object.entries(ackMap)) {
                if (
                  entry.correlationKey === item.prAttention.correlationKey &&
                  currentMap[id] === entry &&
                  entry.handledKeys?.some((key) =>
                    item.prAttention?.currentKeys.includes(key),
                  )
                ) {
                  const remaining = entry.handledKeys.filter(
                    (key) => !item.prAttention?.currentKeys.includes(key),
                  );
                  if (remaining.length)
                    next[id] = {
                      ...entry,
                      handledKeys: remaining,
                      fingerprint: '',
                    };
                  else delete next[id];
                }
              }
              if (prAttentionHandled(item, next)) return;
              save(next);
              onRestored?.(item.id);
              return;
            }
            const restored = rollbackAck({ [item.id]: ackMap[item.id] });
            if (restored.length > 0) onRestored?.(item.id);
          }}
        />
      ),
  };
}

function RestoreButton({ onRestore }: { onRestore: () => void }) {
  const { t } = useI18n();
  return (
    <Button
      type="button"
      size="xs"
      variant="outline"
      data-testid="event-inbox-restore"
      onClick={(event) => {
        event.stopPropagation();
        onRestore();
      }}
    >
      {t('eventInbox.restore')}
    </Button>
  );
}

export function InboxLocalActions({
  actions,
  resolved,
  onClear,
}: {
  actions: ReturnType<typeof useInboxLocalActions>;
  resolved: boolean;
  onClear?: () => void;
}) {
  const { t } = useI18n();
  const showClear = resolved && Object.keys(actions.ackMap).length > 0;
  if (!showClear) return null;
  return (
    <div role="status" className="flex flex-wrap items-center gap-1 text-xs">
      <Button
        type="button"
        size="xs"
        variant="ghost"
        data-testid="event-inbox-clear"
        onClick={() => {
          if (window.confirm(t('eventInbox.clearConfirm'))) {
            actions.clear();
            onClear?.();
          }
        }}
      >
        {t('eventInbox.clear')}
      </Button>
    </div>
  );
}
