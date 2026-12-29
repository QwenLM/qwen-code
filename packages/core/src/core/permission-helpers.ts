/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared permission-evaluation and persistence helpers.
 *
 * These are used by both `coreToolScheduler` (CLI mode) and the ACP
 * `Session` (VS Code / browser mode) so that the L3→L4→L5 permission flow
 * and the "Always Allow" persistence logic stay in sync.
 */

import * as path from 'node:path';
import type { Config } from '../config/config.js';
import type { PermissionCheckContext } from '../permissions/types.js';
import type { PermissionManager } from '../permissions/permission-manager.js';
import type {
  ToolCallConfirmationDetails,
  ToolConfirmationPayload,
} from '../tools/tools.js';
import { ToolConfirmationOutcome } from '../tools/tools.js';
import {
  buildPermissionRules,
  normalizeDomainHostname,
  withPathPatternCache,
} from '../permissions/rule-parser.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('PERMISSIONS');

// ─────────────────────────────────────────────────────────────────────────────
// Context building
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Build a {@link PermissionCheckContext} from raw tool invocation parameters.
 *
 * Extracts `command`, `filePath`, `domain`, and `specifier` fields from the
 * tool's params, resolving relative paths against `targetDir`.
 */
export function buildPermissionCheckContext(
  toolName: string,
  toolParams: Record<string, unknown>,
  targetDir: string,
  toolAliases?: readonly string[],
  mcpIdentity?: { serverName: string; serverToolName: string },
): PermissionCheckContext {
  const rawCommand =
    'command' in toolParams ? String(toolParams['command']) : undefined;
  // Monitor command normalization is handled by
  // PermissionManager.normalizePermissionContext — single point of truth.
  const command = rawCommand;
  const cwd =
    typeof toolParams['directory'] === 'string'
      ? path.isAbsolute(toolParams['directory'])
        ? toolParams['directory']
        : path.resolve(targetDir, toolParams['directory'])
      : undefined;

  // Extract file path — tools use 'file_path', 'notebook_path', or
  // 'path' (LS / grep / glob).
  let filePath =
    typeof toolParams['file_path'] === 'string'
      ? toolParams['file_path']
      : undefined;
  if (
    filePath === undefined &&
    typeof toolParams['notebook_path'] === 'string'
  ) {
    filePath = toolParams['notebook_path'];
  }
  if (filePath === undefined && typeof toolParams['path'] === 'string') {
    // LS uses absolute paths; grep/glob may be relative to targetDir.
    filePath = path.isAbsolute(toolParams['path'])
      ? toolParams['path']
      : path.resolve(targetDir, toolParams['path']);
  }

  let domain: string | undefined;
  if (typeof toolParams['url'] === 'string') {
    try {
      const normalizedDomain = normalizeDomainHostname(
        new URL(toolParams['url']).hostname,
      );
      domain = normalizedDomain || undefined;
    } catch {
      // malformed URL — leave domain undefined
    }
  }

  // Generic specifier for literal matching (Skill name, Task subagent type,
  // read_mcp_resource server name, etc.)
  const specifier =
    typeof toolParams['skill'] === 'string'
      ? toolParams['skill']
      : typeof toolParams['subagent_type'] === 'string'
        ? toolParams['subagent_type']
        : typeof toolParams['server_name'] === 'string'
          ? toolParams['server_name']
          : undefined;

  return {
    toolName,
    toolAliases,
    mcpIdentity,
    command,
    cwd,
    filePath,
    domain,
    specifier,
    toolParams,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// PM evaluation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Resolve which of `filePaths` a `deny` rule claims, evaluated per file under
 * `toolName`.
 *
 * The input-side check for search tools (grep, glob) evaluates rules against
 * the search root, so a path-scoped `Read(...)` deny rule that targets an
 * individual result file can never match it. Search tools call this with the
 * files they are about to return, reusing permission-rule evaluation. Only
 * `deny` removes results: `ask` rules do not prompt per file during execute.
 *
 * Returns the denied subset; empty when `pm` is absent.
 */
export async function selectPathsDeniedByPermissionRules(
  pm: PermissionManager | null | undefined,
  toolName: string,
  targetDir: string,
  getFilePaths: () => readonly string[],
  signal?: AbortSignal,
): Promise<Set<string>> {
  const denied = new Set<string>();
  if (!pm || !pm.hasDenyRules(toolName)) {
    return denied;
  }
  signal?.throwIfAborted();
  const filePaths = getFilePaths();
  if (filePaths.length === 0) return denied;
  return withPathPatternCache(async () => {
    for (const filePath of filePaths) {
      signal?.throwIfAborted();
      const ctx = buildPermissionCheckContext(
        toolName,
        { file_path: filePath },
        targetDir,
      );
      const { finalPermission } = await evaluatePermissionRules(
        pm,
        'default',
        ctx,
      );
      if (finalPermission === 'deny') {
        denied.add(filePath);
      }
    }
    return denied;
  });
}

/** Result of {@link evaluatePermissionRules}. */
export interface PermissionEvalResult {
  /** The final permission after PM override. */
  finalPermission: string;
  /**
   * `true` when PM explicitly forces `'ask'`.  In that case "Always Allow"
   * buttons should be hidden because allow rules can never override the
   * higher-priority ask rule.
   */
  pmForcedAsk: boolean;
  /**
   * `true` when an explicit `allow` rule matched in PermissionManager (as
   * opposed to a tool's intrinsic or read-only default `'allow'`).
   */
  pmExplicitAllow?: boolean;
}

/**
 * L4 — evaluate {@link PermissionManager} rules against the given context.
 *
 * Returns the final permission decision and whether PM forced 'ask'.
 * When `defaultPermission` is already `'deny'`, PM evaluation is skipped.
 */
export async function evaluatePermissionRules(
  pm: PermissionManager | null | undefined,
  defaultPermission: string,
  pmCtx: PermissionCheckContext,
): Promise<PermissionEvalResult> {
  let finalPermission = defaultPermission;
  let pmForcedAsk = false;
  let pmExplicitAllow = false;

  if (pm && defaultPermission !== 'deny') {
    if (pm.hasRelevantRules(pmCtx)) {
      const pmDecision = await pm.evaluate(pmCtx);
      if (pmDecision !== 'default') {
        finalPermission = pmDecision;
        // If PM explicitly forces 'ask', adding allow rules won't help
        // because ask has higher priority. Hide "Always allow" options.
        if (pmDecision === 'ask' && pm.hasMatchingAskRule(pmCtx)) {
          pmForcedAsk = true;
        } else if (
          pmDecision === 'allow' &&
          (await pm.hasMatchingAllowRule?.(pmCtx))
        ) {
          pmExplicitAllow = true;
        }
      }
    }
  }

  return pmExplicitAllow
    ? { finalPermission, pmForcedAsk, pmExplicitAllow: true }
    : { finalPermission, pmForcedAsk };
}

// ─────────────────────────────────────────────────────────────────────────────
// Centralised rule injection
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Inject centralized permission rules into confirmation details when the tool
 * doesn't provide its own.  This ensures "Always Allow" persists a properly
 * scoped rule rather than nothing.
 *
 * Only `exec` / `mcp` / `info` types support the `permissionRules` field.
 * Mutates `confirmationDetails` in place.
 */
export function injectPermissionRulesIfMissing(
  confirmationDetails: ToolCallConfirmationDetails,
  pmCtx: PermissionCheckContext,
): void {
  if (
    (confirmationDetails.type === 'exec' ||
      confirmationDetails.type === 'mcp' ||
      confirmationDetails.type === 'info') &&
    !confirmationDetails.permissionRules
  ) {
    confirmationDetails.permissionRules = buildPermissionRules(pmCtx);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Permission persistence
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Persist permission rules for `ProceedAlwaysProject` / `ProceedAlwaysUser`
 * outcomes.
 *
 * Reads rules from `confirmationDetails.permissionRules` (set by the tool or
 * by {@link injectPermissionRulesIfMissing}), falling back to
 * `payload.permissionRules` for backward compatibility.
 *
 * Writes to disk via `persistFn` and updates the in-memory
 * {@link PermissionManager}.  No-op for other outcomes.
 */
export async function persistPermissionOutcome(
  outcome: ToolConfirmationOutcome,
  confirmationDetails: ToolCallConfirmationDetails,
  persistFn:
    | ((
        scope: 'project' | 'user',
        ruleType: 'allow' | 'ask' | 'deny',
        rule: string,
      ) => Promise<void>)
    | undefined,
  pm: PermissionManager | null | undefined,
  payload?: ToolConfirmationPayload,
  isActive: () => boolean = () => true,
): Promise<void> {
  if (
    confirmationDetails.type !== 'exec' &&
    confirmationDetails.type !== 'mcp' &&
    confirmationDetails.type !== 'info'
  ) {
    return;
  }
  if (
    outcome !== ToolConfirmationOutcome.ProceedAlways &&
    outcome !== ToolConfirmationOutcome.ProceedAlwaysProject &&
    outcome !== ToolConfirmationOutcome.ProceedAlwaysUser
  ) {
    return;
  }

  const scope =
    outcome === ToolConfirmationOutcome.ProceedAlwaysUser ? 'user' : 'project';

  // A legacy client can still submit an always-allow payload for a one-time prompt.
  if (
    (confirmationDetails.type === 'info' ||
      confirmationDetails.hideAlwaysAllow) &&
    confirmationDetails.permissionRules?.length === 0
  ) {
    return;
  }

  // Read permissionRules from the stored confirmation details first,
  // falling back to payload for backward compatibility.
  const detailsRules = (
    confirmationDetails as unknown as Record<string, unknown>
  )?.['permissionRules'] as string[] | undefined;
  const payloadRules = payload?.permissionRules;
  const rules = payloadRules ?? detailsRules ?? [];

  if (rules.length > 0) {
    for (const rule of rules) {
      if (!isActive()) return;
      // 1. Persist to disk (settings.json)
      if (persistFn) {
        await persistFn(scope, 'allow', rule);
        if (!isActive()) return;
      }
      // 2. Immediately update in-memory PermissionManager so the
      //    new rule takes effect without restart.
      pm?.addPersistentRule(rule, 'allow');
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// PermissionRequest hook updates
// ─────────────────────────────────────────────────────────────────────────────

const HOOK_RULE_BEHAVIORS = ['allow', 'deny', 'ask'] as const;
type HookRuleBehavior = (typeof HOOK_RULE_BEHAVIORS)[number];
const HOOK_RULE_SCOPES = new Map<unknown, 'session' | 'project' | 'user'>([
  ['session', 'session'],
  ['projectSettings', 'project'],
  ['localSettings', 'project'],
  ['userSettings', 'user'],
]);

/**
 * Apply the `updatedPermissions` entries an allowing PermissionRequest hook
 * returned. Only `addRules` entries are applied: `session` adds in-memory
 * rules, `projectSettings` and `localSettings` persist to the project scope
 * (where "Always allow" for the project writes), and `userSettings` to the
 * user scope. Other entries are skipped.
 */
export async function applyPermissionRequestHookUpdates(
  updates: readonly unknown[],
  config: Pick<
    Config,
    | 'getOnPersistPermissionRule'
    | 'getPermissionManager'
    | 'getSessionSourceType'
  >,
  signal: AbortSignal,
): Promise<void> {
  const persistFn = config.getOnPersistPermissionRule?.();
  const pm = config.getPermissionManager?.();
  for (const update of updates) {
    const entry = (update ?? {}) as Record<string, unknown>;
    const behavior = entry['behavior'] as HookRuleBehavior;
    const scope = HOOK_RULE_SCOPES.get(entry['destination']);
    if (
      entry['type'] !== 'addRules' ||
      !HOOK_RULE_BEHAVIORS.includes(behavior) ||
      !scope ||
      !Array.isArray(entry['rules'])
    ) {
      debugLogger.warn(
        `Skipping unsupported PermissionRequest hook permission update: ${JSON.stringify(update)}`,
      );
      continue;
    }
    if (
      scope === 'project' &&
      config.getSessionSourceType?.() === 'standalone'
    ) {
      continue;
    }
    for (const rule of entry['rules'] as unknown[]) {
      if (signal.aborted) return;
      const { toolName, ruleContent } = (rule ?? {}) as Record<string, unknown>;
      if (
        typeof toolName !== 'string' ||
        !toolName.trim() ||
        /[()]/.test(toolName) ||
        (ruleContent !== undefined &&
          (typeof ruleContent !== 'string' || !ruleContent.trim()))
      ) {
        debugLogger.warn('Skipping malformed PermissionRequest hook rule.');
        continue;
      }
      const raw =
        ruleContent === undefined ? toolName : `${toolName}(${ruleContent})`;
      if (scope === 'session') {
        if (behavior === 'allow') pm?.addSessionAllowRule(raw);
        else if (behavior === 'deny') pm?.addSessionDenyRule(raw);
        else pm?.addSessionAskRule(raw);
        continue;
      }
      try {
        await persistFn?.(scope, behavior, raw);
      } catch (error) {
        debugLogger.warn(
          `Could not persist PermissionRequest hook rule ${raw}: ${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      if (signal.aborted) return;
      pm?.addPersistentRule(raw, behavior);
    }
  }
}
