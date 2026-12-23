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
  isEventAcked,
  pruneInboxAckMap,
  readInboxAckMap,
  reprojectEventInboxState,
  writeInboxAckMap,
  type EventInboxAckMap,
  type EventInboxEngineState,
} from './event-inbox-model';
import {
  SNOOZE_STORAGE_KEY,
  hasExpiredSnoozes,
  pruneInboxSnoozeMap,
  readInboxSnoozeMap,
  writeInboxSnoozeMap,
  type EventInboxSnoozeMap,
  type StoredSnoozeEntry,
} from './event-inbox-snooze';
import type { EventInboxItem } from './event-inbox-types';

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

function reuseUnchangedSnoozeEntries(
  previous: Readonly<EventInboxSnoozeMap>,
  next: Readonly<EventInboxSnoozeMap>,
): EventInboxSnoozeMap {
  const merged: EventInboxSnoozeMap = {};
  for (const [id, entry] of Object.entries(next)) {
    const prev = previous[id];
    merged[id] =
      prev &&
      prev.snoozeUntil === entry.snoozeUntil &&
      prev.snoozedAt === entry.snoozedAt &&
      prev.fingerprint === entry.fingerprint
        ? prev
        : entry;
  }
  return merged;
}

interface InboxLocalBatchUndo {
  patch: EventInboxAckMap;
  clearedSnoozes?: Record<string, StoredSnoozeEntry>;
}

