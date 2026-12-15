/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionContextPreviewRequest,
  DaemonSessionContextPreviewStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';

/**
 * Target union passed from `ContextUsageMessage` rows to the unified read-only
 * `ContextInspectorPreviewDialog`.
 *
 * P0 owns `skill`, `builtin_tool`, `mcp_tool`, and `auto_memory`.
 * Subsequent stacked PRs (P1 system segments, P2 turns/request history)
 * extend this union with additional target kinds without changing callback wiring.
 */
export type ContextInspectorTarget =
  | { kind: 'skill'; name: string; label?: string }
  | { kind: 'builtin_tool'; name: string; label?: string }
  | { kind: 'mcp_tool'; name: string; label?: string; serverName?: string }
  | { kind: 'auto_memory'; label?: string };

/**
 * Backend-neutral on-demand reader contract for the Context Inspector.
 * Standalone daemon sessions back this with `DaemonSessionActions.getContextPreview`;
 * other hosts (e.g. Managed in a future PR) can supply their own reader without
 * touching `ContextUsagePanel` or `ContextInspectorPreviewDialog`.
 */
export interface ContextInspectorReader {
  readPreview(
    request: DaemonSessionContextPreviewRequest,
    opts?: { signal?: AbortSignal },
  ): Promise<DaemonSessionContextPreviewStatus>;
}
