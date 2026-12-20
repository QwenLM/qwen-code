/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import { TOOL_NAME_ALIASES } from '../permissions/rule-parser.js';
import { ToolNames } from './tool-names.js';

/** Built-in tools turned off in this session that a lookup asked for. */
export interface TurnedOffTools {
  /** The requested tools, by registered name, in request order. */
  requested: string[];
  /** The requested spellings that named them. */
  matchedNames: ReadonlySet<string>;
  /** The other built-in tools turned off in this session. */
  others: string[];
}

const MAX_OTHERS_LISTED = 8;

// Lower-cased so model spellings such as `shell` or `bash` resolve too.
const BUILTIN_TOOL_BY_SPELLING: ReadonlyMap<string, string> = new Map(
  Object.entries(TOOL_NAME_ALIASES).map(([spelling, name]) => [
    spelling.toLowerCase(),
    name,
  ]),
);

/**
 * Which of `names` are built-in tools that this session turned off: left
 * unregistered because a whole-tool deny rule or the core tools list disables
 * them, by the same check registration applies. Names that are not built-in
 * tools, or that are registered, never match.
 */
export async function findTurnedOffTools(
  config: Pick<Config, 'getPermissionManager'>,
  registeredNames: readonly string[],
  names: readonly string[],
): Promise<TurnedOffTools | undefined> {
  const permissionManager = config.getPermissionManager?.();
  if (!permissionManager) return undefined;
  const registered = new Set(registeredNames);
  const turnedOff = new Map<string, boolean>();
  const isTurnedOff = async (name: string): Promise<boolean> => {
    if (registered.has(name)) return false;
    let off = turnedOff.get(name);
    if (off === undefined) {
      off = !(await permissionManager.isToolEnabled(name));
      turnedOff.set(name, off);
    }
    return off;
  };

  const requested: string[] = [];
  const matchedNames = new Set<string>();
  for (const spelling of names) {
    const name = BUILTIN_TOOL_BY_SPELLING.get(spelling.toLowerCase());
    if (name === undefined || !(await isTurnedOff(name))) continue;
    matchedNames.add(spelling);
    if (!requested.includes(name)) requested.push(name);
  }
  if (requested.length === 0) return undefined;

  const others: string[] = [];
  for (const name of new Set<string>(Object.values(ToolNames))) {
    if (!requested.includes(name) && (await isTurnedOff(name))) {
      others.push(name);
    }
  }
  return { requested, matchedNames, others };
}

/** The model-facing explanation for {@link findTurnedOffTools}. */
export function describeTurnedOffTools(tools: TurnedOffTools): string {
  const listed = tools.others.slice(0, MAX_OTHERS_LISTED);
  const unlisted = tools.others.length - listed.length;
  const also =
    listed.length === 0
      ? ''
      : ` (also turned off: ${listed.join(', ')}${unlisted > 0 ? ` and ${unlisted} more` : ''})`;
  return `Turned off in this session: ${tools.requested.join(', ')}${also}. Turned-off tools cannot be found or called here, so searching for them or calling them again will not help. If your task needs any of them, tell the user what you could not do.`;
}
