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
  const onRefresh = useCallback(() => setRevision((n) => n + 1), []);
  const onResult = useCallback((row: ModelRow) => {
    setSnapshots((prev) =>
      new Map(prev).set(getSessionIdentity(row.card), row),
    );
  }, []);
  const live = cards.filter(
    (card) => card.isLive && grade(card) !== 'unsupported',
  );
  const identities = JSON.stringify(live.map(getSessionIdentity).sort());
  const latest = useRef(live);
  latest.current = live;
  useEffect(() => {
    if (!enabled) {
      setSnapshots(new Map());
      setLoading(false);
      return;
    }
    let cancelled = false;
    const next = new Map<string, ModelRow>();
    setLoading(true);
    void forEachModel(latest.current, async (card) => {
      if (!cancelled)
        next.set(getSessionIdentity(card), await inspectModel(card, client));
    }).then(() => {
      if (cancelled) return;
      setSnapshots(next);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [client, enabled, identities, revision]);
  const byIdentity = useMemo(() => {
    const map = new Map<string, ModelRow>();
    for (const card of cards) {
      const identity = getSessionIdentity(card);
      const snapshot = snapshots.get(identity);
      const status = grade(card);
      const row: ModelRow =
        !snapshot || !card.isLive || status === 'unsupported'
          ? {
              card,
              routes: [],
              status: status === 'ready' ? 'unavailable' : status,
            }
          : {
              ...snapshot,
              card,
              status: snapshot.guard ? status : snapshot.status,
            };
      map.set(identity, row);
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
