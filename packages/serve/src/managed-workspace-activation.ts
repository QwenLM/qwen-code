/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { Application, Request, Response } from 'express';
import {
  authorizeManagedRuntime,
  handleManagedRuntimeJsonError,
  managedRuntimeJsonBody,
  managedRuntimeNoStore,
} from './managed-runtime-attestation-contract.js';
import {
  isRuntimeSessionId,
  type ManagedContextBoot,
  type ManagedContextInstallations,
} from './managed-context-envelope.js';
import {
  MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST,
  MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
} from './managed-extension-profile.js';
import { computeManagedContextDigest } from './managed-workspace-binding.js';
import { PRIVATE_ROOT_CAPABILITY_DIGEST } from './managed-private-root.js';
import type { ManagedToolExecutor } from './managed-runtime-tool-executor.js';

export const WORKSPACE_EXECUTION_PROFILE = 'managed-workspace-execution/1';
export const WORKSPACE_CONTEXT_CONFIG_REF =
  'sha256:5fa15183dcfe582ce54c28bf25aff62801d19038a9ec649e9bfc67b06f2a389f';
export const WORKSPACE_CAPABILITY_DIGEST =
  'sha256:7df3981fa14b397fe09f6ba84ed0c096c71902394da667bf47f3b315866e7f91';
export const MEASURED_WORKSPACE_CAPABILITY_DIGEST =
  'sha256:b2ab403f278282eb8f2ca06c926be96bd3d85877714f64dc926eab535f544580';
// The measured Workspace profile plus the user-terminal surface. Derived from
// the canonical capability string exactly as the extension profiles are; the
// Java control plane pins the same hex in WorkspaceExecutionProfile.
export const MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST = `sha256:${createHash('sha256').update('managed-workspace-execution/2;web-terminal/1').digest('hex')}`;
export const MEASURED_WORKSPACE_EXECUTION_PROFILE =
  'managed-workspace-execution/2';
// Registered external storage plus foreground Shell (#15512 slice C). Its own
// capability, derived from the canonical string exactly as the terminal digest
// above; the Java control plane pins the same hex in WorkspaceExecutionProfile.
export const EXTERNAL_SHELL_CAPABILITY_DIGEST = `sha256:${createHash('sha256').update('managed-workspace-execution/1;external-shell/1').digest('hex')}`;

export function isWorkspaceToolCapability(digest: string): boolean {
  return (
    digest === WORKSPACE_CAPABILITY_DIGEST ||
    digest === EXTERNAL_SHELL_CAPABILITY_DIGEST ||
    isMeasuredWorkspaceCapability(digest)
  );
}

/** The measured result-protocol profiles, with or without the terminal. */
export function isMeasuredWorkspaceCapability(digest: string): boolean {
  return (
    digest === MEASURED_WORKSPACE_CAPABILITY_DIGEST ||
    digest === MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST
  );
}
export const RESIDENT_WORKSPACE_PROFILE = 'resident-workspace-files/1';
export const RESIDENT_WORKSPACE_CAPABILITY_DIGEST =
  'sha256:2cbf6f3825230848a65a546ec70714fbb2a53d1862a6caba73ae4cebf307b4ad';

export interface ManagedShellPublisherModeInput {
  readonly capabilityDigest: string;
  readonly managedExtensions: boolean;
  /** The effective capture flag: the worker passes publication ?? capturePublisher. */
  readonly capturePublisher: boolean;
  readonly remotePublishers: boolean;
}

export interface ManagedShellPublisherMode {
  readonly resident: boolean;
  readonly requiresActivation: boolean;
  readonly remotePublisher: boolean;
  readonly publisher: boolean;
  readonly installRoute: boolean;
}

/**
 * The one derivation of the Shell publisher surface, shared by the worker's
 * route plan and the context worker's mounts so the gate and Express cannot
 * drift apart.
 */
export function resolveManagedShellPublisherMode(
  input: ManagedShellPublisherModeInput,
): ManagedShellPublisherMode {
  const resident =
    input.capabilityDigest === RESIDENT_WORKSPACE_CAPABILITY_DIGEST;
  const requiresActivation =
    isWorkspaceToolCapability(input.capabilityDigest) ||
    resident ||
    input.managedExtensions;
  const remotePublisher =
    !input.capturePublisher && requiresActivation && !resident;
  return {
    resident,
    requiresActivation,
    remotePublisher,
    publisher:
      input.capturePublisher || input.remotePublishers || remotePublisher,
    installRoute: remotePublisher,
  };
}

export const WORKSPACE_ACTIVATION_ROUTE = Object.freeze({
  key: 'activation',
  method: 'POST',
  path: '/internal/managed-runtime/v3/activation',
  protocolVersion: 1,
  requestBodyLimitBytes: 16 * 1024,
  responseBodyLimitBytes: 16 * 1024,
  cacheControl: 'no-store',
} as const);

