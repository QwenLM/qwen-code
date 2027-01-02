/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type SkillActivationSource =
  | 'bundled'
  | 'project'
  | 'user'
  | 'extension';

export interface SkillActivation {
  readonly trigger: 'manual' | 'auto';
  readonly source?: SkillActivationSource;
}

const VALID_SOURCES: ReadonlySet<string> = new Set([
  'bundled',
  'project',
  'user',
  'extension',
]);

export function manualSkillActivation(source: unknown): SkillActivation {
  return typeof source === 'string' && VALID_SOURCES.has(source)
    ? { trigger: 'manual', source: source as SkillActivationSource }
    : { trigger: 'manual' };
}

export function recordedSkillActivation(
  payload: unknown,
): { skillActivation: SkillActivation } | Record<string, never> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {};
  }
  const raw = (payload as Record<string, unknown>)['skillActivation'];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  if ((raw as Record<string, unknown>)['trigger'] !== 'manual') {
    return {};
  }
  return {
    skillActivation: manualSkillActivation(
      (raw as Record<string, unknown>)['source'],
    ),
  };
}

export function toolSkillActivation(
  toolName: string,
  args: unknown,
): { skillActivation: { trigger: 'auto' } } | Record<string, never> {
  let effectiveName = toolName;
  let effectiveArgs = args;
  if (
    effectiveName.toLowerCase() === 'tool_call' &&
    effectiveArgs &&
    typeof effectiveArgs === 'object' &&
    !Array.isArray(effectiveArgs) &&
    'name' in effectiveArgs &&
    typeof (effectiveArgs as Record<string, unknown>)['name'] === 'string' &&
    (effectiveArgs as Record<string, string>)['name']!.toLowerCase() ===
      'skill' &&
    'arguments' in effectiveArgs
  ) {
    effectiveName = (effectiveArgs as Record<string, string>)['name']!;
    effectiveArgs = (effectiveArgs as Record<string, unknown>)['arguments'];
  }
  if (
    effectiveName.toLowerCase() === 'skill' &&
    effectiveArgs &&
    typeof effectiveArgs === 'object' &&
    !Array.isArray(effectiveArgs) &&
    'skill' in effectiveArgs &&
    typeof (effectiveArgs as Record<string, unknown>)['skill'] === 'string' &&
    (effectiveArgs as Record<string, string>)['skill']!.trim().length > 0 &&
    !('query' in effectiveArgs)
  ) {
    return { skillActivation: { trigger: 'auto' } };
  }
  return {};
}
