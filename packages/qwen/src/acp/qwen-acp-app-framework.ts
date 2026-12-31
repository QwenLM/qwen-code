/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AppPlugin } from '@qwen-code/cli';
import type { AcpServer, AcpServerParams } from '@qwen-code/cli/acp';
import { getSettingsResolveOptions } from '@qwen-code/cli/daemon-host';
import { AcpAppFramework } from '@qwen-code/cli/framework';
import { parseCustomProviderSettings } from '@qwen-code/core';
import { resolveEnvVarsInObject } from '@qwen-code/resource';
import { createModelLookup } from '../legacy-settings-keys.js';
import {
  PRIVATE_PARENT_CAPABILITY_ENV,
  TOOL_GUARD_ENV,
  TOOL_GUARD_PROVIDER_ENV,
  TOOL_GUARD_REQUIRED_VALUE,
} from './daemon-protocol.js';
import { DaemonHookRunner } from './daemon-hook-runner.js';
import { DaemonMidTurnPlugin } from './daemon-mid-turn.js';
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
  private readonly midTurn = new DaemonMidTurnPlugin();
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
      process.env[PRIVATE_PARENT_CAPABILITY_ENV] === undefined
        ? input
        : {
            ...input,
            createHookRunner: (config) => new DaemonHookRunner(config),
          },
    );
  }

  protected override createAppPlugins(): readonly AppPlugin[] {
    return [
      ...super.createAppPlugins(),
      this.midTurn,
      ...(this.toolGuard ? [this.toolGuard] : []),
      ...(this.subSessions ? [this.subSessions] : []),
      ...(this.sessionAccess ? [this.sessionAccess] : []),
      ...(this.skillHookTrust ? [this.skillHookTrust] : []),
    ];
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
        midTurn: this.midTurn,
        subSessions: this.subSessions,
        sessionAccess: this.sessionAccess,
        skillHookTrust: this.skillHookTrust,
        updateMeta: tracker,
        flagSettings: this.input?.settings?.flag?.settings as
          | Record<string, unknown>
          | undefined,
        readModelLookup: (cwd) => {
          const { merged, user, project, local, isTrusted } =
            this.settingsService.resolve({
              ...getSettingsResolveOptions(cwd),
              headless: true,
              loadEnvironment: false,
            });
          // The registry expands user variables and reads project providers
          // straight from their files.
          const providerSettings = [
            resolveEnvVarsInObject(user.originalSettings.providers ?? {}),
            isTrusted
              ? {
                  ...project.originalSettings.providers,
                  ...local.originalSettings.providers,
                }
              : {},
          ];
          const providersForLookup = { ...merged.providers };
          const registeredModelIds = new Map<string, string[]>();
          for (const layer of providerSettings) {
            const { providers } = parseCustomProviderSettings(layer);
            for (const { providerId, models } of providers) {
              const modelIds = [...models.keys()];
              providersForLookup[providerId] = {
                ...layer[providerId]!,
                models: modelIds.map((model) => ({ model })),
              };
              registeredModelIds.set(providerId, modelIds);
            }
          }
          return {
            ...createModelLookup({ ...merged, providers: providersForLookup }),
            availableModelKeys: new Set(
              [...registeredModelIds].flatMap(([providerId, modelIds]) =>
                modelIds.map((modelId) => `${providerId}/${modelId}`),
              ),
            ),
          };
        },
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
