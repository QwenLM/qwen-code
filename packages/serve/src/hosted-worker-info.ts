/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FunctionDeclaration } from '@google/genai';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { isHostedMemoryTool } from './hosted-memory-session.js';
import type { ManagedSessionKey } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { HostedApprovalContinuation } from './hosted-approval-continuation.js';
import {
  HOSTED_DELEGATION_LIST_TOOL,
  HOSTED_DELEGATION_TOOL,
  HOSTED_DELEGATION_WAIT_TOOL,
} from './hosted-session-delegation.js';
import { waitForWorkerFacts } from './hosted-worker-environment.js';
import {
  HostedWorkspaceBroker,
  type HostedWorkspaceBrokerOptions,
} from './hosted-workspace-broker.js';

export function isLocalInfoTool(name: string | undefined): boolean {
  return (
    name === 'get_worker_info' ||
    name === HOSTED_DELEGATION_LIST_TOOL.name ||
    name === HOSTED_DELEGATION_WAIT_TOOL.name
  );
}

export async function onlyCommittedLocalCalls(
  session: ManagedSession,
  promptId: string,
  skills: boolean,
  memory: boolean,
  journaledToolResultIds: typeof import('./hosted-workspace-tool-turn.js').journaledToolResultIds,
) {
  const history = (await session.sink.project()).filter(
    (entry) => entry.daemonPromptId === promptId,
  );
  const calls = history.flatMap((entry) =>
    (entry.message?.parts ?? []).flatMap((part) =>
      part.functionCall ? [part.functionCall] : [],
    ),
  );
  const answered = await journaledToolResultIds(session, promptId, history);
  return (
    calls.length > 0 &&
    calls.every(
      ({ name, id }) =>
        (isLocalInfoTool(name) ||
          ((skills || memory) && name === 'skill') ||
          (memory && isHostedMemoryTool(name ?? ''))) &&
        typeof id === 'string' &&
        answered.has(id),
    )
  );
}

export function resumeRequirements(plan: HostedApprovalContinuation) {
  const other = plan.calls.filter(({ call }) => !isLocalInfoTool(call.name));
  return {
    infoOnly: other.length === 0,
    needsRuntime: other.some(
      ({ call }) =>
        call.name !== 'agent' &&
        call.name !== HOSTED_DELEGATION_TOOL.name &&
        !isHostedMemoryTool(call.name),
    ),
  };
}

type Binding = HostedWorkspaceBroker['runtime'];

function matches(current: Binding, expected: Binding) {
  return (
    current &&
    expected &&
    current.bindingId === expected.bindingId &&
    current.generation === expected.generation &&
    current.workspaceGeneration === expected.workspaceGeneration
  );
}

export async function refreshMcpWorkerFacts(
  owner: HostedWorkspaceBroker,
  options: HostedWorkspaceBrokerOptions,
  key: ManagedSessionKey,
  signal: AbortSignal,
) {
  const binding = owner.runtime;
  owner.workerEnvironment = undefined;
  if (!binding) return;
  // warm() selects a binding. Never run it on the mounted MCP owner.
  const probe = new HostedWorkspaceBroker(options, key, owner.runtimeSessionId);
  probe.beforeRequest = owner.beforeRequest;
  let ready = false;
  await waitForWorkerFacts(
    probe.warm().then(() => {
      ready = true;
    }),
    signal,
  );
  if (
    ready &&
    matches(owner.runtime, binding) &&
    matches(probe.runtime, binding) &&
    probe.capabilityDigest === owner.capabilityDigest &&
    probe.provisionerKind === owner.provisionerKind
  )
    owner.workerEnvironment = probe.workerEnvironment;
}

export const HOSTED_WORKER_INFO_TOOL: FunctionDeclaration = {
  name: 'get_worker_info',
  description:
    'Read the current Worker environment (null if unknown) and whether run_shell_command is declared. A shell label does not grant permission to execute commands. Takes no arguments.',
  parametersJsonSchema: {
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
};

export function workerInfo(
  broker: HostedWorkspaceBroker,
  tools: readonly FunctionDeclaration[],
  saved?: HostedApprovalContinuation['runtime'],
) {
  return {
    workerEnvironment: matches(broker.runtime, saved ?? broker.runtime)
      ? (broker.workerEnvironment ?? null)
      : null,
    shellAvailable: tools.some((tool) => tool.name === 'run_shell_command'),
  };
}
