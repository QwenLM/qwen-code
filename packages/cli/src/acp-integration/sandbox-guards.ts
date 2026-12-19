/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import type { Config } from '@qwen-code/qwen-code-core';
import type { SessionExecutionEngine } from '@qwen-code/qwen-code-core/services/session-execution-engine.js';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '@qwen-code/acp-bridge/status';
import {
  executionSandboxPolicyBinding,
  InvalidExecutionSandboxConfigError,
  SERVE_EXECUTION_SANDBOX_BINDING_ENV,
  type ExecutionSandboxSettings,
} from '../config/execution-sandbox-settings.js';
import type { Settings } from '../config/settings.js';

const unsupportedSandboxMethods = new Set<string>([
  SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots,
  SERVE_CONTROL_EXT_METHODS.sessionCd,
  SERVE_CONTROL_EXT_METHODS.sessionBranch,
  SERVE_CONTROL_EXT_METHODS.sessionForkAgent,
  SERVE_CONTROL_EXT_METHODS.sessionModRow,
  SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction,
  SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd,
  SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeRemove,
  SERVE_CONTROL_EXT_METHODS.sessionManagedConversationBindingCommit,
  SERVE_CONTROL_EXT_METHODS.sessionManagedConversationBindingRelease,
]);

export function isSandboxExtMethodAllowed(method: string): boolean {
  return !(
    method.startsWith('qwen/control/workspace/') ||
    method.startsWith('qwen/skills/') ||
    method.startsWith('qwen/session/sources/') ||
    method.startsWith('qwen/session/mcp-app/') ||
    (method.startsWith('qwen/settings/') &&
      method !== 'qwen/settings/getCore') ||
    unsupportedSandboxMethods.has(method)
  );
}

export function assertSandboxAcpHostAllowed(
  config: Pick<Config, 'getShellExecutionSandbox'>,
  hostExecutionEngine: SessionExecutionEngine,
  externalToolGuardRequired: boolean,
): void {
  if (
    config.getShellExecutionSandbox?.() &&
    (hostExecutionEngine === 'managed' || externalToolGuardRequired)
  ) {
    throw new Error(
      'Tool execution sandbox does not support managed ACP runtime or external tool guard hosts.',
    );
  }
}

export function snapshotBootstrapExecutionSandbox(
  config: Pick<Config, 'getShellExecutionSandbox'>,
): ExecutionSandboxSettings | undefined {
  const policy = config.getShellExecutionSandbox?.();
  if (!policy) return undefined;
  return {
    ...(policy.requestedBackend ? { backend: policy.requestedBackend } : {}),
    filesystem: policy.filesystem,
    network: policy.network,
  };
}

/**
 * `qwen serve` pins the operator policy at boot and hands every spawned child
 * that digest, but the child loads its own settings afterwards: a policy edited
 * inside that window would run tools the daemon never advertised. Refuse the
 * handshake rather than serve a mismatched child.
 */
export function assertBootstrapExecutionSandboxMatchesParent(
  config: Pick<Config, 'getShellExecutionSandbox'>,
): void {
  const pinned = process.env[SERVE_EXECUTION_SANDBOX_BINDING_ENV];
  if (pinned === undefined) return;
  const effective = snapshotBootstrapExecutionSandbox(config);
  if (
    effective === undefined ||
    executionSandboxPolicyBinding(effective) !== pinned
  ) {
    throw RequestError.invalidParams(
      { errorKind: 'unsupported_operation' },
      'tools.executionSandbox changed while qwen serve was running. Restart qwen serve to apply it.',
    );
  }
}

export function getSandboxMcpCapabilities(
  config: Pick<Config, 'getShellExecutionSandbox'>,
): { sse: boolean; http: boolean } {
  return config.getShellExecutionSandbox?.()
    ? { sse: false, http: false }
    : { sse: true, http: true };
}

export function assertSandboxExtMethodAllowed(
  bootstrapConfig: Pick<Config, 'getShellExecutionSandbox'>,
  sessionConfig: Pick<Config, 'getShellExecutionSandbox'> | undefined,
  method: string,
): void {
  if (
    (bootstrapConfig.getShellExecutionSandbox?.() ||
      sessionConfig?.getShellExecutionSandbox?.()) &&
    !isSandboxExtMethodAllowed(method)
  ) {
    throw RequestError.invalidParams(
      { errorKind: 'unsupported_operation' },
      'This operation is unavailable with tools.executionSandbox.',
    );
  }
}

export function assertSandboxRewindAllowed(
  config: Pick<Config, 'getShellExecutionSandbox'>,
  rewindFiles: unknown,
): void {
  if (config.getShellExecutionSandbox?.() && rewindFiles !== false) {
    throw RequestError.invalidParams(
      { errorKind: 'unsupported_operation' },
      'File restore is unavailable with tools.executionSandbox. Pass rewindFiles: false for conversation-only rewind.',
    );
  }
}

export function assertSandboxSessionRequestAllowed(
  bootstrapConfig: Pick<Config, 'getShellExecutionSandbox'>,
  options: {
    mcpServerCount: number;
    provisionalWorkspace: boolean;
    agentHostReadOnly: boolean;
    executionEngine?: SessionExecutionEngine;
    initialWorkingDir?: string;
  },
): void {
  if (!bootstrapConfig.getShellExecutionSandbox?.()) return;
  if (options.mcpServerCount > 0) {
    throw RequestError.invalidParams(
      { errorKind: 'unsupported_operation' },
      'tools.executionSandbox does not support MCP servers in ACP sessions.',
    );
  }
  if (
    options.provisionalWorkspace ||
    options.agentHostReadOnly ||
    options.executionEngine === 'managed' ||
    options.initialWorkingDir !== undefined
  ) {
    throw RequestError.invalidParams(
      { errorKind: 'unsupported_operation' },
      'This session configuration is unavailable with tools.executionSandbox.',
    );
  }
}

export function prepareSandboxedSessionSettings(
  bootstrapConfig: Pick<Config, 'getShellExecutionSandbox'>,
  merged: Settings,
  options: {
    mcpServerCount: number;
    provisionalWorkspace: boolean;
    agentHostReadOnly: boolean;
    executionEngine?: SessionExecutionEngine;
    initialWorkingDir?: string;
  },
): Settings {
  const bootstrapSandbox = snapshotBootstrapExecutionSandbox(bootstrapConfig);
  if (!bootstrapSandbox) return merged;
  assertSandboxSessionRequestAllowed(bootstrapConfig, options);
  return {
    ...merged,
    tools: { ...merged.tools, executionSandbox: bootstrapSandbox },
  };
}

export function assertSandboxSessionConfigPreserved(
  bootstrapConfig: Pick<Config, 'getShellExecutionSandbox'>,
  config: Pick<Config, 'getShellExecutionSandbox'>,
): void {
  if (
    bootstrapConfig.getShellExecutionSandbox?.() &&
    !config.getShellExecutionSandbox?.()
  ) {
    throw RequestError.invalidParams(
      { errorKind: 'unsupported_operation' },
      'Sandboxed ACP host requires tools.executionSandbox on every session.',
    );
  }
}

export function mapSandboxConfigRequestError(error: unknown): never | void {
  if (error instanceof InvalidExecutionSandboxConfigError) {
    throw RequestError.invalidParams(
      { errorKind: 'unsupported_operation' },
      error.message,
    );
  }
}
