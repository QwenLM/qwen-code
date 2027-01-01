/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { resolvePluginSkillOverridesEnabled } from '../config/feature-flags.js';

/** Shared Skill state and management resolution. */
export type SkillOverrideState =
  | 'on'
  | 'name-only'
  | 'user-invocable-only'
  | 'off';
export type SkillState = SkillOverrideState;
export type SkillStateLock =
  | 'author'
  | 'plugin'
  | 'policy'
  | 'flag'
  | 'reserved-name';
export interface SkillStateHandles {
  name: string;
  unqualifiedName?: string;
  aliases?: readonly string[];
  bareNameReserved?: boolean;
  reservedLabels?: readonly string[];
}
export interface SkillStateIdentity extends SkillStateHandles {
  source?: string;
  directoryScope?: string;
  managed?: { disabled: boolean; userCanDisable?: boolean };
  disabled?: boolean;
  disableModelInvocation?: boolean;
  userInvocable?: boolean;
}
export type SkillOverrideMap = Readonly<Record<string, SkillOverrideState>>;
export type SkillOverrideScope = 'user' | 'project' | 'local' | 'flag' | 'policy';
export type SkillOverrideLayers = Partial<
  Record<SkillOverrideScope, SkillOverrideMap>
> & {
  /** Legacy disabled names are lowercase and retain their settings scope. */
  legacyDisabled?: Partial<
    Record<SkillOverrideScope, Readonly<Record<string, true>>>
  >;
};
export interface ResolvedSkillState {
  state: SkillOverrideState;
  configuredState?: SkillOverrideState;
  configuredBy?: SkillOverrideScope;
  lockedBy?: SkillStateLock;
}

export function applyAuthorSkillRestriction(
  state: SkillOverrideState,
  lockedBy?: SkillStateLock,
): SkillOverrideState {
  return lockedBy === 'author' && state !== 'off'
    ? 'user-invocable-only'
    : state;
}

const ORDER: readonly SkillOverrideScope[] = [
  'policy',
  'flag',
  'local',
  'project',
  'user',
];
const RANK: Record<SkillOverrideState, number> = {
  on: 0,
  'name-only': 1,
  'user-invocable-only': 2,
  off: 3,
};

export function usesSkillOverrides(skill: SkillStateIdentity): boolean {
  return (
    !skill.managed &&
    (skill.source !== 'plugin' || resolvePluginSkillOverridesEnabled())
  );
}

/** Never consult Object.prototype, including for legal names like constructor. */
function own(
  map: SkillOverrideMap | undefined,
  name: string,
): SkillOverrideState | undefined {
  if (!map || name === '__proto__' || !Object.hasOwn(map, name))
    return undefined;
  const state = map[name];
  return Object.hasOwn(RANK, state) ? state : undefined;
}
function strongest(
  map: SkillOverrideMap | undefined,
  names: readonly string[],
): SkillOverrideState | undefined {
  let result: SkillOverrideState | undefined;
  for (const name of names) {
    const value = own(map, name);
    if (
      value !== undefined &&
      (result === undefined || RANK[value] > RANK[result])
    )
      result = value;
  }
  return result;
}
function stricter(
  a: SkillOverrideState | undefined,
  b: SkillOverrideState | undefined,
): SkillOverrideState | undefined {
  return a === undefined ? b : b !== undefined && RANK[b] > RANK[a] ? b : a;
}

