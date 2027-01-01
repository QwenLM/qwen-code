/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  assertManagedSessionDurableRef,
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from './managed-session-records.js';
import {
  parseManagedShellEnvironment,
  type ManagedShellEnvironment,
} from './managed-shell-environment.js';

/** The Harness adds the host's instructions to the main conversation. */
export const MANAGED_HOST_INSTRUCTIONS_FEATURE = 'host-instructions/1';
export const MANAGED_HOST_INSTRUCTIONS_KIND = 'managed-host-instructions';

/**
 * What a host set for one Turn, frozen at its admission. A member without a
 * value is absent. See docs/design/2026-12-30-managed-host-instructions.md.
 */
export interface ManagedTurnSettings {
  readonly shellEnvironment?: ManagedShellEnvironment;
  readonly hostInstructionsRef?: ManagedSessionDurableRef;
}

/** The reference to a text of 1 to 65,536 bytes; an empty text has none. */
export function parseManagedHostInstructionsRef(
  value: unknown,
): ManagedSessionDurableRef {
  const ref = assertManagedSessionDurableRef(
    value as ManagedSessionJsonValue,
    'host instructions',
  );
  if (
    ref.kind !== MANAGED_HOST_INSTRUCTIONS_KIND ||
    ref.schemaVersion !== 1 ||
    ref.byteLength < 1 ||
    ref.byteLength > 64 * 1024
  )
    throw new ManagedSessionRecordError('Invalid host instructions reference.');
  return ref;
}

/** Reads the members of a record that holds a Turn's settings among others. */
export function parseManagedTurnSettings(
  record: Readonly<Record<string, unknown>>,
): ManagedTurnSettings {
  return {
    ...(record['shellEnvironment'] === undefined
      ? {}
      : {
          shellEnvironment: parseManagedShellEnvironment(
            record['shellEnvironment'],
          ),
        }),
    ...(record['hostInstructionsRef'] === undefined
      ? {}
      : {
          hostInstructionsRef: parseManagedHostInstructionsRef(
            record['hostInstructionsRef'],
          ),
        }),
  };
}
