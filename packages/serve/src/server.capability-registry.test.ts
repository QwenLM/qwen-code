/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  EXPECTED_STAGE1_FEATURES,
  EXPECTED_REGISTERED_FEATURES,
} from './__tests__/server-test-fixture.js';
import { describe, it, expect } from 'vitest';
import {
  CONDITIONAL_SERVE_FEATURES,
  getAdvertisedServeFeatures,
  getRegisteredServeFeatures,
  getServeFeatures,
  getServeProtocolVersions,
  SERVE_CAPABILITY_REGISTRY,
  type ServeProtocolVersion,
} from './capabilities.js';
describe('createServeApp', () => {
  describe('serve capability registry', () => {
    it('returns a fresh ordered registered feature list', () => {
      const features = getRegisteredServeFeatures();
      expect(features).toEqual([...EXPECTED_REGISTERED_FEATURES]);
      features.pop();
      expect(getRegisteredServeFeatures()).toEqual([
        ...EXPECTED_REGISTERED_FEATURES,
      ]);
    });
    it('advertises current-protocol features separately from the registry', () => {
      // Conditional tags (currently `require_auth`) are absent unless
      // a runtime toggle is supplied; this is the "no toggles passed"
      // baseline that older clients see on a default-loopback daemon.
      expect(getAdvertisedServeFeatures()).toEqual(EXPECTED_STAGE1_FEATURES);
      expect(getServeFeatures()).toEqual(getAdvertisedServeFeatures());
    });
    it('advertises `require_auth` only when the runtime toggle is on (#4175 PR 15)', () => {
      // Tag presence = behavior is on. SDK clients use it to surface a
      // "this deployment requires auth" hint; the toggle must therefore
      // map exactly to `--require-auth` and stay off everywhere else.
      expect(
        getAdvertisedServeFeatures(undefined, { requireAuth: true }),
      ).toContain('require_auth');
      expect(
        getAdvertisedServeFeatures(undefined, { requireAuth: false }),
      ).not.toContain('require_auth');
      expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
        'require_auth',
      );
    });
    it('advertises `voice_transcribe` only when the voice WebSocket route is active', () => {
      expect(
        getAdvertisedServeFeatures(undefined, { voiceWsAvailable: true }),
      ).toContain('voice_transcribe');
      expect(
        getAdvertisedServeFeatures(undefined, { voiceWsAvailable: false }),
      ).not.toContain('voice_transcribe');
      // A configured token / `--require-auth` no longer suppresses voice: the
      // browser carries the bearer token via the WS subprotocol, which the
      // upgrade listener verifies.
      expect(
        getAdvertisedServeFeatures(undefined, {
          requireAuth: true,
          voiceWsAvailable: true,
        }),
      ).toContain('voice_transcribe');
    });
    it('advertises `web_terminal` only with the ACP HTTP surface', () => {
      expect(
        getAdvertisedServeFeatures(undefined, { acpHttpEnabled: true }),
      ).toContain('web_terminal');
      expect(
        getAdvertisedServeFeatures(undefined, { acpHttpEnabled: false }),
      ).not.toContain('web_terminal');
    });
    it('honors every entry in CONDITIONAL_SERVE_FEATURES (PR #4236 review #3254467192 — drift insurance)', () => {
      // Iterate the Map so any future conditional tag added here whose
      // predicate isn't honored by `getAdvertisedServeFeatures` fails
      // the suite — the test is the adoption-of-record for the
      // "conditional features advertise via predicate" contract,
      // replacing the previous hand-maintained Set + branch shape that
      // could fail-CLOSED silently.
      //
      // For each entry: synthesize toggles that the predicate accepts
      // and toggles that it rejects. The predicate must be deterministic
      // and only read from `AdvertiseFeatureToggles` fields (no global
      // state, no Date.now() etc.) — that's the contract any future
      // entry must keep. We also assert the inverse: with toggles {} the
      // predicate must be false, otherwise the tag would fail the
      // "default-off" property baseline tags get for free.
      for (const [feature, predicate] of CONDITIONAL_SERVE_FEATURES) {
        if (feature === 'workspace_session_transfer_v1') {
          expect(getAdvertisedServeFeatures()).toContain(feature);
          for (const toggles of [
            { hostedHarness: true },
            { sessionTransferDisabled: true },
            { executionSandboxEnabled: true },
          ]) {
            expect(
              getAdvertisedServeFeatures(undefined, toggles),
            ).not.toContain(feature);
          }
          continue;
        }
        if (
          feature === 'session_message_deletion' ||
          feature === 'session_pr_actions' ||
          feature === 'session_pr_merge' ||
          feature === 'session_pr_retarget' ||
          feature === 'workspace_github_pr_retarget' ||
          feature === 'scheduled_task_webhooks'
        ) {
          expect(predicate({ hostedHarness: true })).toBe(false);
          expect(predicate({})).toBe(true);
          expect(
            getAdvertisedServeFeatures(undefined, { hostedHarness: true }),
          ).not.toContain(feature);
          expect(getAdvertisedServeFeatures()).toContain(feature);
          continue;
        }
        if (
          feature === 'hosted_harness_private_v1' ||
          feature === 'managed_session_journal_delta_v1'
        ) {
          expect(predicate({ hostedHarness: true })).toBe(true);
          expect(predicate({ hostedHarness: false })).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, { hostedHarness: true }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'session_context_usage_content') {
          expect(predicate({})).toBe(false);
          expect(getAdvertisedServeFeatures()).not.toContain(feature);
          expect(
            getAdvertisedServeFeatures(undefined, {
              sessionContextUsageItemAvailable: true,
            }),
          ).toContain(feature);
          continue;
        }
        if (feature === 'session_context_usage_messages') {
          expect(predicate({})).toBe(false);
          expect(getAdvertisedServeFeatures()).not.toContain(feature);
          expect(
            getAdvertisedServeFeatures(undefined, {
              sessionContextUsageMessagesAvailable: true,
            }),
          ).toContain(feature);
          continue;
        }
        if (feature === 'session_sub_session_send_managed') {
          const bound = { managedSubSessionBinding: 'instance' };
          expect(predicate({})).toBe(false);
          expect(predicate({ ...bound, hostedHarness: true })).toBe(false);
          expect(getAdvertisedServeFeatures(undefined, bound)).toContain(
            feature,
          );
          continue;
        }
        if (feature === 'session_retire_if_idle') {
          expect(predicate({ sessionRetireIfIdleAvailable: true })).toBe(true);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              sessionRetireIfIdleAvailable: true,
            }),
          ).toContain(feature);
          continue;
        }
        if (
          feature === 'turn_extension_store_lease' ||
          feature === 'turn_extension_lease_only'
        ) {
          expect(predicate({ turnExtensionStoreLeaseAvailable: true })).toBe(
            true,
          );
          expect(predicate({})).toBe(false);
          continue;
        }
        if (feature === 'require_auth') {
          expect(predicate({ requireAuth: true })).toBe(true);
          expect(predicate({ requireAuth: false })).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, { requireAuth: true }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'session_pr_refresh') {
          expect(predicate({ sessionPrRefreshAvailable: true })).toBe(true);
          expect(predicate({ sessionPrRefreshAvailable: false })).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              sessionPrRefreshAvailable: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (
          feature === 'standalone_sessions_v1' ||
          feature === 'standalone_session_options_v1'
        ) {
          expect(predicate({ standaloneSessionsAvailable: true })).toBe(true);
          expect(predicate({ standaloneSessionsAvailable: false })).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              standaloneSessionsAvailable: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (
          feature === 'mcp_workspace_pool' ||
          feature === 'mcp_pool_restart'
        ) {
          expect(predicate({ mcpPoolActive: true })).toBe(true);
          expect(predicate({ mcpPoolActive: false })).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, { mcpPoolActive: true }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'external_tool_guard') {
          expect(predicate({ externalToolGuardActive: true })).toBe(true);
          expect(predicate({ externalToolGuardActive: false })).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              externalToolGuardActive: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'allow_origin') {
          expect(predicate({ allowOriginActive: true })).toBe(true);
          expect(predicate({ allowOriginActive: false })).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, { allowOriginActive: true }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'prompt_absolute_deadline') {
          expect(predicate({ promptDeadlineMs: 5_000 })).toBe(true);
          expect(predicate({ promptDeadlineMs: 0 })).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, { promptDeadlineMs: 5_000 }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'writer_idle_timeout') {
          expect(predicate({ writerIdleTimeoutMs: 60_000 })).toBe(true);
          expect(predicate({ writerIdleTimeoutMs: 0 })).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              writerIdleTimeoutMs: 60_000,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (
          feature === 'workspace_settings' ||
          feature === 'workspace_voice' ||
          feature === 'user_language_sync'
        ) {
          expect(predicate({ persistSettingAvailable: true })).toBe(true);
          expect(predicate({ persistSettingAvailable: false })).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              persistSettingAvailable: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'workspace_model_preferences') {
          expect(predicate({ modelPreferencesAvailable: true })).toBe(true);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              modelPreferencesAvailable: true,
            }),
          ).toContain(feature);
          continue;
        }
        if (feature === 'workspace_voice_transcription') {
          expect(predicate({ voiceTranscriptionAvailable: true })).toBe(true);
          expect(predicate({ voiceTranscriptionAvailable: false })).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              voiceTranscriptionAvailable: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'rate_limit') {
          expect(predicate({ rateLimit: true })).toBe(true);
          expect(predicate({ rateLimit: false })).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, { rateLimit: true }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'session_shell_command') {
          expect(predicate({ sessionShellCommandEnabled: true })).toBe(true);
          expect(predicate({ sessionShellCommandEnabled: false })).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              sessionShellCommandEnabled: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (
          feature === 'session_artifacts_persistence' ||
          feature === 'session_artifact_library' ||
          feature === 'workspace_artifact_library' ||
          feature === 'workspace_artifact_library_stream' ||
          feature === 'session_sources' ||
          feature === 'session_source_sessions' ||
          feature === 'generated_ui_state'
        ) {
          expect(
            predicate({ sessionArtifactsPersistenceAvailable: true }),
          ).toBe(true);
          expect(
            predicate({ sessionArtifactsPersistenceAvailable: false }),
          ).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              sessionArtifactsPersistenceAvailable: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'session_generation') {
          expect(predicate({ sessionGenerationAvailable: true })).toBe(true);
          expect(predicate({ sessionGenerationAvailable: false })).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              sessionGenerationAvailable: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'session_btw_stream') {
          expect(predicate({ sessionBtwStreamAvailable: true })).toBe(true);
          expect(predicate({ sessionBtwStreamAvailable: false })).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              sessionBtwStreamAvailable: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'scheduled_task_session_reuse') {
          expect(predicate({ currentSessionSchedulingAvailable: true })).toBe(
            true,
          );
          expect(predicate({ currentSessionSchedulingAvailable: false })).toBe(
            false,
          );
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              currentSessionSchedulingAvailable: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (
          feature === 'workspace_generation' ||
          feature === 'workspace_generation_options' ||
          feature === 'workspace_github_pr_review_guide'
        ) {
          const key =
            feature === 'workspace_generation'
              ? 'workspaceGenerationAvailable'
              : 'workspaceGenerationOptionsAvailable';
          expect(predicate({ [key]: true })).toBe(true);
          expect(predicate({ [key]: false })).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, { [key]: true }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'workspace_reload') {
          expect(predicate({ reloadAvailable: true })).toBe(true);
          expect(predicate({ reloadAvailable: false })).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              reloadAvailable: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'channel_reload') {
          expect(predicate({ channelReloadAvailable: true })).toBe(true);
          expect(predicate({ channelReloadAvailable: false })).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              channelReloadAvailable: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'channel_control') {
          expect(predicate({ channelControlAvailable: true })).toBe(true);
          expect(predicate({ channelControlAvailable: false })).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              channelControlAvailable: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (
          feature === 'channel_management' ||
          feature === 'channel_delete_config_loss_convergence'
        ) {
          expect(predicate({ channelManagementAvailable: true })).toBe(true);
          expect(predicate({ channelManagementAvailable: false })).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              channelManagementAvailable: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'multi_workspace_sessions') {
          expect(predicate({ multiWorkspaceSessionsEnabled: true })).toBe(true);
          expect(predicate({ multiWorkspaceSessionsEnabled: false })).toBe(
            false,
          );
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              multiWorkspaceSessionsEnabled: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'multi_workspace_session_rewind') {
          expect(predicate({ multiWorkspaceSessionsEnabled: true })).toBe(true);
          expect(predicate({ multiWorkspaceSessionsEnabled: false })).toBe(
            false,
          );
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              multiWorkspaceSessionsEnabled: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'multi_workspace_session_shell') {
          expect(
            predicate({
              multiWorkspaceSessionsEnabled: true,
              sessionShellCommandEnabled: true,
            }),
          ).toBe(true);
          expect(
            predicate({
              multiWorkspaceSessionsEnabled: true,
              sessionShellCommandEnabled: false,
            }),
          ).toBe(false);
          expect(
            predicate({
              multiWorkspaceSessionsEnabled: false,
              sessionShellCommandEnabled: true,
            }),
          ).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              multiWorkspaceSessionsEnabled: true,
              sessionShellCommandEnabled: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'dynamic_workspace_registration') {
          expect(
            predicate({ dynamicWorkspaceRegistrationAvailable: true }),
          ).toBe(true);
          expect(
            predicate({ dynamicWorkspaceRegistrationAvailable: false }),
          ).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              dynamicWorkspaceRegistrationAvailable: true,
            }),
          ).toContain(feature);
          continue;
        }
        if (
          feature === 'persistent_workspace_registration' ||
          feature === 'workspace_order'
        ) {
          expect(
            predicate({ persistentWorkspaceRegistrationAvailable: true }),
          ).toBe(true);
          expect(
            predicate({ persistentWorkspaceRegistrationAvailable: false }),
          ).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              persistentWorkspaceRegistrationAvailable: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'scratch_workspace_registration') {
          expect(
            predicate({ scratchWorkspaceRegistrationAvailable: true }),
          ).toBe(true);
          expect(
            predicate({ scratchWorkspaceRegistrationAvailable: false }),
          ).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              scratchWorkspaceRegistrationAvailable: true,
            }),
          ).toContain(feature);
          continue;
        }
        if (feature === 'git_workspace_clone') {
          expect(predicate({ gitWorkspaceCloneAvailable: true })).toBe(true);
          expect(predicate({ gitWorkspaceCloneAvailable: false })).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              gitWorkspaceCloneAvailable: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'workspace_runtime_removal') {
          expect(predicate({ workspaceRuntimeRemovalAvailable: true })).toBe(
            true,
          );
          expect(predicate({ workspaceRuntimeRemovalAvailable: false })).toBe(
            false,
          );
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              workspaceRuntimeRemovalAvailable: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'workspace_runtime_stop') {
          expect(predicate({ workspaceRuntimeStopAvailable: true })).toBe(true);
          expect(predicate({ workspaceRuntimeStopAvailable: false })).toBe(
            false,
          );
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              workspaceRuntimeStopAvailable: true,
            }),
          ).toContain(feature);
          expect(
            getAdvertisedServeFeatures(undefined, {
              workspaceRuntimeStopAvailable: false,
            }),
          ).not.toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'native_directory_picker') {
          expect(predicate({ nativeDirectoryPickerAvailable: true })).toBe(
            true,
          );
          expect(predicate({ nativeDirectoryPickerAvailable: false })).toBe(
            false,
          );
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              nativeDirectoryPickerAvailable: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'workspace_git_worktree_artifact_release') {
          expect(predicate({ worktreeArtifactReleaseAvailable: true })).toBe(
            true,
          );
          expect(predicate({ worktreeArtifactReleaseAvailable: false })).toBe(
            false,
          );
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              worktreeArtifactReleaseAvailable: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (
          feature === 'workspace_runtime' ||
          feature === 'workspace_skills_config_runtime' ||
          feature === 'skill_archive_install' ||
          feature === 'skill_zip_file_source' ||
          feature === 'workspace_skill_files'
        ) {
          expect(predicate({ workspaceRuntimeAvailable: true })).toBe(true);
          expect(predicate({ workspaceRuntimeAvailable: false })).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              workspaceRuntimeAvailable: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'workspace_local_open') {
          expect(predicate({ localPathOpenAvailable: true })).toBe(true);
          expect(predicate({ localPathOpenAvailable: false })).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              localPathOpenAvailable: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'workspace_local_file_open') {
          expect(predicate({ localFileOpenAvailable: true })).toBe(true);
          expect(predicate({ localFileOpenAvailable: false })).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              localFileOpenAvailable: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'workspace_local_terminal') {
          expect(predicate({ localTerminalOpenAvailable: true })).toBe(true);
          expect(predicate({ localTerminalOpenAvailable: false })).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              localTerminalOpenAvailable: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (
          feature === 'workspace_trust_hot_reload' ||
          feature === 'workspace_trust_grant'
        ) {
          expect(predicate({ workspaceTrustHotReloadAvailable: true })).toBe(
            true,
          );
          expect(predicate({ workspaceTrustHotReloadAvailable: false })).toBe(
            false,
          );
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              workspaceTrustHotReloadAvailable: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'workspace_qualified_acp') {
          // Advertised only when BOTH multi-workspace sessions and the HTTP ACP
          // surface are enabled.
          expect(
            predicate({
              multiWorkspaceSessionsEnabled: true,
              acpHttpEnabled: true,
            }),
          ).toBe(true);
          expect(
            predicate({
              multiWorkspaceSessionsEnabled: true,
              acpHttpEnabled: false,
            }),
          ).toBe(false);
          expect(predicate({ multiWorkspaceSessionsEnabled: false })).toBe(
            false,
          );
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              multiWorkspaceSessionsEnabled: true,
              acpHttpEnabled: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'workspace_qualified_voice') {
          expect(
            predicate({
              multiWorkspaceSessionsEnabled: true,
              acpHttpEnabled: true,
            }),
          ).toBe(true);
          expect(
            predicate({
              multiWorkspaceSessionsEnabled: true,
              acpHttpEnabled: false,
            }),
          ).toBe(false);
          expect(predicate({ multiWorkspaceSessionsEnabled: false })).toBe(
            false,
          );
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              multiWorkspaceSessionsEnabled: true,
              acpHttpEnabled: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'workspace_qualified_memory') {
          expect(
            predicate({
              multiWorkspaceSessionsEnabled: true,
              acpHttpEnabled: true,
            }),
          ).toBe(true);
          expect(
            predicate({
              multiWorkspaceSessionsEnabled: true,
              acpHttpEnabled: false,
            }),
          ).toBe(false);
          expect(predicate({ multiWorkspaceSessionsEnabled: false })).toBe(
            false,
          );
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              multiWorkspaceSessionsEnabled: true,
              acpHttpEnabled: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'client_mcp_over_ws') {
          expect(predicate({ clientMcpOverWsEnabled: true })).toBe(true);
          expect(predicate({ clientMcpOverWsEnabled: false })).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              clientMcpOverWsEnabled: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'cdp_tunnel_over_ws') {
          expect(predicate({ cdpTunnelOverWsEnabled: true })).toBe(true);
          expect(predicate({ cdpTunnelOverWsEnabled: false })).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              cdpTunnelOverWsEnabled: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'browser_automation_mcp') {
          expect(predicate({ browserAutomationMcpAvailable: true })).toBe(true);
          expect(predicate({ browserAutomationMcpAvailable: false })).toBe(
            false,
          );
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              browserAutomationMcpAvailable: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'voice_transcribe') {
          expect(predicate({ voiceWsAvailable: true })).toBe(true);
          expect(predicate({ voiceWsAvailable: false })).toBe(false);
          // requireAuth no longer suppresses voice (token rides the WS
          // subprotocol), so the predicate ignores it.
          expect(predicate({ requireAuth: true, voiceWsAvailable: true })).toBe(
            true,
          );
          expect(predicate({})).toBe(true);
          expect(
            getAdvertisedServeFeatures(undefined, {
              voiceWsAvailable: true,
            }),
          ).toContain(feature);
          expect(
            getAdvertisedServeFeatures(undefined, {
              voiceWsAvailable: false,
            }),
          ).not.toContain(feature);
          continue;
        }
        if (feature === 'realtime_voice') {
          expect(
            predicate({
              acpHttpEnabled: true,
              realtimeVoiceEnabled: true,
            }),
          ).toBe(true);
          expect(
            predicate({
              acpHttpEnabled: false,
              realtimeVoiceEnabled: true,
            }),
          ).toBe(false);
          expect(
            predicate({
              acpHttpEnabled: true,
              realtimeVoiceEnabled: false,
            }),
          ).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              acpHttpEnabled: true,
              realtimeVoiceEnabled: true,
            }),
          ).toContain(feature);
          expect(
            getAdvertisedServeFeatures(undefined, { acpHttpEnabled: false }),
          ).not.toContain(feature);
          continue;
        }
        if (feature === 'realtime_voice_web') {
          expect(
            predicate({ acpHttpEnabled: true, realtimeVoiceWebEnabled: true }),
          ).toBe(true);
          expect(
            predicate({ acpHttpEnabled: false, realtimeVoiceWebEnabled: true }),
          ).toBe(false);
          // The native toggle alone must not advertise the browser endpoint.
          expect(
            predicate({ acpHttpEnabled: true, realtimeVoiceEnabled: true }),
          ).toBe(false);
          expect(predicate({})).toBe(false);
          continue;
        }
        if (feature === 'web_terminal') {
          expect(predicate({ acpHttpEnabled: true })).toBe(true);
          expect(predicate({ acpHttpEnabled: false })).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, { acpHttpEnabled: true }),
          ).toContain(feature);
          expect(
            getAdvertisedServeFeatures(undefined, { acpHttpEnabled: false }),
          ).not.toContain(feature);
          continue;
        }
        if (feature === 'agent_collaboration_v1') {
          expect(predicate({ agentCollaborationEnabled: true })).toBe(true);
          expect(predicate({ agentCollaborationEnabled: false })).toBe(false);
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              agentCollaborationEnabled: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'workspace_directories') {
          expect(predicate({ workspaceDirectoriesAvailable: true })).toBe(true);
          expect(predicate({ workspaceDirectoriesAvailable: false })).toBe(
            false,
          );
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              workspaceDirectoriesAvailable: true,
            }),
          ).toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        if (feature === 'user_skill_activation') {
          expect(predicate({ userSkillActivationAvailable: true })).toBe(true);
          expect(predicate({ userSkillActivationAvailable: false })).toBe(
            false,
          );
          expect(predicate({})).toBe(false);
          expect(
            getAdvertisedServeFeatures(undefined, {
              userSkillActivationAvailable: true,
            }),
          ).toContain(feature);
          expect(
            getAdvertisedServeFeatures(undefined, {
              userSkillActivationAvailable: false,
            }),
          ).not.toContain(feature);
          expect(getAdvertisedServeFeatures(undefined, {})).not.toContain(
            feature,
          );
          continue;
        }
        // Future conditional tag. Authors must add a branch above with
        // the toggle field that drives this predicate. Failing here is
        // intentional: it forces the new conditional tag to ship with a
        // matching test rather than relying on the Map shape alone.
        throw new Error(
          `CONDITIONAL_SERVE_FEATURES added "${feature}" without an ` +
            `assertion branch in this test — add one (synthesize toggles ` +
            `the predicate accepts AND rejects) so drift insurance stays ` +
            `enforced.`,
        );
      }
    });
    it('marks every current feature with its historical v1 origin', () => {
      expect(Object.keys(SERVE_CAPABILITY_REGISTRY)).toEqual([
        ...EXPECTED_REGISTERED_FEATURES,
      ]);
      expect(
        Object.values(SERVE_CAPABILITY_REGISTRY).map(({ since }) => since),
      ).toEqual(EXPECTED_REGISTERED_FEATURES.map(() => 'v1'));
    });
    it('exposes `modes` metadata on mcp_guardrails (#4175 PR 14)', () => {
      // `modes` is currently registry-only documentation (no wire
      // surface yet) — a client wanting to feature-detect `enforce`
      // semantics reads `caps.features.includes('mcp_guardrails')`,
      // not a separate `featureModes` field. The descriptor still
      // carries `modes` so future PRs that DO expose it on the wire
      // don't have to chase down every entry to backfill metadata.
      expect(SERVE_CAPABILITY_REGISTRY['mcp_guardrails']).toEqual({
        since: 'v1',
        modes: ['warn', 'enforce'],
      });
    });
    it('registers mcp_guardrail_events as a baseline tag (#4175 PR 14b)', () => {
      // PR 14b's push events are unconditional once advertised — there's
      // no operator toggle. So no `modes`, no entry in
      // `CONDITIONAL_SERVE_FEATURES`. SDK consumers feature-detect via
      // `caps.features.includes('mcp_guardrail_events')` before
      // narrowing `mcp_budget_warning` / `mcp_child_refused_batch`
      // frames through `KnownDaemonEvent`.
      expect(SERVE_CAPABILITY_REGISTRY['mcp_guardrail_events']).toEqual({
        since: 'v1',
      });
    });
    it('registers mcp_server_runtime_mutation as a baseline tag (T2.8 #4514)', () => {
      // Always-on tag. SDK clients pre-flight
      // `caps.features.includes('mcp_server_runtime_mutation')` before
      // calling `POST /workspace/mcp/servers` — older daemons silently 404.
      expect(SERVE_CAPABILITY_REGISTRY['mcp_server_runtime_mutation']).toEqual({
        since: 'v1',
      });
      expect(getAdvertisedServeFeatures()).toContain(
        'mcp_server_runtime_mutation',
      );
    });
    it('returns protocol version metadata with a fresh supported array', () => {
      const versions = getServeProtocolVersions();
      expect(versions).toEqual({ current: 'v1', supported: ['v1'] });
      versions.supported.push('v99' as ServeProtocolVersion);
      expect(getServeProtocolVersions()).toEqual({
        current: 'v1',
        supported: ['v1'],
      });
    });
  });
});
