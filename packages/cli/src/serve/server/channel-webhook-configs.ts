/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  parseChannelWebhookConfigLenient,
  type parseChannelWebhookConfig,
} from '../../commands/channel/config-utils.js';
import { loadChannelsConfig } from '../../commands/channel/runtime.js';
import { writeStderrLine } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import type { ChannelWebhookConfigSource } from '../types.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntimeEnvMetadata,
} from '../workspace-registry.js';

export function loadServeChannelWebhookConfigs(
  sources: readonly ChannelWebhookConfigSource[],
): Record<string, { webhooks?: ReturnType<typeof parseChannelWebhookConfig> }> {
  const parsed: Record<
    string,
    { webhooks?: ReturnType<typeof parseChannelWebhookConfig> }
  > = {};

  for (const source of sources) {
    let channelsConfig: ReturnType<typeof loadChannelsConfig>;
    try {
      channelsConfig = loadChannelsConfig(source.workspaceCwd);
    } catch (error) {
      writeStderrLine(
        `[daemon] Skipping webhook config source ${JSON.stringify(source.workspaceCwd)}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      continue;
    }
    const selectedChannels = source.channelNames
      ? new Set(source.channelNames)
      : undefined;
    for (const [channelName, rawConfig] of Object.entries(channelsConfig)) {
      if (
        (selectedChannels && !selectedChannels.has(channelName)) ||
        typeof rawConfig !== 'object' ||
        rawConfig === null
      ) {
        continue;
      }
      let webhooks: ReturnType<typeof parseChannelWebhookConfig>;
      try {
        webhooks = parseChannelWebhookConfigLenient(
          channelName,
          rawConfig as Record<string, unknown>,
          (webhookSource, sourceError) => {
            const sourceMessage =
              sourceError instanceof Error
                ? sourceError.message
                : String(sourceError);
            writeStderrLine(
              `[daemon] Skipping malformed webhook source "${webhookSource}" for channel "${channelName}": ${sourceMessage}`,
            );
          },
          source.env,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        writeStderrLine(
          `[daemon] Skipping malformed webhook config for channel "${channelName}": ${message}`,
        );
        continue;
      }
      if (webhooks) {
        parsed[channelName] = { webhooks };
      }
    }
  }

  return parsed;
}

export function describeRegistryPrimaryForConflict(
  registry: WorkspaceRegistry,
): string {
  return (
    `registry primary cwd=${JSON.stringify(registry.primary.workspaceCwd)}, ` +
    `workspaceId=${JSON.stringify(registry.primary.workspaceId)}`
  );
}

export function getRuntimeEffectiveEnv(
  metadata: WorkspaceRuntimeEnvMetadata | undefined,
): Readonly<Record<string, string | undefined>> | undefined {
  if (!metadata || metadata.mode === 'parent-process') {
    return metadata?.effectiveEnv;
  }
  return metadata.effectiveEnv ?? {};
}
