/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const MANAGED_LOCAL_EXTERNAL_SHELL_ENV_KEY =
  'QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL';

export const MANAGED_LOCAL_EXTERNAL_SHELL_TOOL_PUBLICATION_DEFAULTS =
  Object.freeze({
    executionBytes: 16_777_216,
    sessionBytes: 67_108_864,
    tenantBytes: 268_435_456,
    activeCaptures: 8,
    entryConcurrency: 2,
    operationTimeout: '60s',
    claimTimeout: '30s',
    verificationBytesPerSecond: 1_048_576,
    maxVerificationTimeout: '120s',
    gcEnabled: true,
  } as const);

const EXTERNAL_SHELL_APPROVAL_MODES = new Set(['default', 'auto-edit']);

export function assertExternalWorkspaceShellApprovalMode(
  approvalMode: string | undefined,
): 'default' | 'auto-edit' {
  const normalized = approvalMode?.trim().toLowerCase() ?? '';
  if (!EXTERNAL_SHELL_APPROVAL_MODES.has(normalized)) {
    throw new Error(
      `External workspace Shell (${MANAGED_LOCAL_EXTERNAL_SHELL_ENV_KEY}=true) cannot be enabled with approval mode "${approvalMode ?? ''}". The deployment default must be "default" or "auto-edit"; a Session owner may later select classifier auto or Full Access only when the Harness advertises external-shell-approval-selection/1.`,
    );
  }
  return normalized as 'default' | 'auto-edit';
}

export function validateLoopbackPublicationServiceBaseUrl(
  raw: string | undefined,
  validateOrigin: (value: string, label: string) => string,
  isLoopbackHost: (hostname: string) => boolean,
): string {
  const trimmed = raw?.trim();
  if (!trimmed) {
    throw new Error(
      'External workspace Shell requires a loopback tool-publication service URL.',
    );
  }
  const normalized = validateOrigin(trimmed, 'tool publication service URL');
  const parsed = new URL(normalized);
  if (parsed.protocol !== 'http:' || !isLoopbackHost(parsed.hostname)) {
    throw new Error(
      `Tool publication service URL must be a loopback http:// URL: "${raw}".`,
    );
  }
  return normalized;
}

export function buildManagedLocalExternalShellJavaEnv(params: {
  readonly approvalMode: string | undefined;
  readonly publicationServiceBaseUrl: string | undefined;
  readonly validateOrigin: (value: string, label: string) => string;
  readonly isLoopbackHost: (hostname: string) => boolean;
}): Record<string, string> {
  assertExternalWorkspaceShellApprovalMode(params.approvalMode);
  const serviceBaseUrl = validateLoopbackPublicationServiceBaseUrl(
    params.publicationServiceBaseUrl,
    params.validateOrigin,
    params.isLoopbackHost,
  );
  const d = MANAGED_LOCAL_EXTERNAL_SHELL_TOOL_PUBLICATION_DEFAULTS;
  return {
    QWEN_MANAGED_AGENT_EXTERNAL_WORKSPACE_SHELL_ENABLED: 'true',
    QWEN_MANAGED_AGENT_RUNTIME_BROKER_BOUND_SESSION_ISOLATION_CLASS: 'session',
    QWEN_MANAGED_AGENT_OBJECT_STORAGE_ENABLED: 'false',
    QWEN_MANAGED_AGENT_TOOL_PUBLICATION_ENABLED: 'true',
    QWEN_MANAGED_AGENT_TOOL_PUBLICATION_GC_ENABLED: String(d.gcEnabled),
    QWEN_MANAGED_AGENT_TOOL_PUBLICATION_SERVICE_BASE_URL: serviceBaseUrl,
    QWEN_MANAGED_AGENT_TOOL_PUBLICATION_EXECUTION_BYTES: String(
      d.executionBytes,
    ),
    QWEN_MANAGED_AGENT_TOOL_PUBLICATION_SESSION_BYTES: String(d.sessionBytes),
    QWEN_MANAGED_AGENT_TOOL_PUBLICATION_TENANT_BYTES: String(d.tenantBytes),
    QWEN_MANAGED_AGENT_TOOL_PUBLICATION_ACTIVE_CAPTURES: String(
      d.activeCaptures,
    ),
    QWEN_MANAGED_AGENT_TOOL_PUBLICATION_ENTRY_CONCURRENCY: String(
      d.entryConcurrency,
    ),
    QWEN_MANAGED_AGENT_TOOL_PUBLICATION_OPERATION_TIMEOUT: d.operationTimeout,
    QWEN_MANAGED_AGENT_TOOL_PUBLICATION_CLAIM_TIMEOUT: d.claimTimeout,
    QWEN_MANAGED_AGENT_TOOL_PUBLICATION_VERIFICATION_BYTES_PER_SECOND: String(
      d.verificationBytesPerSecond,
    ),
    QWEN_MANAGED_AGENT_TOOL_PUBLICATION_MAX_VERIFICATION_TIMEOUT:
      d.maxVerificationTimeout,
  };
}

export function buildManagedLocalExternalShellSpringProperties(
  serviceBaseUrl: string,
): Record<string, string | number | boolean> {
  const d = MANAGED_LOCAL_EXTERNAL_SHELL_TOOL_PUBLICATION_DEFAULTS;
  return {
    'qwen.managed-agent.harness.external-workspace-shell-enabled': true,
    'qwen.managed-agent.runtime-broker.bound-session-isolation-class':
      'session',
    'qwen.managed-agent.object-storage.enabled': false,
    'qwen.managed-agent.tool-publication.enabled': true,
    'qwen.managed-agent.tool-publication.gc-enabled': d.gcEnabled,
    'qwen.managed-agent.tool-publication.service-base-url': serviceBaseUrl,
    'qwen.managed-agent.tool-publication.execution-bytes': d.executionBytes,
    'qwen.managed-agent.tool-publication.session-bytes': d.sessionBytes,
    'qwen.managed-agent.tool-publication.tenant-bytes': d.tenantBytes,
    'qwen.managed-agent.tool-publication.active-captures': d.activeCaptures,
    'qwen.managed-agent.tool-publication.entry-concurrency': d.entryConcurrency,
    'qwen.managed-agent.tool-publication.operation-timeout': d.operationTimeout,
    'qwen.managed-agent.tool-publication.claim-timeout': d.claimTimeout,
    'qwen.managed-agent.tool-publication.verification-bytes-per-second':
      d.verificationBytesPerSecond,
    'qwen.managed-agent.tool-publication.max-verification-timeout':
      d.maxVerificationTimeout,
  };
}
