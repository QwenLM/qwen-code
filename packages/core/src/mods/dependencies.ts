/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { satisfies, validRange } from 'semver';
import { z } from 'zod';
import type { ModDependency, ModPlugin as RuntimeModPlugin } from './types.js';

const name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
const dependency = z.union([
  z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*(?:@[a-zA-Z0-9][a-zA-Z0-9._-]*)?$/),
  z
    .object({
      name,
      marketplace: name.optional(),
      version: z.string().optional(),
    })
    .strict(),
]);

export function parseModDependencies(value: unknown): ModDependency[] {
  const parsed = z
    .array(dependency)
    .safeParse(value === undefined ? [] : value);
  if (!parsed.success) throw new Error('Invalid Mod dependencies declaration.');
  return parsed.data.map((item) => {
    if (typeof item === 'string') {
      const [name, marketplace] = item.split('@');
      return { name, marketplace };
    }
    if (item.version !== undefined && !validRange(item.version)) {
      throw new Error(`Invalid Mod dependency version range for ${item.name}.`);
    }
    return item;
  });
}

interface ModPlugin {
  name: string;
  marketplace?: string;
  version: string;
  dependencies: ModDependency[];
}

export function resolveModDependency<T extends ModPlugin>(
  plugins: readonly T[],
  plugin: T,
  dependency: ModDependency,
): T {
  const marketplace = dependency.marketplace ?? plugin.marketplace;
  const local = plugins.filter(
    (item) => item.name === dependency.name && !item.marketplace,
  );
  const matches = local.length
    ? local
    : plugins.filter(
        (item) =>
          item.name === dependency.name && item.marketplace === marketplace,
      );
  if (matches.length !== 1) {
    throw new Error(
      `Mod ${plugin.name}: dependency ${dependency.name} must identify one installed, enabled plugin.`,
    );
  }
  const target = matches[0];
  if (
    target.marketplace &&
    dependency.version &&
    !satisfies(target.version, dependency.version)
  ) {
    throw new Error(
      `Mod ${plugin.name}: dependency ${dependency.name} has an incompatible installed version.`,
    );
  }
  return target;
}

/** Everything `plugin` needs, itself included; throws where that cannot be met. */
export async function collectModDependencies<T extends ModPlugin>(
  plugins: readonly T[],
  plugin: T,
  read: (plugin: T) => Promise<ModDependency[]>,
): Promise<Set<T>> {
  const found = new Set<T>();
  const visit = async (current: T, path: readonly T[]): Promise<void> => {
    if (path.includes(current))
      throw new Error(
        `Mod dependency cycle: ${[...path.slice(path.indexOf(current)), current]
          .map(({ name }) => name)
          .join(' -> ')}.`,
      );
    if (found.has(current)) return;
    for (const dependency of await read(current))
      await visit(resolveModDependency(plugins, current, dependency), [
        ...path,
        current,
      ]);
    found.add(current);
  };
  await visit(plugin, []);
  return found;
}

export function orderModPlugins<T extends ModPlugin>(
  plugins: readonly T[],
): T[] {
  return orderByDependency(plugins, (plugin) =>
    plugin.dependencies.map((dependency) =>
      resolveModDependency(plugins, plugin, dependency),
    ),
  );
}

export function orderResolvedModPlugins<
  T extends Pick<RuntimeModPlugin, 'id' | 'requires'>,
>(plugins: readonly T[]): T[] {
  const byId = new Map(plugins.map((plugin) => [plugin.id, plugin]));
  return orderByDependency(plugins, ({ requires }) =>
    (requires ?? []).flatMap(({ id, direct }) => {
      const dependency = direct ? byId.get(id) : undefined;
      return dependency ? [dependency] : [];
    }),
  );
}

function orderByDependency<T>(
  plugins: readonly T[],
  dependenciesOf: (plugin: T) => readonly T[],
): T[] {
  const edges = plugins.map(() => new Set<number>());
  const incoming = plugins.map(() => 0);
  for (const [index, plugin] of plugins.entries()) {
    for (const dependency of dependenciesOf(plugin)) {
      const targetIndex = plugins.indexOf(dependency);
      if (!edges[index].has(targetIndex)) {
        edges[index].add(targetIndex);
        incoming[targetIndex]++;
      }
    }
  }
  const ordered: T[] = [];
  const remaining = new Set(plugins.map((_, index) => index));
  while (remaining.size) {
    const next = [...remaining].find((index) => incoming[index] === 0);
    if (next === undefined)
      throw new Error('Mod dependency cycle: activation refused.');
    remaining.delete(next);
    ordered.push(plugins[next]);
    for (const target of edges[next]) incoming[target]--;
  }
  return ordered;
}
