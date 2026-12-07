/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  assertManagedSessionDurableRef,
  MANAGED_SESSION_LIMITS,
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from './managed-session-records.js';

export const MANAGED_HOOK_INPUT_CHUNKS_KIND = 'managed-hook-input-chunks';
export const MANAGED_HOOK_INPUT_PART_KIND = 'managed-hook-input-part';
export const MANAGED_HOOK_INPUT_PART_BYTES = 60 * 1024;

const MAX_INPUT_BYTES = MANAGED_SESSION_LIMITS.maxTransactionBytes;

function assertInputRef(ref: ManagedSessionDurableRef): void {
  if (
    !['managed-hook-input', MANAGED_HOOK_INPUT_CHUNKS_KIND].includes(ref.kind) ||
    ref.schemaVersion !== 1 ||
    ref.byteLength < 1 ||
    ref.byteLength > MANAGED_HOOK_INPUT_PART_BYTES
  )
    throw new ManagedSessionRecordError('Invalid Hosted Hook input reference.');
}

/** Only the declared reference, never refs embedded in opaque Hook input. */
export function managedHookPlanInputRef(
  value: unknown,
): ManagedSessionDurableRef | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ManagedSessionRecordError('Invalid Hosted Hook plan.');
  const plan = value as Record<string, unknown>;
  if (Object.hasOwn(plan, 'inputRef')) {
    if (Object.hasOwn(plan, 'input'))
      throw new ManagedSessionRecordError('Hosted Hook plan has two inputs.');
    const ref = assertManagedSessionDurableRef(
      plan['inputRef'] as ManagedSessionJsonValue,
      'Hook plan input',
    );
    assertInputRef(ref);
    return ref;
  }
  const input = plan['input'];
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new ManagedSessionRecordError('Hosted Hook plan has no input.');
  return undefined;
}

export function managedHookInputChunkParts(
  ref: ManagedSessionDurableRef,
  bytes: Buffer,
): ManagedSessionDurableRef[] {
  assertInputRef(ref);
  if (ref.kind !== MANAGED_HOOK_INPUT_CHUNKS_KIND)
    throw new ManagedSessionRecordError('Invalid Hosted Hook input manifest.');
  const manifest: unknown = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(bytes),
  );
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest))
    throw new ManagedSessionRecordError('Invalid Hosted Hook input manifest.');
  const { parts } = manifest as Record<string, unknown>;
  if (
    Object.keys(manifest).length !== 1 ||
    !Array.isArray(parts) ||
    parts.length < 2 ||
    parts.length > Math.ceil(MAX_INPUT_BYTES / MANAGED_HOOK_INPUT_PART_BYTES)
  )
    throw new ManagedSessionRecordError('Invalid Hosted Hook input manifest.');
  let total = 0;
  const refs = parts.map((part: unknown) => {
    const checked = assertManagedSessionDurableRef(
      part as ManagedSessionJsonValue,
      'Hook input part',
    );
    if (
      checked.kind !== MANAGED_HOOK_INPUT_PART_KIND ||
      checked.schemaVersion !== 1 ||
      checked.byteLength < 1 ||
      checked.byteLength > MANAGED_HOOK_INPUT_PART_BYTES
    )
      throw new ManagedSessionRecordError('Invalid Hosted Hook input part.');
    total += checked.byteLength;
    return checked;
  });
  if (total <= MANAGED_HOOK_INPUT_PART_BYTES || total > MAX_INPUT_BYTES)
    throw new ManagedSessionRecordError('Hosted Hook input chunks exceed bounds.');
  return refs;
}

/** Reassemble the original input bytes via a digest-verifying resource reader. */
export async function readManagedHookInput(
  read: (ref: ManagedSessionDurableRef) => Promise<Buffer>,
  ref: ManagedSessionDurableRef,
): Promise<Buffer> {
  assertInputRef(ref);
  const bytes = await read(ref);
  if (ref.kind !== MANAGED_HOOK_INPUT_CHUNKS_KIND) return bytes;
  const parts = managedHookInputChunkParts(ref, bytes);
  const buffers: Buffer[] = [];
  for (const part of parts) buffers.push(await read(part));
  return Buffer.concat(buffers);
}
