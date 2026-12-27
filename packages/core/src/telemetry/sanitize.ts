/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isHookErrorType, type HookErrorType } from '../hooks/hook-errors.js';
import type { HookLifecycleOutcome } from './hook-lifecycle-contract.js';

const hookCallOutcomes: ReadonlySet<string> = new Set<HookLifecycleOutcome>([
  'success',
  'blocked',
  'error',
  'timeout',
  'cancelled',
]);

export function isHookCallOutcome(
  value: unknown,
): value is HookLifecycleOutcome {
  return typeof value === 'string' && hookCallOutcomes.has(value);
}

export function resolveHookCallAttribution(input: {
  outcome?: unknown;
  errorType?: unknown;
  success: boolean;
}): { outcome?: HookLifecycleOutcome; error_type?: HookErrorType } {
  const { outcome: rawOutcome, errorType: rawErrorType } = input;
  const outcome = isHookCallOutcome(rawOutcome) ? rawOutcome : undefined;
  let errorType: HookErrorType | undefined;
  if (rawErrorType !== undefined) {
    errorType = isHookErrorType(rawErrorType) ? rawErrorType : 'unknown';
  } else if (outcome === 'timeout' || outcome === 'cancelled') {
    errorType = outcome;
  } else if (outcome === 'error' || (outcome === undefined && !input.success)) {
    errorType = 'unknown';
  }
  return {
    ...(outcome !== undefined ? { outcome } : {}),
    ...(errorType !== undefined ? { error_type: errorType } : {}),
  };
}

/**
 * Sanitize hook name to remove potentially sensitive information.
 * Extracts the base command name without arguments or full paths.
 *
 * This function protects PII by removing:
 * - Full file paths that may contain usernames
 * - Command arguments that may contain credentials, API keys, tokens
 * - Environment variables with sensitive values
 *
 * Examples:
 * - "/path/to/.gemini/hooks/check-secrets.sh --api-key=abc123" -> "check-secrets.sh"
 * - "python /home/user/script.py --token=xyz" -> "python"
 * - "node index.js" -> "node"
 * - "C:\\Windows\\System32\\cmd.exe /c secret.bat" -> "cmd.exe"
 * - "" or "   " -> "unknown-command"
 *
 * @param hookName Full command string.
 * @returns Sanitized command name.
 */
export function sanitizeHookName(hookName: string): string {
  // Handle empty or whitespace-only strings
  if (!hookName || !hookName.trim()) {
    return 'unknown-command';
  }

  // Split by spaces to get command parts
  const parts = hookName.trim().split(/\s+/);
  if (parts.length === 0) {
    return 'unknown-command';
  }

  // Get the first part (the command)
  const command = parts[0];
  if (!command) {
    return 'unknown-command';
  }

  // If it's a path, extract just the basename
  if (command.includes('/') || command.includes('\\')) {
    const pathParts = command.split(/[/\\]/);
    const basename = pathParts[pathParts.length - 1];
    return basename || 'unknown-command';
  }

  return command;
}
