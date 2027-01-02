/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '../methods.js';
import type {
  ServeStatusCell,
  STATUS_SCHEMA_VERSION,
} from './context-status.js';

/** What the daemon asks of the child. */
export interface ExtensionsRequests {
  [SERVE_STATUS_EXT_METHODS.workspaceExtensions]: {
    params: { cwd: string };
    result: WorkspaceExtensionsResult;
  };
  /** Refused when a part of it failed; the other parts are done then. */
  [SERVE_CONTROL_EXT_METHODS.workspaceExtensionsRefresh]: {
    params: ExtensionsRefreshParams;
    result: { ok: true };
  };
  /**
   * Refused with `-32602` when the index cannot be used; the child keeps the
   * one that it has.
   */
  [SERVE_CONTROL_EXT_METHODS.compiledIndexReload]: {
    params: CompiledIndexReloadParams;
    result: CompiledIndexReloadResult;
  };
}

/** Reads the installed extensions again, for one live session. */
export type ExtensionsRefreshParams = {
  sessionId: string;
  /** False when another request does it for what the sessions share. */
  refreshBootstrap?: boolean;
  /** Takes over only the skills of the extensions. */
  skillsOnly?: boolean;
};

/** Which index of prepared extensions the sessions that start later use. */
export type CompiledIndexReloadParams =
  | { /** Absolute. */ compiledIndexPath: string }
  | { /** Takes back the last change. */ restorePrevious: true };

export interface CompiledIndexReloadResult {
  accepted: true;
  /** Revision of the index that the child changed to; absent for none. */
  rev?: string;
  /** Only for `restorePrevious`: false when there was no change to take back. */
  restored?: boolean;
}

/** The extensions that a config of the child knows. */
export interface WorkspaceExtensionsResult {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  initialized: boolean;
  extensions: ExtensionStatusEntry[];
  errors?: ServeStatusCell[];
}

export interface ExtensionStatusEntry {
  kind: 'extension';
  id: string;
  name: string;
  displayName?: string;
  description?: string;
  version: string;
  isActive: boolean;
  path: string;
  source?: string;
  installType?: ServeExtensionInstallType;
  originSource?: ServeExtensionOriginSource;
  ref?: string;
  autoUpdate?: boolean;
  updateState?: ServeExtensionUpdateState;
  capabilities: ServeExtensionCapabilities;
  details?: ServeExtensionDetails;
}

export type ServeExtensionInstallType =
  | 'git'
  | 'local'
  | 'link'
  | 'github-release'
  | 'npm'
  | 'archive-url'
  | 'snapshot';

export type ServeExtensionOriginSource =
  | 'QwenCode'
  | 'Claude'
  | 'Gemini'
  | 'Qoder'
  | 'AgentPlugins';

export type ServeExtensionWebUiPanelSurface =
  | 'right-panel'
  | 'extension-detail';

export interface ServeExtensionWebUiPanelSummary {
  id: string;
  title: string;
  description?: string;
  surface: ServeExtensionWebUiPanelSurface;
}

export interface ServeExtensionCapabilities {
  mcpServerCount: number;
  skillCount: number;
  agentCount: number;
  hookCount: number;
  commandCount: number;
  contextFileCount: number;
  channelCount: number;
  hasSettings: boolean;
  webUiPanelCount?: number;
}

export type ServeExtensionUpdateState =
  | 'checking for updates'
  | 'updated, needs restart'
  | 'updated with warnings'
  | 'updating'
  | 'updated'
  | 'update available'
  | 'up to date'
  | 'error'
  | 'not updatable'
  | 'unknown';

export interface ServeExtensionDetails {
  mcpServers: string[];
  commands: string[];
  skills: string[];
  agents: string[];
  contextFiles: string[];
  settings: string[];
  webUiPanels?: ServeExtensionWebUiPanelSummary[];
  webUiDetailMarkdown?: string;
}
