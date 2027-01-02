/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { getSessionIdentity, type SessionCard } from './overview-model';
import {
  forEachModel,
  grade,
  inspectModel,
  type ModelRow,
} from './overview-model-switch';

export function projectModelRow(
  card: SessionCard,
  snapshot: ModelRow | undefined,
): ModelRow {
  const status = grade(card);
  if (!snapshot || !card.isLive || status === 'unsupported') {
    return {
      card,
      routes: [],
      status: status === 'ready' ? 'unavailable' : status,
    };
  }
  const dynamic =
    snapshot.status === 'ready' ||
    snapshot.status === 'busy' ||
    snapshot.status === 'applied';
  return {
    ...snapshot,
    card,
    status: snapshot.guard && dynamic ? status : snapshot.status,
  };
}

export function mergeModelSnapshots(
  fetched: Map<string, ModelRow>,
  updates: ReadonlyMap<string, { row: ModelRow; revision: number }>,
  afterRevision: number,
): Map<string, ModelRow> {
  const merged = new Map(fetched);
  for (const [identity, update] of updates) {
    if (update.revision > afterRevision) merged.set(identity, update.row);
  }
  return merged;
}

export function useOverviewModels(
  cards: SessionCard[],
  client: DaemonClient,
  enabled: boolean,
) {
  const [model, onModel] = useState('');
  const [channel, onChannel] = useState('');
  const [loading, setLoading] = useState(false);
  const [snapshots, setSnapshots] = useState(new Map<string, ModelRow>());
  const [revision, setRevision] = useState(0);
  const latestUpdates = useRef(
    new Map<string, { row: ModelRow; revision: number }>(),
  );
  const updateRevision = useRef(0);
  const onRefresh = useCallback(() => setRevision((n) => n + 1), []);
  const onResult = useCallback((row: ModelRow) => {
    const identity = getSessionIdentity(row.card);
    latestUpdates.current.set(identity, {
      row,
      revision: ++updateRevision.current,
    });
    setSnapshots((prev) => new Map(prev).set(identity, row));
  }, []);
  const live = cards.filter(
    (card) => card.isLive && grade(card) !== 'unsupported',
  );
  const identities = JSON.stringify(live.map(getSessionIdentity).sort());
  const latest = useRef(live);
  latest.current = live;
  useEffect(() => {
    if (!enabled) {
      latestUpdates.current.clear();
      updateRevision.current = 0;
      setSnapshots(new Map());
      setLoading(false);
      return;
    }
    const startedAt = updateRevision.current;
    let cancelled = false;
    const next = new Map<string, ModelRow>();
    setLoading(true);
    void forEachModel(latest.current, async (card) => {
      if (!cancelled)
        next.set(getSessionIdentity(card), await inspectModel(card, client));
    }).then(() => {
      if (cancelled) return;
      setSnapshots(mergeModelSnapshots(next, latestUpdates.current, startedAt));
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [client, enabled, identities, revision]);
  const byIdentity = useMemo(() => {
    const map = new Map<string, ModelRow>();
    for (const card of cards) {
      map.set(
        getSessionIdentity(card),
        projectModelRow(card, snapshots.get(getSessionIdentity(card))),
      );
    }
    return map;
  }, [cards, snapshots]);
  const filtered = useMemo(
    () =>
      !enabled || (!model && !channel)
        ? cards
        : cards.filter((card) => {
            const current = byIdentity.get(getSessionIdentity(card))?.current;
            return (
              (!model || current?.model === model) &&
              (!channel || current?.channel === channel)
            );
          }),
    [cards, model, channel, byIdentity, enabled],
  );
  return {
    byIdentity,
    filtered,
    controls: {
      model,
      onModel,
      channel,
      onChannel,
      loading,
      onRefresh,
      onResult,
      client,
    },
  };
}
