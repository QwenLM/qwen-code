/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * settings_changed fan-out for the workspace settings routes. A user-scope
 * write changes the global file every runtime reads, so every non-primary
 * runtime observes the event too. Extracted from server.ts so that file
 * stays under its size ratchet; the behavior is unchanged.
 */

import { writeStderrLine } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import type { WorkspaceRegistry } from './workspace-registry.js';

export interface SettingsBroadcasterDeps {
  primaryBridge: AcpSessionBridge;
  primaryBoundWorkspace: string;
  workspaceRegistry: WorkspaceRegistry;
  invalidateServeFeaturesCache: () => void;
}

export interface SettingsBroadcastOrigin {
  bridge: AcpSessionBridge;
  workspaceCwd: string;
}

export function createSettingsBroadcaster(deps: SettingsBroadcasterDeps) {
  const {
    primaryBridge,
    primaryBoundWorkspace,
    workspaceRegistry,
    invalidateServeFeaturesCache,
  } = deps;
  return (
    key: string,
    value: unknown,
    scope: string,
    clientId: string | undefined,
    origin?: SettingsBroadcastOrigin,
  ) => {
    invalidateServeFeaturesCache();
    const event = {
      type: 'settings_changed',
      data: { key, value, scope },
    } as const;
    const publish = (
      bridge: AcpSessionBridge,
      workspace: string,
      originatorClientId?: string,
    ) => {
      try {
        bridge.publishWorkspaceEvent({
          ...event,
          ...(originatorClientId ? { originatorClientId } : {}),
        });
      } catch (err) {
        writeStderrLine(
          `qwen serve: settings_changed broadcast to workspace ${workspace} failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    };

    const targetBridge = origin?.bridge ?? primaryBridge;
    const targetWorkspace = origin?.workspaceCwd ?? primaryBoundWorkspace;
    publish(targetBridge, targetWorkspace, clientId);
    if (scope !== 'user') return;
    const notified = new Set<AcpSessionBridge>([targetBridge]);
    if (!notified.has(primaryBridge)) {
      notified.add(primaryBridge);
      publish(primaryBridge, primaryBoundWorkspace);
    }
    for (const runtime of workspaceRegistry.listAll()) {
      if (notified.has(runtime.bridge)) continue;
      notified.add(runtime.bridge);
      publish(runtime.bridge, runtime.workspaceCwd);
    }
  };
}
