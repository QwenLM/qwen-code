/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HttpManagedSessionStores } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import {
  assertManagedSessionDurableRef,
  type ManagedSessionDurableRef,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  parseManagedTurnSettings,
  type ManagedTurnSettings,
  type ManagedWakeTurnSettings,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-turn-settings.js';
import { readHostedInstructions } from './hosted-agent-definition.js';

/** An empty environment or list is the same as no value. */
export function parseHostedTurnSettings(
  record: Readonly<Record<string, unknown>>,
): ManagedTurnSettings {
  const { shellEnvironment, hostInstructionsRef, disabledSkills } =
    parseManagedTurnSettings(record);
  return {
    ...(shellEnvironment && Object.keys(shellEnvironment).length
      ? { shellEnvironment }
      : {}),
    ...(hostInstructionsRef ? { hostInstructionsRef } : {}),
    ...(disabledSkills?.length ? { disabledSkills } : {}),
  };
}

/**
 * What the Store froze for a Turn this Harness started itself. A Session runs
 * one Turn at a time, so keeping the last answer is enough to ask once per Turn.
 */
export async function readHostedWakeSettings(
  session: {
    readonly stores?: Pick<HttpManagedSessionStores, 'turnSettings'>;
    wakeSettings?: {
      readonly promptId: string;
      readonly value: ManagedWakeTurnSettings;
    };
  },
  promptId: string,
): Promise<ManagedWakeTurnSettings> {
  if (session.wakeSettings?.promptId === promptId)
    return session.wakeSettings.value;
  const value = (await session.stores?.turnSettings(promptId)) ?? {};
  session.wakeSettings = { promptId, value };
  return value;
}

/**
 * The settings a Turn was admitted with. The control plane sends them with a
 * prompt; a Turn this Harness started itself asks the Store, which answers the
 * same values each time for one input.
 */
export async function readHostedTurnSettings(
  session: ManagedSession,
  promptId: string,
  readWakeSettings?: () => Promise<ManagedTurnSettings | undefined>,
): Promise<ManagedTurnSettings> {
  const accepted = session.authority.findLastEvent(
    (event) =>
      event.kind === 'input.accepted' && event.payload['inputId'] === promptId,
  );
  if (!accepted) return {};
  if (accepted.payload['source'] !== 'hosted-harness')
    return (await readWakeSettings?.()) ?? {};
  const rawRef = accepted.payload['admissionRef'];
  if (rawRef === undefined) return {};
  const ref = assertManagedSessionDurableRef(rawRef, 'Turn settings admission');
  if (
    ref.kind !== 'managed-admission' ||
    ref.schemaVersion !== 1 ||
    ref.byteLength > 64 * 1024
  )
    throw new Error('Invalid Hosted Turn settings admission.');
  const admission: unknown = JSON.parse(
    (await session.resources.read(ref)).toString('utf8'),
  );
  if (!admission || typeof admission !== 'object' || Array.isArray(admission))
    throw new Error('Invalid Hosted Turn settings admission.');
  const fields = admission as Record<string, unknown>;
  if (
    fields['shellEnvironment'] === undefined &&
    fields['hostInstructionsRef'] === undefined &&
    fields['disabledSkills'] === undefined
  )
    return {};
  if (fields['promptId'] !== promptId)
    throw new Error('Hosted Turn settings belong to another input.');
  return parseHostedTurnSettings(fields);
}

/** Reads a Turn's host instructions; keeps the last text, which rarely changes. */
export async function readHostedHostInstructions(
  session: {
    readonly managed: Pick<ManagedSession, 'resources'>;
    hostInstructions?: { readonly digest: string; readonly text: string };
  },
  ref: ManagedSessionDurableRef | undefined,
): Promise<string | undefined> {
  if (!ref) return undefined;
  if (session.hostInstructions?.digest !== ref.digest)
    session.hostInstructions = {
      digest: ref.digest,
      text: (await readHostedInstructions(ref, session.managed.resources))!,
    };
  return session.hostInstructions.text;
}
