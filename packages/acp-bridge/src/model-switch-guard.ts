/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import type { SetSessionModelRequest } from '@agentclientprotocol/sdk';
import { SessionBusyError } from './bridgeErrors.js';
import { SESSION_MODEL_PERSIST_DEFAULT_META_KEY } from './bridgeTypes.js';
import { raceLongLived } from './race-long-lived.js';
import { isReservedStandaloneSessionSourceType } from './session-source.js';
import type { ServeSessionContextStatus } from './status.js';

interface Owner {
  sessionId: string;
  workspaceCwd: string;
  sourceType?: string;
  sourceId?: string;
}

const identities = new WeakMap<Owner, string>();

export function guardedContext(
  entry: Owner,
  status: ServeSessionContextStatus,
): ServeSessionContextStatus {
  const { modelSwitchGuard: _ignored, ...context } = status;
  const models = context.state?.models;
  if (
    context.sessionId !== entry.sessionId ||
    isReservedStandaloneSessionSourceType(entry.sourceType) ||
    entry.sourceId?.startsWith('realtime_voice:') ||
    !models ||
    typeof models !== 'object' ||
    !('currentModelId' in models) ||
    typeof models.currentModelId !== 'string' ||
    !models.currentModelId ||
    !('availableModels' in models) ||
    !Array.isArray(models.availableModels)
  )
    return context;
  const { workspaceCwd } = entry;
  const identity = identities.get(entry) ?? randomUUID();
  identities.set(entry, identity);
  const token = createHash('sha256')
    .update(JSON.stringify([identity, workspaceCwd, models]))
    .digest('hex');
  return { ...context, modelSwitchGuard: { workspaceCwd, token } };
}

interface Entry extends Owner {
  modelChangeQueue: Promise<void>;
  promptQueue: Promise<void>;
  pendingPromptCount: number;
  pendingAgentNotificationCount: number;
  sideRequestCount: number;
  backgroundTurn?: unknown;
}

function uniqueTarget(models: unknown, selector: string): boolean {
  if (
    !models ||
    typeof models !== 'object' ||
    !('availableModels' in models) ||
    !Array.isArray(models.availableModels)
  )
    return false;
  const available: unknown[] = models.availableModels;
  const matches = available.filter(
    (model) =>
      model &&
      typeof model === 'object' &&
      'modelId' in model &&
      model.modelId === selector,
  );
  const target = matches[0];
  if (!target || typeof target !== 'object' || !('_meta' in target))
    return false;
  const meta = target._meta;
  return (
    matches.length === 1 &&
    !!selector &&
    selector === selector.trim() &&
    !!meta &&
    typeof meta === 'object' &&
    'authType' in meta &&
    typeof meta.authType === 'string' &&
    !!meta.authType &&
    meta.authType !== 'qwen-subscription' &&
    !('isRuntime' in meta && meta.isRuntime)
  );
}

const settled = () => undefined;

export function queueModelChange<E extends Entry, T>(
  entry: E,
  req: SetSessionModelRequest,
  apply: (track: (call: Promise<unknown>) => void) => Promise<T>,
  deps: {
    beginSideRequest: (entry: E) => () => void;
    transportClosed: Promise<never>;
    readContext: () => Promise<ServeSessionContextStatus>;
    assertOwner: () => void;
    busy: () => boolean;
  },
): Promise<T> {
  if (!req._meta || !('qwenModelSwitchGuard' in req._meta)) {
    const work = entry.modelChangeQueue.then(() => apply(settled));
    entry.modelChangeQueue = work.then(settled, settled);
    return work;
  }
  const token = req._meta['qwenModelSwitchGuard'];
  const refused = new SessionBusyError(
    entry.sessionId,
    'Session or model catalog unavailable, busy or changed',
  );
  const assertReady = (ownHolds: number) => {
    deps.assertOwner();
    if (
      entry.pendingPromptCount ||
      entry.pendingAgentNotificationCount ||
      entry.backgroundTurn ||
      entry.sideRequestCount > ownHolds ||
      deps.busy()
    )
      throw refused;
  };
  let release: (() => void) | undefined;
  let inFlight: Promise<void> | undefined;
  const work = entry.modelChangeQueue.then(async () => {
    try {
      if (
        typeof token !== 'string' ||
        !token ||
        req._meta?.[SESSION_MODEL_PERSIST_DEFAULT_META_KEY] !== false
      )
        throw refused;
      assertReady(0);
      release = deps.beginSideRequest(entry);
      const preceding = entry.promptQueue;
      entry.promptQueue = tail;
      await preceding;
      assertReady(1);
      const context = guardedContext(entry, await deps.readContext());
      assertReady(1);
      if (
        context.modelSwitchGuard?.token !== token ||
        !uniqueTarget(context.state.models, req.modelId)
      )
        throw refused;
    } catch {
      throw refused;
    }
    return apply((call) => {
      inFlight = raceLongLived(call, deps.transportClosed).then(
        settled,
        settled,
      );
    });
  });
  // A timeout rejects the caller but does not cancel ACP. Keep both queues
  // and the idle hold until the actual write finishes or transport closes.
  const tail: Promise<void> = work
    .then(settled, settled)
    .then(() => inFlight)
    .finally(() => release?.());
  entry.modelChangeQueue = tail;
  return work;
}
