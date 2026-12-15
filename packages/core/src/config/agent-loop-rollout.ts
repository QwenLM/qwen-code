/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('AGENT_LOOP');

/**
 * The loop entry points whose model rounds and tool batches the shared
 * agent loop can run. Each surface resolves the loop switches on its own
 * so the rollout can open one surface at a time (#17045).
 */
export type AgentLoopSurface =
  | 'headless'
  | 'acp'
  | 'ink'
  | 'opentui'
  | 'agent-core'
  | 'speculation'
  | 'hosted';

export const AGENT_LOOP_SURFACES: readonly AgentLoopSurface[] = [
  'headless',
  'acp',
  'ink',
  'opentui',
  'agent-core',
  'speculation',
  'hosted',
];

// Each switch has its own default table so a rollout flip of the unified
// default for one surface cannot also flip the event-bus default. A rollout
// PR flips one entry of one table at a time; a surface whose entry is still
// false stays on its legacy loop unless the setting or the environment says
// otherwise.
export const UNIFIED_SURFACE_DEFAULTS: Record<AgentLoopSurface, boolean> = {
  headless: true,
  acp: true,
  ink: true,
  opentui: true,
  'agent-core': true,
  speculation: true,
  hosted: true,
};

// Surfaces whose legacy loop is removed (#17045 step 5): they always run the
// shared loop, so the unified switch no longer applies to them. ACP's legacy
// code stays until its unit tests no longer run it.
export const LEGACY_LOOP_REMOVED: ReadonlySet<AgentLoopSurface> = new Set([
  'headless',
  'acp',
  'ink',
  'opentui',
  'agent-core',
]);

export const EVENT_BUS_SURFACE_DEFAULTS: Record<AgentLoopSurface, boolean> = {
  headless: true,
  acp: true,
  ink: true,
  opentui: true,
  'agent-core': true,
  speculation: false,
  hosted: false,
};

function isSurface(name: string): name is AgentLoopSurface {
  return (AGENT_LOOP_SURFACES as readonly string[]).includes(name);
}

// The env value cannot change during a process, but the resolver runs on every
// model round / tool batch; warn once per distinct token so a typo does not
// append one identical line per round to the debug log.
const warnedTokens = new Set<string>();

/** Test hook: forget which tokens have already been warned about. */
export function resetAgentLoopEnvWarnings(): void {
  warnedTokens.clear();
}

function warnOnce(entry: string, message: string): void {
  if (warnedTokens.has(entry)) return;
  warnedTokens.add(entry);
  debugLogger.warn(message);
}

/**
 * Parses a loop-switch environment variable for one surface. `1` and `0`
 * force every surface on or off; a comma-separated list of
 * `<surface>[=0|=1]` tokens forces the named surfaces and leaves the rest
 * to the setting and the built-in default. Unknown or malformed tokens are
 * ignored, so a list written for a newer CLI cannot break an older one.
 * `variable` names the env var so an ignored token is attributed to the
 * switch it was written into, even when both switches share a typo.
 */
export function resolveAgentLoopEnvOverride(
  value: string | undefined,
  surface: AgentLoopSurface,
  variable: string,
): boolean | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (trimmed === '1') return true;
  if (trimmed === '0') return false;
  for (const token of trimmed.split(',')) {
    const entry = token.trim();
    if (entry === '') continue;
    const eq = entry.indexOf('=');
    const name = eq === -1 ? entry : entry.slice(0, eq).trim();
    const flag = eq === -1 ? '1' : entry.slice(eq + 1).trim();
    if (!isSurface(name)) {
      warnOnce(
        `${variable}\u0000${entry}`,
        `ignoring unknown agent-loop surface token "${entry}" in ${variable}`,
      );
      continue;
    }
    if (name !== surface) continue;
    if (flag === '1') return true;
    if (flag === '0') return false;
    // Skip only the unparseable token; a later well-formed token for the same
    // surface still applies, and a lone malformed token leaves the surface to
    // the setting/default. The first well-formed token wins.
    warnOnce(
      `${variable}\u0000${entry}`,
      `ignoring malformed agent-loop token "${entry}" in ${variable}`,
    );
    continue;
  }
  return undefined;
}

/**
 * Resolves one loop switch for one surface: the environment override when
 * it addresses the surface, else the explicit setting when set, else the
 * surface's built-in default for that switch. The caller supplies the
 * per-switch default so the two switches cannot share a fallback table.
 */
export function resolveAgentLoopSwitch(options: {
  env: string | undefined;
  setting: boolean | undefined;
  surface: AgentLoopSurface;
  surfaceDefault: boolean;
  variable: string;
}): boolean {
  const override = resolveAgentLoopEnvOverride(
    options.env,
    options.surface,
    options.variable,
  );
  if (override !== undefined) return override;
  if (options.setting !== undefined) return options.setting;
  return options.surfaceDefault;
}

export function resolveUnifiedAgentLoop(
  setting: boolean | undefined,
  surface: AgentLoopSurface,
): boolean {
  if (LEGACY_LOOP_REMOVED.has(surface)) return true;
  return resolveAgentLoopSwitch({
    env: process.env['QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP'],
    setting,
    surface,
    surfaceDefault: UNIFIED_SURFACE_DEFAULTS[surface],
    variable: 'QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP',
  });
}

export function resolveEventBusAgentLoop(
  setting: boolean | undefined,
  surface: AgentLoopSurface,
): boolean {
  return resolveAgentLoopSwitch({
    env: process.env['QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP'],
    setting,
    surface,
    surfaceDefault: EVENT_BUS_SURFACE_DEFAULTS[surface],
    variable: 'QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP',
  });
}

export function resolveStreamingToolDispatch(
  setting: boolean | undefined,
): boolean {
  const rawEnv =
    process.env['QWEN_CODE_ENABLE_STREAMING_TOOL_DISPATCH']?.trim();
  if (rawEnv === '1') return true;
  if (rawEnv === '0') return false;
  return setting === true;
}

/**
 * The loop path a surface resolves to: its own legacy loop, the shared agent
 * loop, or the event-bus kernel. Derived from the same two switches the
 * surface reads, so the reported path cannot drift from the path taken.
 */
export type AgentLoopPath = 'legacy' | 'shared' | 'kernel';

const entryLogger = createDebugLogger('LOOP');

/**
 * Records the loop path a surface resolved to at its loop entry, including
 * the legacy path, which otherwise logs nothing. Most surfaces log once per
 * turn; ink and opentui log once per model round. The wording is
 * deliberately distinct from the shared-loop round/batch markers the parity
 * suites count, so this line cannot inflate their counts.
 */
export function logAgentLoopEntry(
  config: { getAgentLoopPath?: (surface: AgentLoopSurface) => AgentLoopPath },
  surface: AgentLoopSurface,
): void {
  const path = config.getAgentLoopPath?.(surface);
  if (path === undefined) return;
  entryLogger.debug(`${surface} ${path}`);
}
