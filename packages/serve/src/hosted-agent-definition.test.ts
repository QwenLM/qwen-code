/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  parseHostedAgentDefinition,
  parseHostedInstructionsRef,
  readHostedAgentInstructions,
  readHostedInstructions,
  sameHostedAgentDefinition,
} from './hosted-agent-definition.js';

const identity = {
  agentId: `agent_${'a'.repeat(32)}`,
  revision: '1',
  digest: 'b'.repeat(64),
};

it('keeps execution settings on create and accepts only the fixed identity on load', () => {
  const saved = parseHostedAgentDefinition({
    ...identity,
    model: { id: 'configured' },
  });
  expect(saved?.model?.id).toBe('configured');
  expect(
    sameHostedAgentDefinition(
      saved,
      parseHostedAgentDefinition(identity, false),
    ),
  ).toBe(true);
  expect(sameHostedAgentDefinition(saved, undefined)).toBe(false);
  expect(sameHostedAgentDefinition(saved, { ...identity, revision: '2' })).toBe(
    false,
  );
  expect(() =>
    parseHostedAgentDefinition({ ...identity, model: { id: 'other' } }, false),
  ).toThrow();
  expect(() =>
    parseHostedAgentDefinition({ ...identity, instructions: 'inline' }),
  ).toThrow();
});

it('checks instruction bytes and UTF-8 before returning the pinned section', async () => {
  const bytes = Buffer.from('Agent instruction 界');
  const ref = {
    resourceId: 'instructions',
    kind: 'managed-agent-instructions',
    schemaVersion: 1,
    byteLength: bytes.length,
    digest: createHash('sha256').update(bytes).digest('hex'),
  };
  const pin = parseHostedAgentDefinition({ ...identity, instructionsRef: ref });
  expect(
    await readHostedAgentInstructions(pin, { read: async () => bytes }),
  ).toBe(bytes.toString());
  await expect(
    readHostedAgentInstructions(pin, {
      read: async () => Buffer.alloc(bytes.length),
    }),
  ).rejects.toThrow();
  const invalid = Buffer.from([0xff]);
  const invalidPin = parseHostedAgentDefinition({
    ...identity,
    instructionsRef: {
      ...ref,
      byteLength: 1,
      digest: createHash('sha256').update(invalid).digest('hex'),
    },
  });
  await expect(
    readHostedAgentInstructions(invalidPin, { read: async () => invalid }),
  ).rejects.toThrow();
  expect(() =>
    parseHostedAgentDefinition({
      ...identity,
      instructionsRef: { ...ref, kind: 'managed-tool-result-content' },
    }),
  ).toThrow('Invalid agent instructions reference.');
  expect(() =>
    parseHostedAgentDefinition({
      ...identity,
      instructionsRef: { ...ref, schemaVersion: 2 },
    }),
  ).toThrow('Invalid agent instructions reference.');
  expect(() =>
    parseHostedAgentDefinition({
      ...identity,
      instructionsRef: { ...ref, byteLength: 65537 },
    }),
  ).toThrow();
});

it('accepts each instruction layer only under its own kind and bounds', () => {
  const ref = {
    resourceId: 'layer',
    kind: 'managed-workspace-instructions',
    schemaVersion: 1,
    byteLength: 1,
    digest: 'c'.repeat(64),
  };
  expect(parseHostedInstructionsRef(undefined, 'workspace')).toBeUndefined();
  expect(parseHostedInstructionsRef(ref, 'workspace')).toEqual(ref);
  expect(
    parseHostedInstructionsRef(
      { ...ref, kind: 'managed-user-instructions', byteLength: 64 * 1024 },
      'user',
    ),
  ).toMatchObject({ kind: 'managed-user-instructions' });
  expect(() => parseHostedInstructionsRef(ref, 'user')).toThrow(
    'Invalid user instructions reference.',
  );
  for (const invalid of [
    { schemaVersion: 2 },
    { byteLength: 0 },
    { byteLength: 64 * 1024 + 1 },
  ]) {
    expect(() =>
      parseHostedInstructionsRef({ ...ref, ...invalid }, 'workspace'),
    ).toThrow('Invalid workspace instructions reference.');
  }
  const rules = {
    ...ref,
    kind: 'managed-workspace-rules',
    byteLength: 1024 * 1024,
  };
  expect(parseHostedInstructionsRef(rules, 'rules')).toEqual(rules);
  expect(() =>
    parseHostedInstructionsRef(
      { ...rules, byteLength: 1024 * 1024 + 1 },
      'rules',
    ),
  ).toThrow('Invalid rules instructions reference.');
});

it('reads a rules resource over the limit of the instruction layers', async () => {
  const bytes = Buffer.from('规'.repeat(64 * 1024));
  const ref = {
    resourceId: 'rules',
    kind: 'managed-workspace-rules',
    schemaVersion: 1 as const,
    byteLength: bytes.length,
    digest: createHash('sha256').update(bytes).digest('hex'),
  };
  expect(await readHostedInstructions(ref, { read: async () => bytes })).toBe(
    bytes.toString(),
  );
});

it('accepts only bounded Skill resource references on create', () => {
  const skillsRef = {
    resourceId: 'skills',
    kind: 'managed-agent-skills',
    schemaVersion: 1,
    byteLength: 100,
    digest: 'c'.repeat(64),
  };
  for (const byteLength of [100, 48 * 1024 + 1, 2 * 1024 * 1024]) {
    const ref = { ...skillsRef, byteLength };
    expect(
      parseHostedAgentDefinition({ ...identity, skillsRef: ref })?.skillsRef,
    ).toEqual(ref);
  }
  for (const change of [
    { kind: 'managed-agent-instructions' },
    { schemaVersion: 2 },
    { byteLength: 2 * 1024 * 1024 + 1 },
  ])
    expect(() =>
      parseHostedAgentDefinition({
        ...identity,
        skillsRef: { ...skillsRef, ...change },
      }),
    ).toThrow('Invalid agent skills reference.');
  expect(() =>
    parseHostedAgentDefinition({ ...identity, skillsRef }, false),
  ).toThrow();
});
