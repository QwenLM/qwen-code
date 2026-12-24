/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  getErrorMessage,
  isRecord,
  resolveMcpTransportType,
  type MCPServerConfig,
  type ProjectMcpConfigValidator,
} from '@qwen-code/core';
import { skipInvalidMcpServerConfigs } from './settingsCompatibility.js';

/**
 * Why an entry cannot be saved or loaded, one line per problem; empty when it
 * can. The settings loader's rules, plus a transport settings can hold.
 */
export function configIssues(
  configKey: string,
  config: unknown,
  runtimeConfig?: MCPServerConfig,
): string[] {
  if (!isRecord(config)) return ['config must be an object.'];
  const probe = { mcpServers: { [configKey]: structuredClone(config) } };
  const skipped = skipInvalidMcpServerConfigs(probe);
  if (skipped.length > 0) return skipped.map((entry) => entry.reason);
  const transport = resolveMcpTransportType(runtimeConfig ?? config);
  if (transport === undefined) {
    return ['config needs a command (stdio) or a url.'];
  }
  if (transport === 'sdk-hosted') {
    return ['SDK-hosted servers cannot be saved to settings.'];
  }
  return [];
}

/** Use the same host rules for project edits, prewarm and session selection. */
export function checkProjectMcpConfig(
  name: string,
  input: unknown,
  validator?: ProjectMcpConfigValidator,
): { config?: MCPServerConfig; issues: string[] } {
  if (!isRecord(input)) return { issues: ['config must be an object.'] };
  const cwd = input['cwd'];
  if (cwd !== undefined && typeof cwd !== 'string') {
    return { issues: ['config cwd must be a string.'] };
  }
  try {
    validator?.validateServerConfig?.(input);
    const config = validator?.prepareServerConfig?.(input) ?? input;
    return { config, issues: configIssues(name, input, config) };
  } catch (error) {
    return { issues: [getErrorMessage(error)] };
  }
}