export function useInboxLocalActions() {
  const [ackMap, setAckMap] = useState(readInboxAckMap);
  const [snoozeMap, setSnoozeMap] = useState(() => readInboxSnoozeMap());
  const [engineState, setEngineState] = useState(
    createInitialEventInboxEngineState,
  );
  const [batch, setBatch] = useState<InboxLocalBatchUndo>({ patch: {} });
  const current = useRef({ ackMap, snoozeMap, engineState });
  current.current = { ackMap, snoozeMap, engineState };

  const saveAcks = useCallback((map: EventInboxAckMap) => {
    current.current.ackMap = map;
    setAckMap(map);
    writeInboxAckMap(map);
  }, []);

  const saveSnoozes = useCallback(
    (map: EventInboxSnoozeMap, now = Date.now()): EventInboxSnoozeMap => {
      const pruned = pruneInboxSnoozeMap(map, now);
      current.current.snoozeMap = pruned;
      setSnoozeMap(pruned);
      writeInboxSnoozeMap(pruned, now);
      return pruned;
    },
    [],
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onStorage = (event: StorageEvent) => {
      const now = Date.now();
      let nextAck = current.current.ackMap;
      let nextSnooze = current.current.snoozeMap;
      let changed = false;
      if (event.key === null || event.key === ACK_STORAGE_KEY) {
        nextAck = readInboxAckMap();
        current.current.ackMap = nextAck;
        setAckMap(nextAck);
        changed = true;
      }
      if (event.key === null || event.key === SNOOZE_STORAGE_KEY) {
        nextSnooze = reuseUnchangedSnoozeEntries(
          current.current.snoozeMap,
          readInboxSnoozeMap(now),
        );
        current.current.snoozeMap = nextSnooze;
        setSnoozeMap(nextSnooze);
        changed = true;
      }
      if (changed) {
        setEngineState((prev) => {
          const next = reprojectEventInboxState(prev, nextAck, nextSnooze, now);
          current.current.engineState = next;
          return next;
        });
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const mark = useCallback(
    (items: readonly EventInboxItem[], bulk: boolean) => {
      const now = Date.now();
      const {
        engineState: state,
        ackMap: map,
        snoozeMap: snoozes,
      } = current.current;
      const { nextState, ackPatch } = applyAckToEngineState(
        state,
        items.filter(
          (item) =>
            state.rawActiveById[item.id]?.fingerprint === item.fingerprint &&
            !isEventAcked(item, map),
        ),
        now,
      );
      if (nextState === state) {
        return {
          ackPatch: {} as EventInboxAckMap,
          clearedSnoozes: {} as Record<string, StoredSnoozeEntry>,
        };
      }
      current.current.engineState = nextState;
      setEngineState(nextState);
      saveAcks(pruneInboxAckMap({ ...map, ...ackPatch }));

      const clearedSnoozes: Record<string, StoredSnoozeEntry> = {};
      let snoozeChanged = false;
      const nextSnoozes = { ...snoozes };
      for (const id of Object.keys(ackPatch)) {
        const existing = nextSnoozes[id];
        if (existing) {
          clearedSnoozes[id] = existing;
          delete nextSnoozes[id];
          snoozeChanged = true;
        }
      }
      if (snoozeChanged) {
        saveSnoozes(nextSnoozes, now);
      }

      if (bulk) setBatch({ patch: ackPatch, clearedSnoozes });
      return { ackPatch, clearedSnoozes };
    },
    [saveAcks, saveSnoozes],
  );

  const rollbackAck = useCallback(
    (
      patch: EventInboxAckMap,
      restoredSnoozes?: Readonly<Record<string, StoredSnoozeEntry>>,
    ): string[] => {
      const now = Date.now();
      const {
        engineState: state,
        ackMap: map,
        snoozeMap: snoozes,
      } = current.current;
      const ids = restorableIds(state, map, patch);
      if (ids.length === 0) return [];
      const nextAck = { ...map };
      for (const id of ids) delete nextAck[id];

      let nextSnooze = snoozes;
      let snoozeChanged = false;
      if (restoredSnoozes) {
        const candidate = { ...snoozes };
        for (const id of ids) {
          const prevEntry = restoredSnoozes[id];
          if (prevEntry && prevEntry.snoozeUntil > now && !candidate[id]) {
            candidate[id] = prevEntry;
            snoozeChanged = true;
          }
        }
        if (snoozeChanged) {
          nextSnooze = saveSnoozes(candidate, now);
        }
      }

      const nextState = reprojectEventInboxState(
        state,
        nextAck,
        nextSnooze,
        now,
      );
      current.current.engineState = nextState;
      setEngineState(nextState);
      saveAcks(nextAck);
      return ids;
    },
    [saveAcks, saveSnoozes],
  );

  const snooze = useCallback(
    (
      items: readonly EventInboxItem[],
      snoozeUntil: number,
      now = Date.now(),
    ): {
      snoozePatch: EventInboxSnoozeMap;
      previousSnoozes: Record<string, StoredSnoozeEntry | undefined>;
    } => {
      if (!Number.isFinite(snoozeUntil) || snoozeUntil <= now) {
        return { snoozePatch: {}, previousSnoozes: {} };
      }
      const {
        engineState: state,
        ackMap: map,
        snoozeMap: snoozes,
      } = current.current;
      const eligible = items.filter((item) => {
        const raw = state.rawActiveById[item.id];
        return raw !== undefined && !isEventAcked(raw, map);
      });
      if (eligible.length === 0) {
        return { snoozePatch: {}, previousSnoozes: {} };
      }
      const previousSnoozes: Record<string, StoredSnoozeEntry | undefined> = {};
      const nextSnoozeInput: EventInboxSnoozeMap = { ...snoozes };
      const touchedIds: string[] = [];
      for (const item of eligible) {
        previousSnoozes[item.id] = snoozes[item.id];
        nextSnoozeInput[item.id] = {
          snoozeUntil,
          snoozedAt: now,
          fingerprint: item.fingerprint,
        };
        touchedIds.push(item.id);
      }
      const savedSnoozes = saveSnoozes(nextSnoozeInput, now);
      const appliedPatch: EventInboxSnoozeMap = {};
      for (const id of touchedIds) {
        const stored = savedSnoozes[id];
        if (stored) appliedPatch[id] = stored;
      }
      const nextState = reprojectEventInboxState(state, map, savedSnoozes, now);
      current.current.engineState = nextState;
      setEngineState(nextState);
      return { snoozePatch: appliedPatch, previousSnoozes };
    },
    [saveSnoozes],
  );

  const unsnooze = useCallback(
    (
      ids: readonly string[],
      now = Date.now(),
    ): Record<string, StoredSnoozeEntry> => {
      const {
        engineState: state,
        ackMap: map,
        snoozeMap: snoozes,
      } = current.current;
      const removed: Record<string, StoredSnoozeEntry> = {};
      const nextSnoozeInput: EventInboxSnoozeMap = { ...snoozes };
      let changed = false;
      for (const id of ids) {
        const entry = nextSnoozeInput[id];
        if (entry && entry.snoozeUntil > now) {
          removed[id] = entry;
          delete nextSnoozeInput[id];
          changed = true;
        }
      }
      if (!changed) return {};
      const savedSnoozes = saveSnoozes(nextSnoozeInput, now);
      const nextState = reprojectEventInboxState(state, map, savedSnoozes, now);
      current.current.engineState = nextState;
      setEngineState(nextState);
      return removed;
    },
    [saveSnoozes],
  );

  const rollbackSnooze = useCallback(
    (
      snoozePatch: EventInboxSnoozeMap,
      previousSnoozes: Readonly<Record<string, StoredSnoozeEntry | undefined>>,
      now = Date.now(),
    ): string[] => {
      const {
        engineState: state,
        ackMap: map,
        snoozeMap: snoozes,
      } = current.current;
      const nextSnoozeInput: EventInboxSnoozeMap = { ...snoozes };
      const restoredIds: string[] = [];
      for (const [id, patchEntry] of Object.entries(snoozePatch)) {
        const raw = state.rawActiveById[id];
        if (!raw || isEventAcked(raw, map)) continue;
        if (snoozes[id] !== patchEntry) continue;
        const prevEntry = previousSnoozes[id];
        if (prevEntry && prevEntry.snoozeUntil > now) {
          nextSnoozeInput[id] = prevEntry;
        } else {
          delete nextSnoozeInput[id];
        }
        restoredIds.push(id);
      }
      if (restoredIds.length === 0) return [];
      const savedSnoozes = saveSnoozes(nextSnoozeInput, now);
      const nextState = reprojectEventInboxState(state, map, savedSnoozes, now);
      current.current.engineState = nextState;
      setEngineState(nextState);
      return restoredIds;
    },
    [saveSnoozes],
  );

  const rollbackUnsnooze = useCallback(
    (
      removedEntries: Readonly<Record<string, StoredSnoozeEntry>>,
      now = Date.now(),
    ): string[] => {
      const {
        engineState: state,
        ackMap: map,
        snoozeMap: snoozes,
      } = current.current;
      const nextSnoozeInput: EventInboxSnoozeMap = { ...snoozes };
      const restoredIds: string[] = [];
      for (const [id, prevEntry] of Object.entries(removedEntries)) {
        const raw = state.rawActiveById[id];
        if (!raw || isEventAcked(raw, map)) continue;
        if (snoozes[id] !== undefined) continue;
        if (prevEntry.snoozeUntil <= now) continue;
        nextSnoozeInput[id] = prevEntry;
        restoredIds.push(id);
      }
      if (restoredIds.length === 0) return [];
      const savedSnoozes = saveSnoozes(nextSnoozeInput, now);
      const nextState = reprojectEventInboxState(state, map, savedSnoozes, now);
      current.current.engineState = nextState;
      setEngineState(nextState);
      return restoredIds;
    },
    [saveSnoozes],
  );

  const pruneExpiredSnoozes = useCallback(
    (now = Date.now()): number => {
      const {
        engineState: state,
        ackMap: map,
        snoozeMap: snoozes,
      } = current.current;
      if (!hasExpiredSnoozes(snoozes, now)) return 0;
      const beforeCount = Object.keys(snoozes).length;
      const savedSnoozes = saveSnoozes(snoozes, now);
      const nextState = reprojectEventInboxState(state, map, savedSnoozes, now);
      current.current.engineState = nextState;
      setEngineState(nextState);
      return Math.max(0, beforeCount - Object.keys(savedSnoozes).length);
    },
    [saveSnoozes],
  );

  const clear = useCallback(() => {
    const now = Date.now();
    const { engineState: state, snoozeMap: snoozes } = current.current;
    const nextState = reprojectEventInboxState(state, {}, snoozes, now);
    current.current.engineState = nextState;
    setEngineState(nextState);
    saveAcks({});
    setBatch({ patch: {} });
  }, [saveAcks]);

  return {
    engineState,
    setEngineState,
    ackMap,
    snoozeMap,
    mark,
    rollbackAck,
    snooze,
    unsnooze,
    rollbackSnooze,
    rollbackUnsnooze,
    pruneExpiredSnoozes,
    undoCount: restorableIds(engineState, ackMap, batch.patch).length,
    undo: () => {
      rollbackAck(batch.patch, batch.clearedSnoozes);
      setBatch({ patch: {} });
    },
    clear,
    restoreButton: (item: EventInboxItem, onRestored?: (id: string) => void) =>
      engineState.rawActiveById[item.id] === item &&
      isEventAcked(item, ackMap) && (
        <RestoreButton
          onRestore={() => {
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
