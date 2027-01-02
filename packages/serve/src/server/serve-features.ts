/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { loadSettings } from '@qwen-code/settings/config/settings.js';
import { SUPPORTED_LANGUAGES } from '../support/i18n/index.js';
import { hasConfiguredBatchVoiceTranscriptionModel } from '../support/services/voice-service.js';
import { writeStderrLine } from '../support/utils/stdioHelpers.js';
import { resolveAcpHttpEnabled } from '../acp-http-enabled.js';
import { getServeHost } from '../host.js';
import {
  getAdvertisedServeFeatures,
  isSessionPrRefreshEnabledByEnv,
} from '../capabilities.js';
import { isBrowserAutomationMcpAvailable } from '../cdp-mcp-command.js';
import { invalidateDaemonUpdateSettingsCache } from '../routes/daemon-update.js';
import { isWorktreeArtifactReleaseSupported } from '../worktree-artifact-release-platform.js';
import type { ServeOptions } from '../types.js';

// Keep in sync with acp-bridge bridge.ts and SDK DaemonClient.ts.
const DEFAULT_MAX_SESSIONS = 128;
const DEFAULT_MAX_PENDING_PROMPTS_PER_SESSION = 5;

export const SERVE_LANGUAGE_CODES = [
  ...SUPPORTED_LANGUAGES.map((language) => language.code),
  'auto',
];

export function advertisedMaxPendingPromptsPerSession(
  value: number | undefined,
): number | null {
  if (value === undefined) return DEFAULT_MAX_PENDING_PROMPTS_PER_SESSION;
  if (value === 0 || value === Number.POSITIVE_INFINITY) return null;
  return value;
}

export function advertisedMaxSessions(
  value: number | undefined,
): number | null {
  if (value === undefined) return DEFAULT_MAX_SESSIONS;
  if (value === 0 || value === Number.POSITIVE_INFINITY) return null;
  return value;
}

interface CreateServeFeaturesDeps {
  opts: ServeOptions;
  boundWorkspace: string;
  persistSettingAvailable: boolean;
  modelPreferencesAvailable?: boolean;
  userSkillActivationAvailable?: boolean;
  sessionArtifactsPersistenceAvailable: boolean;
  sessionGenerationAvailable: () => boolean;
  sessionBtwStreamAvailable: () => boolean;
  currentSessionSchedulingAvailable: boolean;
  workspaceGenerationAvailable: () => boolean;
  workspaceGenerationOptionsAvailable: () => boolean;
  reloadAvailable: boolean;
  channelReloadAvailable: () => boolean;
  channelControlAvailable: boolean;
  channelManagementAvailable: boolean;
  sessionShellCommandEnabled: boolean;
  multiWorkspaceSessionsEnabled: () => boolean;
  agentCollaborationEnabled: () => boolean;
  dynamicWorkspaceRegistrationAvailable: boolean;
  persistentWorkspaceRegistrationAvailable: boolean;
  scratchWorkspaceRegistrationAvailable: () => boolean;
  gitWorkspaceCloneAvailable?: boolean;
  realtimeVoiceEnabled?: () => boolean;
  realtimeVoiceWebEnabled?: () => boolean;
  appLocals?: Record<string, unknown>;
  liveNativeHostAvailable?: boolean;
  sessionPrRefreshAvailable?: () => boolean;
  standaloneSessionsAvailable?: () => boolean;
  acpHttpEnabled?: boolean;
  workspaceRuntimeRemovalAvailable?: boolean;
  workspaceDirectoriesAvailable?: boolean;
  nativeDirectoryPickerAvailable?: boolean;
  worktreeArtifactReleaseAvailable?: boolean;
  workspaceRuntimeAvailable: () => boolean;
  workspaceRuntimeStopAvailable?: () => boolean;
  localPathOpenAvailable?: boolean;
  localFileOpenAvailable?: boolean;
  localTerminalOpenAvailable?: boolean;
  workspaceTrustHotReloadAvailable?: boolean;
  isPrimaryWorkspaceTrusted?: () => boolean;
  turnExtensionStoreLeaseAvailable?: () => boolean;
  sessionRetireIfIdleAvailable?: () => boolean;
  managedSubSessionBinding?: string;
  executionSandboxEnabled?: boolean;
  sessionTransferDisabled?: boolean;
  env?: Readonly<Record<string, string | undefined>>;
  getEnv?: () => Readonly<Record<string, string | undefined>>;
}

