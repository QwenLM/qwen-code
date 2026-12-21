/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  applyAckToEngineState,
  createInitialEventInboxEngineState,
  isEventAcked,
  pruneInboxAckMap,
  readInboxAckMap,
  writeInboxAckMap,
  type EventInboxAckMap,
  type EventInboxEngineState,
} from './event-inbox-model';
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

export function useInboxLocalActions() {
  const [ackMap, setAckMap] = useState(readInboxAckMap);
  const [engineState, setEngineState] = useState(
    createInitialEventInboxEngineState,
  );
  const [batch, setBatch] = useState<EventInboxAckMap>({});
  const current = useRef({ ackMap, engineState });
  current.current = { ackMap, engineState };

  const save = useCallback((map: EventInboxAckMap) => {
    current.current.ackMap = map;
    setAckMap(map);
    writeInboxAckMap(map);
  }, []);

  const mark = useCallback(
    (items: readonly EventInboxItem[], bulk: boolean) => {
      const { engineState: state, ackMap: map } = current.current;
      const { nextState, ackPatch } = applyAckToEngineState(
        state,
        items.filter(
          (item) =>
            state.rawActiveById[item.id]?.fingerprint === item.fingerprint &&
            !isEventAcked(item, map),
        ),
        Date.now(),
      );
      if (nextState === state) return;
      current.current.engineState = nextState;
      setEngineState(nextState);
      save(pruneInboxAckMap({ ...map, ...ackPatch }));
      if (bulk) setBatch(ackPatch);
    },
    [save],
  );

  function restore(patch: EventInboxAckMap) {
    const { engineState: state, ackMap: map } = current.current;
    const next = { ...map };
    for (const id of restorableIds(state, map, patch)) delete next[id];
    save(next);
  }

  return {
    engineState,
    setEngineState,
    ackMap,
    mark,
    undoCount: restorableIds(engineState, ackMap, batch).length,
    undo: () => {
      restore(batch);
      setBatch({});
    },
    clear: () => {
      save({});
      setBatch({});
    },
    restoreButton: (item: EventInboxItem) =>
      engineState.rawActiveById[item.id] === item &&
      isEventAcked(item, ackMap) && (
        <RestoreButton
          onRestore={() => restore({ [item.id]: ackMap[item.id] })}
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
}: {
  actions: ReturnType<typeof useInboxLocalActions>;
  resolved: boolean;
}) {
  const { t } = useI18n();
  const showClear = resolved && Object.keys(actions.ackMap).length > 0;
  if (!actions.undoCount && !showClear) return null;
  return (
    <div role="status" className="flex flex-wrap items-center gap-1 text-xs">
      {actions.undoCount > 0 && (
        <>
          <span>
            {t('eventInbox.batchDone')} ({actions.undoCount})
          </span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="event-inbox-undo"
            onClick={actions.undo}
          >
            {t('eventInbox.undo')}
          </Button>
        </>
      )}
      {showClear && (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          data-testid="event-inbox-clear"
          onClick={() => {
            if (window.confirm(t('eventInbox.clearConfirm'))) actions.clear();
          }}
        >
          {t('eventInbox.clear')}
        </Button>
      )}
    </div>
  );
}
