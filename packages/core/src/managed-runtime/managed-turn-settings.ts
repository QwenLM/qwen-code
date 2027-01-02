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
import { SKILL_NAME_PATTERN } from '../skills/types.js';
import {
  parseManagedShellEnvironment,
  type ManagedShellEnvironment,
} from './managed-shell-environment.js';

/** The Harness adds the host's instructions to the main conversation. */
export const MANAGED_HOST_INSTRUCTIONS_FEATURE = 'host-instructions/1';
export const MANAGED_HOST_INSTRUCTIONS_KIND = 'managed-host-instructions';

/** The Harness hides and refuses the Skills that the host disabled. */
export const MANAGED_DISABLED_SKILLS_FEATURE = 'disabled-skills/1';
const DISABLED_SKILLS_MAX_NAMES = 128;
const DISABLED_SKILLS_MAX_NAME_BYTES = 128;
const DISABLED_SKILLS_MAX_BYTES = 8 * 1024;

/**
 * What a host set for one Turn, frozen at its admission. A member without a
 * value is absent. See docs/design/2026-12-30-managed-host-instructions.md and
 * docs/design/2026-12-30-managed-disabled-skills.md.
 */
export interface ManagedTurnSettings {
  readonly shellEnvironment?: ManagedShellEnvironment;
  readonly hostInstructionsRef?: ManagedSessionDurableRef;
  readonly disabledSkills?: readonly string[];
}

/** What the Store answers for a Turn the Harness started itself. */
export interface ManagedWakeTurnSettings extends ManagedTurnSettings {
  /** The Session's model selection, as a prompt would carry it. */
  readonly modelSelection?: unknown;
  /** The Session selected a model that the Turn may not use. */
  readonly modelUnavailable?: boolean;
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

/** The Skill names of a list within the limits that the server applies. */
export function parseManagedDisabledSkills(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length > DISABLED_SKILLS_MAX_NAMES)
    throw new ManagedSessionRecordError('Invalid disabled Skills.');
  let total = 0;
  for (const name of value as unknown[]) {
    const bytes = typeof name === 'string' ? Buffer.byteLength(name) : 0;
    total += bytes;
    if (
      typeof name !== 'string' ||
      !SKILL_NAME_PATTERN.test(name) ||
      bytes > DISABLED_SKILLS_MAX_NAME_BYTES ||
      total > DISABLED_SKILLS_MAX_BYTES
    )
      throw new ManagedSessionRecordError('Invalid disabled Skills.');
  }
  return Object.freeze([...(value as string[])]);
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
    ...(record['disabledSkills'] === undefined
      ? {}
      : {
          disabledSkills: parseManagedDisabledSkills(record['disabledSkills']),
        }),
  };
}
