/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MANAGED_HOOK_MAX_REQUEST_BYTES,
  MANAGED_HOOK_ROUTE,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import { MANAGED_MCP_ROUTE } from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-protocol.js';
import { MANAGED_MONITOR_ROUTE } from '@qwen-code/qwen-code-core/managed-runtime/managed-monitor-protocol.js';
import { MANAGED_SHELL_ROUTE } from '@qwen-code/qwen-code-core/managed-runtime/managed-shell-protocol.js';
import { MANAGED_TERMINAL_ROUTE } from '@qwen-code/qwen-code-core/managed-runtime/managed-terminal-protocol.js';
import { MANAGED_CONTEXT_ROUTES } from './managed-context-envelope.js';
import { OWNED_MANAGED_RUNTIME_ROUTES } from './managed-runtime-attestation-contract.js';
import { WORKSPACE_ACTIVATION_ROUTE } from './managed-workspace-activation.js';

export const MANAGED_CSI_ATTEST_PATH =
  '/internal/managed-runtime/csi/v1/attest';
export const MANAGED_CSI_DRAIN_PATH = '/internal/managed-runtime/csi/v1/drain';
export const MANAGED_CSI_ACK_PATH =
  '/internal/managed-runtime/csi/v1/acknowledge';

export const MANAGED_CSI_ATTEST_ROUTE = Object.freeze({
  method: 'POST',
  path: MANAGED_CSI_ATTEST_PATH,
});

export const MANAGED_CSI_DRAIN_ROUTE = Object.freeze({
  method: 'POST',
  path: MANAGED_CSI_DRAIN_PATH,
});

export const MANAGED_CSI_ACK_ROUTE = Object.freeze({
  method: 'POST',
  path: MANAGED_CSI_ACK_PATH,
});

const EXTERNAL_PUBLICATION_PREFIX = '/internal/managed-runtime/v2/publication:';
export const EXTERNAL_PUBLICATION_ROUTES = Object.freeze(
  ['begin', 'read', 'renew', 'ack', 'discard', 'stop-drained'].map((key) =>
    Object.freeze({
      key,
      method: 'POST',
      path: EXTERNAL_PUBLICATION_PREFIX + key,
      protocolVersion: 2,
      requestBodyLimitBytes: 64 * 1024,
      responseBodyLimitBytes: key === 'read' ? 512 * 1024 : 64 * 1024,
      cacheControl: 'no-store',
    }),
  ),
);

export const MANAGED_EXTENSION_RUNTIME_ROUTE = Object.freeze({
  key: 'extensions',
  method: 'POST',
  path: '/internal/managed-runtime/v3/extensions',
});

export const MANAGED_EXTENSION_RETIRE_ROUTE = Object.freeze({
  key: 'extension-retire',
  method: 'POST',
  path: '/internal/managed-runtime/v3/extensions/retire',
});

/** Broker-only: gives up a call that a previous process of this worker ran. */
export const MANAGED_RUNTIME_FENCE_ROUTE = Object.freeze({
  key: 'fence',
  method: 'POST',
  path: '/internal/managed-runtime/v2/fence',
  protocolVersion: 2,
  requestBodyLimitBytes: 16 * 1024,
  responseBodyLimitBytes: 16 * 1024,
  cacheControl: 'no-store',
} as const);

export const MANAGED_EXTENSION_UPLOAD_ROUTE = Object.freeze({
  key: 'extension-package-upload',
  method: 'PUT',
  path: '/internal/managed-runtime/v3/extensions/packages/:digest',
});

export const MANAGED_EXTENSION_PROBE_ROUTE = Object.freeze({
  key: 'extension-package-probe',
  method: 'POST',
  path: '/internal/managed-runtime/v3/extensions/packages/probe',
});

export const MANAGED_EXTENSION_COMMAND_ROUTE = Object.freeze({
  key: 'extension-command',
  method: 'POST',
  path: '/internal/managed-runtime/v3/extensions/commands',
});

export const MANAGED_TERMINAL_WORKER_ROUTE = Object.freeze({
  key: 'terminal-control',
  method: 'POST',
  path: MANAGED_TERMINAL_ROUTE,
  protocolVersion: 1,
  requestBodyLimitBytes: 16 * 1024,
  responseBodyLimitBytes: 64 * 1024,
  cacheControl: 'no-store',
} as const);

export const MANAGED_USER_SHELL_WORKER_ROUTE = Object.freeze({
  key: 'user-shell',
  method: 'POST',
  path: '/internal/managed-runtime/v3/user-shell',
  protocolVersion: 1,
  requestBodyLimitBytes: 64 * 1024,
  responseBodyLimitBytes: 128 * 1024,
  cacheControl: 'no-store',
} as const);

export const MANAGED_RUNTIME_PROVIDER_ROUTE = Object.freeze({
  key: 'provider-control',
  method: 'POST',
  path: '/internal/managed-runtime/provider/v1/control',
  protocolVersion: 1,
  requestBodyLimitBytes: 8 * 1024 * 1024,
  responseBodyLimitBytes: 8 * 1024 * 1024,
  cacheControl: 'no-store',
} as const);

export const MANAGED_DELIVERABLE_MAX_CHUNK_BYTES = 512 * 1024;
export const MANAGED_DELIVERABLE_MAX_TOTAL_BYTES = 128 * 1024 * 1024;

export class ManagedRuntimeProviderProtocolError extends Error {
  constructor(
    message = 'Managed Runtime provider request is invalid.',
    readonly status = 400,
    readonly code = 'managed_runtime_provider_invalid',
  ) {
    super(message);
    this.name = 'ManagedRuntimeProviderProtocolError';
  }
}

