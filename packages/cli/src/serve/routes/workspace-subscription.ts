/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { homedir } from 'node:os';
import type { Application, RequestHandler } from 'express';
import { QwenSubscriptionSession } from '@qwen-code/qwen-code-core/qwen/subscription-session.js';
import { SubscriptionOAuthError } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';
import { QWEN_SUBSCRIPTION_BASE_URL } from '@qwen-code/qwen-code-core/qwen/oauth-config.js';
import {
  selectSubscriptionModel,
  SubscriptionModelSelectionError,
  SUBSCRIPTION_MODELS_UNAVAILABLE,
} from '@qwen-code/qwen-code-core/qwen/subscription-models.js';
import { ModelRegistry } from '@qwen-code/qwen-code-core/models/modelRegistry.js';
import {
  getSubscriptionModelConfig,
  buildSubscriptionModelProviders,
} from '@qwen-code/serve/support/config/subscription-model-persistence.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import {
  SettingScope,
  loadSettings,
  type LoadedSettings,
} from '@qwen-code/settings/config/settings.js';
import { getPersistScopeForModelSelection } from '@qwen-code/settings/config/modelProvidersScope.js';
import { writeStderrLine } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import type { SendBridgeError } from '../server/error-response.js';
import {
  createBuildWorkspaceCtx,
  parseAndValidateWorkspaceClientId,
} from '../server/request-helpers.js';
import {
  isGenerationClosedError,
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
} from '../workspace-route-runtime.js';
import type { ServeModelProviderRuntimeSyncResult } from '../types.js';
import {
  WorkspaceGenerationClosedError,
  type WorkspaceRegistry,
} from '../workspace-registry.js';
import type { WorkspaceSettingsWrites } from '../workspace-service/types.js';

class SubscriptionActivationPolicyError extends Error {}

function assertSubscriptionPolicy(settings: LoadedSettings): void {
  const enforced = settings.merged.security?.auth?.enforcedType;
  if (enforced && enforced !== AuthType.QWEN_SUBSCRIPTION) {
    throw new SubscriptionActivationPolicyError(
      'Authentication is restricted by policy.',
    );
  }
}

