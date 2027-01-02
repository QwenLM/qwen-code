/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { AppPlugin } from '@qwen-code/cli';
import type { AcpServer, AcpServerParams } from '@qwen-code/cli/acp';
import {
  AcpAppFramework,
  getSettingsResolveOptions,
  loadCliConfig,
} from '@qwen-code/cli/framework';
import type {
  Config,
  ModelProvider,
  ModelTransport,
  PluginManager,
  PluginManagerHost,
} from '@qwen-code/core';
import { withEnvOpenAIProviders } from '../framework-factory.js';
import { createQwenPluginManager } from '../legacy-extensions-plugin-manager.js';
import { withHistoryOwners } from '../legacy-transcript/history-owner.js';
import { withQwenModelTransports } from '../transport/qwen-chat-completions-transport.js';
import {
  PRIVATE_PARENT_CAPABILITY_ENV,
  TOOL_GUARD_ENV,
  TOOL_GUARD_PROVIDER_ENV,
  TOOL_GUARD_REQUIRED_VALUE,
} from './daemon-protocol.js';
import { DaemonHookRunner } from './daemon-hook-runner.js';
import { DaemonSessionAccessPlugin } from './daemon-session-access.js';
import { DaemonSkillHookTrustPlugin } from './daemon-skill-hook-trust.js';
import { DaemonSubSessionsPlugin } from './daemon-sub-sessions.js';
import { DaemonToolGuardPlugin } from './daemon-tool-guard.js';
import { QwenAcpServer } from './qwen-acp-server.js';
import { wrapConnectionWithUpdateMeta } from './update-meta.js';

export class QwenAcpAppFramework extends AcpAppFramework {
  // Read here, before the framework starts MCP servers and hooks that would
  // otherwise inherit these variables.
  private readonly parentCapability = takeEnv(PRIVATE_PARENT_CAPABILITY_ENV);
  private readonly toolGuard = createToolGuard();
  private readonly subSessions =
    this.parentCapability !== undefined
      ? new DaemonSubSessionsPlugin()
      : undefined;
  private readonly sessionAccess =
    this.parentCapability !== undefined
      ? new DaemonSessionAccessPlugin()
      : undefined;
  private readonly skillHookTrust =
    this.parentCapability !== undefined
      ? new DaemonSkillHookTrustPlugin()
      : undefined;

  constructor(
    ...[signal, settings, input]: ConstructorParameters<typeof AcpAppFramework>
  ) {
    super(
      signal,
      settings,
      withHistoryOwners(
        process.env[PRIVATE_PARENT_CAPABILITY_ENV] === undefined
          ? input
          : {
              ...input,
              createHookRunner: (config) => new DaemonHookRunner(config),
            },
      ),
    );
  }

  protected override createModelTransports(): readonly ModelTransport[] {
    return withQwenModelTransports(
      super.createModelTransports(),
      this.settingsService,
    );
  }

  protected override createModelProviders(): readonly ModelProvider[] {
    return withEnvOpenAIProviders(
      super.createModelProviders(),
      this.settingsService,
      this.modelTransportManager!.get(),
    );
  }

  override createPluginManager(host: PluginManagerHost): PluginManager {
    return createQwenPluginManager(host);
  }

  protected override createAppPlugins(): readonly AppPlugin[] {
    return [
      ...super.createAppPlugins(),
      ...(this.toolGuard ? [this.toolGuard] : []),
      ...(this.subSessions ? [this.subSessions] : []),
      ...(this.sessionAccess ? [this.sessionAccess] : []),
      ...(this.skillHookTrust ? [this.skillHookTrust] : []),
    ];
  }

