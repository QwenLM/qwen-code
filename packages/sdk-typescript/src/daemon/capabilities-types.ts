/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface DaemonCapabilitiesLimits {
  maxRegisteredWorkspaces?: number;
  maxChannelControlWorkspaces?: number;
  maxPendingPromptsPerSession?: number | null;
  maxSessionsPerWorkspace?: number | null;
  maxTotalSessions?: number | null;
  /** Server-side deadline for ACP session load/resume. */
  sessionRestoreTimeoutMs?: number;
  /** Present when `workspace_session_live_state_batch` is advertised. */
  maxSessionLiveStateBatchWorkspaces?: number;
  maxSessionBundleBytes?: number;
  maxSessionHistoryBytes?: number;
  maxSessionBundleManifestBytes?: number;
  maxSessionBundleArtifacts?: number;
  /** Present when `workspace_file_upload` is advertised. */
  maxWorkspaceFileUploadBytes?: number;
  /** Only raw Skill archives and zip-file sources; legacy limits are unchanged. */
  maxSkillArchiveBytes?: number;
  maxSkillArchiveExpandedBytes?: number;
  maxSkillArchiveEntries?: number;
  maxSkillArchiveManifestBytes?: number;
}

/**
 * Active mediation policies advertised under `GET /capabilities`'s `policy`
 * namespace. Optional because older v=1 daemons predate this field.
 */
export interface DaemonCapabilitiesPolicy {
  permission?:
    | 'first-responder'
    | 'designated'
    | 'consensus'
    | 'local-only'
    | (string & {});
}
