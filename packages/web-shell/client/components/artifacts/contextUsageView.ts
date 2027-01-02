/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Backend-neutral context usage reading. Structurally compatible with
 * `DaemonSessionContextUsageStatus` so daemon callers pass their status
 * unchanged; backends without a fact omit it instead of fabricating a value.
 */

export interface ContextUsageToolDetail {
  name: string;
  tokens: number;
}

export interface ContextUsageMemoryDetail {
  path: string;
  tokens: number;
  /** Present only when the backend maps the row to an openable local file. */
  absolutePath?: string;
}

export interface ContextUsageSkillDetail {
  name: string;
  tokens: number;
  loaded?: boolean;
  bodyTokens?: number;
}

export interface ContextUsageBreakdown {
  systemPrompt: number;
  builtinTools: number;
  mcpTools: number;
  /** Instructions are separate when present; older producers combine them with memory. */
  instructionFiles?: number;
  memoryFiles: number;
  skills: number;
  startupContext?: number;
  messages: number;
  /** Cached prefix tokens; an annotation that overlaps categories. */
  cachedTokens?: number;
  /** Omitted by backends whose contract does not carry them. */
  freeSpace?: number;
  autocompactBuffer?: number;
}

export interface ContextUsageView {
  modelName: string;
  totalTokens: number;
  contextWindowSize: number;
  /**
   * False when the backend has no window observation; the UI then suppresses
   * percentages, the meter, and the remaining figure. Defaults to true.
   */
  contextWindowKnown?: boolean;
  breakdown: ContextUsageBreakdown;
  builtinTools: ContextUsageToolDetail[];
  mcpTools: ContextUsageToolDetail[];
  instructionFiles?: ContextUsageMemoryDetail[];
  memoryFiles: ContextUsageMemoryDetail[];
  skills: ContextUsageSkillDetail[];
  residentSkills?: Array<{ name: string; bodyTokens: number }>;
  isEstimated?: boolean;
  showDetails?: boolean;
}

export interface ContextUsageReading {
  usage: ContextUsageView;
  unavailable?: boolean;
  /** Present when the backend identifies the owning session. */
  sessionId?: string;
  workspaceCwd?: string;
  /** Stable admission root; preferred over the live cwd for file reads. */
  workspaceRoot?: string;
}

export interface ContextUsageSource {
  read(options: { signal?: AbortSignal }): Promise<ContextUsageReading | null>;
}
