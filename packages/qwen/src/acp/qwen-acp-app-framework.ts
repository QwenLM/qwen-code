/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AppPlugin } from '@qwen-code/cli';
import type { AcpServer, AcpServerParams } from '@qwen-code/cli/acp';
import {
  AcpAppFramework,
  createMcpManagerSettings,
} from '@qwen-code/cli/framework';
import { createDefaultMcpConnectorMap } from '@qwen-code/core';
import {
  PRIVATE_PARENT_CAPABILITY_ENV,
  TOOL_GUARD_ENV,
  TOOL_GUARD_PROVIDER_ENV,
  TOOL_GUARD_REQUIRED_VALUE,
} from './daemon-protocol.js';
import { DaemonHookRunner } from './daemon-hook-runner.js';
import { DaemonMidTurnPlugin } from './daemon-mid-turn.js';
import { DaemonSubSessionsPlugin } from './daemon-sub-sessions.js';
import { DaemonToolGuardPlugin } from './daemon-tool-guard.js';
import { QwenAcpServer } from './qwen-acp-server.js';
import { wrapConnectionWithUpdateMeta } from './update-meta.js';
import { WorkspaceMcpPool } from './workspace-mcp-pool.js';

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
    ];
  }

  protected override createMcpManager(): WorkspaceMcpPool {
    const settings = createMcpManagerSettings(this.input.settings);
    return new WorkspaceMcpPool(
      this.resources!.get(),
      createDefaultMcpConnectorMap(),
      settings.clientVersion,
      this.input.argv.debug === true,
      settings.sanitizationConfig,
    );
  }

  override createAcpServer(params: AcpServerParams): AcpServer {
    const { connection, tracker } = wrapConnectionWithUpdateMeta(
      params.connection,
      { daemonModeVocabulary: this.parentCapability !== undefined },
    );
    this.toolGuard?.connect(connection);
    const pool = this.mcpManager?.get();
    return new QwenAcpServer(
      { ...params, connection },
      {
        parentCapability: this.parentCapability,
        toolGuardInstalled: this.toolGuard !== undefined,
        midTurn: this.midTurn,
        subSessions: this.subSessions,
        updateMeta: tracker,
        workspaceMcpPool: pool instanceof WorkspaceMcpPool ? pool : undefined,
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
