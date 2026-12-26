/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';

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

export function applyRequiresCheckout(
  config: QwenHookConfig,
  input: Record<string, unknown>,
  type: QwenHookConfig['type'],
  configured?: Record<string, unknown>,
): void {
  const value = input['requiresCheckout'];
  if (value === undefined) return;
  if (type === 'command' && typeof value === 'boolean') {
    config.requiresCheckout = value;
    return;
  }
  if (configured === undefined) {
    throw RequestError.invalidParams(
      undefined,
      'requiresCheckout must be a boolean on a command hook',
    );
  }
}

export type QwenHookDefinition = {
  matcher?: string;
  sequential?: boolean;
  hooks: QwenHookConfig[];
};
