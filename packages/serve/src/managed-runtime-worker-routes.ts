/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { MANAGED_TOOL_RESULT_ROUTES } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import { OWNED_MANAGED_RUNTIME_ROUTES } from './managed-runtime-attestation-contract.js';
import {
  CONFINED_CONTEXT_WORKER_ROUTES,
  EXTERNAL_PUBLICATION_ROUTES,
  MANAGED_CONTEXT_WORKER_ROUTES,
  MANAGED_CSI_ACK_ROUTE,
  MANAGED_CSI_ATTEST_ROUTE,
  MANAGED_CSI_DRAIN_ROUTE,
  MANAGED_EXTENSION_COMMAND_ROUTE,
  MANAGED_EXTENSION_PROBE_ROUTE,
  MANAGED_EXTENSION_RETIRE_ROUTE,
  MANAGED_EXTENSION_RUNTIME_ROUTE,
  MANAGED_EXTENSION_UPLOAD_ROUTE,
  MANAGED_HOOK_WORKER_ROUTE,
  MANAGED_MCP_DEFINITIONS_WORKER_ROUTE,
  MANAGED_MCP_RECLAIM_WORKER_ROUTE,
  MANAGED_MCP_WORKER_ROUTE,
  MANAGED_MONITOR_WORKER_ROUTE,
  MANAGED_OBSERVATION_PULL_ROUTE,
  MANAGED_RUNTIME_FENCE_ROUTE,
  MANAGED_RUNTIME_PROVIDER_ROUTE,
  MANAGED_RUNTIME_TOOL_V4_ROUTES,
  MANAGED_SHELL_PUBLISHER_DETACH_ROUTE,
  MANAGED_SHELL_PUBLISHER_ROUTE,
  MANAGED_SHELL_WORKER_ROUTE,
  MANAGED_TERMINAL_WORKER_ROUTE,
  MANAGED_USER_SHELL_WORKER_ROUTE,
  PUBLICATION_INSTALL_ROUTE,
} from './managed-runtime-route-definitions.js';
export { EXTERNAL_PUBLICATION_ROUTES };
import {
  EXTERNAL_SHELL_CAPABILITY_DIGEST,
  isMeasuredWorkspaceCapability,
  MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST,
  resolveManagedShellPublisherMode,
} from './managed-workspace-activation.js';
import { MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST } from './managed-extension-profile.js';

/**
 * Worker routes that require shell/process execution privileges and are
 * omitted when a runtime worker is booted with `disableShell: true`.
 */
export const SHELL_RESTRICTED_WORKER_ROUTES: ReadonlySet<{
  readonly method: string;
  readonly path: string;
}> = new Set([
  MANAGED_TERMINAL_WORKER_ROUTE,
  MANAGED_USER_SHELL_WORKER_ROUTE,
  MANAGED_HOOK_WORKER_ROUTE,
  MANAGED_MCP_WORKER_ROUTE,
  MANAGED_MCP_DEFINITIONS_WORKER_ROUTE,
  MANAGED_MCP_RECLAIM_WORKER_ROUTE,
  MANAGED_SHELL_WORKER_ROUTE,
  MANAGED_MONITOR_WORKER_ROUTE,
]);

/**
 * Single-source path allowlist for Personal NAT Worker `RUNTIME_HTTP`
 * forwarding: base routes always permitted for authenticated runtimes
 * (explicitly including `EXTERNAL_PUBLICATION_ROUTES`), and
 * shell/terminal/hook/mcp/monitor routes permitted only when shell is enabled.
 */
export const PERSONAL_WORKER_SHELL_RUNTIME_PATHS: ReadonlySet<string> = new Set(
  [...SHELL_RESTRICTED_WORKER_ROUTES].map((route) => route.path),
);

export const PERSONAL_WORKER_BASE_RUNTIME_PATHS: ReadonlySet<string> = new Set(
  [
    ...OWNED_MANAGED_RUNTIME_ROUTES,
    ...MANAGED_CONTEXT_WORKER_ROUTES,
    ...MANAGED_RUNTIME_TOOL_V4_ROUTES,
    ...MANAGED_TOOL_RESULT_ROUTES,
    ...EXTERNAL_PUBLICATION_ROUTES,
    MANAGED_SHELL_PUBLISHER_ROUTE,
    MANAGED_SHELL_PUBLISHER_DETACH_ROUTE,
    MANAGED_OBSERVATION_PULL_ROUTE,
    PUBLICATION_INSTALL_ROUTE,
  ]
    .filter((route) => !SHELL_RESTRICTED_WORKER_ROUTES.has(route))
    .map((route) => route.path),
);