  /**
   * Builds a session-less `Config` for `cwd` with storage and model providers
   * ready, without initializing hooks, MCP servers, or a transcript. Callers
   * must `dispose()` the returned `Config`.
   */
  async createDetachedConfig(
    cwd: string,
    options?: { readonly skipRuntimeInit?: boolean },
  ): Promise<Config> {
    this.assertStarting();
    const resolvedCwd = path.resolve(cwd);
    await Promise.all([
      this.resources!.whenReady(),
      this.appPlugins!.whenReady(),
      this.mcpManager!.whenReady(),
      this.permissionManager!.whenReady(),
      this.modelTransportManager!.whenReady(),
      this.customProviderManager!.whenReady(),
    ]);
    this.assertStarting();
    const flagOriginal = this.input.settings?.flag?.originalSettings as
      | Record<string, unknown>
      | undefined;
    const flagSettings =
      flagOriginal && Object.keys(flagOriginal).length > 0
        ? flagOriginal
        : undefined;
    const settings = this.settingsService.resolve({
      ...getSettingsResolveOptions(
        resolvedCwd,
        this.input.argv.settingSources as never,
        flagSettings as never,
      ),
      headless: true,
    });
    const argv = {
      ...this.input.argv,
      acp: true,
      strictMcpConfig: true,
      mcpConfig: [],
      ...(settings.isTrusted
        ? {}
        : {
            settingSources: (
              this.input.argv.settingSources ?? ['user', 'project', 'local']
            ).filter((source) => source === 'user'),
          }),
    };
    const config = await loadCliConfig(settings as never, randomUUID(), argv, {
      cwd: resolvedCwd,
      trustedFolder: settings.isTrusted,
      startupMode: 'acp',
      resourceService: this.resources!.get(),
      pluginManagerFactory: this.pluginManagerFactory,
      managedResourcesProvider: await this.getManagedResourcesProvider(),
      settingsService: this.settingsService,
      mcpManager: this.mcpManager!.get(),
      builtinPlugins: this.appPlugins!.get(),
      modelProviderFactory: this.getModelProviderFactory(),
      permissionManager: this.permissionManager!.get(),
      modelTransportManager: this.modelTransportManager!.get(),
      customProviderManager: this.customProviderManager!.get(),
      builtinPluginsInitialization: Promise.resolve(),
      projectHooks: {},
      localHooks: {},
      userHooks: {},
      flagHooks: {},
    });
    try {
      if (!options?.skipRuntimeInit) {
        await config.storage.initialize();
        if (!settings.isTrusted) {
          await config
            .getModelProviderManager()
            .replaceCustomProviders(settings.user.settings.providers ?? {}, {});
        }
        await config.getModelProviderManager().start();
        try {
          await config.reconcileModelWithListedModels({
            modelsWereAwaited: false,
            onInvalidCliModel: 'fallback',
          });
        } catch {
          // Callers that only read settings/storage should still succeed when
          // no auth/model is configured; model calls surface real errors.
        }
      }
      return config;
    } catch (error) {
      await config.dispose().catch(() => {});
      throw error;
    }
  }

  override createAcpServer(params: AcpServerParams): AcpServer {
    const { connection, tracker } = wrapConnectionWithUpdateMeta(
      params.connection,
      { daemonModeVocabulary: this.parentCapability !== undefined },
    );
    this.toolGuard?.connect(connection);
    return new QwenAcpServer(
      { ...params, connection },
      {
        parentCapability: this.parentCapability,
        toolGuardInstalled: this.toolGuard !== undefined,
        subSessions: this.subSessions,
        sessionAccess: this.sessionAccess,
        skillHookTrust: this.skillHookTrust,
        updateMeta: tracker,
        createDetachedConfig: (cwd, options) =>
          this.createDetachedConfig(cwd, options),
        flagSettings: this.input?.settings?.flag?.settings as
          | Record<string, unknown>
          | undefined,
      },
    );
  }
}

function createToolGuard(): DaemonToolGuardPlugin | undefined {
  const required = takeEnv(TOOL_GUARD_ENV) === TOOL_GUARD_REQUIRED_VALUE;
  // An external provider must see every tool and sub-agent call, which this
  // guard does not send. Without the acknowledgment the daemon refuses us.
  const externalProvider = takeEnv(TOOL_GUARD_PROVIDER_ENV) !== undefined;
  return required && !externalProvider
    ? new DaemonToolGuardPlugin()
    : undefined;
}

function takeEnv(name: string): string | undefined {
  const value = process.env[name];
  delete process.env[name];
  return value;
}
