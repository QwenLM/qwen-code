/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSkillLevel,
  DaemonSkillMutationResult,
  DaemonSkillScope,
  DaemonSkillToggleActivation,
} from './types.js';

export interface DaemonSkillSourceMetadata {
  type: 'github';
  url: string;
  installedAt: string;
  refreshedAt?: string;
}

export interface DaemonSkillFileEntry {
  path: string;
  size: number;
  binary?: boolean;
}

export interface DaemonSkillFilesResult {
  skillName: string;
  level: DaemonSkillLevel;
  scope?: DaemonSkillScope;
  writable: boolean;
  files: DaemonSkillFileEntry[];
  source?: DaemonSkillSourceMetadata;
}

export interface DaemonSkillFileContent {
  skillName: string;
  path: string;
  content: string;
  size: number;
  writable: boolean;
}

export interface DaemonSkillCreateRequest {
  name: string;
  description: string;
  scope: DaemonSkillScope;
  body?: string;
}

export interface DaemonSkillFileWriteRequest {
  scope: DaemonSkillScope;
  path: string;
  content: string;
  createOnly?: boolean;
}

export interface DaemonSkillFileWriteResult {
  skillName: string;
  scope: DaemonSkillScope;
  path: string;
  size: number;
  created: boolean;
  activation?: DaemonSkillToggleActivation;
}

export interface DaemonSkillFileDeleteResult {
  skillName: string;
  scope: DaemonSkillScope;
  path: string;
  deleted: true;
  activation?: DaemonSkillToggleActivation;
}

export interface DaemonSkillRefreshSummary {
  added: string[];
  updated: string[];
  removed: string[];
  unchanged: number;
}

export interface DaemonSkillSourceRefreshResult
  extends DaemonSkillMutationResult {
  source: DaemonSkillSourceMetadata;
  changes: DaemonSkillRefreshSummary;
}
