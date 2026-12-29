/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as os from 'node:os';
import { QwenSubscriptionSession } from '@qwen-code/qwen-code-core/qwen/subscription-session.js';
import { SubscriptionOAuthError } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';
import { subscriptionErrorMessage } from '@qwen-code/qwen-code-core/qwen/subscription-errors.js';
import {
  SUBSCRIPTION_MODELS_CACHED,
  SUBSCRIPTION_MODELS_UNAVAILABLE,
} from '@qwen-code/qwen-code-core/qwen/subscription-models.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import type { SettingsBroadcastOrigin } from '../settings-broadcast.js';
import { parseAndValidateWorkspaceClientId } from '../server/request-helpers.js';
import {
  findModelConfiguration,
  findModelConfigurationForDeletion,
  isConversationModelConfiguration,
  isImageModelConfiguration,
  listModelConfigurations,
  listImageModelConfigurations,
  listVideoModelConfigurations,
} from '../model-configuration.js';
import type { Application, Request, Response } from 'express';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { resolveModelId } from '@qwen-code/qwen-code-core/utils/modelId.js';
import { tryResolveModelProtocol } from '@qwen-code/qwen-code-core/models/modelRegistry.js';
import {
  LoadedSettings,
  loadSettings,
  readSettingsSnapshot,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import { buildRuntimeEnvironment } from '@qwen-code/settings/config/environment.js';
import {
  getOwnKeyScope,
  getWritableScopes,
} from '@qwen-code/settings/config/modelProvidersScope.js';
import { getSettingDefinition } from '@qwen-code/settings/config/settingsUtils.js';
import {
  getAuthTypeFromEnv,
  resolveCliGenerationConfig,
} from '../support/utils/modelConfigUtils.js';
import { sanitizeProviderBaseUrl } from '../support/utils/acpModelUtils.js';
import { writeStderrLine } from '../support/utils/stdioHelpers.js';
import {
  isActiveModelSelection,
  type RemoveModelTarget,
} from '../model-providers-edit.js';
import {
  parseModelConfigurationPatch,
  planModelConfigurationPatch,
} from '../model-configuration-edit.js';
import {
  probeModelConfigurationConnection,
  type ProbeModelConnectionOptions,
} from '../model-connection-probe.js';
import {
  WorkspaceSettingsPartialPersistError,
  type WorkspaceSettingsWrite,
} from '../workspace-service/types.js';
import type { ServeModelProviderRuntimeSyncResult } from '../types.js';

type PersistSettings = (
  workspace: string,
  writes: WorkspaceSettingsWrite[],
  assertGenerationOpen?: (scope?: SettingScope) => void,
  snapshotEnvironment?: Readonly<NodeJS.ProcessEnv>,
) => Promise<void>;

const MAX_MODEL_FIELD_LENGTH = 1024;

function scopeToWire(scope: SettingScope): string {
  // Writes are only ever Workspace/User (the scope helpers never return others),
  // so reject anything else loudly rather than silently reporting it as 'user'.
  if (scope === SettingScope.Workspace) return 'workspace';
  if (scope === SettingScope.User) return 'user';
  throw new Error(`unexpected settings scope for wire mapping: ${scope}`);
}

export interface WorkspaceModelsRouteDeps {
  boundWorkspace: string;
  workspaceRegistry?: WorkspaceRegistry;
  env?: Readonly<Record<string, string | undefined>>;
  baseEnv?: Readonly<Record<string, string | undefined>>;
  isWorkspaceTrusted?: () => boolean;
  captureGenerationAssertion?: () => (() => void) | undefined;
  mutate: (opts?: { strict?: boolean }) => import('express').RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  persistSettings: PersistSettings;
  broadcastSettingsChanged: (
    key: string,
    value: unknown,
    scope: string,
    clientId: string | undefined,
    origin?: SettingsBroadcastOrigin,
  ) => void;
  parseAndValidateClientId: (
    req: Request,
    res: Response,
  ) => string | undefined | null;
  syncModelProvidersRuntime?: (
    writeScope: SettingScope,
    method: 'PATCH' | 'DELETE',
    route?: string,
  ) => Promise<ServeModelProviderRuntimeSyncResult>;
  allowPrivateAuthBaseUrl?: boolean;
  probeModelConnection?: (
    loaded: LoadedSettings,
    key: string,
    options: ProbeModelConnectionOptions,
  ) => ReturnType<typeof probeModelConfigurationConnection>;
}

function parseTarget(
  body: Record<string, unknown>,
): (RemoveModelTarget & { key?: string }) | { error: string; code: string } {
  const key = body['key'];
  if (
    key !== undefined &&
    (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key))
  ) {
    return {
      error: 'Invalid model configuration key',
      code: 'invalid_model_key',
    };
  }
  const authType = body['authType'];
  const modelId = body['modelId'];
  const baseUrl = body['baseUrl'];
  if (typeof authType !== 'string' || !authType.trim()) {
    return { error: '`authType` is required', code: 'invalid_auth_type' };
  }
  if (typeof modelId !== 'string' || !modelId.trim()) {
    return { error: '`modelId` is required', code: 'invalid_model_id' };
  }
  if (baseUrl !== undefined && typeof baseUrl !== 'string') {
    return { error: '`baseUrl` must be a string', code: 'invalid_base_url' };
  }
  if (typeof baseUrl === 'string' && baseUrl.length > MAX_MODEL_FIELD_LENGTH) {
    return {
      error: '`baseUrl` exceeds length limit',
      code: 'invalid_base_url',
    };
  }
  if (
    authType.length > MAX_MODEL_FIELD_LENGTH ||
    modelId.length > MAX_MODEL_FIELD_LENGTH
  ) {
    return { error: 'field exceeds length limit', code: 'invalid_field' };
  }
  // Return trimmed values — validation trims, so raw padding would otherwise
  // fail the exact string match in removeModelFromProviders (misleading 404).
  const trimmedBaseUrl = typeof baseUrl === 'string' ? baseUrl.trim() : '';
  return {
    ...(key ? { key } : {}),
    authType: authType.trim(),
    modelId: modelId.trim(),
    ...(trimmedBaseUrl ? { baseUrl: trimmedBaseUrl } : {}),
  };
}

