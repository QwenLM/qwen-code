/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Mutations and SSE require a live owner. Snapshots can also be read from a
 * uniquely owned persisted session in a trusted workspace.
 *
 *   GET  /session/:id/swarm           -> SwarmSnapshotResponse
 *   POST /session/:id/swarm/activate  -> SwarmSnapshotResponse (attaches first-party 'swarm' MCP)
 *   POST /session/:id/swarm/stop      -> { stopped: boolean }
 *   POST /session/:id/swarm/post      -> { seq, head, mentions, all, deduplicated, warnings? }
 *   POST /session/:id/swarm/direct    -> { memberName, workerSessionId }
 *   GET  /session/:id/swarm/events    -> SSE stream of swarm_updated events
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import type { SseAdmissionCaps } from '../daemon-status.js';
import { checkSseAdmission, countSseStream } from '../sse-occupancy.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import { setDaemonTelemetryWorkspace } from '../server/telemetry.js';
import { sendAmbiguousSessionOwnerResponse } from './session-routing-errors.js';
import type { DaemonLogger } from '../daemon-logger.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { requireTrustedWorkspaceRuntime } from '../workspace-route-runtime.js';
import { requireSessionRuntime } from './session-runtime.js';
import { readSettingsSnapshot } from '@qwen-code/settings/config/settings.js';
import {
  getSwarmOrchestrator,
  isValidSwarmId,
  isValidSwarmSessionId,
  normalizeKvCacheWarmingConfig,
  normalizeSwarmDreamConfig,
  type SwarmActivateBudgetInput,
  type SwarmDreamConsolidationConfig,
  type SwarmDreamStopPolicy,
  type SwarmKvCacheWarmingConfig,
  validateBudgetTokens,
  type SwarmSnapshotResponse,
} from '../swarm/index.js';

function readSwarmSettingsSnapshot(runtime: WorkspaceRuntime) {
  const environment =
    runtime.env?.effectiveEnv ??
    (runtime.env?.mode === 'parent-process' ? process.env : undefined);
  if (!environment) return undefined;
  try {
    return readSettingsSnapshot(runtime.workspaceCwd, {
      environment,
      workspaceTrusted: runtime.trusted,
    }).merged;
  } catch {
    return undefined;
  }
}

/**
 * `experimental.swarm` for one workspace runtime, read per request so toggling
 * it applies without a restart. This must not go through `loadSettings`: that
 * loader also exports the workspace's `.env` into the daemon's `process.env`,
 * so one workspace's variables would leak into every later read in the process.
 */
export function readSwarmEnabled(runtime: WorkspaceRuntime): boolean {
  return readSwarmSettingsSnapshot(runtime)?.experimental?.swarm === true;
}

export function readSwarmKvCacheWarmingConfig(
  runtime: WorkspaceRuntime,
): SwarmKvCacheWarmingConfig | undefined {
  const raw = readSwarmSettingsSnapshot(runtime)?.experimental
    ?.swarmKvCacheWarming as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const config: SwarmKvCacheWarmingConfig = {};
  if (typeof raw['enabled'] === 'boolean') {
    config.enabled = raw['enabled'];
  }
  if (typeof raw['intervalMs'] === 'number') {
    config.intervalMs = raw['intervalMs'];
  }
  if (typeof raw['minContextTokens'] === 'number') {
    config.minContextTokens = raw['minContextTokens'];
  }
  if (
    config.enabled === undefined &&
    config.intervalMs === undefined &&
    config.minContextTokens === undefined
  ) {
    return undefined;
  }
  try {
    normalizeKvCacheWarmingConfig(config);
    return config;
  } catch {
    return { enabled: false };
  }
}

function parseDreamConsolidationFromSettings(
  merged: ReturnType<typeof readSwarmSettingsSnapshot>,
): SwarmDreamConsolidationConfig | undefined {
  const raw = merged?.experimental?.swarmDreamConsolidation as
    | Record<string, unknown>
    | undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const config: SwarmDreamConsolidationConfig = {};
  if (typeof raw['enabled'] === 'boolean') {
    config.enabled = raw['enabled'];
  }
  if (typeof raw['maxEntries'] === 'number') {
    config.maxEntries = raw['maxEntries'];
  }
  if (config.enabled === undefined && config.maxEntries === undefined) {
    return undefined;
  }
  try {
    normalizeSwarmDreamConfig(config);
    return config;
  } catch {
    return { enabled: false };
  }
}