export interface ManagedRuntimeWorkerRouteInput {
  readonly bootVersion: 1 | 2;
  readonly capabilityDigest: string;
  readonly confinementQualified?: boolean;
  readonly managedExtensions: boolean;
  readonly csi: boolean;
  readonly sshRoute?: { readonly method: string; readonly path: string };
  readonly capturePublisher: boolean;
  readonly remotePublishers: boolean;
  readonly publication: boolean;
  readonly disableShell?: boolean;
}

export interface ManagedRuntimeWorkerRoutePlan {
  readonly routes: ReadonlyArray<{
    readonly method: string;
    readonly path: string;
  }>;
  readonly toolV4: boolean;
  readonly toolResult: boolean;
  readonly publicationInstall: boolean;
}

/**
 * The single derivation of the Managed Runtime worker's route surface. The
 * outer gate admits exactly `routes`; the context worker's mounts consume the
 * same publisher-mode derivation, so a route cannot be mounted without being
 * gated. See docs/design/2026-11-10-managed-runtime-route-single-source.md.
 */
import { PRIVATE_ROOT_CAPABILITY_DIGEST } from './managed-private-root.js';

export function resolveManagedRuntimeWorkerRoutePlan(
  input: ManagedRuntimeWorkerRouteInput,
): ManagedRuntimeWorkerRoutePlan {
  if (input.capabilityDigest === PRIVATE_ROOT_CAPABILITY_DIGEST) {
    return {
      routes: input.confinementQualified
        ? CONFINED_CONTEXT_WORKER_ROUTES
        : CONFINED_CONTEXT_WORKER_ROUTES.slice(0, 1),
      toolV4: false,
      toolResult: false,
      publicationInstall: false,
    };
  }
  const shellDisabled = input.disableShell === true;
  const admitsUserShell =
    !shellDisabled &&
    (input.capabilityDigest === MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST ||
      input.capabilityDigest === EXTERNAL_SHELL_CAPABILITY_DIGEST ||
      input.capabilityDigest === MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST);
  const terminalControlRoutes = admitsUserShell
    ? [MANAGED_TERMINAL_WORKER_ROUTE, MANAGED_USER_SHELL_WORKER_ROUTE]
    : [];
  if (input.bootVersion === 1) {
    return {
      routes: [
        ...OWNED_MANAGED_RUNTIME_ROUTES,
        MANAGED_RUNTIME_PROVIDER_ROUTE,
        ...terminalControlRoutes,
      ],
      toolV4: false,
      toolResult: false,
      publicationInstall: false,
    };
  }
  const mode = resolveManagedShellPublisherMode({
    capabilityDigest: input.capabilityDigest,
    managedExtensions: input.managedExtensions,
    capturePublisher:
      input.capturePublisher || (input.publication && !input.managedExtensions),
    remotePublishers: input.remotePublishers,
  });
  const toolV4 = isMeasuredWorkspaceCapability(input.capabilityDigest);
  const routes = [
    ...MANAGED_CONTEXT_WORKER_ROUTES,
    ...terminalControlRoutes,
    ...(toolV4 ? MANAGED_RUNTIME_TOOL_V4_ROUTES : []),
    ...(input.managedExtensions
      ? [
          MANAGED_EXTENSION_RUNTIME_ROUTE,
          MANAGED_EXTENSION_UPLOAD_ROUTE,
          MANAGED_EXTENSION_PROBE_ROUTE,
          MANAGED_EXTENSION_RETIRE_ROUTE,
          MANAGED_EXTENSION_COMMAND_ROUTE,
        ]
      : []),
    ...(input.csi
      ? [
          MANAGED_CSI_ATTEST_ROUTE,
          MANAGED_CSI_DRAIN_ROUTE,
          MANAGED_CSI_ACK_ROUTE,
        ]
      : []),
    ...(mode.publisher ? MANAGED_TOOL_RESULT_ROUTES : []),
    // The main listener serves the same publication channels as the
    // dedicated publication listener (#15685's shared-channel contract);
    // the gate must admit what the mount registers.
    ...(input.publication ? EXTERNAL_PUBLICATION_ROUTES : []),
    ...(input.publication && input.managedExtensions
      ? [MANAGED_RUNTIME_FENCE_ROUTE]
      : []),
    ...(input.sshRoute ? [input.sshRoute] : []),
    ...(input.remotePublishers
      ? [
          MANAGED_SHELL_PUBLISHER_ROUTE,
          MANAGED_SHELL_PUBLISHER_DETACH_ROUTE,
          MANAGED_OBSERVATION_PULL_ROUTE,
        ]
      : []),
    ...(mode.installRoute ? [PUBLICATION_INSTALL_ROUTE] : []),
  ];
  return {
    routes: shellDisabled
      ? routes.filter((route) => !SHELL_RESTRICTED_WORKER_ROUTES.has(route))
      : routes,
    toolV4,
    toolResult: mode.publisher,
    publicationInstall: mode.installRoute,
  };
}
