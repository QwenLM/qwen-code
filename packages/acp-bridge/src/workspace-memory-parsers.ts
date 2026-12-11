/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  BridgeAutoMemoryTopic,
  BridgeWorkspaceMemoryDreamResult,
  BridgeWorkspaceMemoryForgetMatch,
  BridgeWorkspaceMemoryForgetResult,
  BridgeWorkspaceMemoryRememberResult,
} from './bridgeTypes.js';

export function parseWorkspaceMemoryRememberResult(
  response: unknown,
): BridgeWorkspaceMemoryRememberResult {
  if (
    response === null ||
    typeof response !== 'object' ||
    Array.isArray(response)
  ) {
    throw new Error('Malformed workspace memory remember response');
  }
  const record = response as Record<string, unknown>;
  const summary = record['summary'];
  const filesTouched = record['filesTouched'];
  const touchedScopes = record['touchedScopes'];
  if (
    (summary !== undefined && typeof summary !== 'string') ||
    !Array.isArray(filesTouched) ||
    !filesTouched.every((file) => typeof file === 'string') ||
    !Array.isArray(touchedScopes) ||
    !touchedScopes.every((scope) => scope === 'user' || scope === 'project')
  ) {
    throw new Error('Malformed workspace memory remember response');
  }
  return {
    ...(summary === undefined ? {} : { summary }),
    filesTouched: filesTouched as string[],
    touchedScopes: touchedScopes as Array<'user' | 'project'>,
  };
}

function isBridgeAutoMemoryTopic(
  value: unknown,
): value is BridgeAutoMemoryTopic {
  return (
    value === 'user' ||
    value === 'feedback' ||
    value === 'project' ||
    value === 'reference'
  );
}

function touchedScopesFromTopics(
  topics: BridgeAutoMemoryTopic[],
): Array<'user' | 'project'> {
  const scopes = new Set<'user' | 'project'>();
  for (const topic of topics) {
    scopes.add(topic === 'user' || topic === 'feedback' ? 'user' : 'project');
  }
  return (['user', 'project'] as const).filter((scope) => scopes.has(scope));
}

function isBridgeMemoryScope(value: unknown): value is 'user' | 'project' {
  return value === 'user' || value === 'project';
}

function parseWorkspaceMemoryForgetMatch(
  value: unknown,
): BridgeWorkspaceMemoryForgetMatch | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (
    !isBridgeAutoMemoryTopic(record['topic']) ||
    typeof record['summary'] !== 'string' ||
    typeof record['filePath'] !== 'string'
  ) {
    return null;
  }
  return {
    topic: record['topic'],
    summary: record['summary'],
    filePath: record['filePath'],
  };
}

export function parseWorkspaceMemoryForgetResult(
  response: unknown,
): BridgeWorkspaceMemoryForgetResult {
  if (
    response === null ||
    typeof response !== 'object' ||
    Array.isArray(response)
  ) {
    throw new Error('Malformed workspace memory forget response');
  }
  const record = response as Record<string, unknown>;
  const summary = record['summary'];
  const removedEntries = record['removedEntries'];
  const touchedTopics = record['touchedTopics'];
  const touchedScopes = record['touchedScopes'];
  const parsedRemovedEntries = Array.isArray(removedEntries)
    ? removedEntries.map(parseWorkspaceMemoryForgetMatch)
    : [];
  if (
    (summary !== undefined && typeof summary !== 'string') ||
    !Array.isArray(removedEntries) ||
    parsedRemovedEntries.some((entry) => entry === null) ||
    !Array.isArray(touchedTopics) ||
    !touchedTopics.every(isBridgeAutoMemoryTopic) ||
    (touchedScopes !== undefined &&
      (!Array.isArray(touchedScopes) ||
        !touchedScopes.every(isBridgeMemoryScope)))
  ) {
    throw new Error('Malformed workspace memory forget response');
  }
  const parsedTouchedTopics = touchedTopics as BridgeAutoMemoryTopic[];
  return {
    ...(summary === undefined ? {} : { summary }),
    removedEntries: parsedRemovedEntries as BridgeWorkspaceMemoryForgetMatch[],
    touchedTopics: parsedTouchedTopics,
    touchedScopes:
      touchedScopes === undefined
        ? touchedScopesFromTopics(parsedTouchedTopics)
        : (touchedScopes as Array<'user' | 'project'>),
  };
}

export function parseWorkspaceMemoryDreamResult(
  response: unknown,
): BridgeWorkspaceMemoryDreamResult {
  if (
    response === null ||
    typeof response !== 'object' ||
    Array.isArray(response)
  ) {
    throw new Error('Malformed workspace memory dream response');
  }
  const record = response as Record<string, unknown>;
  const summary = record['summary'];
  const touchedTopics = record['touchedTopics'];
  const dedupedEntries = record['dedupedEntries'];
  if (
    (summary !== undefined && typeof summary !== 'string') ||
    !Array.isArray(touchedTopics) ||
    !touchedTopics.every(isBridgeAutoMemoryTopic) ||
    typeof dedupedEntries !== 'number' ||
    !Number.isFinite(dedupedEntries)
  ) {
    throw new Error('Malformed workspace memory dream response');
  }
  return {
    ...(summary === undefined ? {} : { summary }),
    touchedTopics: touchedTopics as BridgeAutoMemoryTopic[],
    dedupedEntries,
  };
}
