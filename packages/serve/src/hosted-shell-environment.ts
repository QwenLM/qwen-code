/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MANAGED_SHELL_ENVIRONMENT_FIELD,
  type ManagedShellEnvironment,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-shell-environment.js';

export function carriesHostedShellEnvironment(
  input: Readonly<Record<string, unknown>>,
): boolean {
  return Object.hasOwn(input, MANAGED_SHELL_ENVIRONMENT_FIELD);
}

/** Adds the Turn's environment to the input a Shell call is saved and sent with. */
export function bindHostedShellEnvironment(
  toolName: string,
  input: Record<string, unknown>,
  environment: ManagedShellEnvironment | undefined,
): Record<string, unknown> {
  if (carriesHostedShellEnvironment(input))
    throw new Error('The Shell environment is not a tool argument.');
  return environment &&
    (toolName === 'run_shell_command' || toolName === 'monitor')
    ? { ...input, [MANAGED_SHELL_ENVIRONMENT_FIELD]: environment }
    : input;
}

/** The input as Hooks and the permission classifier may see it. */
export function withoutHostedShellEnvironment(
  input: Record<string, unknown>,
): Record<string, unknown> {
  if (!carriesHostedShellEnvironment(input)) return input;
  const visible = { ...input };
  delete visible[MANAGED_SHELL_ENVIRONMENT_FIELD];
  return visible;
}
