/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { Application, RequestHandler } from 'express';
import { markAccessLogError } from './server/access-log.js';
import { MANAGED_SHELL_ENVIRONMENT_FEATURE } from '@qwen-code/qwen-code-core/managed-runtime/managed-shell-environment.js';
import {
  MANAGED_DISABLED_SKILLS_FEATURE,
  MANAGED_HOST_INSTRUCTIONS_FEATURE,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-turn-settings.js';
import type { HostedHarnessCapabilities } from './types.js';
import {
  HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE,
  HOSTED_WORKSPACE_EXTERNAL_SHELL_PROFILE,
} from './hosted-workspace-profiles.js';
import { CONFINED_SHELL_PROFILE } from './managed-private-root.js';

export const HOSTED_HARNESS_CAPABILITY_DIGEST_ENV =
  'QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST';
export const HOSTED_LIFECYCLE_V2_PROFILES_ENV =
  'QWEN_HOSTED_LIFECYCLE_V2_PROFILES';
export const HOSTED_HARNESS_WORK_URL_ENV = 'QWEN_MANAGED_HARNESS_WORK_URL';
export const HOSTED_PACKAGE_PREPARATION_PREFIX =
  '/internal/hosted-harness/v1/managed-packages';
export const HOSTED_SESSION_IMPORT_PREFIX = '/internal/hosted-session-imports';
export const HOSTED_SESSION_IMPORT_FEATURE = 'hosted-session-import/1';
const LIFECYCLE_V2_PROFILES = [
  CONFINED_SHELL_PROFILE,
  'hosted-workspace-files/1',
  'hosted-workspace-shell/1',
  'hosted-workspace-shell/3',
  'hosted-workspace-shell/4',
  'hosted-workspace-mcp/1',
] as const;
export const HOSTED_HARNESS_PROTOCOL_VERSION = 1 as const;
export const HOSTED_HARNESS_PROTOCOL_HEADER = 'X-Qwen-Harness-Protocol-Version';
export const HOSTED_HARNESS_BOOT_ID_HEADER = 'X-Qwen-Harness-Boot-Id';
export const HOSTED_HARNESS_UPGRADE = 'qwen-hosted-harness/1';
/** When the work poll received the prompt, in epoch milliseconds. */
export const HOSTED_TURN_RECEIVED_HEADER = 'x-qwen-turn-received-at';

const CAPABILITY_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export type HostedHarnessContract = HostedHarnessCapabilities;

export function isHostedHarnessCapabilityDigest(value: string): boolean {
  return CAPABILITY_DIGEST_PATTERN.test(value);
}

export function createHostedHarnessContract(
  capabilityDigest: string,
  bootId: string = randomUUID(),
  lifecycleV2Profiles: readonly string[] = (
    process.env[HOSTED_LIFECYCLE_V2_PROFILES_ENV] ??
    'hosted-workspace-files/1,hosted-workspace-shell/1,hosted-workspace-confined-shell/1'
  )
    .split(',')
    .filter(Boolean),
  instanceId: string | undefined = process.env[
    'QWEN_HOSTED_HARNESS_INSTANCE_ID'
  ],
  workPull: boolean = process.env[HOSTED_HARNESS_WORK_URL_ENV] !== undefined,
): HostedHarnessContract {
  if (
    lifecycleV2Profiles.some(
      (profile) =>
        !(LIFECYCLE_V2_PROFILES as readonly string[]).includes(profile),
    ) ||
    new Set(lifecycleV2Profiles).size !== lifecycleV2Profiles.length
  ) {
    throw new Error(
      `${HOSTED_LIFECYCLE_V2_PROFILES_ENV} must list exact supported profiles once.`,
    );
  }
  if (!isHostedHarnessCapabilityDigest(capabilityDigest)) {
    throw new Error(
      `${HOSTED_HARNESS_CAPABILITY_DIGEST_ENV} must be sha256:<64 lowercase hex characters>.`,
    );
  }
  if (!UUID_PATTERN.test(bootId)) {
    throw new Error('Hosted Harness bootId must be an RFC UUID v1-v5.');
  }
  if (instanceId !== undefined && !/^[A-Za-z0-9._:-]{1,128}$/u.test(instanceId))
    throw new Error('Invalid Hosted Harness instance identity.');
  return Object.freeze({
    ...(instanceId === undefined ? {} : { instanceId }),
    protocolVersions: Object.freeze({
      current: HOSTED_HARNESS_PROTOCOL_VERSION,
      supported: Object.freeze([HOSTED_HARNESS_PROTOCOL_VERSION] as const),
    }),
    bootId: bootId.toLowerCase(),
    capabilityDigest,
    lifecycleProtocolVersion: 1,
    lifecycleV2Profiles: Object.freeze([...lifecycleV2Profiles]),
    titleProtocolVersion: 1,
    features: Object.freeze([
      ...(instanceId === undefined
        ? []
        : [
            'harness-pool-owner/1',
            'harness-instance-lifecycle/1',
            // Advertised only where the work poll runs: the control plane
            // stops placing released Sessions by push once a pool has it,
            // and reaches the Sessions a poller claimed through its poll,
            // asking it to push their Turns' events (events/push). With
            // first placement it also takes claims of Sessions never created,
            // whose create then arrives through its poll. It also prepares
            // packages any poller may take, moving their bytes through
            // signed object storage links. Its polls renew a per-boot lease
            // that bounds every writer it acquires.
            ...(workPull
              ? [
                  'work-pull/1',
                  'holder-channel/1',
                  'first-placement/1',
                  'managed-package-preparation-link/1',
                  HOSTED_SESSION_IMPORT_FEATURE,
                  'boot-lease/1',
                ]
              : []),
          ]),
      'hosted_approval_resume_v1',
      'hosted_model_round_recovery_v1',
      'model-selection/1',
      'session-model-config/1',
      'reasoning-effort/1',
      'host-model-catalog/1',
      'model-reasoning/1',
      MANAGED_SHELL_ENVIRONMENT_FEATURE,
      MANAGED_HOST_INSTRUCTIONS_FEATURE,
      MANAGED_DISABLED_SKILLS_FEATURE,
      'side-query/1',
      'session-memory/1',
      'context-compression/1',
      'user-message-queue/1',
      'user-message-send-now/1',
      'public-child-agents/1',
      'external-workspace-package-children/1',
      'approval-selection/1',
      'ask-user-question-control/1',
      'auto-approval/1',
      'permission-rules/1',
      'live-approval-selection/1',
      'agent-definition-approval-selection/1',
      'external-shell-approval-selection/1',
      'plan-mode/1',
      'input-attachments/1',
      'session-skills/1',
      'session-skills/2',
      // createSession pins workspaceInstructionsRef/userInstructionsRef.
      'managed-instructions/1',
      // createSession also pins workspaceRulesRef.
      'workspace-rules/1',
      'workspace-shell-mcp/1',
      'session-mcp-management/1',
      'client-files/1',
      'session-extension-packages/1',
      'skill-allowed-tools/1',
      'mcp-trust/1',
      'subagent-approval-mode/1',
      'managed-package-preparation/1',
      'managed-runtime-skill-import/1',
      'recovery-cleanup/1',
      'targeted-cancel/1',
      // GET /session/:id/events writes keepalive comments while no event
      // is committed, so a client may bound a stream by its silence.
      'event-keepalive/1',
      // POST /events:ingest on the Session Store delivers an admitted
      // Turn's events when its submission asks for it.
      'event-ingest/1',
      'web-fetch/1',
      // A create or load may let the Session delegate to another Workspace.
      'cross-workspace-delegation/1',
      'same-workspace-worktree-delegation/1',
      HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE,
      HOSTED_WORKSPACE_EXTERNAL_SHELL_PROFILE,
    ]),
  });
}

export function hostedHarnessContractMiddleware(
  contract: HostedHarnessContract,
): RequestHandler {
  return (req, res, next): void => {
    res.setHeader(HOSTED_HARNESS_BOOT_ID_HEADER, contract.bootId);

    if (
      req.get(HOSTED_HARNESS_PROTOCOL_HEADER) !==
      String(HOSTED_HARNESS_PROTOCOL_VERSION)
    ) {
      res.setHeader('Upgrade', HOSTED_HARNESS_UPGRADE);
      markAccessLogError(res, 'hosted_harness_protocol_required');
      res.status(426).json({
        error: 'Hosted Harness protocol version 1 is required.',
        code: 'hosted_harness_protocol_required',
      });
      return;
    }

    const requestedBootId = req.get(HOSTED_HARNESS_BOOT_ID_HEADER);
    if (!requestedBootId || !UUID_PATTERN.test(requestedBootId)) {
      markAccessLogError(res, 'invalid_hosted_harness_boot_id');
      res.status(400).json({
        error: 'X-Qwen-Harness-Boot-Id must be an RFC UUID v1-v5.',
        code: 'invalid_hosted_harness_boot_id',
      });
      return;
    }
    if (requestedBootId.toLowerCase() !== contract.bootId) {
      markAccessLogError(res, 'hosted_harness_generation_mismatch');
      res.status(409).json({
        error: 'Hosted Harness process generation changed.',
        code: 'hosted_harness_generation_mismatch',
      });
      return;
    }
    next();
  };
}

export function installHostedHarnessContractMiddleware(
  app: Application,
  contract: HostedHarnessContract | undefined,
): void {
  if (!contract) return;
  app.use(
    ['/session', '/side-queries'],
    hostedHarnessContractMiddleware(contract),
  );
}
