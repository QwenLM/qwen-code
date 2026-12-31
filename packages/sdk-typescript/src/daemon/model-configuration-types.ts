/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonModelProviderRuntimeSyncResult } from './types.js';

export type DaemonModelConfigurationPurpose =
  | 'chat'
  | 'fast'
  | 'vision'
  | 'video'
  | 'image'
  | 'voice'
  | 'realtime';

export type DaemonModelEditablePurpose =
  | 'chat'
  | 'fast'
  | 'vision'
  | 'video'
  | 'image'
  | 'voice';

export type DaemonModelWireApi = 'chat-completions' | 'responses';

export type DaemonModelConfigurationScope = 'user' | 'workspace';

export interface DaemonModelConfiguration {
  key: string;
  authType: string;
  modelId: string;
  name?: string;
  baseUrl?: string;
  envKey?: string;
  channelKey?: string;
  wireApi?: DaemonModelWireApi;
  scope?: DaemonModelConfigurationScope;
  contextWindowSize?: number;
  canEditContextWindow?: boolean;
  purpose: DaemonModelConfigurationPurpose;
  imageModel?: string;
  videoModel?: string;
  videoProtocol?: 'dashscope-video' | 'openai-videos';
  advisorModel?: string;
}

export interface DaemonModelConfigurationPatch {
  modelId?: string;
  name?: string | null;
  baseUrl?: string | null;
  envKey?: string | null;
  wireApi?: DaemonModelWireApi | null;
  purpose?: DaemonModelEditablePurpose;
  videoProtocol?: 'dashscope-video' | 'openai-videos';
  contextWindowSize?: number | null;
}

export interface DaemonModelConfigurationUpdateResult {
  updated: true;
  key?: string;
  requiresRestart: boolean;
  runtimeSync?: DaemonModelProviderRuntimeSyncResult;
}

export type DaemonModelConnectionTestCode =
  | 'ok'
  | 'missing_credential'
  | 'invalid_base_url'
  | 'blocked_host'
  | 'unsupported_protocol'
  | 'auth_failed'
  | 'not_found'
  | 'rate_limited'
  | 'timeout'
  | 'network_error'
  | 'http_error';

export interface DaemonModelConnectionTestResult {
  ok: boolean;
  code: DaemonModelConnectionTestCode;
  httpStatus?: number;
  latencyMs?: number;
  endpoint?: string;
  envKey?: string;
  message: string;
}

export interface DaemonModelCatalog {
  models: DaemonModelConfiguration[];
  modelCatalogWarning?: string;
}
