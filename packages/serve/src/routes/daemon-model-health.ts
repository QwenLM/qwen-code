/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler } from 'express';
import { parseProviderModelHealthPayload } from '@qwen-code/qwen-code-core/telemetry/model-route-health.js';
import { tryResolveModelProtocol } from '@qwen-code/qwen-code-core/models/modelRegistry.js';
import { resolveModelConfig } from '@qwen-code/qwen-code-core/models/modelConfigResolver.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { DEFAULT_OPENAI_BASE_URL } from '@qwen-code/qwen-code-core/core/openaiContentGenerator/constants.js';
import type {
  ModelConfig,
  ProviderProtocolConfig,
} from '@qwen-code/qwen-code-core/models/types.js';
import type { Settings } from '@qwen-code/settings/config/settings.js';
import { normalizeSettingsEnv } from '@qwen-code/settings/config/environment.js';
import { readOwnEnvironmentEntry } from '@qwen-code/settings/config/storage-paths-lite.js';
import { requestWasAuthenticated } from '../auth.js';
import { listenerIdentityOf } from '../local-control/index.js';
import {
  MAX_PROVIDER_BATCH_ITEMS,
  type ConfiguredProviderHealthTarget,
  type ModelRouteHealthTracker,
} from '../model-route-health.js';

function isSameOrCompatibleAuthType(
  a: AuthType | string | undefined,
  b: AuthType | string | undefined,
): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  return (
    (a === AuthType.USE_OPENAI || a === AuthType.USE_OPENAI_RESPONSES) &&
    (b === AuthType.USE_OPENAI || b === AuthType.USE_OPENAI_RESPONSES)
  );
}

export interface RegisterDaemonModelHealthRoutesDeps {
  tracker: ModelRouteHealthTracker;
  resolveConfiguredProviderHealthTargets?: () => ConfiguredProviderHealthTarget[];
  mutate?: (opts?: { strict?: boolean }) => RequestHandler;
  authorize?: (req: Request) => boolean;
  trustedLoopbackMode?: boolean;
}

export function collectConfiguredProviderHealthTargetsFromSettings(
  settings: Pick<
    Settings,
    'modelProviders' | 'providerProtocol' | 'security' | 'env'
  >,
  env: Record<string, string | undefined> = {},
): ConfiguredProviderHealthTarget[] {
  const runtimeEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && value !== '') {
      runtimeEnv[key] = value;
    }
  }
  return collectConfiguredProviderHealthTargets(
    settings.modelProviders,
    settings.providerProtocol,
    {
      ...normalizeSettingsEnv(settings.env),
      ...normalizeSettingsEnv(runtimeEnv),
    },
    settings,
  );
}

