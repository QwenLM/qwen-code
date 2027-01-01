/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export {
  DEVICE_TOKEN_PREFIX,
  ENROLLMENT_TOKEN_PREFIX,
  computeExternalStorageRef,
  computePhysicalKey,
  constantTimeEquals,
  constantTimeSecretEquals,
  deriveWorkspaceId,
  normalizeUserCode,
  sha256Hex,
} from './crypto-utils.js';
export { GatewayError, isGatewayError } from './errors.js';
export {
  createWorkerGateway,
  type WorkerGatewayInstance,
} from './gateway-server.js';
export { isStrictBase64, requireStrictOrigin } from './http-utils.js';
export {
  HttpJavaWorkspaceClient,
  type JavaWorkspaceRegistrationClient,
  type ManageExternalWorkspaceInput,
  type MaterializeExternalWorkspaceInput,
  type RegisterExternalStorageInput,
} from './java-workspace-client.js';
export {
  RESERVED_TERMINAL_CALL_ID_PREFIX,
  assertNoReservedTerminalCallId,
  buildVirtualMountRoot,
  isAttestPath,
  isOrdinaryToolExecutionPath,
  isSafeRuntimeIdentifier,
  isValidCanonicalHostPath,
  isValidJavaIdentifier,
  isValidJavaRegisteredPath,
  mapHostPathToVirtual,
  mapVirtualPathToHost,
  translateAttestRequestBody,
  translateAttestResponseBody,
  translateBootForWorker,
  type TranslatedBootResult,
} from './path-mapping.js';
export {
  ExternalProviderService,
  type ExternalProviderResponse,
  type ExternalProviderStorageEvidence,
  type ProviderRuntimeState,
  type StorageContinuity,
} from './provider-service.js';
export {
  RelayCoordinator,
  type SendRelayOptions,
} from './relay-coordinator.js';
export {
  SqliteGatewayStore,
  type GatewayStore,
  type HeartbeatUpdate,
} from './store.js';
export {
  CONNECTION_REPLACED_CLOSE_CODE,
  TERMINAL_LOST_CLOSE_CODE,
  TOKEN_REVOKED_CLOSE_CODE,
  WorkerStreamRegistry,
  type OpenTerminalParams,
  type TerminalChannelListener,
} from './stream-registry.js';
export type {
  AuthenticatedWorkerNode,
  DirectoryListEntry,
  DirectoryListResult,
  DirectoryProbeResult,
  JavaWorkspaceApiConfig,
  OperatorAuthConfig,
  PairingKind,
  PairingSessionRecord,
  PairingState,
  PersonalWorkspaceRecord,
  PublicWorkerNode,
  RelayKind,
  RelayedWorkerReply,
  RelayedWorkerRequest,
  RuntimeLeaseRecord,
  RuntimeLeaseState,
  WorkerGatewayConfig,
  WorkerNodeRecord,
  WorkerNodeStatus,
  WorkerOnlineState,
  WorkerResourceSnapshot,
  WorkspaceIsolationClass,
} from './types.js';
export {
  WorkerService,
  toPublicWorkerNode,
  type EnrollResult,
  type EnrollmentTokenResult,
  type PairingPollResult,
  type PairingStartResult,
} from './worker-service.js';
export type {
  WorkspaceWorktreeResult,
  WorktreeBlockerInfo,
  WorktreeCreateResult,
  WorktreeInspectResult,
  WorktreePreflightRemoveResult,
  WorktreeRemoveResult,
} from './worker-worktree.js';
