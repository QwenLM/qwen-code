/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { constants as zlibConstants, gzipSync } from 'node:zlib';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type { Application } from 'express';
import { bundleLimits } from '../session-portability/bundle.js';
import { getShellConfiguration } from '@qwen-code/qwen-code-core/utils/shell-utils.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import {
  getServeProtocolVersions,
  hostedPersonaServeFeatures,
} from '../capabilities.js';
import type { getAdvertisedServeFeatures } from '../capabilities.js';
import { MAX_UPLOAD_BYTES } from '../fs/index.js';
import { acceptsGzip, GZIP_MIN_RESPONSE_BYTES } from '../gzip-response.js';
import { matchesIfNoneMatch } from '../server/if-none-match.js';
import {
  MAX_SKILL_ARCHIVE_BYTES,
  MAX_SKILL_ARCHIVE_EXPANDED_BYTES,
  MAX_SKILL_ARCHIVE_ENTRIES,
  MAX_SKILL_ARCHIVE_MANIFEST_BYTES,
} from '../skill-archive-limits.js';
import {
  advertisedMaxPendingPromptsPerSession,
  advertisedMaxSessions,
} from '../server/serve-features.js';
import {
  formatStandbyCapabilitiesFeatures,
  PR1_STANDBY_CAPABILITY_FLAGS,
} from '../standby-capabilities.js';
import {
  CAPABILITIES_SCHEMA_VERSION,
  type CapabilitiesEnvelope,
  type HostedHarnessCapabilities,
  type ServeOptions,
} from '../types.js';
import { MAX_SESSION_LIVE_STATE_BATCH_WORKSPACES } from '../workspace-route-runtime.js';
import { isGeneratedUiRuntimeEnvironmentAllowed } from '../support/config/generated-ui-settings.js';
import {
  canSearchSessionReferences,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';

interface RegisterCapabilitiesRoutesDeps {
  qwenCodeVersion?: string;
  mode: ServeOptions['mode'];
  currentServeFeatures: () => ReturnType<typeof getAdvertisedServeFeatures>;
  boundWorkspace: string;
  workspaceRegistry: WorkspaceRegistry;
  permissionPolicy: AcpSessionBridge['permissionPolicy'];
  codexDiagnostics?: (
    req: import('express').Request,
    runtime: WorkspaceRuntime,
  ) => boolean;
  localCodex?: (
    req: import('express').Request,
    runtime: WorkspaceRuntime,
  ) => boolean;
  maxSessionsPerWorkspace: ServeOptions['maxSessions'];
  maxRegisteredWorkspaces: number;
  maxChannelControlWorkspaces?: number;
  maxTotalSessions: ServeOptions['maxTotalSessions'];
  maxPendingPromptsPerSession: ServeOptions['maxPendingPromptsPerSession'];
  sessionRestoreTimeoutMs: number;
  languageCodes: string[];
  daemonEnv: Readonly<NodeJS.ProcessEnv>;
  generatedUiRoutesMounted?: boolean;
  prSettingsDisabled?: boolean;
  prSettingsMounted?: boolean;
  inboxPrTasksAvailable?: boolean;
  agentCollaborationEnabledFor?: ((workspaceCwd: string) => boolean) & {
    forPass?: () => (workspaceCwd: string) => boolean;
  };
  hostedHarness?: HostedHarnessCapabilities;
  executionSandboxEnabled?: boolean;
  standbyOnly?: boolean;
  isStandbyBoundWorkspace?: (workspaceCwd: string) => boolean;
}

function workflowsEnabledForRuntime(
  runtime: WorkspaceRuntime | undefined,
  daemonEnv: Readonly<NodeJS.ProcessEnv>,
): boolean {
  if (
    !runtime ||
    !runtime.trusted ||
    runtime.routeFileSystemFactory.sshWorkspace
  )
    return false;
  const env =
    runtime.env.mode === 'runtime-overlay'
      ? (runtime.env.effectiveEnv ?? {})
      : (runtime.env.effectiveEnv ?? daemonEnv);
  if (env['QWEN_CODE_DISABLE_WORKFLOWS'] === '1') return false;
  return (
    env['QWEN_CODE_ENABLE_WORKFLOWS'] === '1' ||
    runtime.env.workflowsEnabledBySettings === true
  );
}

interface CachedCapabilitiesResponse {
  cacheKey: string;
  etag: string;
  jsonBuffer: Buffer;
  gzipBuffer: Buffer | undefined;
}

export function registerCapabilitiesRoutes(
  app: Application,
  deps: RegisterCapabilitiesRoutesDeps,
): void {
  const configuredPollIntervalMs = Number(
    deps.daemonEnv['QWEN_SESSION_LIVE_STATE_POLL_INTERVAL_MS'],
  );
  const sessionLiveStatePollIntervalMs =
    Number.isSafeInteger(configuredPollIntervalMs) &&
    configuredPollIntervalMs >= 1_000 &&
    configuredPollIntervalMs <= 2_147_483_647
      ? configuredPollIntervalMs
      : 5_000;
  let cached: CachedCapabilitiesResponse | undefined;
  let checkFirstTask = !deps.hostedHarness;

  app.get('/capabilities', (req, res) => {
    const entries = deps.workspaceRegistry
      .listAllEntries()
      .filter(
        (entry) =>
          !entry.internal ||
          (entry.state === 'active' && entry.current !== undefined),
      );
    const activePrimary = entries.find(
      (entry) => entry.primary && entry.state === 'active',
    )?.current?.runtime;
    const multipleAdmissionPools = entries.length > 1;
    const features = deps.hostedHarness
      ? hostedPersonaServeFeatures()
      : deps.currentServeFeatures();
    const runtimeRemoval = features.includes('workspace_runtime_removal');
    const agentCollaborationFeature = features.includes(
      'agent_collaboration_v1',
    );
    const permissionPolicy =
      activePrimary?.bridge.permissionPolicy ?? deps.permissionPolicy;
    const agentCollaborationEnabledFor =
      agentCollaborationFeature && deps.agentCollaborationEnabledFor
        ? (deps.agentCollaborationEnabledFor.forPass?.() ??
          deps.agentCollaborationEnabledFor)
        : undefined;
    const workspaceSnapshots = entries.map((entry) => {
      const activeRuntime =
        entry.state === 'active' ? entry.current?.runtime : undefined;
      const trusted = activeRuntime?.trusted === true;
      const ssh = entry.current?.runtime.routeFileSystemFactory.sshWorkspace;
      const workspaceGeneration = activeRuntime?.generationGuard?.id;
      const kind =
        entry.current?.runtime.provenance === 'live-conversation'
          ? ('live' as const)
          : undefined;
      const generatedUiEnvironment = activeRuntime
        ? (activeRuntime.env.effectiveEnv ??
          (activeRuntime.env.mode === 'parent-process'
            ? deps.daemonEnv
            : undefined))
        : undefined;
      const generatedUiAvailable = Boolean(
        deps.generatedUiRoutesMounted !== false &&
          activeRuntime &&
          trusted &&
          !entry.internal &&
          !ssh &&
          (!activeRuntime.provenance ||
            activeRuntime.provenance === 'existing') &&
          isGeneratedUiRuntimeEnvironmentAllowed(
            generatedUiEnvironment,
            activeRuntime.env.envFileReadFailed,
          ),
      );
      const inboxPrEligible = Boolean(
        !deps.prSettingsDisabled &&
          deps.prSettingsMounted !== false &&
          !deps.executionSandboxEnabled &&
          activeRuntime &&
          trusted &&
          !entry.internal &&
          !ssh &&
          (!activeRuntime.provenance ||
            activeRuntime.provenance === 'existing') &&
          activeRuntime.generationGuard?.closed === false,
      );
      return {
        entry,
        ssh,
        trusted,
        active: activeRuntime !== undefined,
        generatedUiAvailable,
        inboxPrEligible,
        codexDiagnostics:
          activeRuntime && deps.codexDiagnostics?.(req, activeRuntime),
        localCodex: activeRuntime && deps.localCodex?.(req, activeRuntime),
        workspaceGeneration,
        scopedFiles: Boolean(
          trusted &&
            !deps.hostedHarness &&
            !deps.executionSandboxEnabled &&
            features.includes('workspace_file_write') &&
            activeRuntime?.generationGuard?.id &&
            activeRuntime.provenance !== 'live-conversation' &&
            activeRuntime.routeFileSystemFactory.forFileScope &&
            !activeRuntime.routeFileSystemFactory.sshWorkspace,
        ),
        crossWorkspaceSessionReferences: canSearchSessionReferences(entry),
        agentCollaborationEnabled: agentCollaborationFeature
          ? trusted &&
            agentCollaborationEnabledFor?.(entry.workspaceCwd) === true
          : undefined,
        workflowsEnabled: workflowsEnabledForRuntime(
          activeRuntime,
          deps.daemonEnv,
        ),
        kind,
        removable:
          entry.removable &&
          deps.isStandbyBoundWorkspace?.(entry.workspaceCwd) !== true,
      };
    });

    const shell = getShellConfiguration().shell;
    let firstTaskAvailable = false;
    if (
      checkFirstTask &&
      activePrimary?.trusted &&
      !activePrimary.routeFileSystemFactory.sshWorkspace &&
      activePrimary.sessionRuntimeBaseDir === Storage.getGlobalQwenDir() &&
      activePrimary.sessionRuntimeBaseDir === Storage.getRuntimeBaseDir() &&
      workspaceSnapshots.every(
        ({ entry, kind }) => entry.primary || kind === 'live',
      )
    ) {
      try {
        firstTaskAvailable = !lstatSync(Storage.getProjectsDir(), {
          throwIfNoEntry: false,
        });
      } catch {
        // An inaccessible store is not a fresh home.
      }
      checkFirstTask = firstTaskAvailable;
    }

    const standbyOnly = deps.standbyOnly === true;
    const cacheKey = JSON.stringify([
      firstTaskAvailable,
      deps.workspaceRegistry.revision ?? null,
      features,
      standbyOnly,
      deps.inboxPrTasksAvailable === true,
      permissionPolicy ?? null,
      shell,
      workspaceSnapshots.map((snapshot) => [
        snapshot.entry.workspaceId,
        snapshot.entry.workspaceCwd,
        snapshot.ssh ?? null,
        snapshot.entry.displayName ?? null,
        snapshot.entry.primary,
        snapshot.trusted,
        snapshot.active,
        snapshot.generatedUiAvailable,
        snapshot.inboxPrEligible,
        snapshot.codexDiagnostics,
        snapshot.localCodex,
        snapshot.workspaceGeneration ?? null,
        snapshot.scopedFiles,
        snapshot.crossWorkspaceSessionReferences,
        snapshot.agentCollaborationEnabled ?? null,
        snapshot.workflowsEnabled,
        runtimeRemoval ? snapshot.removable : null,
        snapshot.entry.startup === true,
        snapshot.kind ?? null,
      ]),
    ]);

    if (!cached || cached.cacheKey !== cacheKey) {
      const envelope: CapabilitiesEnvelope = {
        v: CAPABILITIES_SCHEMA_VERSION,
        ...(firstTaskAvailable && { firstTaskAvailable: true }),
        ...(deps.hostedHarness ? { hostedHarness: deps.hostedHarness } : {}),
        protocolVersions: getServeProtocolVersions(),
        ...(deps.qwenCodeVersion
          ? { qwenCodeVersion: deps.qwenCodeVersion }
          : {}),
        shell,
        mode: deps.mode,
        features: standbyOnly
          ? formatStandbyCapabilitiesFeatures(
              features,
              PR1_STANDBY_CAPABILITY_FLAGS,
            )
          : features,
        sessionLiveStatePollIntervalMs,
        sessionCloseRequireIdle: true,
        inboxPrTasksAvailable: deps.inboxPrTasksAvailable === true,
        modelServices: [],
        // Surface the primary workspace so clients can omit `cwd` on
        // `POST /session`; multi-workspace clients use `workspaces[]`.
        workspaceCwd: deps.boundWorkspace,
        // Advertise supported transport families so SDK clients can
        // auto-negotiate the best available transport via negotiateTransport().
        transports: ['rest'],
        // Active mediation policy under the `policy` namespace.
        policy: {
          permission: permissionPolicy,
        },
        limits: {
          ...(features.includes('workspace_session_bundle_export_v1')
            ? bundleLimits
            : {}),
          maxRegisteredWorkspaces: deps.maxRegisteredWorkspaces,
          ...(deps.maxChannelControlWorkspaces !== undefined
            ? { maxChannelControlWorkspaces: deps.maxChannelControlWorkspaces }
            : {}),
          maxPendingPromptsPerSession: advertisedMaxPendingPromptsPerSession(
            deps.maxPendingPromptsPerSession,
          ),
          sessionRestoreTimeoutMs: deps.sessionRestoreTimeoutMs,
          ...(features.includes('workspace_session_live_state_batch')
            ? {
                maxSessionLiveStateBatchWorkspaces:
                  MAX_SESSION_LIVE_STATE_BATCH_WORKSPACES,
              }
            : {}),
          ...(features.includes('workspace_file_upload')
            ? { maxWorkspaceFileUploadBytes: MAX_UPLOAD_BYTES }
            : {}),
          ...(features.includes('skill_archive_install') ||
          features.includes('skill_zip_file_source')
            ? {
                maxSkillArchiveBytes: MAX_SKILL_ARCHIVE_BYTES,
                maxSkillArchiveExpandedBytes: MAX_SKILL_ARCHIVE_EXPANDED_BYTES,
                maxSkillArchiveEntries: MAX_SKILL_ARCHIVE_ENTRIES,
                maxSkillArchiveManifestBytes: MAX_SKILL_ARCHIVE_MANIFEST_BYTES,
              }
            : {}),
          ...(multipleAdmissionPools || deps.maxTotalSessions !== undefined
            ? {
                maxSessionsPerWorkspace: advertisedMaxSessions(
                  deps.maxSessionsPerWorkspace,
                ),
                maxTotalSessions:
                  deps.maxTotalSessions === undefined ||
                  deps.maxTotalSessions === 0 ||
                  deps.maxTotalSessions === Number.POSITIVE_INFINITY
                    ? null
                    : deps.maxTotalSessions,
              }
            : {}),
        },
        workspaces: workspaceSnapshots.map((snapshot) => ({
          id: snapshot.entry.workspaceId,
          cwd: snapshot.entry.workspaceCwd,
          ...(snapshot.ssh ? { ssh: snapshot.ssh } : {}),
          ...(snapshot.entry.displayName !== undefined
            ? { displayName: snapshot.entry.displayName }
            : {}),
          primary: snapshot.entry.primary,
          trusted: snapshot.trusted,
          ...(snapshot.active && !snapshot.generatedUiAvailable
            ? { generatedUiAvailable: false }
            : {}),
          ...(snapshot.active && !snapshot.inboxPrEligible
            ? { inboxPrEligible: false }
            : {}),
          ...(snapshot.workspaceGeneration
            ? { workspaceGeneration: snapshot.workspaceGeneration }
            : {}),
          ...(snapshot.scopedFiles ? { scopedFiles: true } : {}),
          ...(snapshot.crossWorkspaceSessionReferences
            ? { crossWorkspaceSessionReferences: true }
            : {}),
          ...(snapshot.agentCollaborationEnabled !== undefined
            ? { agentCollaborationEnabled: snapshot.agentCollaborationEnabled }
            : {}),
          ...(snapshot.codexDiagnostics ? { codexDiagnostics: true } : {}),
          ...(snapshot.localCodex ? { localCodex: true } : {}),
          workflowsEnabled: snapshot.workflowsEnabled,
          ...(runtimeRemoval ? { removable: snapshot.removable } : {}),
          ...(snapshot.entry.startup ? { startup: true } : {}),
          ...(snapshot.kind ? { kind: snapshot.kind } : {}),
        })),
        supportedLanguages: deps.languageCodes,
      };
      const jsonBuffer = Buffer.from(JSON.stringify(envelope), 'utf8');
      const etag = `W/"${createHash('sha256')
        .update(jsonBuffer)
        .digest('base64url')
        .slice(0, 22)}"`;
      let gzipBuffer: Buffer | undefined;
      if (jsonBuffer.byteLength >= GZIP_MIN_RESPONSE_BYTES) {
        const compressed = gzipSync(jsonBuffer, {
          level: zlibConstants.Z_DEFAULT_COMPRESSION,
        });
        if (compressed.byteLength < jsonBuffer.byteLength) {
          gzipBuffer = compressed;
        }
      }
      cached = { cacheKey, etag, jsonBuffer, gzipBuffer };
    }

    // Weak ETag stays valid across identity and gzip representations
    // (RFC 9110 §8.8.3.2), and writing the pre-compressed buffer via `res.end`
    // avoids both per-request gzip CPU and `gzipJsonResponses` stripping ETag.
    res.setHeader('ETag', cached.etag);
    res.setHeader('Cache-Control', 'no-cache');
    res.vary('Accept-Encoding');
    if (matchesIfNoneMatch(req.header('if-none-match'), cached.etag)) {
      res.status(304).end();
      return;
    }

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (acceptsGzip(req.headers['accept-encoding']) && cached.gzipBuffer) {
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Content-Length', String(cached.gzipBuffer.byteLength));
      res
        .status(200)
        .end(req.method === 'HEAD' ? undefined : cached.gzipBuffer);
      return;
    }
    res.setHeader('Content-Length', String(cached.jsonBuffer.byteLength));
    res.status(200).end(req.method === 'HEAD' ? undefined : cached.jsonBuffer);
  });
}