export function collectConfiguredProviderHealthTargets(
  modelProviders: Record<string, ModelConfig[] | undefined> | undefined,
  providerProtocol: ProviderProtocolConfig | undefined,
  env: Record<string, string | undefined> = {},
  settings?: Pick<Settings, 'security'>,
): ConfiguredProviderHealthTarget[] {
  const settingsAuthType = settings?.security?.auth?.selectedType;
  const settingsAuthMatches = (authType: AuthType) =>
    !settingsAuthType || isSameOrCompatibleAuthType(settingsAuthType, authType);
  if (!modelProviders || typeof modelProviders !== 'object') return [];
  const targets: ConfiguredProviderHealthTarget[] = [];
  for (const [providerKey, models] of Object.entries(modelProviders)) {
    if (!Array.isArray(models)) continue;
    for (const model of models) {
      if (!model || typeof model.id !== 'string' || !model.id.trim()) continue;
      if (typeof model.healthUrl !== 'string' || !model.healthUrl.trim()) {
        continue;
      }
      const authType = tryResolveModelProtocol(
        providerKey,
        model,
        providerProtocol,
      );
      if (!authType) continue;
      const configuredBaseUrl =
        typeof model.baseUrl === 'string' && model.baseUrl.length > 0
          ? model.baseUrl
          : undefined;
      const authMatches = settingsAuthMatches(authType);
      const envKey = model.envKey;
      const resolvedConfig = resolveModelConfig({
        authType,
        settings: {
          ...(authMatches && settings?.security?.auth?.baseUrl
            ? { baseUrl: settings.security.auth.baseUrl }
            : {}),
          ...(authMatches && settings?.security?.auth?.apiKey
            ? { apiKey: settings.security.auth.apiKey }
            : {}),
        },
        env:
          envKey && process.platform === 'win32'
            ? { ...env, [envKey]: readOwnEnvironmentEntry(env, envKey) }
            : env,
        modelProvider: model,
      });
      const resolvedBaseUrl =
        configuredBaseUrl ??
        resolvedConfig.config.baseUrl ??
        (authType === AuthType.USE_OPENAI
          ? DEFAULT_OPENAI_BASE_URL
          : undefined);
      const apiKey = resolvedConfig.config.apiKey;
      targets.push({
        healthUrl: model.healthUrl.trim(),
        authType,
        modelId: model.id,
        ...(resolvedBaseUrl ? { baseUrl: resolvedBaseUrl } : {}),
        ...(typeof apiKey === 'string' && apiKey.trim()
          ? { apiKey: apiKey.trim() }
          : {}),
      });
    }
  }
  return targets;
}

function parseRefreshFlag(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const lower = raw.trim().toLowerCase();
  return lower === '1' || lower === 'true';
}

export function registerDaemonModelHealthRoutes(
  app: Application,
  deps: RegisterDaemonModelHealthRoutesDeps,
): void {
  const enforcePrimary =
    deps.authorize !== undefined || deps.trustedLoopbackMode !== undefined;
  const canControl =
    deps.authorize ??
    ((req: Request) => {
      if (!enforcePrimary) return true;
      if (listenerIdentityOf(req).kind !== 'primary') return false;
      return requestWasAuthenticated(req) || deps.trustedLoopbackMode === true;
    });
  const primaryOnly: RequestHandler = (req, res, next) => {
    if (canControl(req)) {
      next();
      return;
    }
    res.status(403).json({
      error:
        'Daemon model health requires the primary daemon connection and runtime credential',
      code: 'model_health_connection_unsupported',
    });
  };
  const mutationGate: RequestHandler = deps.mutate
    ? deps.mutate({ strict: true })
    : (_req, _res, next) => next();

  // Process-global route: model provider health is shared across all workspaces
  // hosted by this daemon (behind the standard daemon auth middleware).
  app.get('/daemon/model-health', primaryOnly, async (req, res) => {
    try {
      const force = parseRefreshFlag(req.query['refresh']);
      const targets = deps.resolveConfiguredProviderHealthTargets?.() ?? [];
      if (targets.length > 0) {
        await deps.tracker.refreshConfiguredProviderHealthUrls(targets, {
          force,
        });
      }
      res.status(200).json(deps.tracker.snapshot());
    } catch {
      res.status(500).json({
        error: 'Failed to collect model route health',
        code: 'model_health_failed',
      });
    }
  });

  // Process-global push ingestion route: lets external model providers, local
  // gateways (e.g. CLIProxy), or health probes report authoritative route
  // speed/TTFT/error metrics without relying on local estimation.
  app.post(
    '/daemon/model-health/provider',
    mutationGate,
    primaryOnly,
    (req, res) => {
      const reports = parseProviderModelHealthPayload(req.body, {
        maxItems: MAX_PROVIDER_BATCH_ITEMS,
      });
      if (reports.length === 0) {
        res.status(400).json({
          error:
            'Invalid provider model health payload: supply at least one route with modelId or routeKey and a health/performance metric.',
          code: 'invalid_provider_model_health',
        });
        return;
      }
      const accepted = deps.tracker.ingestProviderReports(reports);
      res.status(200).json({
        ok: true,
        accepted,
      });
    },
  );
}
