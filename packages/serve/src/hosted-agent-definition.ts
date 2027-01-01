/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  assertManagedSessionDurableRef,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { ManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-storage.js';
import { HOSTED_SKILL_CATALOG_MAX_BYTES } from './hosted-skill-catalog.js';

export interface HostedAgentDefinition {
  agentId: string;
  revision: string;
  digest: string;
  model?: { id: string };
  instructionsRef?: ManagedSessionDurableRef;
  skillsRef?: ManagedSessionDurableRef;
}

export function parseHostedAgentDefinition(
  value: unknown,
  create = true,
): HostedAgentDefinition | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid agent definition.');
  const pin = value as Record<string, unknown>;
  const fields = create
    ? ['agentId', 'revision', 'digest', 'model', 'instructionsRef', 'skillsRef']
    : ['agentId', 'revision', 'digest'];
  if (
    Object.keys(pin).some((key) => !fields.includes(key)) ||
    typeof pin['agentId'] !== 'string' ||
    !/^agent_[0-9a-f]{32}$/u.test(pin['agentId']) ||
    typeof pin['revision'] !== 'string' ||
    !/^[1-9][0-9]{0,17}$/u.test(pin['revision']) ||
    typeof pin['digest'] !== 'string' ||
    !/^[0-9a-f]{64}$/u.test(pin['digest'])
  )
    throw new Error('Invalid agent definition identity.');
  const result: HostedAgentDefinition = {
    agentId: pin['agentId'],
    revision: pin['revision'],
    digest: pin['digest'],
  };
  if (pin['model'] !== undefined) {
    const model = pin['model'] as Record<string, unknown> | null;
    if (
      !model ||
      typeof model !== 'object' ||
      Array.isArray(model) ||
      Object.keys(model).length !== 1 ||
      typeof model['id'] !== 'string' ||
      !model['id'].trim()
    )
      throw new Error('Invalid agent model.');
    result.model = { id: model['id'] };
  }
  if (pin['instructionsRef'] !== undefined) {
    const ref = assertManagedSessionDurableRef(
      pin['instructionsRef'] as ManagedSessionJsonValue,
      'agent instructions',
    );
    if (
      ref.kind !== 'managed-agent-instructions' ||
      ref.schemaVersion !== 1 ||
      ref.byteLength > 64 * 1024
    )
      throw new Error('Invalid agent instructions reference.');
    result.instructionsRef = ref;
  }
  if (pin['skillsRef'] !== undefined) {
    const ref = assertManagedSessionDurableRef(
      pin['skillsRef'] as ManagedSessionJsonValue,
      'agent skills',
    );
    if (
      ref.kind !== 'managed-agent-skills' ||
      ref.schemaVersion !== 1 ||
      ref.byteLength > HOSTED_SKILL_CATALOG_MAX_BYTES
    )
      throw new Error('Invalid agent skills reference.');
    result.skillsRef = ref;
  }
  return result;
}

export function sameHostedAgentDefinition(
  saved: HostedAgentDefinition | undefined,
  requested: HostedAgentDefinition | undefined,
): boolean {
  return (
    saved?.agentId === requested?.agentId &&
    saved?.revision === requested?.revision &&
    saved?.digest === requested?.digest
  );
}

export async function readHostedAgentInstructions(
  pin: HostedAgentDefinition | undefined,
  resources: Pick<ManagedSessionResourceStore, 'read'>,
): Promise<string | undefined> {
  return readHostedInstructions(pin?.instructionsRef, resources);
}

const INSTRUCTION_KINDS = {
  workspace: 'managed-workspace-instructions',
  user: 'managed-user-instructions',
  rules: 'managed-workspace-rules',
} as const;

function instructionBytes(kind: string): number {
  return kind === INSTRUCTION_KINDS.rules ? 1024 * 1024 : 64 * 1024;
}

/** One instruction layer the Session pinned; an absent ref is an empty layer. */
export function parseHostedInstructionsRef(
  value: unknown,
  layer: keyof typeof INSTRUCTION_KINDS,
): ManagedSessionDurableRef | undefined {
  if (value === undefined) return undefined;
  const ref = assertManagedSessionDurableRef(
    value as ManagedSessionJsonValue,
    `${layer} instructions`,
  );
  if (
    ref.kind !== INSTRUCTION_KINDS[layer] ||
    ref.schemaVersion !== 1 ||
    ref.byteLength < 1 ||
    ref.byteLength > instructionBytes(ref.kind)
  )
    throw new Error(`Invalid ${layer} instructions reference.`);
  return ref;
}

export async function readHostedInstructions(
  ref: ManagedSessionDurableRef | undefined,
  resources: Pick<ManagedSessionResourceStore, 'read'>,
): Promise<string | undefined> {
  if (!ref) return undefined;
  const bytes = await resources.read(ref);
  if (
    bytes.byteLength !== ref.byteLength ||
    bytes.byteLength > instructionBytes(ref.kind) ||
    createHash('sha256').update(bytes).digest('hex') !== ref.digest
  )
    throw new Error('Instructions do not match their reference.');
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/** The host's text as the last instruction layer of a system prompt. */
export function hostInstructionsSection(
  text: string | undefined,
): string | undefined {
  return text ? `# Additional instructions\n\n${text}` : undefined;
}

export class HostedModelUnavailableError extends Error {
  constructor(cause?: unknown) {
    super('model_unavailable: The pinned agent model is unavailable.', {
      cause,
    });
    this.name = 'HostedModelUnavailableError';
  }
}
