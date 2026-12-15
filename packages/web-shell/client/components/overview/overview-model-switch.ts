/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonClient } from '@qwen-code/sdk/daemon';
import {
  isLiveVoiceCard,
  openSessionContext,
  type SessionCard,
} from './overview-model';

type Client = Pick<DaemonClient, 'sessionContext' | 'setSessionModel'>;
export type ModelStatus =
  | 'ready'
  | 'busy'
  | 'offline'
  | 'unsupported'
  | 'unavailable'
  | 'unchanged'
  | 'failed'
  | 'pending'
  | 'applied'
  | 'changed';
export interface ModelRoute {
  id: string;
  key: string;
  model: string;
  channel: string;
}
export interface ModelRow {
  card: SessionCard;
  current?: ModelRoute;
  routes: ModelRoute[];
  guard?: string;
  status: ModelStatus;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

interface ParsedRoute {
  route: ModelRoute;
  runtime: boolean;
  selectable: boolean;
}

function route(value: unknown): ParsedRoute | undefined {
  if (!record(value) || !record(value['_meta'])) return;
  const { modelId: id, _meta: meta } = value;
  const { baseModelId: model, authType, baseUrl, envKey } = meta;
  if (
    typeof model !== 'string' ||
    !model ||
    typeof id !== 'string' ||
    !id ||
    id !== id.trim() ||
    typeof authType !== 'string' ||
    !authType
  )
    return;
  if (
    envKey !== undefined &&
    (typeof envKey !== 'string' || !/^[A-Za-z_][A-Za-z_0-9]*$/.test(envKey))
  )
    return;
  let endpoint = '';
  if (baseUrl !== undefined) {
    if (typeof baseUrl !== 'string') return;
    let url: URL;
    try {
      url = new URL(baseUrl);
    } catch {
      return;
    }
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.hash ||
      url.search ||
      url.pathname.includes('://')
    )
      return;
    endpoint = url.href;
  }
  const runtime = Boolean(meta['isRuntime']);
  const channel = [authType, endpoint, envKey].filter(Boolean).join(' · ');
  return {
    route: {
      id,
      model,
      channel,
      key: JSON.stringify([model, authType, endpoint, envKey]),
    },
    runtime,
    selectable: !runtime && authType !== 'qwen-subscription',
  };
}

export function grade(card: SessionCard): ModelStatus {
  if (openSessionContext(card) || isLiveVoiceCard(card)) return 'unsupported';
  if (!card.isLive) return 'offline';
  if (
    card.hasActivePrompt ||
    card.pendingPromptCount ||
    card.hasRunningBackgroundTasks ||
    (card.status !== 'idle' && card.status !== 'error')
  )
    return 'busy';
  return 'ready';
}

export async function inspectModel(
  card: SessionCard,
  client: Client,
): Promise<ModelRow> {
  const status = grade(card);
  const empty = { card, routes: [] };
  if (status === 'unsupported' || status === 'offline')
    return { ...empty, status };
  try {
    const {
      sessionId,
      workspaceCwd,
      state,
      modelSwitchGuard: guard,
    } = await client.sessionContext(card.sessionId);
    if (
      sessionId !== card.sessionId ||
      (guard && (guard.workspaceCwd ?? workspaceCwd) !== card.workspaceCwd)
    )
      return { ...empty, status: 'changed' };
    const models = state.models;
    if (!record(models) || !Array.isArray(models['availableModels']))
      return { ...empty, status: 'unsupported' };
    const parsed = models['availableModels']
      .map(route)
      .filter((item): item is ParsedRoute => !!item);
    const routes = parsed
      .filter((item) => item.selectable)
      .map((item) => item.route);
    const currentEntry = parsed.find(
      (item) => item.route.id === models['currentModelId'],
    );
    const current = currentEntry?.route;
    const advertisedIds = models['availableModels'].flatMap((item) =>
      record(item) && typeof item['modelId'] === 'string'
        ? [item['modelId']]
        : [],
    );
    if (
      !guard?.token ||
      !currentEntry ||
      currentEntry.runtime ||
      new Set(advertisedIds).size !== advertisedIds.length
    )
      return { ...empty, current, status: 'unsupported' };
    if (!routes.length) return { card, routes, current, status: 'unavailable' };
    return { card, routes, current, guard: guard.token, status };
  } catch (error) {
    return {
      ...empty,
      status:
        record(error) && error['status'] === 404 ? 'offline' : 'unavailable',
    };
  }
}

export function previewStatus(row: ModelRow, targetKey: string): ModelStatus {
  if (row.status !== 'ready') return row.status;
  if (
    !row.guard ||
    row.routes.filter((item) => item.key === targetKey).length !== 1
  )
    return 'unavailable';
  return row.current?.key === targetKey ? 'unchanged' : 'ready';
}

export async function forEachModel<T>(
  items: readonly T[],
  visit: (item: T) => Promise<void>,
) {
  const iterator = items.values();
  await Promise.all(
    Array.from({ length: Math.min(3, items.length) }, async () => {
      for (const item of iterator) await visit(item);
    }),
  );
}

export async function runSwitch(
  rows: ModelRow[],
  targetKey: string,
  client: Client,
  onResult: (row: ModelRow) => void,
) {
  await forEachModel(rows, async (row) => {
    if (row.status !== 'ready' && row.status !== 'failed') return;
    const status = previewStatus({ ...row, status: 'ready' }, targetKey);
    const target = row.routes.find((item) => item.key === targetKey);
    if (status !== 'ready' || !target || !row.guard) {
      onResult({ ...row, status });
      return;
    }
    try {
      await client.setSessionModel(row.card.sessionId, target.id, undefined, {
        persistDefault: false,
        modelSwitchGuard: row.guard,
      });
    } catch (error) {
      const code = record(error) ? error['status'] : undefined;
      const status: ModelStatus =
        code === 409
          ? 'changed'
          : code === 404
            ? 'offline'
            : typeof code !== 'number' || code === 504 || code === 408
              ? 'pending'
              : 'failed';
      onResult(
        status === 'failed'
          ? { ...row, status }
          : {
              ...row,
              guard: undefined,
              current: undefined,
              routes: [],
              status,
            },
      );
      return;
    }
    const updated = await inspectModel(row.card, client);
    if (
      updated.guard &&
      updated.current?.id === target.id &&
      updated.current.key === targetKey
    ) {
      onResult({ ...updated, status: 'applied' });
      return;
    }
    if (
      !updated.guard &&
      (updated.status === 'offline' ||
        updated.status === 'changed' ||
        updated.status === 'unsupported' ||
        updated.status === 'unavailable')
    ) {
      onResult({ ...row, guard: undefined, status: updated.status });
      return;
    }
    onResult({ ...updated, status: 'pending' });
  });
}
