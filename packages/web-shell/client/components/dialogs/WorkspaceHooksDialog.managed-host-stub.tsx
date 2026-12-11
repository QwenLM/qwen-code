/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Managed-host stub. The Java managed-agent host has no daemon workspace, so
 * the hooks manage dialog can never open there: the statistics manage entry
 * is gated on a workspace-backed session source that only the daemon session
 * provider supplies. Stubbing the module keeps its daemon-SDK import graph
 * out of the managed-host bundle, which is required to stay daemon-free.
 */
export function WorkspaceHooksDialog(): null {
  return null;
}
