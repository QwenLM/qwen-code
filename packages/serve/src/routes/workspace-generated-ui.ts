/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { Application } from 'express';
import {
  BUNDLED_GENERATED_UI_SERVER as server,
  BUNDLED_GENERATED_UI_TOOL as tool,
} from '@qwen-code/qwen-code-core/config/generated-ui.js';
import {
  isMcpServerExcluded,
  matchesAnyServerPattern,
} from '@qwen-code/qwen-code-core/config/mcp-server-config.js';
import { isTruthy } from '@qwen-code/qwen-code-core/utils/bareMode.js';
import { normalizeMcpToolName } from '@qwen-code/qwen-code-core/utils/tool-name-utils.js';
import { readSettingsSnapshot } from '@qwen-code/settings/config/settings.js';
import { isFullyQualifiedPath } from '@qwen-code/settings/config/storage-paths-lite.js';
import {
  openNoFollowWithParentIdentity,
  readRangeAsync,
} from '@qwen-code/qwen-code-core/noFollowOpen';
import { requestHasOperatorAuthority } from '../auth.js';
import {
  isGeneratedUiSettingEnabled,
  resolveGeneratedUiAssets,
} from '../support/config/generated-ui-settings.js';
import { loadProjectMcpServers } from '../support/config/mcpJson.js';
import { normalizeDisabledToolList } from '../support/config/normalizeDisabledTools.js';
import {
  getActiveWorkspaceRuntime,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  sendWorkspaceMismatch,
  sendWorkspaceRuntimeUnavailable,
} from '../workspace-route-runtime.js';

function allowed(
  runtime: WorkspaceRuntime,
  daemonEnv: Readonly<NodeJS.ProcessEnv>,
) {
  const environment =
    runtime.env.effectiveEnv ??
    (runtime.env.mode === 'parent-process' ? daemonEnv : undefined);
  if (
    !environment ||
    runtime.env.envFileReadFailed ||
    isTruthy(environment['QWEN_CODE_SIMPLE']) ||
    isTruthy(environment['QWEN_CODE_SAFE_MODE']) ||
    environment['SANDBOX'] ||
    !/^(?:0|false)?$/i.test(environment['QWEN_SANDBOX']?.trim() ?? '') ||
    [
      'QWEN_HOME',
      'QWEN_CODE_SYSTEM_SETTINGS_PATH',
      'QWEN_CODE_SYSTEM_DEFAULTS_PATH',
    ].some((key) => environment[key] && !isFullyQualifiedPath(environment[key]))
  )
    return false;
  const { merged } = readSettingsSnapshot(runtime.workspaceCwd, {
    environment,
    workspaceTrusted: true,
  });
  const project = loadProjectMcpServers(runtime.workspaceCwd, { strict: true });
  const { allowed: allowlist, excluded } = merged.mcp ?? {};
  const qualified = `mcp__${server}__${tool}`;
  return (
    isGeneratedUiSettingEnabled(merged.experimental?.generatedUi) &&
    !merged.tools?.executionSandbox &&
    !merged.tools?.sandbox &&
    !merged.mcpServers?.[server] &&
    !project.errors.length &&
    !project.servers[server] &&
    (allowlist === undefined || matchesAnyServerPattern(server, allowlist)) &&
    !isMcpServerExcluded(server, excluded) &&
    !normalizeDisabledToolList(merged.tools?.disabled).some(
      (name) =>
        name === tool ||
        name === qualified ||
        normalizeMcpToolName(name) === qualified,
    )
  );
}

async function readAppHtml() {
  const { assetsDir } = resolveGeneratedUiAssets();
  if ((await realpath(assetsDir)) !== assetsDir) return;
  const handle = await openNoFollowWithParentIdentity(
    join(assetsDir, 'app.html'),
    { nonBlocking: true },
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !stat.size || stat.size > 1024 * 1024) return;
    const buffer = Buffer.alloc(stat.size + 1);
    if ((await readRangeAsync(handle, buffer, buffer.length, 0)) !== stat.size)
      return;
    return new TextDecoder('utf-8', { fatal: true }).decode(
      buffer.subarray(0, stat.size),
    );
  } finally {
    await handle.close();
  }
}

export function registerWorkspaceGeneratedUi(
  app: Application,
  {
    workspaceRegistry,
    trustedLoopbackMode,
    daemonEnv,
  }: {
    workspaceRegistry: WorkspaceRegistry;
    trustedLoopbackMode: boolean;
    daemonEnv: Readonly<NodeJS.ProcessEnv>;
  },
) {
  app.get('/workspaces/:workspace/generated-ui/runtime', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!requestHasOperatorAuthority(req, trustedLoopbackMode)) {
      res.status(403).json({ code: 'operator_required' });
      return;
    }
    const workspaceId = req.params.workspace;
    const entry = workspaceRegistry.getEntryByWorkspaceId(workspaceId);
    if (!entry) return sendWorkspaceMismatch(res, workspaceRegistry);
    const runtime = getActiveWorkspaceRuntime(entry);
    if (!runtime) return sendWorkspaceRuntimeUnavailable(res, entry);
    const workspaceGeneration = entry.current?.guard.id;
    if (
      !workspaceGeneration ||
      req.query['workspaceGeneration'] !== workspaceGeneration
    ) {
      res.status(409).json({ code: 'workspace_generation_changed' });
      return;
    }
    if (
      !runtime.trusted ||
      entry.internal ||
      runtime.routeFileSystemFactory.sshWorkspace ||
      (runtime.provenance && runtime.provenance !== 'existing')
    ) {
      res.status(403).json({ code: 'generated_ui_unavailable' });
      return;
    }
    try {
      const appHtml = req.method === 'HEAD' ? undefined : await readAppHtml();
      if (
        workspaceRegistry.getEntryByWorkspaceId(workspaceId) !== entry ||
        getActiveWorkspaceRuntime(entry) !== runtime ||
        entry.current?.guard.id !== workspaceGeneration
      )
        return sendWorkspaceRuntimeUnavailable(res, entry);
      if (!runtime.trusted || !allowed(runtime, daemonEnv)) {
        res.status(403).json({ code: 'generated_ui_unavailable' });
      } else if (req.method === 'HEAD') {
        res.status(204).end();
      } else if (appHtml) {
        res.json({ version: 1, workspaceId, workspaceGeneration, appHtml });
      } else {
        res.status(503).json({ code: 'generated_ui_unavailable' });
      }
    } catch {
      res.status(503).json({ code: 'generated_ui_unavailable' });
    }
  });
}
