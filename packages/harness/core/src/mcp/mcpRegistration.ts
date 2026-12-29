/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { realpathSync } from 'node:fs';
import stableStringify from 'json-stable-stringify';
import { Storage } from '../config/storage.js';
import { normalizeMcpServerConfigs } from '../config/mcpServerTypeNormalization.js';
import { resolveMcpTransportType } from './connector/transportType.js';
import type { MCPServerConfig } from './mcpServerConfig.js';
import {
  fileMcpSourceId,
  flagMcpSourceId,
  mcpConfigFingerprint,
  mcpServerKey,
  sessionMcpSourceId,
  type McpSourceId,
} from './server-key.js';
import type { McpServerRegistration } from './mcpManager.js';
import { pluginMcpRegistrations } from './pluginMcpRegistrations.js';
import {
  applyPluginConfigsToPlugins,
  type PluginConfigsRoot,
} from '../plugins/configuration/pluginConfigSubstitution.js';
import { toMcpPluginOwner } from '../plugins/management/pluginMcpOwner.js';
import type { LoadedPlugin } from '../plugins/types.js';

function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export interface McpRegistrationContext {
  /** Session workspace; roots project/local/flag/dynamic registrations. */
  readonly cwd: string;
  /** First disk MCP config file visible to the session, if any. */
  readonly configPath?: string;
  /** Owning session for dynamic (session-injected) registrations. */
  readonly sessionId?: string;
  /** Scope to apply when the config carries none (prewarm reads raw settings). */
  readonly defaultScope?: MCPServerConfig['scope'];
}

/**
 * The single place a settings-backed / dynamic MCP registration is produced:
 * pool key, rootsDir and the canonical connection config. Every entry point
 * (startup prewarm, daemon pool sync, session reload) must go through here so
 * two pipelines can never describe the same server with different configs and
 * make the pool tear down a pooled client or reset its park state.
 *
 * The canonical config is scope-tagged and transport-type normalized; `scope`
 * and the inferable `stdio` spelling are runtime/source metadata that the
 * pool's equality comparison strips, so raw and normalized readings of one
 * server compare equal.
 */
export function createMcpRegistration(
  name: string,
  config: MCPServerConfig,
  ctx: McpRegistrationContext,
): McpServerRegistration {
  const scope = config.scope ?? ctx.defaultScope;
  // Normalize transport type only; never invent a scope tag on the config itself
  // (downstream OAuth storage / gating read the config as the caller supplied
  // it). `defaultScope` routes key/rootsDir for raw prewarm readings; the pool's
  // equality comparison strips scope, so raw and tagged readings still match.
  const canonical = normalizeMcpServerConfigs({ [name]: config })[name]!;
  const cwd = ctx.cwd;
  const configPath = ctx.configPath;
  if (scope === 'dynamic') {
    return {
      key: mcpServerKey(
        sessionMcpSourceId(ctx.sessionId ?? ''),
        name,
      ),
      config: canonical,
      rootsDir: cwd,
    };
  }
  if (scope === 'user') {
    const settingsPath = realpathOrSelf(Storage.getGlobalSettingsPath());
    return {
      key: mcpServerKey(fileMcpSourceId(settingsPath), name),
      config: canonical,
      rootsDir: dirname(settingsPath),
    };
  }
  const projectPath = configPath
    ? realpathOrSelf(configPath)
    : realpathOrSelf(cwd);
  if (scope === 'flag') {
    return {
      key: mcpServerKey(
        flagMcpSourceId(projectPath, mcpConfigFingerprint(canonical)),
        name,
      ),
      config: canonical,
      rootsDir: configPath ? dirname(projectPath) : cwd,
    };
  }
  const rootsDir = configPath ? dirname(projectPath) : projectPath;
  const isProject = scope === 'project' || scope === 'local';
  const projectStdio = isProject && resolveMcpTransportType(canonical) === 'stdio';
  const resolvedConfig = projectStdio
    ? { ...canonical, cwd: resolve(rootsDir, canonical.cwd ?? '.') }
    : canonical;
  const source: McpSourceId = isProject
    ? fileMcpSourceId(`${projectPath}~${mcpConfigFingerprint(resolvedConfig)}`)
    : fileMcpSourceId(projectPath);
  return {
    key: mcpServerKey(source, name),
    ...(projectStdio ? { stdioSource: fileMcpSourceId(projectPath) } : {}),
    // A project server can start before any session, in a daemon launched
    // from a different directory. Both entry points use the same stdio cwd.
    config: resolvedConfig,
    rootsDir,
  };
}

/**
 * The single production point for plugin-declared MCP registrations: owner
 * projection + plugin-variable/pluginConfigs substitution + pool key digest.
 * Prewarm and session MUST pass the same substitution parameters
 * (`stringFields`, effective `pluginConfigs`) or the same plugin resolves to
 * two different configs and therefore two pool keys, making sessions spawn a
 * second instance instead of reusing the warm one.
 */
export function createPluginMcpRegistrations(
  plugin: LoadedPlugin,
  opts: {
    pluginConfigs?: PluginConfigsRoot;
    stringFields?: readonly string[];
    defaultRootsDir: string;
  },
): McpServerRegistration[] {
  applyPluginConfigsToPlugins(
    [plugin],
    opts.pluginConfigs,
    opts.stringFields ?? [],
  );
  return pluginMcpRegistrations(
    toMcpPluginOwner(plugin),
    opts.defaultRootsDir,
  );
}

/** Managed (enterprise) registrations keep a config+workspace fingerprint key. */
export function createManagedMcpRegistration(
  name: string,
  config: MCPServerConfig,
  sourceId: string,
  cwd: string,
): McpServerRegistration {
  const fingerprint = createHash('sha256')
    .update(stableStringify([config, cwd])!)
    .digest('hex');
  return {
    key: mcpServerKey(`managed:${sourceId}:${fingerprint}`, name),
    config,
    rootsDir: cwd,
  };
}
