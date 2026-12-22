/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application } from 'express';
import type { BridgeOptions } from '@qwen-code/acp-bridge/bridgeOptions';
import { QWEN_CODE_DESKTOP_ENV } from '@qwen-code/settings/config/acp-channel-fallback.js';
import { readSshWorkspace } from '@qwen-code/serve/support/serve/ssh-workspace-store.js';
import { isLoopbackBind } from './loopback-binds.js';
import type { WorkspaceManagementHandle } from './routes/workspace-management.js';
import type { WorkspaceGenerationGuard } from './workspace-registry.js';

export function createDesktopProjectBridgeOptions(
  enabled: boolean,
  hostname: string,
  env: Readonly<NodeJS.ProcessEnv>,
  getApp: () => Application,
  getActiveApp: () => Application | undefined,
) {
  const available =
    enabled && env[QWEN_CODE_DESKTOP_ENV] === '1' && isLoopbackBind(hostname);
  return (
    cwd: string,
    generation: WorkspaceGenerationGuard,
  ): Pick<BridgeOptions, 'previewDesktopProject'> => {
    if (!available || readSshWorkspace(cwd)) return {};
    return {
      previewDesktopProject(input) {
        const app = getApp();
        const assertActiveRuntime = () => {
          generation.assertOpen();
          if (getActiveApp() !== app)
            throw new Error('The Desktop runtime has changed.');
        };
        assertActiveRuntime();
        const management = app.locals['workspaceManagementHandle'] as
          | WorkspaceManagementHandle
          | undefined;
        if (!management)
          throw new Error('Desktop project registration is not available.');
        const proposal = management.previewDesktopProject(input);
        return {
          request: proposal.request,
          commit: (assertActive) =>
            proposal.commit(() => {
              assertActiveRuntime();
              assertActive();
            }),
        };
      },
    };
  };
}
