/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** A command or HTTP hook as the ACP settings methods read and write it. */
export type QwenHookConfig = {
  type: 'command' | 'http';
  command?: string;
  /** The settings read returns null for invalid configured args. */
  args?: string[] | null;
  invalidReason?: string;
  url?: string;
  headers?: Record<string, string>;
  allowedEnvVars?: string[];
  name?: string;
  description?: string;
  timeout?: number;
  env?: Record<string, string>;
  async?: boolean;
  requiresCheckout?: boolean;
  once?: boolean;
  if?: string;
  onFailure?: 'continue' | 'block';
  statusMessage?: string;
  shell?: 'bash' | 'powershell';
};

export type QwenHookDefinition = {
  matcher?: string;
  sequential?: boolean;
  hooks: QwenHookConfig[];
};
