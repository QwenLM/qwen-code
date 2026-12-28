/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import type { SetSessionModelRequest } from '@agentclientprotocol/sdk';
import { SessionBusyError } from '../bridgeErrors.js';
import {
  MODEL_SWITCH_GUARD_META_KEY,
  SESSION_MODEL_PERSIST_DEFAULT_META_KEY,
  SESSION_MODEL_SWITCH_ROUTE_META_KEY,
} from '../bridgeTypes.js';
import { raceLongLived } from '../utils/race-long-lived.js';
import { isReservedStandaloneSessionSourceType } from './session-source.js';
import type { ServeSessionContextStatus } from '../status.js';

interface Owner {
  sessionId: string;
  workspaceCwd: string;
  sourceType?: string;
  sourceId?: string;
}

const identities = new WeakMap<Owner, string>();
const preApplyRefusals = new WeakSet<object>();

export function guardedContext(
  entry: Owner,
  status: ServeSessionContextStatus,
): ServeSessionContextStatus {
  const { modelSwitchGuard: _ignored, ...context } = status;
  const models = context.state?.models;
  if (
    context.sessionId !== entry.sessionId ||
    isReservedStandaloneSessionSourceType(entry.sourceType) ||
    entry.sourceType === 'qwen-live' ||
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
  const current = routeFor(models, models.currentModelId, true);
  if (!current || current.isRuntime) return context;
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

interface RouteMeta {
  authType: string;
  baseModelId: string;
  baseUrl?: string;
  envKey?: string;
  isRuntime: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function routeMeta(value: unknown): RouteMeta | undefined {
  if (!isRecord(value)) return;
  const { authType, baseModelId, baseUrl, envKey } = value;
  if (
    typeof authType !== 'string' ||
    !authType ||
    typeof baseModelId !== 'string' ||
    !baseModelId
  )
    return;
  if (
    envKey !== undefined &&
    (typeof envKey !== 'string' || !/^[A-Za-z_][A-Za-z_0-9]*$/.test(envKey))
  )
    return;
  if (baseUrl !== undefined) {
    if (typeof baseUrl !== 'string') return;
    try {
      const url = new URL(baseUrl);
      if (
        !['https:', 'http:'].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.hash ||
        url.search ||
        url.pathname.includes('://')
      )
        return;
    } catch {
      return;
    }
  }
  return {
    authType,
    baseModelId,
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(envKey !== undefined ? { envKey } : {}),
    isRuntime: value['isRuntime'] === true,
  };
}

function routeFor(
  models: unknown,
  selector: unknown,
  allowSubscription: boolean,
): RouteMeta | undefined {
  if (
    !isRecord(models) ||
    typeof selector !== 'string' ||
    !selector ||
    selector !== selector.trim() ||
    !Array.isArray(models['availableModels']) ||
    models['availableModels'].length === 0
  )
    return;
  const available = models['availableModels'] as unknown[];
  const matches = available.filter(
    (item) => isRecord(item) && item['modelId'] === selector,
  );
  if (matches.length !== 1 || !isRecord(matches[0])) return;
  const meta = routeMeta(matches[0]['_meta']);
  if (!meta || (!allowSubscription && meta.authType === 'qwen-subscription'))
    return;
  return meta;
}

const settled = () => undefined;

function getModelSwitchGuardMeta(
  req: SetSessionModelRequest,
): Record<string, unknown> | undefined {
  const meta = req._meta;
  return meta && typeof meta === 'object' && MODEL_SWITCH_GUARD_META_KEY in meta
    ? meta
    : undefined;
}

export function hasModelSwitchGuard(req: SetSessionModelRequest): boolean {
  return !!getModelSwitchGuardMeta(req);
}

export function isModelSwitchGuardRefusal(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && preApplyRefusals.has(error)
  );
}

export function modelSwitchTimeoutLabel(req: SetSessionModelRequest): string {
  return hasModelSwitchGuard(req)
    ? 'guardedSetSessionModel'
    : 'setSessionModel';
}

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
  const meta = getModelSwitchGuardMeta(req);
  if (!meta) {
    const work = entry.modelChangeQueue.then(() => apply(settled));
    entry.modelChangeQueue = work.then(settled, settled);
    return work;
  }
  const token = meta[MODEL_SWITCH_GUARD_META_KEY];
  const refused = new SessionBusyError(
    entry.sessionId,
    'Session or model catalog unavailable, busy or changed',
  );
  preApplyRefusals.add(refused);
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
    } catch {
      throw refused;
    }
    const status = await deps.readContext();
    try {
      assertReady(1);
      const context = guardedContext(entry, status);
      if (context.modelSwitchGuard?.token !== token) throw refused;
      const target = routeFor(context.state?.models, req.modelId, false);
      if (!target || target.isRuntime) throw refused;
      meta[SESSION_MODEL_SWITCH_ROUTE_META_KEY] = target;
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
