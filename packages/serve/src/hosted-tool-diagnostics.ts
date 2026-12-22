/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import {
  getManagedExecutionDiagnostics,
  isManagedDiagnosticPath,
  type ManagedInvocationObservation,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-execution-diagnostics.js';
import { hostedSkillDiagnostic } from './hosted-skill-diagnostics.js';
import type { HostedSkillCatalog } from './hosted-skill-catalog.js';

export interface HostedDiagnosticRequestView {
  call: ToolCallRequestInfo;
  input: Record<string, unknown>;
  mcp: boolean;
  skill: boolean;
  payloadJson?: string;
  validationError?: string;
  validationAdmission: 'invalid' | 'denied';
}

export function buildHostedDiagnosticObservation(params: {
  session: ManagedSession;
  callId: string;
  nativeBatch?: {
    messageId: string;
    requests: readonly HostedDiagnosticRequestView[];
    refusals: ReadonlyArray<string | undefined>;
  };
  rejectedRequests?: readonly HostedDiagnosticRequestView[];
  skipsRuntimeBroker: (request: HostedDiagnosticRequestView) => boolean;
  workspaceContext?: { cwdRelative: string } | null;
  skills?: HostedSkillCatalog;
  extensionRevision?: number;
  override?: Partial<ManagedInvocationObservation>;
}): ManagedInvocationObservation | undefined {
  const fact = getManagedExecutionDiagnostics(
    params.session.authority,
  )?.observation(params.callId);
  if (!fact) return undefined;
  const batch =
    params.nativeBatch?.messageId === fact.assistantMessageId
      ? params.nativeBatch
      : undefined;
  const requests = batch?.requests ?? params.rejectedRequests;
  const index =
    requests?.findIndex((request) => request.call.callId === params.callId) ??
    -1;
  const request = index >= 0 ? requests![index] : undefined;
  if (request) {
    fact.providerCallId = request.call.providerCallId ?? null;
    fact.toolKind = request.mcp
      ? 'mcp'
      : params.skipsRuntimeBroker(request)
        ? 'hosted'
        : 'builtin';
    if (request.mcp && request.payloadJson) {
      const route = JSON.parse(request.payloadJson) as {
        input?: { serverId?: unknown };
      };
      if (typeof route.input?.serverId === 'string')
        fact.serverId = route.input.serverId;
    }
    fact.admission = request.validationError
      ? request.validationAdmission
      : batch?.refusals[index] !== undefined
        ? 'denied'
        : 'allowed';
    if (fact.admission === 'denied' || fact.admission === 'invalid')
      fact.execution = 'not_started';
    if (
      ['read_file', 'write_file', 'edit'].includes(request.call.name) &&
      !request.mcp
    ) {
      const raw = request.input['file_path'];
      const filePath =
        typeof raw === 'string' &&
        isManagedDiagnosticPath(raw) &&
        !/[\u007f\ud800-\udfff]/u.test(raw)
          ? raw
          : null;
      const cwd = params.workspaceContext?.cwdRelative;
      const rooted =
        filePath !== null && cwd !== undefined
          ? cwd === '.'
            ? filePath
            : `${cwd}/${filePath}`
          : null;
      fact.file ??= {
        operation:
          request.call.name === 'read_file'
            ? 'read'
            : request.call.name === 'write_file'
              ? 'write'
              : 'edit',
        path:
          rooted !== null && Buffer.byteLength(rooted) <= 4096 ? rooted : null,
        cwdRelative: cwd ?? null,
      };
    }
    if (request.skill && params.skills && !request.validationError) {
      fact.skill = hostedSkillDiagnostic(
        params.skills,
        request.call.args,
        request.call.isClientInitiated ? 'user' : 'model',
        params.extensionRevision,
      );
    }
  }
  return { ...fact, ...params.override };
}
