/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AcpConnection } from '../acp-http/connection-registry.js';
import { error, RPC, type JsonRpcId } from '../acp-http/json-rpc.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';

export interface FixedTrustError {
  readonly code: string;
  readonly message: string;
}

export function getFixedWorkspaceTrustError(
  workspaceRegistry: WorkspaceRegistry | undefined,
  boundWorkspace: string,
  isStandbyBoundWorkspace?: (workspaceCwd: string) => boolean,
): FixedTrustError | undefined {
  const runtime = workspaceRegistry?.getByWorkspaceCwd(boundWorkspace);
  if (runtime?.provenance === 'managed-scratch') {
    return {
      code: 'managed_scratch_trust_fixed',
      message: 'Managed scratch workspace trust cannot be changed',
    };
  }
  if (runtime?.provenance === 'live-conversation') {
    return {
      code: 'live_conversation_trust_fixed',
      message: 'Live conversation workspace trust cannot be changed',
    };
  }
  if (
    runtime?.provenance === 'standby-bound' ||
    isStandbyBoundWorkspace?.(boundWorkspace) === true
  ) {
    return {
      code: 'standby_bound_trust_fixed',
      message: 'Standby-bound workspace trust cannot be changed',
    };
  }
  return undefined;
}

export function rejectFixedWorkspaceTrustRpc(params: {
  workspaceRegistry: WorkspaceRegistry | undefined;
  boundWorkspace: string;
  isStandbyBoundWorkspace?: (workspaceCwd: string) => boolean;
  conn: AcpConnection;
  id: JsonRpcId | undefined;
}): boolean {
  const fixedTrustError = getFixedWorkspaceTrustError(
    params.workspaceRegistry,
    params.boundWorkspace,
    params.isStandbyBoundWorkspace,
  );
  if (!fixedTrustError) {
    return false;
  }
  if (params.id !== undefined) {
    params.conn.sendConn(
      error(params.id, RPC.INVALID_REQUEST, fixedTrustError.message, {
        errorKind: fixedTrustError.code,
        httpStatus: 409,
      }),
    );
  }
  return true;
}
