/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type WorkspaceAgentsModule = typeof import('./workspace-agents.js');
type WorkspaceAgentsRuntime = {
  manager: ReturnType<WorkspaceAgentsModule['createDaemonSubagentManager']>;
  toSummary: WorkspaceAgentsModule['toSummary'];
  toDetail: WorkspaceAgentsModule['toDetail'];
};

export function createWorkspaceAgentsLoader(boundWorkspace: string) {
  let runtimePromise: Promise<WorkspaceAgentsRuntime> | undefined;
  return () => {
    if (!runtimePromise) {
      runtimePromise = import('./workspace-agents.js')
        .then((mod) => ({
          manager: mod.createDaemonSubagentManager(boundWorkspace),
          toSummary: mod.toSummary,
          toDetail: mod.toDetail,
        }))
        .catch((err) => {
          runtimePromise = undefined;
          throw err;
        });
    }
    return runtimePromise;
  };
}