export function readSwarmDreamConsolidationConfig(
  runtime: WorkspaceRuntime,
): SwarmDreamConsolidationConfig | undefined {
  return parseDreamConsolidationFromSettings(
    readSwarmSettingsSnapshot(runtime),
  );
}

export function readSwarmDreamStopPolicy(
  runtime: WorkspaceRuntime,
): SwarmDreamStopPolicy {
  const merged = readSwarmSettingsSnapshot(runtime);
  const dreamConfig = parseDreamConsolidationFromSettings(merged);
  return {
    swarmEnabled: merged?.experimental?.swarm === true,
    teamMemoryEnabled: merged?.memory?.enableTeamMemory === true,
    ...(dreamConfig ? { dreamConfig } : {}),
  };
}

export interface RegisterSessionSwarmRoutesDeps {
  workspaceRegistry: WorkspaceRegistry;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  daemonLog?: DaemonLogger;
  sseAdmissionCaps?: SseAdmissionCaps;
  /** Per-workspace `experimental.swarm` gate; fails closed when unreadable. */
  isSwarmEnabledFor?: (runtime: WorkspaceRuntime) => boolean;
}

function parseSnapshotQuery(req: Request):
  | {
      ok: true;
      swarmId?: string;
      sinceSeq?: number;
      etag?: string;
      rosterKey?: string;
      limit?: number;
      includePlan?: boolean;
    }
  | { ok: false; error: string } {
  const rawSwarmId = req.query['swarmId'];
  const rawSinceSeq = req.query['sinceSeq'];
  const rawEtag = req.query['etag'];
  const rawRosterKey = req.query['rosterKey'];
  const rawLimit = req.query['limit'];
  const rawIncludePlan = req.query['includePlan'];

  let swarmId: string | undefined;
  if (rawSwarmId !== undefined) {
    if (typeof rawSwarmId !== 'string' || !isValidSwarmId(rawSwarmId)) {
      return { ok: false, error: 'Invalid swarmId query parameter.' };
    }
    swarmId = rawSwarmId;
  }

  let sinceSeq: number | undefined;
  if (rawSinceSeq !== undefined) {
    if (typeof rawSinceSeq !== 'string' || !/^\d+$/.test(rawSinceSeq)) {
      return { ok: false, error: 'Invalid sinceSeq query parameter.' };
    }
    const parsed = Number(rawSinceSeq);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      return { ok: false, error: 'Invalid sinceSeq query parameter.' };
    }
    sinceSeq = parsed;
  }

  let limit: number | undefined;
  if (rawLimit !== undefined) {
    if (typeof rawLimit !== 'string' || !/^[1-9]\d*$/.test(rawLimit)) {
      return { ok: false, error: 'Invalid limit query parameter.' };
    }
    const parsed = Number(rawLimit);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 500) {
      return { ok: false, error: 'limit must be between 1 and 500.' };
    }
    limit = parsed;
  }

  let includePlan: boolean | undefined;
  if (rawIncludePlan !== undefined) {
    if (rawIncludePlan === '0' || rawIncludePlan === 'false') {
      includePlan = false;
    } else if (rawIncludePlan === '1' || rawIncludePlan === 'true') {
      includePlan = true;
    } else {
      return { ok: false, error: 'Invalid includePlan query parameter.' };
    }
  }

  return {
    ok: true,
    ...(swarmId !== undefined ? { swarmId } : {}),
    ...(sinceSeq !== undefined ? { sinceSeq } : {}),
    ...(typeof rawEtag === 'string' && rawEtag.trim()
      ? { etag: rawEtag.trim() }
      : {}),
    ...(typeof rawRosterKey === 'string' && rawRosterKey.trim()
      ? { rosterKey: rawRosterKey.trim() }
      : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(includePlan !== undefined ? { includePlan } : {}),
  };
}

function readJsonBody(req: Request): Record<string, unknown> {
  return typeof req.body === 'object' &&
    req.body !== null &&
    !Array.isArray(req.body)
    ? (req.body as Record<string, unknown>)
    : {};
}

const ALLOWED_ACTIVATE_BUDGET_KEYS = new Set(['maxTokens', 'maxCostUsd']);
const ALLOWED_KV_WARMING_KEYS = new Set([
  'enabled',
  'intervalMs',
  'minContextTokens',
]);
const ALLOWED_DREAM_CONSOLIDATION_KEYS = new Set(['enabled', 'maxEntries']);

