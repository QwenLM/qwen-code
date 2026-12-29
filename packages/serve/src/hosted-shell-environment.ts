/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MANAGED_SHELL_ENVIRONMENT_FIELD,
  parseManagedShellEnvironment,
  type ManagedShellEnvironment,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-shell-environment.js';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { assertManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';

/** An empty object is the same as no value. */
export function parseHostedShellEnvironment(
  value: unknown,
): ManagedShellEnvironment | undefined {
  if (value === undefined) return undefined;
  const environment = parseManagedShellEnvironment(value);
  return Object.keys(environment).length ? environment : undefined;
}

/**
 * The environment a Turn was admitted with. The control plane sends it with a
 * prompt; a Turn this Harness started itself asks the Store, which answers the
 * same values each time for one input.
 */
export async function readHostedTurnShellEnvironment(
  session: ManagedSession,
  promptId: string,
  readWakeEnvironment?: () => Promise<ManagedShellEnvironment | undefined>,
): Promise<ManagedShellEnvironment | undefined> {
  const accepted = session.authority.findLastEvent(
    (event) =>
      event.kind === 'input.accepted' && event.payload['inputId'] === promptId,
  );
  if (!accepted) return undefined;
  if (accepted.payload['source'] !== 'hosted-harness')
    return await readWakeEnvironment?.();
  const rawRef = accepted.payload['admissionRef'];
  if (rawRef === undefined) return undefined;
  const ref = assertManagedSessionDurableRef(
    rawRef,
    'Shell environment admission',
  );
  const admission = JSON.parse(
    (await session.resources.read(ref)).toString('utf8'),
  ) as Record<string, unknown> | null;
  if (
    ref.kind !== 'managed-admission' ||
    ref.schemaVersion !== 1 ||
    admission?.['promptId'] !== promptId
  )
    throw new Error('Invalid Hosted Shell environment admission.');
  return parseHostedShellEnvironment(admission['shellEnvironment']);
}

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
