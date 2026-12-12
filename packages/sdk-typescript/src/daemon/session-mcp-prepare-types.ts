/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonMcpTransport, MCPServerConfigShape } from './types.js';

/**
 * Body of `POST /workspace/mcp/servers` — adds (or
 * replaces) a runtime MCP server.
 */
export interface DaemonRuntimeMcpAddRequest {
  readonly name: string;
  readonly config: MCPServerConfigShape;
  readonly displayName?: string;
}

/**
 * Response of `POST /workspace/mcp/servers`.
 * Discriminated union: `.skipped` is absent (or `never`) on the
 * success branch and `true` on the soft-refuse branch. Callers
 * narrow with `if ('skipped' in res && res.skipped)`.
 */
export type DaemonRuntimeMcpAddResult =
  | {
      readonly name: string;
      readonly transport: DaemonMcpTransport;
      readonly replaced: boolean;
      readonly shadowedSettings: boolean;
      readonly toolCount: number;
      readonly originatorClientId: string;
      readonly skipped?: never;
    }
  | {
      readonly name: string;
      readonly skipped: true;
      readonly reason: 'budget_warning_only' | 'runtime_name_conflict';
    };

/**
 * Response of `DELETE /workspace/mcp/servers/:name`.
 * Discriminated union: `.skipped` absent on success, `true` on
 * soft-refuse (server was not present — idempotent skip).
 */
export type DaemonRuntimeMcpRemoveResult =
  | {
      readonly name: string;
      readonly removed: true;
      readonly wasShadowingSettings: boolean;
      readonly originatorClientId: string;
      readonly skipped?: never;
    }
  | {
      readonly name: string;
      readonly skipped: true;
      readonly reason: 'not_present';
    };

export type DaemonSubSessionPrepareAckAction = 'ready' | 'abort';

export interface DaemonSubSessionPrepareAckRequest {
  readonly action: DaemonSubSessionPrepareAckAction;
  readonly reason?: string;
}

export interface DaemonSubSessionPrepareEnableResult {
  readonly ok: true;
  readonly enabled: true;
}

export interface DaemonSubSessionPrepareDisableResult {
  readonly ok: true;
  readonly enabled: false;
  readonly removed: boolean;
}

export interface DaemonSubSessionPrepareAckResult {
  readonly ok: true;
  readonly acknowledged: true;
  readonly action: DaemonSubSessionPrepareAckAction;
}