export const MANAGED_MCP_WORKER_ROUTE = Object.freeze({
  key: 'mcp',
  method: 'POST',
  path: MANAGED_MCP_ROUTE,
  protocolVersion: 1,
  requestBodyLimitBytes: 256 * 1024,
  responseBodyLimitBytes: 1024 * 1024,
  cacheControl: 'no-store',
} as const);

export const MANAGED_MCP_DEFINITIONS_WORKER_ROUTE = Object.freeze({
  ...MANAGED_MCP_WORKER_ROUTE,
  key: 'mcp-definitions',
  path: `${MANAGED_MCP_ROUTE}/definitions`,
  requestBodyLimitBytes: 4096,
} as const);

/** Broker-only: closes an idle parked owner's connections. */
export const MANAGED_MCP_RECLAIM_WORKER_ROUTE = Object.freeze({
  ...MANAGED_MCP_WORKER_ROUTE,
  key: 'mcp-reclaim',
  path: `${MANAGED_MCP_ROUTE}/reclaim`,
  requestBodyLimitBytes: 4096,
} as const);

export const MANAGED_HOOK_WORKER_ROUTE = Object.freeze({
  key: 'hook',
  method: 'POST',
  path: MANAGED_HOOK_ROUTE,
  protocolVersion: 1,
  requestBodyLimitBytes: MANAGED_HOOK_MAX_REQUEST_BYTES,
  responseBodyLimitBytes: 1024 * 1024,
  cacheControl: 'no-store',
} as const);

export const MANAGED_SHELL_WORKER_ROUTE = Object.freeze({
  key: 'shell',
  method: 'POST',
  path: MANAGED_SHELL_ROUTE,
  protocolVersion: 1,
  requestBodyLimitBytes: 16 * 1024,
  responseBodyLimitBytes: 64 * 1024,
  cacheControl: 'no-store',
} as const);

export const MANAGED_MONITOR_WORKER_ROUTE = Object.freeze({
  key: 'monitor',
  method: 'POST',
  path: MANAGED_MONITOR_ROUTE,
  protocolVersion: 1,
  requestBodyLimitBytes: 16 * 1024,
  responseBodyLimitBytes: 64 * 1024,
  cacheControl: 'no-store',
} as const);

export const MANAGED_SHELL_PUBLISHER_ROUTE = Object.freeze({
  key: 'publisher',
  method: 'POST',
  path: '/internal/managed-runtime/v3/publisher',
  protocolVersion: 3,
  requestBodyLimitBytes: 16 * 1024,
  responseBodyLimitBytes: 64 * 1024,
  cacheControl: 'no-store',
} as const);

export const MANAGED_SHELL_PUBLISHER_DETACH_ROUTE = Object.freeze({
  key: 'publisherDetach',
  method: 'POST',
  path: '/internal/managed-runtime/v3/publisher/detach',
  protocolVersion: 3,
  requestBodyLimitBytes: 16 * 1024,
  responseBodyLimitBytes: 16 * 1024,
  cacheControl: 'no-store',
} as const);

export const MANAGED_OBSERVATION_PULL_ROUTE = Object.freeze({
  key: 'observationPull',
  method: 'POST',
  path: '/internal/managed-runtime/v3/observations/pull',
  protocolVersion: 3,
  requestBodyLimitBytes: 16 * 1024,
  responseBodyLimitBytes: 16 * 1024 * 1024,
  cacheControl: 'no-store',
} as const);

export const PUBLICATION_INSTALL_ROUTE = Object.freeze({
  key: 'publication-install',
  method: 'POST',
  path: '/internal/managed-runtime/v3/publications:install',
  protocolVersion: 3,
  requestBodyLimitBytes: 64 * 1024,
  responseBodyLimitBytes: 16 * 1024,
  cacheControl: 'no-store',
});

export const MANAGED_RUNTIME_TOOL_V4_ROUTES = (
  ['execute', 'status', 'cancel', 'acknowledge'] as const
).map((key) => ({
  key: 'measured-' + key,
  method: 'POST' as const,
  path: '/internal/managed-runtime/v4/' + key,
  protocolVersion: 4,
  requestBodyLimitBytes: key === 'execute' ? 256 * 1024 : 16 * 1024,
  responseBodyLimitBytes: 1024 * 1024 + 4096,
  cacheControl: 'no-store' as const,
}));

/** Routes registered for a confined foreground-Shell worker. */
export const CONFINED_CONTEXT_WORKER_ROUTES = Object.freeze([
  ...MANAGED_CONTEXT_ROUTES,
  WORKSPACE_ACTIVATION_ROUTE,
  ...OWNED_MANAGED_RUNTIME_ROUTES.filter((route) => route.key !== 'attest'),
]);

/**
 * The routes of a worker booted with v2. Attestation v2 is not among them,
 * so it answers 404 and the Runtime never presents two identities.
 */
export const MANAGED_CONTEXT_WORKER_ROUTES = Object.freeze([
  ...MANAGED_CONTEXT_ROUTES,
  WORKSPACE_ACTIVATION_ROUTE,
  MANAGED_MCP_WORKER_ROUTE,
  MANAGED_MCP_DEFINITIONS_WORKER_ROUTE,
  MANAGED_MCP_RECLAIM_WORKER_ROUTE,
  MANAGED_HOOK_WORKER_ROUTE,
  MANAGED_SHELL_WORKER_ROUTE,
  MANAGED_MONITOR_WORKER_ROUTE,
  MANAGED_RUNTIME_PROVIDER_ROUTE,
  ...OWNED_MANAGED_RUNTIME_ROUTES.filter((route) => route.key !== 'attest'),
]);