export interface ServeFeaturesRuntime {
  languageCodes: string[];
  currentServeFeatures: () => ReturnType<typeof getAdvertisedServeFeatures>;
  invalidateServeFeaturesCache: () => void;
}

export function createServeFeatures(
  deps: CreateServeFeaturesDeps,
): ServeFeaturesRuntime {
  const {
    opts,
    boundWorkspace,
    persistSettingAvailable,
    sessionArtifactsPersistenceAvailable,
    sessionGenerationAvailable,
    sessionBtwStreamAvailable,
    currentSessionSchedulingAvailable,
    workspaceGenerationAvailable,
    workspaceGenerationOptionsAvailable,
    reloadAvailable,
    channelReloadAvailable,
    channelControlAvailable,
    channelManagementAvailable,
    sessionShellCommandEnabled,
    multiWorkspaceSessionsEnabled,
    agentCollaborationEnabled,
    dynamicWorkspaceRegistrationAvailable,
    persistentWorkspaceRegistrationAvailable,
    scratchWorkspaceRegistrationAvailable,
    gitWorkspaceCloneAvailable,
    realtimeVoiceEnabled,
    realtimeVoiceWebEnabled,
    appLocals,
    liveNativeHostAvailable,
    sessionPrRefreshAvailable,
    standaloneSessionsAvailable,
    acpHttpEnabled,
    workspaceRuntimeRemovalAvailable,
    workspaceDirectoriesAvailable,
    nativeDirectoryPickerAvailable,
    worktreeArtifactReleaseAvailable,
    workspaceRuntimeAvailable,
    workspaceRuntimeStopAvailable,
    localPathOpenAvailable,
    localFileOpenAvailable,
    localTerminalOpenAvailable,
    workspaceTrustHotReloadAvailable,
  } = deps;
  const getEnv = deps.getEnv ?? (() => deps.env ?? process.env);
  let cachedVoiceTranscriptionAvailable: boolean | undefined;
  const invalidateServeFeaturesCache = () => {
    cachedVoiceTranscriptionAvailable = undefined;
    invalidateDaemonUpdateSettingsCache();
  };
  const getCachedVoiceTranscriptionAvailable = () => {
    cachedVoiceTranscriptionAvailable ??=
      isWorkspaceVoiceTranscriptionAvailable(
        boundWorkspace,
        getEnv(),
        deps.env !== undefined || deps.getEnv !== undefined,
        deps.isPrimaryWorkspaceTrusted?.() ?? true,
      );
    return cachedVoiceTranscriptionAvailable;
  };

  return {
    languageCodes: SERVE_LANGUAGE_CODES,
    invalidateServeFeaturesCache,
    currentServeFeatures: () => {
      const env = getEnv();
      const sandboxed = deps.executionSandboxEnabled === true;
      const currentAcpHttpEnabled =
        acpHttpEnabled ?? resolveAcpHttpEnabled(env as NodeJS.ProcessEnv);
      return getAdvertisedServeFeatures(undefined, {
        executionSandboxEnabled: sandboxed,
        sessionTransferDisabled: deps.sessionTransferDisabled,
        sessionRetireIfIdleAvailable: deps.sessionRetireIfIdleAvailable?.(),
        managedSubSessionBinding: deps.managedSubSessionBinding,
        hostedHarness: opts.profile === 'hosted-harness',
        requireAuth: opts.requireAuth === true,
        turnExtensionStoreLeaseAvailable:
          deps.turnExtensionStoreLeaseAvailable?.(),
        mcpPoolActive: opts.mcpPoolActive !== false,
        allowOriginActive:
          opts.allowOrigins !== undefined && opts.allowOrigins.length > 0,
        ...(opts.promptDeadlineMs !== undefined
          ? { promptDeadlineMs: opts.promptDeadlineMs }
          : {}),
        ...(opts.writerIdleTimeoutMs !== undefined
          ? { writerIdleTimeoutMs: opts.writerIdleTimeoutMs }
          : {}),
        persistSettingAvailable,
        modelPreferencesAvailable: deps.modelPreferencesAvailable,
        userSkillActivationAvailable: deps.userSkillActivationAvailable,
        sessionShellCommandEnabled,
        sessionContextUsageItemAvailable:
          getServeHost().supportsContextUsageItem,
        sessionContextUsageMessagesAvailable:
          getServeHost().supportsContextUsageMessages,
        sessionArtifactsPersistenceAvailable,
        sessionGenerationAvailable: sessionGenerationAvailable(),
        sessionBtwStreamAvailable: sessionBtwStreamAvailable(),
        currentSessionSchedulingAvailable,
        workspaceGenerationAvailable: workspaceGenerationAvailable(),
        workspaceGenerationOptionsAvailable:
          workspaceGenerationOptionsAvailable(),
        rateLimit: opts.rateLimit === true,
        reloadAvailable,
        channelReloadAvailable: channelReloadAvailable(),
        channelControlAvailable,
        channelManagementAvailable,
        multiWorkspaceSessionsEnabled: multiWorkspaceSessionsEnabled(),
        agentCollaborationEnabled: agentCollaborationEnabled(),
        dynamicWorkspaceRegistrationAvailable,
        persistentWorkspaceRegistrationAvailable,
        scratchWorkspaceRegistrationAvailable:
          scratchWorkspaceRegistrationAvailable(),
        gitWorkspaceCloneAvailable: gitWorkspaceCloneAvailable === true,
        workspaceRuntimeRemovalAvailable,
        workspaceDirectoriesAvailable,
        nativeDirectoryPickerAvailable,
        worktreeArtifactReleaseAvailable:
          worktreeArtifactReleaseAvailable ??
          isWorktreeArtifactReleaseSupported(),
        workspaceRuntimeAvailable: workspaceRuntimeAvailable(),
        workspaceRuntimeStopAvailable:
          workspaceRuntimeStopAvailable?.() === true,
        localPathOpenAvailable,
        localFileOpenAvailable,
        localTerminalOpenAvailable,
        workspaceTrustHotReloadAvailable,
        acpHttpEnabled: currentAcpHttpEnabled,
        realtimeVoiceEnabled:
          realtimeVoiceEnabled !== undefined
            ? realtimeVoiceEnabled()
            : liveNativeHostAvailable === true &&
              appLocals?.['liveVoiceEnabled'] === true,
        realtimeVoiceWebEnabled:
          realtimeVoiceWebEnabled !== undefined
            ? realtimeVoiceWebEnabled() === true
            : appLocals?.['liveVoiceEnabled'] === true,
        sessionPrRefreshAvailable:
          sessionPrRefreshAvailable !== undefined
            ? sessionPrRefreshAvailable() === true
            : (() => {
                const bound = appLocals?.['sessionPrRefreshBound'] as
                  | (((...args: unknown[]) => unknown) & {
                      isAvailable?: () => boolean;
                    })
                  | undefined;
                if (bound) {
                  return bound.isAvailable ? bound.isAvailable() : true;
                }
                if (appLocals?.['sessionPrRefreshBoot'] !== undefined) {
                  return isSessionPrRefreshEnabledByEnv(env);
                }
                return false;
              })(),
        standaloneSessionsAvailable: standaloneSessionsAvailable?.() === true,
        clientMcpOverWsEnabled: opts.clientMcpOverWs === true,
        cdpTunnelOverWsEnabled: opts.cdpTunnelOverWs === true,
        browserAutomationMcpAvailable: isBrowserAutomationMcpAvailable(
          opts,
          env,
        ),
        voiceTranscriptionAvailable: sandboxed
          ? false
          : getCachedVoiceTranscriptionAvailable(),
        // Advertised whenever the `/voice/stream` WS endpoint exists (ACP HTTP
        // on). A configured token no longer suppresses it — the browser carries
        // the bearer token via the WS subprotocol, which the upgrade listener
        // verifies (acp-http/index.ts).
        voiceWsAvailable: currentAcpHttpEnabled,
      });
    },
  };
}

function isWorkspaceVoiceTranscriptionAvailable(
  boundWorkspace: string,
  env: Readonly<Record<string, string | undefined>>,
  skipLoadEnvironment: boolean,
  workspaceTrusted: boolean,
): boolean {
  try {
    return hasConfiguredBatchVoiceTranscriptionModel(
      loadSettings(boundWorkspace, {
        skipLoadEnvironment: skipLoadEnvironment || !workspaceTrusted,
        skipWorkspaceSettings: !workspaceTrusted,
        workspaceTrusted,
        preserveInvalidWorkspaceSettings: true,
      }),
      { env },
    );
  } catch (err) {
    writeStderrLine(
      `qwen serve: workspace voice transcription capability check failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return false;
  }
}