// Account credentials are global; model selection belongs to the resolved runtime.
export function registerWorkspaceSubscriptionRoutes(
  app: Application,
  deps: {
    workspaceRegistry: WorkspaceRegistry;
    qwenCodeVersion?: string;
    mutate: (opts?: { strict?: boolean }) => RequestHandler;
    persistSettings?: (
      workspace: string,
      writes: WorkspaceSettingsWrites,
      assertGenerationOpen?: () => void,
    ) => Promise<void>;
    syncModelProvidersRuntime: (
      route: string,
      scope: SettingScope,
    ) => Promise<ServeModelProviderRuntimeSyncResult>;
    sendBridgeError: SendBridgeError;
  },
): void {
  const activate =
    (route: string, workspace: boolean): RequestHandler =>
    async (req, res) => {
      const runtime = workspace
        ? resolveWorkspaceRuntimeFromParam(deps.workspaceRegistry, req, res)
        : undefined;
      if (
        workspace &&
        (!runtime || !requireTrustedWorkspaceRuntime(runtime, res))
      )
        return;
      const requestedScope = req.body?.settingsScope;
      const useUserScope = runtime && requestedScope === 'user';
      const primary =
        requestedScope === 'provider'
          ? deps.workspaceRegistry.primaryEntry
          : undefined;
      const primaryGuard =
        primary?.state === 'active' ? primary.current?.guard : undefined;
      const { persistSettings } = deps;
      const shouldPersist = Boolean(runtime || primary);
      if (shouldPersist && !persistSettings) {
        res.status(501).json({ code: 'not_implemented' });
        return;
      }
      const clientId = runtime
        ? parseAndValidateWorkspaceClientId(req, res, runtime.bridge)
        : undefined;
      if (clientId === null) return;
      const controller = new AbortController();
      const disconnect = () => {
        if (!res.writableEnded) controller.abort();
      };
      res.on('close', disconnect);
      const assertActive = () => {
        controller.signal.throwIfAborted();
        runtime?.generationGuard?.assertOpen();
        if (primary && !primaryGuard)
          throw new WorkspaceGenerationClosedError();
        primaryGuard?.assertOpen();
      };
      const activationCwd = runtime?.workspaceCwd ?? homedir();
      const saveCwd = primary?.workspaceCwd ?? activationCwd;
      const loadPolicySettings = (workspaceCwd?: string) =>
        loadSettings(workspaceCwd ?? homedir(), {
          skipLoadEnvironment: true,
          skipWorkspaceSettings: workspaceCwd === undefined,
          workspaceTrusted: true,
          preserveInvalidWorkspaceSettings: true,
        });
      try {
        assertActive();
        const settings = loadPolicySettings(runtime?.workspaceCwd);
        if (
          runtime &&
          !settings.workspaceSettingsActive &&
          !useUserScope &&
          !primary
        ) {
          res.status(409).json({
            code: 'workspace_settings_unavailable',
            message: 'Open a project folder to activate Qwen Subscription.',
          });
          return;
        }
        assertSubscriptionPolicy(settings);
        const session = new QwenSubscriptionSession();
        const info = await session.getUserInfo(controller.signal);
        assertActive();
        if (
          !info ||
          !['plus', 'pro'].includes(info.member_type.toLowerCase())
        ) {
          res.status(403).json({ code: 'subscription_required' });
          return;
        }
        const { models, modelMetadata } = await session.getModels(
          controller.signal,
          deps.qwenCodeVersion,
        );
        assertActive();
        const modelId = selectSubscriptionModel(models);
        let savedScope: SettingScope | undefined;
        if (shouldPersist && persistSettings) {
          await persistSettings(
            saveCwd,
            (fresh) => {
              const scope = useUserScope
                ? SettingScope.User
                : primary
                  ? getPersistScopeForModelSelection(fresh)
                  : SettingScope.Workspace;
              if (scope === SettingScope.User || !runtime) {
                assertSubscriptionPolicy(loadPolicySettings());
              }
              if (
                scope === SettingScope.Workspace ||
                runtime?.workspaceCwd === saveCwd
              ) {
                assertSubscriptionPolicy(fresh);
              }
              if (runtime && runtime.workspaceCwd !== saveCwd) {
                assertSubscriptionPolicy(
                  loadPolicySettings(runtime.workspaceCwd),
                );
              }
              const registry = new ModelRegistry(
                fresh.merged.modelProviders,
                fresh.merged.providerProtocol,
              );
              registry.setSubscriptionModels(models, modelMetadata);
              const selected = registry
                .getModelsForAuthType(AuthType.QWEN_SUBSCRIPTION)
                .find((model) => model.id === modelId)!;
              const modelConfig = getSubscriptionModelConfig(selected)!;
              savedScope = scope;
              return [
                {
                  scope,
                  key: 'security.auth.selectedType',
                  value: AuthType.QWEN_SUBSCRIPTION,
                },
                { scope, key: 'model.name', value: modelId },
                {
                  scope,
                  key: 'model.baseUrl',
                  value: QWEN_SUBSCRIPTION_BASE_URL,
                },
                {
                  scope,
                  key: `modelProviders.${AuthType.QWEN_SUBSCRIPTION}`,
                  value: buildSubscriptionModelProviders(
                    fresh,
                    modelConfig,
                    scope,
                  ),
                },
              ];
            },
            assertActive,
          );
          assertActive();
        }
        let runtimeSync: ServeModelProviderRuntimeSyncResult | undefined;
        if (primary && savedScope !== undefined) {
          try {
            runtimeSync = await deps.syncModelProvidersRuntime(
              route,
              savedScope,
            );
          } catch (error) {
            assertActive();
            if (isGenerationClosedError(error)) throw error;
            writeStderrLine(
              `qwen serve: ${route} runtime sync failed after persistence`,
            );
            runtimeSync = { status: 'failed' };
          }
        } else if (runtime) {
          const { workspaceCwd, workspaceService } = runtime;
          runtimeSync = await workspaceService.reloadModelProviders(
            createBuildWorkspaceCtx(workspaceCwd)(route, clientId),
          );
        }
        assertActive();
        res.status(200).json({
          ...(runtime ? { authType: AuthType.QWEN_SUBSCRIPTION } : {}),
          modelId,
          ...(runtimeSync ? { runtimeSync } : {}),
        });
      } catch (error) {
        if (
          !res.destroyed &&
          error instanceof SubscriptionActivationPolicyError
        ) {
          res
            .status(403)
            .json({ code: 'auth_type_enforced', message: error.message });
          return;
        }
        if (!res.destroyed && error instanceof SubscriptionOAuthError) {
          if (error.retryAfterMs)
            res.setHeader('Retry-After', Math.ceil(error.retryAfterMs / 1000));
          res
            .status(error.status && error.status >= 400 ? error.status : 502)
            .json({
              code: error.code,
              message:
                error.status && error.status >= 400
                  ? error.description
                  : undefined,
              errorStage: error.stage ?? 'models',
              errorStatus: error.status,
              retryAfterMs: error.retryAfterMs,
            });
          return;
        }
        if (
          !res.destroyed &&
          error instanceof SubscriptionModelSelectionError
        ) {
          res.status(409).json({
            code: 'subscription_model_unavailable',
          });
          return;
        }
        if (
          !res.destroyed &&
          error instanceof Error &&
          error.message.includes(SUBSCRIPTION_MODELS_UNAVAILABLE)
        ) {
          res.status(502).json({ code: 'subscription_models_unavailable' });
          return;
        }
        if (!res.destroyed) deps.sendBridgeError(res, error, { route });
      } finally {
        res.off('close', disconnect);
      }
    };
  app.post(
    '/auth/subscription/model',
    deps.mutate({ strict: true }),
    activate('POST /auth/subscription/model', false),
  );
  app.post(
    '/workspaces/:workspace/auth/subscription',
    deps.mutate({ strict: true }),
    activate('POST /workspaces/:workspace/auth/subscription', true),
  );
}