const KEYS = [
  'contextConfigRef',
  'contextDigest',
  'operation',
  'profile',
  'protocolVersion',
  'sessionId',
].join(',');

export class WorkspaceActivations {
  private readonly sessions = new Map<string, boolean>();

  constructor(
    private readonly options?: {
      readonly onRelease?: (sessionId: string) => void;
    },
  ) {}

  isActive(sessionId: string): boolean {
    return this.sessions.get(sessionId) === true;
  }

  register(
    app: Application,
    boot: ManagedContextBoot,
    installations: ManagedContextInstallations,
    executor: ManagedToolExecutor,
  ): void {
    app.post(
      WORKSPACE_ACTIVATION_ROUTE.path,
      managedRuntimeNoStore,
      authorizeManagedRuntime(boot),
      managedRuntimeJsonBody(WORKSPACE_ACTIVATION_ROUTE.requestBodyLimitBytes),
      async (req: Request, res: Response) => {
        const body: unknown = req.body;
        if (
          body === null ||
          typeof body !== 'object' ||
          Array.isArray(body) ||
          Object.keys(body).sort().join(',') !== KEYS
        ) {
          res.status(400).json({ code: 'managed_activation_invalid' });
          return;
        }
        const request = body as Record<string, unknown>;
        const binding =
          typeof request['sessionId'] === 'string'
            ? installations.installed(request['sessionId'])
            : undefined;
        if (
          request['protocolVersion'] !== 1 ||
          (request['operation'] !== 'activate' &&
            request['operation'] !== 'release') ||
          (boot.capabilityDigest === RESIDENT_WORKSPACE_CAPABILITY_DIGEST
            ? boot.isolationClass !== 'workspace' ||
              request['profile'] !== RESIDENT_WORKSPACE_PROFILE
            : ![
                WORKSPACE_CAPABILITY_DIGEST,
                EXTERNAL_SHELL_CAPABILITY_DIGEST,
                PRIVATE_ROOT_CAPABILITY_DIGEST,
                MEASURED_WORKSPACE_CAPABILITY_DIGEST,
                MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST,
                ...(boot.managedExtensions
                  ? [
                      MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST,
                      MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
                    ]
                  : []),
              ].includes(boot.capabilityDigest) ||
              request['profile'] !==
                (isMeasuredWorkspaceCapability(boot.capabilityDigest)
                  ? MEASURED_WORKSPACE_EXECUTION_PROFILE
                  : WORKSPACE_EXECUTION_PROFILE)) ||
          request['contextConfigRef'] !== WORKSPACE_CONTEXT_CONFIG_REF ||
          // A worker that restarted in place no longer knows its Sessions, so
          // one of them has nothing left to release here.
          (binding === undefined
            ? request['operation'] !== 'release' ||
              executor.isConfined ||
              !isRuntimeSessionId(request['sessionId'])
            : binding.contextConfigRef !== WORKSPACE_CONTEXT_CONFIG_REF ||
              request['contextDigest'] !== computeManagedContextDigest(binding))
        ) {
          res.status(409).json({ code: 'managed_activation_conflict' });
          return;
        }
        const sessionId = request['sessionId'] as string;
        const active = request['operation'] === 'activate';
        // Admission stays open for a deactivation bearing background work:
        // its ordered drain below runs first and rechecks before refusing.
        if (
          active &&
          (!executor.isAdmissionOpen ||
            (executor.isConfined &&
              executor.isSessionAdmissionClosed(sessionId)) ||
            this.sessions.get(sessionId) === false ||
            (boot.capabilityDigest === RESIDENT_WORKSPACE_CAPABILITY_DIGEST &&
              [...this.sessions].some(
                ([id, admitted]) => id !== sessionId && admitted,
              )))
        ) {
          res.status(409).json({ code: 'managed_activation_conflict' });
          return;
        }
        if (
          !active &&
          executor.isConfined &&
          !executor.closeConfinedSessionAdmission(sessionId)
        ) {
          res.status(409).json({ code: 'workspace_writer_unproven' });
          return;
        }
        if (!active && executor.hasActiveSession(sessionId)) {
          // Ordered close: drain this Session's background Shells first;
          // only what still cannot be proven keeps the refusal.
          await executor.stopBackgroundSession(sessionId);
          if (executor.hasActiveSession(sessionId)) {
            res.status(409).json({ code: 'managed_activation_conflict' });
            return;
          }
        }
        this.sessions.set(sessionId, active);
        if (!active) {
          executor.releaseSessionRegistrations(sessionId);
          this.options?.onRelease?.(sessionId);
        }
        res.json({
          ...request,
          runtimeInstanceId: boot.runtimeInstanceId,
          runtimeIncarnation: boot.runtimeIncarnation,
          epoch: boot.epoch,
          active,
        });
      },
      handleManagedRuntimeJsonError,
    );
  }
}