function parseActivateDreamConsolidation(
  raw: unknown,
):
  | { ok: true; dreamConsolidation?: SwarmDreamConsolidationConfig }
  | { ok: false; error: string } {
  if (raw === undefined) return { ok: true };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {
      ok: false,
      error:
        '`dreamConsolidation` must be an object with optional `enabled` and `maxEntries`.',
    };
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_DREAM_CONSOLIDATION_KEYS.has(key)) {
      return {
        ok: false,
        error: `Unknown \`dreamConsolidation\` field "${key}". Allowed fields: enabled, maxEntries.`,
      };
    }
  }
  const parsed: SwarmDreamConsolidationConfig = {};
  if (obj['enabled'] !== undefined) {
    if (typeof obj['enabled'] !== 'boolean') {
      return {
        ok: false,
        error: '`dreamConsolidation.enabled` must be a boolean.',
      };
    }
    parsed.enabled = obj['enabled'];
  }
  if (obj['maxEntries'] !== undefined) {
    if (typeof obj['maxEntries'] !== 'number') {
      return {
        ok: false,
        error: '`dreamConsolidation.maxEntries` must be an integer.',
      };
    }
    parsed.maxEntries = obj['maxEntries'];
  }
  try {
    normalizeSwarmDreamConfig(parsed);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  return {
    ok: true,
    ...(Object.keys(parsed).length > 0 ? { dreamConsolidation: parsed } : {}),
  };
}

function parseActivateKvCacheWarming(
  raw: unknown,
):
  | { ok: true; kvCacheWarming?: SwarmKvCacheWarmingConfig }
  | { ok: false; error: string } {
  if (raw === undefined) return { ok: true };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {
      ok: false,
      error:
        '`kvCacheWarming` must be an object with optional `enabled`, `intervalMs`, and `minContextTokens`.',
    };
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_KV_WARMING_KEYS.has(key)) {
      return {
        ok: false,
        error: `Unknown \`kvCacheWarming\` field "${key}". Allowed fields: enabled, intervalMs, minContextTokens.`,
      };
    }
  }
  const parsed: SwarmKvCacheWarmingConfig = {};
  if (obj['enabled'] !== undefined) {
    if (typeof obj['enabled'] !== 'boolean') {
      return {
        ok: false,
        error: '`kvCacheWarming.enabled` must be a boolean.',
      };
    }
    parsed.enabled = obj['enabled'];
  }
  if (obj['intervalMs'] !== undefined) {
    if (typeof obj['intervalMs'] !== 'number') {
      return {
        ok: false,
        error: '`kvCacheWarming.intervalMs` must be an integer.',
      };
    }
    parsed.intervalMs = obj['intervalMs'];
  }
  if (obj['minContextTokens'] !== undefined) {
    if (typeof obj['minContextTokens'] !== 'number') {
      return {
        ok: false,
        error: '`kvCacheWarming.minContextTokens` must be an integer.',
      };
    }
    parsed.minContextTokens = obj['minContextTokens'];
  }
  try {
    normalizeKvCacheWarmingConfig(parsed);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  return {
    ok: true,
    ...(Object.keys(parsed).length > 0 ? { kvCacheWarming: parsed } : {}),
  };
}

function parseActivateBudget(
  raw: unknown,
):
  | { ok: true; budget?: SwarmActivateBudgetInput }
  | { ok: false; error: string } {
  if (raw === undefined) return { ok: true };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {
      ok: false,
      error:
        '`budget` must be an object with optional positive `maxTokens` / `maxCostUsd`.',
    };
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_ACTIVATE_BUDGET_KEYS.has(key)) {
      return {
        ok: false,
        error: `Unknown \`budget\` field "${key}". Allowed fields: maxTokens, maxCostUsd.`,
      };
    }
  }
  const budget: SwarmActivateBudgetInput = {};
  if (obj['maxTokens'] !== undefined) {
    if (
      typeof obj['maxTokens'] !== 'number' ||
      !Number.isFinite(obj['maxTokens']) ||
      obj['maxTokens'] <= 0
    ) {
      return {
        ok: false,
        error: '`budget.maxTokens` must be a positive number.',
      };
    }
    budget.maxTokens = obj['maxTokens'];
  }
  if (obj['maxCostUsd'] !== undefined) {
    if (
      typeof obj['maxCostUsd'] !== 'number' ||
      !Number.isFinite(obj['maxCostUsd']) ||
      obj['maxCostUsd'] <= 0
    ) {
      return {
        ok: false,
        error: '`budget.maxCostUsd` must be a positive number.',
      };
    }
    budget.maxCostUsd = obj['maxCostUsd'];
  }
  return {
    ok: true,
    ...(budget.maxTokens !== undefined || budget.maxCostUsd !== undefined
      ? { budget }
      : {}),
  };
}

