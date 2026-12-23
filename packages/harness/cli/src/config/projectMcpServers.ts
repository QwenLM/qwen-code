/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  isRecord,
  MCP_PROCESS_ENV,
  type MCPServerConfig,
  type ProjectMcpConfigValidator,
} from '@qwen-code/core';
import { checkProjectMcpConfig } from './mcpServerValidation.js';
import { getBaseProcessEnvironment, type LoadedSettings } from './settings.js';

export type ProjectMcpSource = 'project' | 'project-file' | 'local';

interface ProjectMcpEntry {
  name: string;
  source: ProjectMcpSource;
  config: MCPServerConfig;
  raw: Record<string, unknown>;
  shadowedBy?: ProjectMcpSource;
}

/**
 * Resolve the project layers once, before approval and connection management.
 * Keep declaration order for the settings UI and first-name order for stdio
 * deduplication. An invalid override never displaces an earlier declaration.
 */
export function resolveProjectMcpServers(
  loaded: LoadedSettings,
  projectFile: Record<string, MCPServerConfig>,
  projectEnvironment: LoadedSettings['projectEnvironment'],
  validator?: ProjectMcpConfigValidator,
  rawSources?: Record<ProjectMcpSource, Record<string, unknown>>,
) {
  const layers = [
    ['project', loaded.project.settings.mcpServers],
    ['project-file', projectFile],
    ['local', loaded.local.settings.mcpServers],
  ] as const;
  const provider = projectEnvironment && (Object.keys(projectEnvironment).length
    ? { base: getBaseProcessEnvironment, project: () => projectEnvironment }
    : getBaseProcessEnvironment);
  const entries: ProjectMcpEntry[] = [];
  const winners = new Map<string, ProjectMcpEntry>();
  const invalid: Array<{
    source: ProjectMcpSource;
    name: string;
    raw: unknown;
    issues: string[];
  }> = [];
  for (const [source, servers] of layers) {
    if (source === 'local' && !loaded.isTrusted) continue;
    // Management also needs diagnostics for entries rejected by the loader.
    for (const [name, raw] of Object.entries(rawSources?.[source] ?? servers ?? {})) {
      const resolved = servers && Object.hasOwn(servers, name) ? servers[name] : undefined;
      const { config, issues } = checkProjectMcpConfig(name, resolved ?? raw, validator);
      if (!name) issues.push('config_key must be a non-empty string.');
      if (!isRecord(raw) || !resolved || !config || issues.length) {
        if (!issues.length) issues.push('The entry could not be loaded from settings.');
        invalid.push({ source, name, raw, issues });
        continue;
      }
      const entry: ProjectMcpEntry = {
        name, source, raw,
        config: {
          ...config,
          scope: source === 'local' ? 'local' : 'project',
          ...(provider && { [MCP_PROCESS_ENV]: provider }),
        },
      };
      entries.push(entry);
      winners.set(name, entry);
    }
  }
  for (const entry of entries) {
    const winner = winners.get(entry.name)!;
    if (winner !== entry) entry.shadowedBy = winner.source;
  }
  const servers = Object.fromEntries(
    [...winners.values()].map(({ name, config }) => [name, config]),
  );
  return { entries, servers, invalid };
}