/** Complete keys override by layer; aliases only add the upstream admin constraints. */
export function resolveSkillState(
  skill: SkillStateIdentity,
  layers: SkillOverrideLayers,
): ResolvedSkillState {
  if (skill.managed)
    return {
      state:
        skill.disabled ||
        (skill.managed.userCanDisable !== false && skill.managed.disabled)
          ? 'off'
          : 'on',
    };
  const legacyNames = [skill.name.toLowerCase()];
  if (skill.directoryScope && skill.unqualifiedName) {
    legacyNames.push(skill.unqualifiedName.toLowerCase());
  }
  const isLegacyDisabled = (scope: SkillOverrideScope) => {
    const names = layers.legacyDisabled?.[scope];
    return (
      names !== undefined &&
      legacyNames.some((name) => Object.hasOwn(names, name))
    );
  };
  if (!usesSkillOverrides(skill))
    return {
      state: skill.disabled || ORDER.some(isLegacyDisabled) ? 'off' : 'on',
      lockedBy: 'plugin',
    };
  const canonicalState = (scope: SkillOverrideScope) =>
    own(layers[scope], skill.name) ??
    (isLegacyDisabled(scope) ? 'off' : undefined);
  const unqualifiedName =
    skill.unqualifiedName ??
    (skill.source === 'plugin' && skill.name.includes(':')
      ? skill.name.slice(skill.name.indexOf(':') + 1)
      : undefined);
  const bare = skill.bareNameReserved ? undefined : unqualifiedName;
  const fallbacks = bare === undefined ? [] : [bare];
  const aliases = [
    ...(skill.aliases ?? []),
    ...(unqualifiedName ? [unqualifiedName] : []),
  ];
  let configuredBy: SkillOverrideScope | undefined;
  const readMerged = (name: string) => {
    for (const layer of ORDER) {
      const value =
        name === skill.name ? canonicalState(layer) : own(layers[layer], name);
      if (value !== undefined) {
        configuredBy = layer;
        return value;
      }
    }
    return undefined;
  };
  let configuredState = readMerged(skill.name);
  if (configuredState === undefined) {
    for (const name of fallbacks) {
      configuredState = readMerged(name);
      if (configuredState !== undefined) break;
    }
  }
  for (const layer of ['policy', 'flag'] as const) {
    const map = layers[layer];
    if (canonicalState(layer) !== undefined) break;
    // Each alias follows layer priority before it can constrain the skill.
    const effectiveAliases =
      layer === 'policy'
        ? aliases
        : aliases.filter((name) => own(layers.policy, name) === undefined);
    const aliasState = strongest(map, effectiveAliases);
    if (
      aliasState !== undefined &&
      (configuredState === undefined ||
        RANK[aliasState] > RANK[configuredState])
    )
      configuredBy = layer;
    configuredState = stricter(configuredState, aliasState);
    if (fallbacks.some((name) => own(map, name) !== undefined)) break;
  }
  // Override support does not transfer plugin management to the Skill editor.
  let lockedBy: SkillStateLock | undefined =
    skill.source === 'plugin' ? 'plugin' : undefined;
  for (const layer of ['policy', 'flag'] as const) {
    const map = layers[layer];
    const reserved = strongest(map, skill.reservedLabels ?? []);
    const value =
      canonicalState(layer) ??
      strongest(map, aliases) ??
      (reserved === 'on' ? undefined : reserved);
    if (value !== undefined) {
      lockedBy = layer;
      break;
    }
  }
  if (!lockedBy && skill.name === '__proto__') lockedBy = 'reserved-name';
  if (!lockedBy && skill.disableModelInvocation) lockedBy = 'author';
  const state =
    skill.source === 'plugin' &&
    (skill.disabled || ORDER.some(isLegacyDisabled))
      ? 'off'
      : applyAuthorSkillRestriction(
          configuredState ?? 'on',
          skill.disableModelInvocation ? 'author' : undefined,
        );
  return {
    state,
    ...(configuredState !== undefined ? { configuredState } : {}),
    ...(configuredBy ? { configuredBy } : {}),
    ...(lockedBy ? { lockedBy } : {}),
  };
}

/** A shadowed locked definition locks every management row with that exact name. */
export function getSkillStateLocks(
  skills: readonly SkillStateIdentity[],
  layers: SkillOverrideLayers,
): Map<string, SkillStateLock> {
  const locks = new Map<string, SkillStateLock>();
  const priority: SkillStateLock[] = [
    'policy',
    'flag',
    'reserved-name',
    'plugin',
    'author',
  ];
  for (const skill of skills) {
    const lock = resolveSkillState(skill, layers).lockedBy;
    const previous = locks.get(skill.name);
    if (
      lock &&
      (!previous || priority.indexOf(lock) < priority.indexOf(previous))
    )
      locks.set(skill.name, lock);
  }
  return locks;
}
