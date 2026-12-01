/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MCPServerConfig } from './mcp-server-config.js';

export const BUNDLED_GENERATED_UI_SERVER = 'generated-ui';
export const BUNDLED_GENERATED_UI_TOOL = 'generated_ui_show';
export const BUNDLED_GENERATED_UI_URI =
  'ui://qwen-code-generated-ui/view-v1.html';

// Transport and tool discovery preserve this provenance through config copies.
export const BUNDLED_GENERATED_UI_BINDING = Symbol('bundled-generated-ui');

type GeneratedUiServerConfig = MCPServerConfig & {
  [BUNDLED_GENERATED_UI_BINDING]?: true;
};

export function isBundledGeneratedUiBinding(
  server?: GeneratedUiServerConfig,
): boolean {
  return server?.[BUNDLED_GENERATED_UI_BINDING] === true;
}

export interface BundledGeneratedUiStatus {
  version: 1;
  enabled: boolean;
  reason?:
    | 'setting-disabled'
    | 'unsupported-client'
    | 'unsupported-runtime'
    | 'workspace-untrusted'
    | 'provider-conflict'
    | 'provider-unavailable'
    | 'assets-missing'
    | 'policy-disabled';
}

export interface BundledGeneratedUiConfig {
  enabled: boolean;
  server?: MCPServerConfig;
  skillsDir?: string;
  unavailableReason?: BundledGeneratedUiStatus['reason'];
  /**
   * The user turned the feature on rather than inheriting the default; only
   * then is an unavailable runtime reported as a warning.
   */
  explicit?: boolean;
}