export function registerSessionSwarmRoutes(
  app: Application,
  deps: RegisterSessionSwarmRoutesDeps,
): void {
  const isSwarmEnabledFor = deps.isSwarmEnabledFor ?? readSwarmEnabled;
  const resolveSession = (
    req: Request,
    res: Response,
    route: string,
    persistedOwner?: WorkspaceRuntime,
  ): { sessionId: string; runtime: WorkspaceRuntime } | undefined => {
    const rawId = req.params['id'];
    const sessionId = typeof rawId === 'string' ? rawId : '';
    if (!isValidSwarmSessionId(sessionId)) {
      res.status(400).json({
        error: 'Invalid session id',
        code: 'invalid_session_id',
      });
      return undefined;
    }
    const runtime =
      persistedOwner ??
      requireSessionRuntime({
        requireLiveOwner: true,
        sessionId,
        route,
        res,
        workspaceRegistry: deps.workspaceRegistry,
        ...(deps.daemonLog ? { daemonLog: deps.daemonLog } : {}),
      });
    if (!runtime) return undefined;
    if (!requireTrustedWorkspaceRuntime(runtime, res)) return undefined;
    if (runtime.generationGuard?.closed) {
      res.status(503).json({
        error: 'Workspace runtime generation is closed.',
        code: 'workspace_runtime_closed',
      });
      return undefined;
    }
    if (!isSwarmEnabledFor(runtime)) {
      const allowStopRunning =
        route === 'POST /session/:id/swarm/stop' &&
        Boolean(
          getSwarmOrchestrator(runtime).getActiveSwarmForSession(sessionId),
        );
      if (!allowStopRunning) {
        res.status(403).json({
          error:
            'Swarm is disabled. Enable experimental.swarm in settings to use Swarm.',
          code: 'swarm_disabled',
        });
        return undefined;
      }
    }
    if (persistedOwner) setDaemonTelemetryWorkspace(res, runtime.workspaceCwd);
    return { sessionId, runtime };
  };

  app.get('/session/:id/swarm', async (req: Request, res: Response) => {
    const route = 'GET /session/:id/swarm';
    const id = req.params['id'];
    const owners: WorkspaceRuntime[] = [];
    if (
      typeof id === 'string' &&
      isValidSwarmSessionId(id) &&
      deps.workspaceRegistry.resolveLiveSessionOwner(id).kind === 'not_found'
    ) {
      for (const runtime of deps.workspaceRegistry.list()) {
        if (!runtime.trusted || runtime.generationGuard?.closed) continue;
        const storedId = await runWithWorkspaceRuntimeStorage(runtime, () =>
          createWorkspaceRuntimeSessionService(
            runtime,
          ).resolveOwnedPersistedSessionId(id),
        );
        if (storedId === 'conflict') {
          res.status(409).json({
            code: 'session_conflict',
            error: 'Conflicting persisted session.',
          });
          return;
        }
        if (storedId === id) owners.push(runtime);
      }
      if (owners.length > 1) {
        sendAmbiguousSessionOwnerResponse(
          res,
          route,
          id,
          owners,
          deps.daemonLog,
        );
        return;
      }
    }
    const resolved = resolveSession(req, res, route, owners[0]);
    if (!resolved) return;

    const query = parseSnapshotQuery(req);
    if (!query.ok) {
      res.status(400).json({
        error: query.error,
        code: 'invalid_swarm_query',
      });
      return;
    }

    try {
      const orchestrator = getSwarmOrchestrator(resolved.runtime);
      const snapshot: SwarmSnapshotResponse = await orchestrator.getSnapshot(
        resolved.sessionId,
        {
          ...(query.swarmId !== undefined ? { swarmId: query.swarmId } : {}),
          ...(query.sinceSeq !== undefined ? { sinceSeq: query.sinceSeq } : {}),
          ...(query.etag !== undefined ? { etag: query.etag } : {}),
          ...(query.rosterKey !== undefined
            ? { rosterKey: query.rosterKey }
            : {}),
          ...(query.limit !== undefined ? { limit: query.limit } : {}),
          ...(query.includePlan !== undefined
            ? { includePlan: query.includePlan }
            : {}),
        },
      );
      res.status(200).json(snapshot);
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : String(error),
        code: 'swarm_snapshot_failed',
      });
    }
  });

  function resolveMutation(req: Request, res: Response, route: string) {
    const resolved = resolveSession(req, res, route);
    if (!resolved) return undefined;
    const expected = readJsonBody(req)['swarmId'];
    const orchestrator = getSwarmOrchestrator(resolved.runtime);
    if (expected !== undefined) {
      if (typeof expected !== 'string' || !isValidSwarmId(expected)) {
        res
          .status(400)
          .json({ code: 'invalid_swarm_id', error: 'Invalid swarmId.' });
        return undefined;
      }
      if (
        orchestrator.getActiveSwarmForSession(resolved.sessionId)?.swarmId !==
        expected
      ) {
        res.status(409).json({
          code: 'swarm_changed',
          error: 'This Swarm is no longer active.',
        });
        return undefined;
      }
    }
    return {
      sessionId: resolved.sessionId,
      runtime: resolved.runtime,
      orchestrator,
    };
  }

  app.post(
    '/session/:id/swarm/activate',
    deps.mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const resolved = resolveSession(
        req,
        res,
        'POST /session/:id/swarm/activate',
      );
      if (!resolved) return;

      const body = readJsonBody(req);
      const title =
        typeof body['title'] === 'string' ? body['title'].trim() : undefined;
      const goal =
        typeof body['goal'] === 'string' ? body['goal'].trim() : undefined;
      const swarmId =
        typeof body['swarmId'] === 'string'
          ? body['swarmId'].trim()
          : undefined;
      if (swarmId !== undefined && !isValidSwarmId(swarmId)) {
        res.status(400).json({
          error: 'Invalid swarmId.',
          code: 'invalid_swarm_id',
        });
        return;
      }
      const parsedBudget = parseActivateBudget(body['budget']);
      if (!parsedBudget.ok) {
        res.status(400).json({
          error: parsedBudget.error,
          code: 'invalid_swarm_budget',
        });
        return;
      }
      let budgetTokens: number | null | undefined;
      if (body['budgetTokens'] !== undefined) {
        try {
          budgetTokens = validateBudgetTokens(body['budgetTokens']);
        } catch (error) {
          res.status(400).json({
            error: error instanceof Error ? error.message : String(error),
            code: 'invalid_budget_tokens',
          });
          return;
        }
      }
      const parsedKvWarming = parseActivateKvCacheWarming(
        body['kvCacheWarming'],
      );
      if (!parsedKvWarming.ok) {
        res.status(400).json({
          error: parsedKvWarming.error,
          code: 'invalid_kv_cache_warming',
        });
        return;
      }
      const parsedDreamConsolidation = parseActivateDreamConsolidation(
        body['dreamConsolidation'],
      );
      if (!parsedDreamConsolidation.ok) {
        res.status(400).json({
          error: parsedDreamConsolidation.error,
          code: 'invalid_dream_consolidation',
        });
        return;
      }
      const settingsKvWarming = readSwarmKvCacheWarmingConfig(resolved.runtime);
      const effectiveKvWarming =
        settingsKvWarming || parsedKvWarming.kvCacheWarming
          ? {
              ...settingsKvWarming,
              ...parsedKvWarming.kvCacheWarming,
            }
          : undefined;

      try {
        const orchestrator = getSwarmOrchestrator(resolved.runtime);
        const snapshot = await orchestrator.activateSwarm(resolved.sessionId, {
          ...(title ? { title } : {}),
          ...(goal ? { goal } : {}),
          ...(swarmId ? { swarmId } : {}),
          ...(parsedBudget.budget ? { budget: parsedBudget.budget } : {}),
          ...(budgetTokens !== undefined ? { budgetTokens } : {}),
          ...(effectiveKvWarming ? { kvCacheWarming: effectiveKvWarming } : {}),
          ...(parsedDreamConsolidation.dreamConsolidation
            ? {
                dreamConsolidation: parsedDreamConsolidation.dreamConsolidation,
              }
            : {}),
        });
        res.status(200).json(snapshot);
      } catch (error) {
        res.status(400).json({
          error: error instanceof Error ? error.message : String(error),
          code: 'swarm_activate_failed',
        });
      }
    },
  );

  app.post(
    '/session/:id/swarm/stop',
    deps.mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const resolved = resolveMutation(
        req,
        res,
        'POST /session/:id/swarm/stop',
      );
      if (!resolved) return;

      try {
        const result = await resolved.orchestrator.stopSwarm(
          resolved.sessionId,
          {
            dreamPolicy: readSwarmDreamStopPolicy(resolved.runtime),
          },
        );
        res.status(200).json(result);
      } catch (error) {
        res.status(500).json({
          error: error instanceof Error ? error.message : String(error),
          code: 'swarm_stop_failed',
        });
      }
    },
  );

  app.post(
    '/session/:id/swarm/post',
    deps.mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const resolved = resolveMutation(
        req,
        res,
        'POST /session/:id/swarm/post',
      );
      if (!resolved) return;

      const body = readJsonBody(req);
      const text = typeof body['text'] === 'string' ? body['text'] : '';
      if (!text.trim()) {
        res.status(400).json({
          error: '`text` must be a non-empty string.',
          code: 'missing_required_field',
        });
        return;
      }
      const requestId =
        typeof body['requestId'] === 'string' && body['requestId'].trim()
          ? body['requestId'].trim()
          : undefined;

      try {
        const result = await resolved.orchestrator.postMessageForSession(
          resolved.sessionId,
          {
            text,
            ...(requestId ? { requestId } : {}),
          },
        );
        res.status(200).json(result);
      } catch (error) {
        res.status(400).json({
          error: error instanceof Error ? error.message : String(error),
          code: 'swarm_post_failed',
        });
      }
    },
  );

  app.post(
    '/session/:id/swarm/direct',
    deps.mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const resolved = resolveMutation(
        req,
        res,
        'POST /session/:id/swarm/direct',
      );
      if (!resolved) return;

      const body = readJsonBody(req);
      const memberName =
        typeof body['memberName'] === 'string' ? body['memberName'].trim() : '';
      const text = typeof body['text'] === 'string' ? body['text'] : '';
      if (!memberName || !text.trim()) {
        res.status(400).json({
          error: '`memberName` and non-empty `text` are required.',
          code: 'missing_required_field',
        });
        return;
      }

      try {
        const result = await resolved.orchestrator.sendDirectMessageForSession(
          resolved.sessionId,
          { memberName, text },
        );
        res.status(200).json(result);
      } catch (error) {
        res.status(400).json({
          error: error instanceof Error ? error.message : String(error),
          code: 'swarm_direct_failed',
        });
      }
    },
  );

  app.get('/session/:id/swarm/events', (req: Request, res: Response) => {
    const resolved = resolveSession(req, res, 'GET /session/:id/swarm/events');
    if (!resolved) return;

    if (
      !checkSseAdmission({
        surface: 'restEvents',
        req,
        res,
        caps: deps.sseAdmissionCaps,
        daemonLog: deps.daemonLog,
        logContext: { sessionId: resolved.sessionId },
      })
    )
      return;
    const release = countSseStream('restEvents', req, res);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    res.write(': connected\n\n');

    const orchestrator = getSwarmOrchestrator(resolved.runtime);
    const unsubscribe = orchestrator.subscribe((event) => {
      if (event.sessionId !== resolved.sessionId) return;
      try {
        res.write(
          `event: swarm_updated\ndata: ${JSON.stringify({ v: 1, ...event })}\n\n`,
        );
      } catch {
        cleanup();
      }
    });

    const keepalive = setInterval(() => {
      try {
        res.write(': keepalive\n\n');
      } catch {
        cleanup();
      }
    }, 25_000);
    keepalive.unref?.();

    function cleanup() {
      clearInterval(keepalive);
      unsubscribe();
      release();
      if (!res.writableEnded && !res.destroyed) res.end();
    }
    const removeCloseListener =
      resolved.runtime.generationGuard?.onClose?.(cleanup);
    if (res.destroyed) {
      removeCloseListener?.();
      cleanup();
      return;
    }
    res.once('close', () => {
      removeCloseListener?.();
      cleanup();
    });
  });
}
