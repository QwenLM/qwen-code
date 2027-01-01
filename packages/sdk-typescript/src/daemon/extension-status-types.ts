/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type DaemonExtensionInstallType =
  | 'git'
  | 'local'
  | 'link'
  | 'archive-url'
  | 'github-release'
  | 'npm'
  | 'snapshot';

export type DaemonExtensionOriginSource =
  | 'QwenCode'
  | 'Claude'
  | 'Gemini'
  | 'Qoder'
  | 'AgentPlugins';

export type DaemonExtensionWebUiPanelSurface =
  | 'right-panel'
  | 'extension-detail';

export interface DaemonExtensionWebUiPanelSummary {
  id: string;
  title: string;
  description?: string;
  surface: DaemonExtensionWebUiPanelSurface;
}

export interface DaemonExtensionWebUiPanelContent {
  extensionName: string;
  panel: DaemonExtensionWebUiPanelSummary;
  html: string;
}

export interface DaemonExtensionCapabilities {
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

export type DaemonExtensionUpdateState =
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

export interface DaemonExtensionDetails {
  mcpServers: string[];
  commands: string[];
  skills: string[];
  agents: string[];
  contextFiles: string[];
  settings: string[];
  webUiPanels?: DaemonExtensionWebUiPanelSummary[];
  webUiDetailMarkdown?: string;
}