/**
 * Removes a configured model from `modelProviders` in the scope that owns the
 * effective model-provider config. When the removed model was the active
 * selection, `model.name`/`model.baseUrl` are cleared in the same write so the
 * runtime doesn't keep pointing at a model that no longer exists.
 */
export function registerWorkspaceModelsRoutes(
  app: Application,
  deps: WorkspaceModelsRouteDeps,
): void {
  const {
    boundWorkspace,
    mutate,
    safeBody,
    persistSettings,
    broadcastSettingsChanged,
    parseAndValidateClientId,
  } = deps;

  const resolveRuntimeEnv = (
    runtime: WorkspaceRuntime,
  ): Readonly<Record<string, string | undefined>> =>
    runtime.env.mode === 'parent-process'
      ? (runtime.env.effectiveEnv ?? deps.baseEnv ?? deps.env ?? {})
      : (runtime.env.effectiveEnv ?? {});

  const generationModels = async (
    res: Response,
    cwd: string,
    trusted: boolean | undefined,
    environment: Readonly<NodeJS.ProcessEnv>,
    assertOpen: () => void,
    scene: 'image' | 'video' = 'image',
  ) => {
    const controller = new AbortController();
    res.once('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    try {
      assertOpen();
      const session = new QwenSubscriptionSession();
      const identity = session.getIdentity();
      let modelCatalogWarning: string | undefined;
      let includeSubscription = true;
      if (identity) {
        try {
          const result = await session.getScenes(controller.signal);
          if (result.cached) modelCatalogWarning = SUBSCRIPTION_MODELS_CACHED;
        } catch (error) {
          controller.signal.throwIfAborted();
          if (
            error instanceof SubscriptionOAuthError &&
            (error.stage || !error.status || error.status < 500)
          ) {
            includeSubscription = false;
            modelCatalogWarning = subscriptionErrorMessage(error);
          } else {
            modelCatalogWarning = SUBSCRIPTION_MODELS_UNAVAILABLE;
          }
        }
      }
      assertOpen();
      if (session.getIdentity() !== identity) {
        includeSubscription = false;
        modelCatalogWarning = subscriptionErrorMessage(
          new SubscriptionOAuthError('session_changed', 401),
        );
      }
      const loaded = readSettingsSnapshot(cwd, {
        environment,
        workspaceTrusted: trusted !== false,
        tolerateUnsupportedVersion: true,
      });
      res.json({
        models:
          scene === 'video'
            ? listVideoModelConfigurations(
                loaded,
                includeSubscription && !!identity,
              )
            : listImageModelConfigurations(loaded, includeSubscription),
        ...(modelCatalogWarning ? { modelCatalogWarning } : {}),
      });
    } catch (error) {
      if (controller.signal.aborted || sendGenerationClosedError(res, error))
        return;
      res
        .status(
          error instanceof SubscriptionOAuthError ? (error.status ?? 401) : 500,
        )
        .json({
          error:
            error instanceof SubscriptionOAuthError
              ? subscriptionErrorMessage(error)
              : SUBSCRIPTION_MODELS_UNAVAILABLE,
        });
    }
  };
  app.get('/workspace/image-models', (_req, res) => {
    const assertOpen = deps.captureGenerationAssertion?.() ?? (() => {});
    return generationModels(
      res,
      boundWorkspace,
      deps.isWorkspaceTrusted?.(),
      deps.env ?? {},
      assertOpen,
    );
  });
  if (deps.workspaceRegistry) {
    app.get('/workspaces/:workspace/image-models', (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry!,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      return generationModels(
        res,
        runtime.workspaceCwd,
        runtime.trusted,
        resolveRuntimeEnv(runtime),
        () => runtime.generationGuard?.assertOpen(),
      );
    });
  }

  const listModels = async (
    res: Response,
    workspaceCwd: string,
    trusted: boolean | undefined,
    environment: Readonly<NodeJS.ProcessEnv>,
    assertOpen: () => void,
    routeLabel: string,
    scene: unknown,
  ) => {
    if (scene === 'video')
      return generationModels(
        res,
        workspaceCwd,
        trusted,
        environment,
        assertOpen,
        'video',
      );
    try {
      assertOpen();
      // Snapshot read, like the image-models sibling: it resolves ${VAR}
      // against the runtime's environment and never rewrites a corrupt
      // settings.json on a GET.
      const loaded = readSettingsSnapshot(workspaceCwd, {
        environment,
        workspaceTrusted: trusted !== false,
        tolerateUnsupportedVersion: true,
      });
      res.json({ models: listModelConfigurations(loaded) });
    } catch (error) {
      if (sendGenerationClosedError(res, error)) return;
      writeStderrLine(`qwen serve: ${routeLabel} failed`);
      res.status(500).json({ error: 'Unable to load model configurations' });
    }
  };
  app.get('/workspace/models', (req, res) => {
    const assertOpen = deps.captureGenerationAssertion?.() ?? (() => {});
    return listModels(
      res,
      boundWorkspace,
      deps.isWorkspaceTrusted?.(),
      deps.env ?? {},
      assertOpen,
      'GET /workspace/models',
      req.query['scene'],
    );
  });
  if (deps.workspaceRegistry) {
    app.get('/workspaces/:workspace/models', (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry!,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      return listModels(
        res,
        runtime.workspaceCwd,
        runtime.trusted,
        resolveRuntimeEnv(runtime),
        () => runtime.generationGuard?.assertOpen(),
        'GET /workspaces/:workspace/models',
        req.query['scene'],
      );
    });
  }

  interface ModelsMutationTarget {
    routeLabel: string;
    workspaceCwd: string;
    trusted: boolean | undefined;
    env: Readonly<Record<string, string | undefined>>;
    snapshotEnvironment?: Readonly<NodeJS.ProcessEnv>;
    assertGenerationOpen: () => void;
    parseClientId: (req: Request, res: Response) => string | undefined | null;
    runtime?: WorkspaceRuntime;
  }

  const emitSettingsChanged = (
    target: ModelsMutationTarget,
    key: string,
    value: unknown,
    scope: string,
    clientId: string | undefined,
  ) => {
    if (target.runtime) {
      broadcastSettingsChanged(key, value, scope, clientId, {
        bridge: target.runtime.bridge,
        workspaceCwd: target.runtime.workspaceCwd,
      });
    } else {
      broadcastSettingsChanged(key, value, scope, clientId);
    }
  };

  const shouldSyncRuntime = (
    target: ModelsMutationTarget,
    writeScope: SettingScope,
  ): boolean => {
    if (!target.runtime) return Boolean(deps.syncModelProvidersRuntime);
    if (writeScope === SettingScope.User && deps.syncModelProvidersRuntime) {
      return true;
    }
    return Boolean(target.runtime.workspaceService?.reloadModelProviders);
  };

  const syncRuntime = async (
    target: ModelsMutationTarget,
    writeScope: SettingScope,
    method: 'PATCH' | 'DELETE',
  ): Promise<ServeModelProviderRuntimeSyncResult | undefined> => {
    if (!target.runtime) {
      return deps.syncModelProvidersRuntime?.(writeScope, method);
    }
    if (writeScope === SettingScope.User && deps.syncModelProvidersRuntime) {
      return deps.syncModelProvidersRuntime(
        SettingScope.User,
        method,
        target.routeLabel,
      );
    }
    if (!target.runtime.workspaceService?.reloadModelProviders) {
      return undefined;
    }
    return target.runtime.workspaceService.reloadModelProviders({
      route: target.routeLabel,
      workspaceCwd: target.runtime.workspaceCwd,
    });
  };

  const loadMutableSettings = (target: ModelsMutationTarget) =>
    target.snapshotEnvironment !== undefined
      ? readSettingsSnapshot(target.workspaceCwd, {
          environment: target.snapshotEnvironment,
          workspaceTrusted: target.trusted !== false,
        })
      : loadSettings(target.workspaceCwd, {
          skipLoadEnvironment: true,
          skipWorkspaceSettings: target.trusted === false,
          workspaceTrusted: target.trusted,
        });

  const handlePatchModels = async (
    req: Request,
    res: Response,
    target: ModelsMutationTarget,
  ) => {
    const conflict = new Error(
      'Model configuration changed or is ambiguous. Reload and try again.',
    );
    try {
      target.assertGenerationOpen();
      const parsed = parseModelConfigurationPatch(safeBody(req), {
        allowPrivateBaseUrl: deps.allowPrivateAuthBaseUrl === true,
      });
      if (!parsed.ok) {
        res.status(400).json({ error: parsed.error, code: parsed.code });
        return;
      }
      const clientId = target.parseClientId(req, res);
      if (clientId === null) return;

      const loaded = loadMutableSettings(target);
      const plan = planModelConfigurationPatch(
        loaded,
        parsed.key,
        parsed.patch,
        { env: target.env },
      );
      if (!plan.ok) {
        res.status(plan.status).json({ error: plan.error, code: plan.code });
        return;
      }

      // A patch can carry writes for scopes other than the model's own (pref-
      // erence migration and active-selection baseUrl follow), so every scope
      // it touches must be compared, not just the owning one.
      const writtenScopes = [
        ...new Set(plan.writes.map((write) => write.scope)),
      ];
      // Compare each scope against the plan-time snapshot right before that
      // scope commits, so a concurrent write that lands after the initial
      // check but before a later scope's whole-record replacement is caught.
      const scopeSnapshots = new Map(
        writtenScopes.map((scope) => [
          scope,
          JSON.stringify(loaded.forScope(scope).originalSettings),
        ]),
      );
      const assertCanPersist = (commitScope?: SettingScope) => {
        target.assertGenerationOpen();
        const fresh = loadMutableSettings(target);
        const scopesToCheck = commitScope ? [commitScope] : writtenScopes;
        for (const scope of scopesToCheck) {
          if (
            JSON.stringify(fresh.forScope(scope).originalSettings) !==
            scopeSnapshots.get(scope)
          ) {
            throw conflict;
          }
        }
      };

      try {
        if (target.snapshotEnvironment !== undefined) {
          await persistSettings(
            target.workspaceCwd,
            plan.writes,
            assertCanPersist,
            target.snapshotEnvironment,
          );
        } else {
          await persistSettings(
            target.workspaceCwd,
            plan.writes,
            assertCanPersist,
          );
        }
      } catch (err) {
        if (
          err === conflict ||
          (err instanceof WorkspaceSettingsPartialPersistError &&
            err.committedWrites.length === 0 &&
            err.cause === conflict)
        ) {
          res.status(409).json({
            error: conflict.message,
            code: 'stale_or_ambiguous',
          });
          return;
        }
        if (
          err instanceof WorkspaceSettingsPartialPersistError &&
          err.committedWrites.length > 0
        ) {
          if (sendGenerationClosedError(res, err.cause)) return;
          target.assertGenerationOpen();
          for (const write of err.committedWrites) {
            try {
              emitSettingsChanged(
                target,
                write.key,
                write.key === 'modelProviders' ? undefined : write.value,
                scopeToWire(write.scope),
                clientId,
              );
            } catch {
              writeStderrLine(
                'qwen serve: model configuration broadcast failed',
              );
            }
          }
          const providerWrite = err.committedWrites.find(
            (write) => write.key === 'modelProviders',
          );
          if (providerWrite) {
            const syncScope = err.committedWrites.some(
              (write) => write.scope === SettingScope.User,
            )
              ? SettingScope.User
              : providerWrite.scope;
            if (shouldSyncRuntime(target, syncScope)) {
              try {
                await syncRuntime(target, syncScope, 'PATCH');
              } catch (syncError) {
                if (sendGenerationClosedError(res, syncError)) return;
                writeStderrLine(
                  `qwen serve: ${target.routeLabel} runtime sync failed after partial persistence`,
                );
              }
              target.assertGenerationOpen();
            }
          }
          writeStderrLine(`qwen serve: ${target.routeLabel} failed`);
          res.status(500).json({
            error: 'Model configuration update only partially persisted',
            code: 'partial_persist_error',
            committedKeys: err.committedWrites.map((write) => write.key),
          });
          return;
        }
        throw err;
      }

      target.assertGenerationOpen();
      for (const write of plan.writes) {
        try {
          emitSettingsChanged(
            target,
            write.key,
            write.key === 'modelProviders' ? undefined : write.value,
            scopeToWire(write.scope),
            clientId,
          );
        } catch {
          writeStderrLine('qwen serve: model configuration broadcast failed');
        }
      }
      let runtimeSync: ServeModelProviderRuntimeSyncResult | undefined;
      // Preference migration and the active-selection follow can write the User
      // scope for a workspace-owned model, so reload must fan out like DELETE's
      // or sibling workspaces keep serving the old route.
      const syncScope = plan.writes.some(
        (write) => write.scope === SettingScope.User,
      )
        ? SettingScope.User
        : plan.settingScope;
      if (shouldSyncRuntime(target, syncScope)) {
        try {
          runtimeSync = await syncRuntime(target, syncScope, 'PATCH');
        } catch (error) {
          if (sendGenerationClosedError(res, error)) return;
          runtimeSync = { status: 'failed' };
        }
      }
      target.assertGenerationOpen();
      res.json({
        updated: true,
        key: plan.nextKey,
        requiresRestart: true,
        ...(runtimeSync ? { runtimeSync } : {}),
      });
    } catch (error) {
      const cause =
        error instanceof WorkspaceSettingsPartialPersistError
          ? error.cause
          : error;
      if (sendGenerationClosedError(res, cause)) return;
      writeStderrLine(`qwen serve: ${target.routeLabel} failed`);
      res.status(500).json({ error: 'Unable to update model configuration' });
    }
  };

  app.patch('/workspace/models', mutate({ strict: true }), async (req, res) => {
    const assertGenerationOpen =
      deps.captureGenerationAssertion?.() ?? (() => {});
    await handlePatchModels(req, res, {
      routeLabel: 'PATCH /workspace/models',
      workspaceCwd: boundWorkspace,
      trusted: deps.isWorkspaceTrusted?.(),
      env: deps.env ?? {},
      assertGenerationOpen,
      parseClientId: parseAndValidateClientId,
    });
  });

  if (deps.workspaceRegistry) {
    app.patch(
      '/workspaces/:workspace/models',
      mutate({ strict: true }),
      async (req, res) => {
        const runtime = resolveWorkspaceRuntimeFromParam(
          deps.workspaceRegistry!,
          req,
          res,
        );
        if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
        const env = resolveRuntimeEnv(runtime);
        await handlePatchModels(req, res, {
          routeLabel: 'PATCH /workspaces/:workspace/models',
          workspaceCwd: runtime.workspaceCwd,
          trusted: runtime.trusted,
          env,
          snapshotEnvironment: env,
          assertGenerationOpen: () => runtime.generationGuard?.assertOpen(),
          parseClientId: (request, response) =>
            parseAndValidateWorkspaceClientId(
              request,
              response,
              runtime.bridge,
            ),
          runtime,
        });
      },
    );
  }

  const handleTestModelConnection = async (
    req: Request,
    res: Response,
    target: {
      routeLabel: string;
      workspaceCwd: string;
      trusted: boolean | undefined;
      env: Readonly<Record<string, string | undefined>>;
      assertGenerationOpen: () => void;
    },
  ) => {
    try {
      target.assertGenerationOpen();
      const body = safeBody(req);
      const key = body['key'];
      if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) {
        res
          .status(400)
          .json({ error: 'Invalid model key', code: 'invalid_key' });
        return;
      }
      const loaded = readSettingsSnapshot(target.workspaceCwd, {
        environment: target.env,
        workspaceTrusted: target.trusted !== false,
        tolerateUnsupportedVersion: true,
      });
      const controller = new AbortController();
      res.once('close', () => {
        if (!res.writableEnded) controller.abort();
      });
      const probe =
        deps.probeModelConnection ?? probeModelConfigurationConnection;
      const result = await probe(loaded, key, {
        env: target.env,
        allowPrivateBaseUrl: deps.allowPrivateAuthBaseUrl === true,
        signal: controller.signal,
      });
      target.assertGenerationOpen();
      if (controller.signal.aborted || res.writableEnded) return;
      if (!result) {
        res.status(404).json({
          error: 'Model configuration not found',
          code: 'model_not_found',
        });
        return;
      }
      res.json(result);
    } catch (error) {
      if (sendGenerationClosedError(res, error)) return;
      writeStderrLine(`qwen serve: ${target.routeLabel} failed`);
      res.status(500).json({ error: 'Unable to test model connection' });
    }
  };

  app.post(
    '/workspace/models/test',
    mutate({ strict: true }),
    async (req, res) => {
      const assertGenerationOpen =
        deps.captureGenerationAssertion?.() ?? (() => {});
      await handleTestModelConnection(req, res, {
        routeLabel: 'POST /workspace/models/test',
        workspaceCwd: boundWorkspace,
        trusted: deps.isWorkspaceTrusted?.(),
        env: deps.env ?? {},
        assertGenerationOpen,
      });
    },
  );

  if (deps.workspaceRegistry) {
    app.post(
      '/workspaces/:workspace/models/test',
      mutate({ strict: true }),
      async (req, res) => {
        const runtime = resolveWorkspaceRuntimeFromParam(
          deps.workspaceRegistry!,
          req,
          res,
        );
        if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
        const env = resolveRuntimeEnv(runtime);
        await handleTestModelConnection(req, res, {
          routeLabel: 'POST /workspaces/:workspace/models/test',
          workspaceCwd: runtime.workspaceCwd,
          trusted: runtime.trusted,
          env,
          assertGenerationOpen: () => runtime.generationGuard?.assertOpen(),
        });
      },
    );
  }

  const handleDeleteModels = async (
    req: Request,
    res: Response,
    target: ModelsMutationTarget,
  ) => {
    const { assertGenerationOpen } = target;
    try {
      assertGenerationOpen();
    } catch {
      res.set('Retry-After', '1');
      res.status(503).json({
        error: 'Workspace runtime is not active.',
        code: 'workspace_runtime_unavailable',
      });
      return;
    }
    const parsed = parseTarget(safeBody(req));
    if ('error' in parsed) {
      res.status(400).json({ error: parsed.error, code: parsed.code });
      return;
    }

    const clientId = target.parseClientId(req, res);
    if (clientId === null) return;

    const broadcastWrite = (write: WorkspaceSettingsWrite) => {
      try {
        emitSettingsChanged(
          target,
          write.key,
          write.value,
          scopeToWire(write.scope),
          clientId,
        );
      } catch (err) {
        writeStderrLine(
          `qwen serve: ${target.routeLabel} broadcast error (key=${write.key}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    };

    const conflict = new Error('Model settings changed. Reload and try again.');
    let writes: WorkspaceSettingsWrite[];
    let clearedActiveModel = false;
    try {
      const loaded = loadMutableSettings(target);
      const configuration = parsed.key
        ? findModelConfiguration(loaded, parsed.key)
        : findModelConfigurationForDeletion(loaded, parsed);
      if (
        configuration === 'ambiguous' ||
        (parsed.key && !configuration) ||
        (configuration && configuration.authType !== parsed.authType)
      ) {
        res.status(409).json({
          error:
            'Model configuration changed or is ambiguous. Reload and try again.',
        });
        return;
      }
      if (!configuration) {
        res.status(404).json({
          error: 'Model not found in configured providers',
          code: 'model_not_found',
        });
        return;
      }
      const scope = configuration.scope;
      const modelProviders =
        loaded.forScope(scope).originalSettings.modelProviders ?? {};
      const resolvedProviders =
        loaded.forScope(scope).settings.modelProviders ?? {};
      const removedBaseUrl = configuration.model.baseUrl;
      const next = { ...modelProviders };
      const remainingProviders = { ...loaded.merged.modelProviders };
      next[configuration.provider] = modelProviders[
        configuration.provider
      ]!.filter((_, index) => index !== configuration.index);
      remainingProviders[configuration.provider] = resolvedProviders[
        configuration.provider
      ]!.filter((_, index) => index !== configuration.index);
      const removedModelId = configuration.model.id;
      const seenRoutes = new Set<string>();
      const remaining = Object.entries(remainingProviders).flatMap(
        ([provider, models]) => {
          if (!Array.isArray(models)) return [];
          return models.flatMap((model) => {
            if (model?.id !== removedModelId) return [];
            const authType = tryResolveModelProtocol(
              provider,
              model,
              loaded.merged.providerProtocol,
            );
            if (!authType || authType === 'qwen-oauth') return [];
            const route = JSON.stringify([authType, model.baseUrl ?? '']);
            if (seenRoutes.has(route)) return [];
            seenRoutes.add(route);
            return [{ model, authType }];
          });
        },
      );

      writes = [{ scope, key: 'modelProviders', value: next }];

      const activeTarget: RemoveModelTarget = {
        authType: parsed.authType,
        modelId: removedModelId,
        ...(removedBaseUrl ? { baseUrl: removedBaseUrl } : {}),
      };
      const isOpenAiFamily = (authType: string | undefined): boolean =>
        authType === AuthType.USE_OPENAI ||
        authType === AuthType.USE_OPENAI_RESPONSES;
      // A User selection must also work outside this workspace. Resolve it
      // without Workspace overrides, using the same settings merge policies.
      const userSettings = new LoadedSettings(
        loaded.system,
        loaded.systemDefaults,
        loaded.user,
        { ...loaded.workspace, settings: {}, originalSettings: {} },
        false,
        new Set(),
      ).merged;
      let workspaceSelectionSurvives = false;
      for (const activeScope of getWritableScopes(loaded)) {
        const settings =
          activeScope === SettingScope.User ? userSettings : loaded.merged;
        const scopeModel = loaded.forScope(activeScope).settings.model;
        const validProviders = Object.fromEntries(
          Object.entries(settings.modelProviders ?? {}).map(
            ([providerId, models]) => [
              providerId,
              Array.isArray(models)
                ? models.filter(
                    (model) =>
                      tryResolveModelProtocol(
                        providerId,
                        model,
                        settings.providerProtocol,
                      ) !== undefined,
                  )
                : models,
            ],
          ),
        );
        const selectionEnv =
          activeScope === SettingScope.User
            ? buildRuntimeEnvironment(
                userSettings,
                os.homedir(),
                deps.baseEnv ?? {},
                false,
              ).effectiveEnv
            : target.env;
        const selectedAuthType =
          settings.security?.auth?.selectedType ??
          getAuthTypeFromEnv(selectionEnv);
        const activeSelection = selectedAuthType
          ? resolveCliGenerationConfig({
              argv: {},
              settings: { ...settings, modelProviders: validProviders },
              selectedAuthType,
              env: selectionEnv,
            })
          : undefined;
        const activeAuthType = activeSelection?.authType;
        const providersAfterRemoval = { ...settings.modelProviders };
        if (scope === SettingScope.User || activeScope === scope) {
          providersAfterRemoval[configuration.provider] =
            remainingProviders[configuration.provider];
        }
        // Match the registry's first-wins route before checking its purpose.
        // A later conversation alias cannot override an earlier service model.
        const survivor = Object.entries(providersAfterRemoval)
          .flatMap(([providerId, models]) =>
            Array.isArray(models)
              ? models.map((model) => ({ providerId, model }))
              : [],
          )
          .find(
            ({ providerId, model }) =>
              model?.id === settings.model?.name &&
              tryResolveModelProtocol(
                providerId,
                model,
                settings.providerProtocol,
              ) === (activeAuthType ?? parsed.authType) &&
              (model.baseUrl ?? null) ===
                (activeSelection
                  ? activeSelection.registryBaseUrl
                  : (removedBaseUrl ?? null)),
          )?.model;
        const selectionAffected =
          !survivor || !isConversationModelConfiguration(survivor);
        const selectionMatches = isActiveModelSelection(
          settings.model?.name,
          settings.model?.baseUrl,
          activeTarget,
          isOpenAiFamily(activeAuthType) ? undefined : activeAuthType,
        );
        if (activeScope === SettingScope.Workspace) {
          workspaceSelectionSurvives = !selectionAffected || !selectionMatches;
          clearedActiveModel = !workspaceSelectionSurvives;
        } else if (!loaded.isTrusted) {
          clearedActiveModel = selectionAffected && selectionMatches;
        }
        if (
          selectionAffected &&
          isActiveModelSelection(
            scopeModel?.name,
            scopeModel?.baseUrl,
            activeTarget,
            isOpenAiFamily(activeAuthType) ? undefined : activeAuthType,
          )
        ) {
          writes.push({ scope: activeScope, key: 'model.name', value: '' });
          writes.push({
            scope: activeScope,
            key: 'model.baseUrl',
            value: '',
          });
        }
      }

      // Decide the Workspace `model` pair once, after both scope views are
      // known. `model` deep-merges field-wise, so a per-field decision could
      // pair a copied field with one the workspace already owns; only touch
      // the pair when the workspace owns neither half, and always write both
      // keys together (an omitted key cannot override a lower scope on merge).
      const workspaceModel = loaded.workspace.settings.model;
      if (
        loaded.isTrusted &&
        workspaceModel?.name === undefined &&
        workspaceModel?.baseUrl === undefined
      ) {
        const nameCleared = writes.some((write) => write.key === 'model.name');
        const userCleared = writes.some(
          (write) =>
            write.scope === SettingScope.User && write.key === 'model.name',
        );
        if (!workspaceSelectionSurvives && !nameCleared) {
          // The workspace's inherited selection lost its route here (e.g. the
          // workspace-owned provider list replaced the User's on merge) while
          // the User view still resolves, so no scope tombstoned it above.
          // Tombstone it in Workspace scope; an ordinary User-only delete
          // never reaches this branch because its User tombstone counts.
          writes.push({
            scope: SettingScope.Workspace,
            key: 'model.name',
            value: '',
          });
          writes.push({
            scope: SettingScope.Workspace,
            key: 'model.baseUrl',
            value: '',
          });
        } else if (workspaceSelectionSurvives && userCleared) {
          // Pin inherited fields before clearing their User source; the
          // Workspace auth override may still have a valid route for them.
          // Never copy a credential-bearing URL out of the user's private
          // settings into the shareable workspace file — a '' tombstone only
          // costs the endpoint disambiguator. A public URL must stay
          // byte-identical: the runtime disambiguates by exact compare.
          const inheritedBaseUrl = loaded.merged.model?.baseUrl ?? '';
          writes.push({
            scope: SettingScope.Workspace,
            key: 'model.name',
            value: loaded.merged.model?.name ?? '',
          });
          writes.push({
            scope: SettingScope.Workspace,
            key: 'model.baseUrl',
            value:
              sanitizeProviderBaseUrl(inheritedBaseUrl) === inheritedBaseUrl
                ? inheritedBaseUrl
                : '',
          });
        }
      }

      // Drop the deleted model from modelFallbacks so it doesn't linger as a
      // dangling fallback reference the runtime/UI would show as unavailable.
      // Fallbacks store bare model ids, so only scrub when no other provider
      // still configures a model with the same id (else the fallback may have
      // been intended for that other provider's variant). `modelFallbacks` is
      // scoped independently of `modelProviders`, so resolve and rewrite it in
      // its own owning scope.
      const stillConfigured = remaining.length > 0;
      for (const selectionScope of getWritableScopes(loaded)) {
        const settings = loaded.forScope(selectionScope).settings;
        if (
          typeof settings.voiceModel === 'string' &&
          settings.voiceModel.trim() === removedModelId &&
          !stillConfigured
        ) {
          writes.push({
            scope: selectionScope,
            key: 'voiceModel',
            value: '',
          });
        }
        for (const key of [
          'voiceModel',
          'imageModel',
          'videoModel',
          'advisorModel',
          'visionModel',
          'fastModel',
          'compactionModel',
        ] as const) {
          // A workspace override cannot invalidate the user's video route elsewhere.
          if (
            key === 'videoModel' &&
            scope === SettingScope.Workspace &&
            selectionScope === SettingScope.User
          )
            continue;
          const value = settings[key];
          if (typeof value !== 'string' || !value) continue;
          const separator = value.indexOf('\0');
          let selector: ReturnType<typeof resolveModelId>;
          try {
            selector = resolveModelId(
              separator < 0 ? value : value.slice(0, separator),
            );
          } catch {
            continue;
          }
          const endpoint =
            separator < 0 ? undefined : value.slice(separator + 1);
          if (
            key === 'voiceModel' &&
            !selector?.authType &&
            endpoint === undefined
          )
            continue;
          if (
            selector?.modelId === removedModelId &&
            (!selector.authType || selector.authType === parsed.authType) &&
            (endpoint === undefined || endpoint === (removedBaseUrl ?? '')) &&
            !remaining.some(
              ({ model, authType }) =>
                (!selector.authType || authType === selector.authType) &&
                (endpoint === undefined ||
                  endpoint === (model.baseUrl ?? '')) &&
                (key === 'videoModel'
                  ? model.videoOnly === true
                  : model.videoOnly
                    ? false
                    : key === 'voiceModel'
                      ? true
                      : key === 'imageModel'
                        ? isImageModelConfiguration(model, authType)
                        : key === 'fastModel'
                          ? !model.imageOnly &&
                            !model.voiceOnly &&
                            !model.realtimeOnly &&
                            !model.visionOnly
                          : key === 'visionModel'
                            ? !model.imageOnly &&
                              !model.voiceOnly &&
                              !model.realtimeOnly &&
                              !model.fastOnly
                            : isConversationModelConfiguration(model)),
            )
          ) {
            writes.push({ scope: selectionScope, key, value: '' });
          }
        }
      }
      const fallbacksScope = getOwnKeyScope(loaded, 'modelFallbacks');
      const fallbacks = fallbacksScope
        ? loaded.forScope(fallbacksScope).settings.modelFallbacks
        : undefined;
      if (
        !stillConfigured &&
        fallbacksScope &&
        typeof fallbacks === 'string' &&
        fallbacks.length > 0
      ) {
        const original = fallbacks
          .split(',')
          .map((entry) => entry.trim())
          .filter(Boolean);
        const kept = original.filter((id) => id !== removedModelId);
        if (kept.length !== original.length) {
          writes.push({
            scope: fallbacksScope,
            key: 'modelFallbacks',
            value: kept.join(','),
          });
        }
      }

      const snapshots = getWritableScopes(loaded).map((scope) => ({
        scope,
        value: JSON.stringify(loaded.forScope(scope).originalSettings),
      }));
      let checked = false;
      const assertCanPersist = () => {
        assertGenerationOpen();
        if (checked) return;
        // The writer calls this inside its settings lock, before any scope commits.
        const fresh = loadMutableSettings(target);
        if (
          snapshots.some(
            ({ scope, value }) =>
              JSON.stringify(fresh.forScope(scope).originalSettings) !== value,
          )
        )
          throw conflict;
        checked = true;
      };
      try {
        if (target.snapshotEnvironment !== undefined) {
          await persistSettings(
            target.workspaceCwd,
            writes,
            assertCanPersist,
            target.snapshotEnvironment,
          );
        } else {
          await persistSettings(target.workspaceCwd, writes, assertCanPersist);
        }
      } catch (err) {
        // A multi-key write can fail after committing some keys — surface the
        // committed ones to live clients before reporting the failure.
        if (err instanceof WorkspaceSettingsPartialPersistError) {
          assertGenerationOpen();
          for (const write of err.committedWrites) broadcastWrite(write);
        }
        throw err;
      }
    } catch (err) {
      const cause =
        err instanceof WorkspaceSettingsPartialPersistError ? err.cause : err;
      if (
        err === conflict ||
        (err instanceof WorkspaceSettingsPartialPersistError &&
          err.committedWrites.length === 0 &&
          cause === conflict)
      ) {
        res.status(409).json({ error: conflict.message });
        return;
      }
      if (sendGenerationClosedError(res, cause)) return;
      writeStderrLine(
        `qwen serve: ${target.routeLabel} error (authType=${parsed.authType}, modelId=${parsed.modelId}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      // On a partial persist, tell the caller which keys committed so it can
      // reconcile (e.g. modelProviders removed but model.name not cleared).
      if (err instanceof WorkspaceSettingsPartialPersistError) {
        const providerWrite = err.committedWrites.find(
          (write) => write.key === 'modelProviders',
        );
        if (providerWrite) {
          const syncScope = err.committedWrites.some(
            (write) => write.scope === SettingScope.User,
          )
            ? SettingScope.User
            : providerWrite.scope;
          if (shouldSyncRuntime(target, syncScope)) {
            try {
              await syncRuntime(target, syncScope, 'DELETE');
            } catch (syncError) {
              if (sendGenerationClosedError(res, syncError)) return;
              writeStderrLine(
                `qwen serve: ${target.routeLabel} runtime sync failed after partial persistence`,
              );
            }
            try {
              assertGenerationOpen();
            } catch (generationError) {
              if (sendGenerationClosedError(res, generationError)) return;
              throw generationError;
            }
          }
        }
        res.status(500).json({
          error: 'Model removal only partially persisted',
          code: 'partial_persist_error',
          committedKeys: err.committedWrites.map((write) => write.key),
        });
        return;
      }
      res.status(500).json({
        error: 'Failed to remove model',
        code: 'internal_error',
      });
      return;
    }

    try {
      assertGenerationOpen();
    } catch (err) {
      if (sendGenerationClosedError(res, err)) return;
      throw err;
    }
    for (const write of writes) broadcastWrite(write);
    let runtimeSync: ServeModelProviderRuntimeSyncResult | undefined;
    const syncScope = writes.some((write) => write.scope === SettingScope.User)
      ? SettingScope.User
      : writes[0]!.scope;
    if (shouldSyncRuntime(target, syncScope)) {
      try {
        runtimeSync = await syncRuntime(target, syncScope, 'DELETE');
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        writeStderrLine(
          `qwen serve: ${target.routeLabel} runtime sync failed after persistence`,
        );
        runtimeSync = { status: 'failed' };
      }
      try {
        assertGenerationOpen();
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        throw err;
      }
    }

    // Surface restart-required so the UI can prompt (e.g. modelFallbacks).
    const requiresRestart = writes.some(
      (w) => getSettingDefinition(w.key)?.requiresRestart === true,
    );
    res.status(200).json({
      removed: true,
      clearedActiveModel,
      requiresRestart,
      ...(runtimeSync ? { runtimeSync } : {}),
    });
  };

  app.delete(
    '/workspace/models',
    mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const assertGenerationOpen =
        deps.captureGenerationAssertion?.() ?? (() => {});
      await handleDeleteModels(req, res, {
        routeLabel: 'DELETE /workspace/models',
        workspaceCwd: boundWorkspace,
        trusted: deps.isWorkspaceTrusted?.(),
        env: deps.env ?? {},
        assertGenerationOpen,
        parseClientId: parseAndValidateClientId,
      });
    },
  );

  if (deps.workspaceRegistry) {
    app.delete(
      '/workspaces/:workspace/models',
      mutate({ strict: true }),
      async (req: Request, res: Response) => {
        const runtime = resolveWorkspaceRuntimeFromParam(
          deps.workspaceRegistry!,
          req,
          res,
        );
        if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
        const env = resolveRuntimeEnv(runtime);
        await handleDeleteModels(req, res, {
          routeLabel: 'DELETE /workspaces/:workspace/models',
          workspaceCwd: runtime.workspaceCwd,
          trusted: runtime.trusted,
          env,
          snapshotEnvironment: env,
          assertGenerationOpen: () => runtime.generationGuard?.assertOpen(),
          parseClientId: (request, response) =>
            parseAndValidateWorkspaceClientId(
              request,
              response,
              runtime.bridge,
            ),
          runtime,
        });
      },
    );
  }
}
