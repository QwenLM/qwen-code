/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { shellResultText } from '../../utils/shell-result.js';
import {
  DEFAULT_WORKTREE_ROOT,
  isPathInsideWorktreeRoot,
  parseWorktreeRoot,
} from '../../utils/worktree-root.js';
import { goalTurnContext } from '../../goals/goal-turn-context.js';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from '../tools.js';
import { ToolNames, ToolDisplayNames } from '../tool-names.js';
import { buildTranscriptMarker } from './transcript-marker.js';
import {
  buildInheritedForkExecutionToolNames,
  EXCLUDED_TOOLS_FOR_SUBAGENTS,
  extractParentToolNames,
} from '../../agents/runtime/agent-core.js';
import type {
  ToolResult,
  ToolResultDisplay,
  AgentResultDisplay,
} from '../tools.js';
import { ToolConfirmationOutcome } from '../tools.js';
import type {
  ToolCallConfirmationDetails,
  ToolConfirmationPayload,
} from '../tools.js';
import type { PermissionDecision } from '../../permissions/types.js';
import type { SubagentManager } from '../../subagents/subagent-manager.js';
import type { SubagentConfig } from '../../subagents/types.js';
import { BUBBLE_APPROVAL_MODE } from '../../subagents/types.js';
import { AgentTerminateMode } from '../../agents/runtime/agent-types.js';
import type {
  PromptConfig,
  ToolConfig,
} from '../../agents/runtime/agent-types.js';
import {
  AgentHeadless,
  ContextState,
} from '../../agents/runtime/agent-headless.js';
import type { SubagentExecutor } from '../../agents/runtime/subagent-executor.js';
import { resolveAgentExecutionBackend } from '../../subagents/execution-backend.js';
import type { AgentExternalInput } from '../../agents/runtime/agent-types.js';
import type { Content } from '@google/genai';
import type { DispatchedLlmRequest } from '../../core/llm-chat.js';
import {
  FORK_AGENT,
  FORK_DEFAULT_MAX_TURNS,
  FORK_SUBAGENT_TYPE,
  FORK_PLACEHOLDER_RESULT,
  buildForkExecutionAllowlist,
  buildForkedMessages,
  buildChildMessage,
  buildPinnedWorktreeNotice,
  buildWorktreeNotice,
  normalizeForkTurns,
  registerForkDisplayImageForCache,
  resolveForkExecutionAllowedTools,
  runInForkContext,
  selectForkHistory,
  validateForkToolList,
  type ForkTurns,
} from './fork-subagent.js';
import {
  loadForkProfile,
  validateForkProfileName,
  type ForkProfile,
} from './fork-profile.js';
import {
  generateAgentWorktreeSlug,
  GitWorktreeService,
  writeWorktreeSessionMarker,
} from '../../services/gitWorktreeService.js';
import { resolveExternalWorktreeDir } from '../../agents/worktree-pin.js';
import { truncateWorkflowText } from '../../agents/workflow-result-format.js';
import { getStartupContextLength } from '../../core/environmentContext.js';
import {
  childLaunchDepth,
  getAgentLaunchPromptId,
  getCurrentAgentConfiguredToolAllowlist,
  getCurrentAgentDisallowedTools,
  getCurrentAgentId,
  isTopLevelSession,
  runWithAgentContext,
  runWithAgentLaunchPromptId,
  spawnBlockReason,
} from '../../agents/runtime/agent-context.js';
import { matchesAgentToolBlocklist } from '../../agents/runtime/subagent-plan-tool-policy.js';
import { trace, context as otelContext } from '@opentelemetry/api';
import {
  endSubagentSpan,
  runInSubagentSpanContext,
  startSubagentSpan,
  type SubagentInvocationKind,
  type SubagentSpanMetadata,
} from '../../telemetry/index.js';
import { getToolApiOwnerPromptId } from '../../telemetry/tool-duration.js';
import {
  AgentEventEmitter,
  AgentEventType,
} from '../../agents/runtime/agent-events.js';
import type {
  AgentToolCallEvent,
  AgentToolOutputUpdateEvent,
  AgentToolResultEvent,
  AgentFinishEvent,
  AgentErrorEvent,
  AgentApprovalRequestEvent,
  AgentApprovalResolvedEvent,
  AgentUsageEvent,
} from '../../agents/runtime/agent-events.js';
import {
  BuiltinAgentRegistry,
  DEFAULT_BUILTIN_SUBAGENT_TYPE,
} from '../../subagents/builtin-agents.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { PermissionMode } from '../../hooks/types.js';
import { approvalModeToPermissionMode } from '../../hooks/permission-mode.js';
import {
  backgroundFixAt,
  backgroundFixHolding,
  hasUnattendedFixGrant,
  isUnattendedFixConfig,
  markUnattendedFixConfig,
  openBackgroundFix,
  settleBackgroundFix,
  unattendedFixGranted,
  type BackgroundFix,
  type BackgroundFixEnd,
} from '../autofix-pr-grants.js';
import type { StopHookOutput } from '../../hooks/types.js';
import {
  appendStopHookBlockingCapWarning,
  formatStopHookBlockingCapWarning,
} from '../../hooks/stopHookCap.js';
import { toModelVisibleSubagentResult } from '../../agents/subagent-result.js';
import {
  ApprovalMode,
  deriveConfig,
  deriveApprovalModeConfig,
  deriveWorktreeConfig,
  installSessionWorkflowRevisionWriteThrough,
  normalizeMaxSubagentDepth,
  validateMaxSessionTurns,
  type Config,
} from '../../config/config.js';
import {
  isTeammate,
  runOutsideTeammateIdentity,
} from '../../agents/team/identity.js';
import { isSubagentLikeExecutionContext } from '../../agents/runtime/subagent-plan-tool-policy.js';
import {
  buildAgentTranscriptAttach,
  getAgentMetaPath,
  getAgentMetaTerminalSummary,
  attachJsonlTranscriptWriter,
  patchAgentMeta,
  writeAgentMeta,
  type AgentPersistedCliFlags,
} from '../../agents/agent-transcript.js';
import type {
  AgentTask,
  BackgroundSlotReservation,
  ResidentBackgroundAgent,
} from '../../agents/background-tasks.js';
import { FOREGROUND_MODEL_SLOT_WAIT_CANCELLED } from '../../agents/background-tasks.js';
import { buildModelIdContext, resolveModelId } from '../../utils/modelId.js';
import type { AuthOverrides } from '../../models/content-generator-config.js';
import {
  ExecutionCleanupError,
  type ExecutionEnvironment,
} from '../../services/execution-environment.js';
import {
  buildAgentDelegationSection,
  resolveAgentDelegationSurface,
} from '../../skills/agent-delegation-skill.js';
import {
  type BundledReferenceSurface,
  toolSearchBridgeSentence,
} from '../../skills/bundled-reference.js';
import { isDirectToolBridgeAvailable } from '../tool-search.js';

const EXTERNAL_USAGE_NOTICE =
  '\n\n[External executor token usage and cost are unavailable.]';

// ACP v1 has no mid-turn injection primitive, so an external agent cannot be
// steered while a prompt is in flight — queued input is delivered at the next
// turn boundary. Surface that on the result so a caller does not read a queued
// steer as having been delivered mid-turn. (R3-6)
const EXTERNAL_MID_TURN_INPUT_NOTICE =
  '\n\n[External agents receive queued input only between turns; a message sent while a turn is running is delivered at the next turn boundary, not mid-turn.]';

function persistBackgroundCancellation(
  metaPath: string,
  persistedStatus: 'running' | 'cancelled',
  sessionWorkflow: boolean,
  stats?: {
    totalTokens: number;
    outputTokens: number;
    toolUses: number;
    durationMs: number;
  },
  recentActivities?: ReadonlyArray<{
    name: string;
    description: string;
    at: number;
  }>,
): void {
  patchAgentMeta(metaPath, {
    status: persistedStatus,
    lastUpdatedAt: new Date().toISOString(),
    lastError: undefined,
    ...(sessionWorkflow
      ? getAgentMetaTerminalSummary(stats, recentActivities)
      : {}),
  });
}

function createLocalExternalInputQueue(): {
  enqueue: (input: AgentExternalInput) => boolean;
  drain: () => AgentExternalInput[];
  wait: (signal: AbortSignal) => Promise<AgentExternalInput[]>;
  wake: () => void;
} {
  const inputs: AgentExternalInput[] = [];
  const waiters = new Set<() => void>();

  const drain = () => inputs.splice(0);
  const wakeWaiters = () => {
    const pending = Array.from(waiters);
    for (const waiter of pending) {
      waiter();
    }
  };

  return {
    enqueue(input: AgentExternalInput): boolean {
      inputs.push(input);
      wakeWaiters();
      return true;
    },
    drain,
    wake(): void {
      wakeWaiters();
    },
    wait(signal: AbortSignal): Promise<AgentExternalInput[]> {
      const immediate = drain();
      if (immediate.length > 0 || signal.aborted) {
        return Promise.resolve(immediate);
      }

      return new Promise<AgentExternalInput[]>((resolve) => {
        const cleanup = () => {
          waiters.delete(onWake);
          signal.removeEventListener('abort', onAbort);
        };
        const onWake = () => {
          cleanup();
          resolve(drain());
        };
        const onAbort = () => {
          cleanup();
          resolve([]);
        };
        waiters.add(onWake);
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) {
          cleanup();
          resolve([]);
          return;
        }
      });
    },
  };
}

export interface AgentParams {
  description: string;
  prompt: string;
  /** Todo ID this top-level execution implements, when a visible plan exists. */
  todo_id?: string;
  subagent_type?: string;
  /** User-defined model grade for this subagent invocation. */
  model?: string;
  /**
   * Parent conversation turns inherited by a fork. Omitted or `all` inherits
   * everything; a positive integer string inherits that many recent user turns.
   */
  fork_turns?: ForkTurns;
  /**
   * Tool names a fork may execute. The fork's current model-visible
   * declarations remain unchanged so the prompt-cache prefix is preserved.
   */
  fork_tools?: string[];
  /** Project-level named execution profile for a fork. */
  fork_profile?: string;
  run_in_background?: boolean;
  /** When set, spawn as a named teammate via TeamManager instead of a one-shot subagent. */
  name?: string;
  /** Start a named teammate in plan mode and require leader approval. */
  plan_mode_required?: boolean;
  /** Restrict a named teammate to read-only inspection and coordination tools. */
  read_only?: boolean;
  /**
   * When set to `'worktree'`, spins up a temporary git worktree under
   * `<projectRoot>/.qwen/worktrees/agent-<7hex>` and instructs the agent to
   * confine all file operations to that path. After the agent completes:
   * - if no changes were made, the worktree is auto-removed;
   * - if changes were made, the worktree is preserved and its path/branch
   *   are returned in the agent's result.
   */
  isolation?: 'worktree';
  /**
   * Pins the sub-agent's working directory to an EXISTING, caller-owned
   * git worktree of the current repo (absolute, or relative to the
   * parent's cwd). Unlike `isolation:'worktree'`, the harness does NOT
   * create or clean up the directory — the caller owns its lifecycle
   * (e.g. `/review`'s `fetch-pr` provisions the PR worktree and `cleanup`
   * removes it). Every "where am I?" surface on the sub-agent's Config is
   * rebound to this path so its cwd-relative file/shell operations and its
   * search tools resolve inside the worktree rather than the parent tree.
   * (This is a cwd pin, not a filesystem sandbox — absolute paths can still
   * reach outside, same as `isolation:'worktree'`.) Must resolve to a
   * worktree registered against this repository. Pinning rebinds the child's
   * workspace boundary. If `isolation` is also
   * provided, it is ignored and the caller-owned worktree is reused.
   */
  working_dir?: string;
}

const debugLogger = createDebugLogger('AGENT');

function getExecutionBackendError(
  config: Config,
  params: AgentParams,
  backend: 'container' | undefined,
): string | undefined {
  if (config.getExecutionEnvironment?.()) {
    return 'Nested agents are unavailable inside a container execution environment.';
  }
  if (backend === undefined) return undefined;
  if (!config.getExecutionEnvironmentFactory?.()) {
    return 'Container execution is not enabled by this host.';
  }
  if (config.getCodeModeOnly?.()) {
    return 'Container execution requires tools.mode to be "direct".';
  }
  if (params.name !== undefined || !isTopLevelSession()) {
    return 'Container execution is available only for top-level regular subagents.';
  }
  if (
    typeof params.subagent_type === 'string' &&
    params.subagent_type.toLowerCase() === FORK_SUBAGENT_TYPE
  ) {
    return 'Container execution cannot be combined with a fork.';
  }
  const hookSystem = config.getHookSystem?.();
  if (
    !config.getDisableAllHooks?.() &&
    (hookSystem
      ?.getRegistry()
      .getAllHooks()
      .some((entry) => entry.enabled) ||
      hookSystem
        ?.getSessionHooksManager()
        .getAllSessionHooks(config.getSessionId()).length)
  ) {
    return 'Container execution cannot be combined with enabled host hooks.';
  }
  return undefined;
}
const resolvedForkProfiles = new WeakMap<AgentParams, ForkProfile>();
const FORK_PROFILE_SAFE_MODE_ERROR =
  'Parameter "fork_profile" is unavailable in safe mode because project profiles are local customizations.';
const FORK_PROFILE_BARE_MODE_ERROR =
  'Parameter "fork_profile" is unavailable in bare mode because project profiles are local customizations.';

function getForkProfileModeError(config: Config): string | undefined {
  if (config.getBareMode()) return FORK_PROFILE_BARE_MODE_ERROR;
  if (config.isSafeMode()) return FORK_PROFILE_SAFE_MODE_ERROR;
  return undefined;
}

const TEAM_AGENT_NAME_PROPERTY = {
  type: 'string',
  description:
    'When provided, spawn as a named teammate via the active team ' +
    'instead of a one-shot subagent. Requires an active team context. ' +
    'Teammates always run concurrently and report through team messaging; ' +
    'omit run_in_background for them — an explicit false is rejected. For ' +
    'an inline blocking result, omit name and use a regular agent with ' +
    'run_in_background: false instead.',
};

const TEAM_AGENT_PLAN_REQUIRED_PROPERTY = {
  type: 'boolean',
  description:
    'When true, the named teammate starts in plan mode and must call ' +
    'exit_plan_mode to request leader approval before executing. Only valid ' +
    'with a named teammate in an active team. Cannot be combined with ' +
    'read_only.',
};

const TEAM_AGENT_READ_ONLY_PROPERTY = {
  type: 'boolean',
  description:
    'When true, the named teammate can only inspect the checkout and use ' +
    'team coordination tools. Shell, file writes, memory, schedules, and ' +
    'nested agents are blocked by an execution allowlist. Only valid with a ' +
    'named teammate in an active team. Cannot be combined with ' +
    'plan_mode_required.',
};

/**
 * `run_in_background` semantics that hold whatever the team feature is set
 * to: the default, the foreground/inline switch, fork behaviour, and the
 * three cases where an explicit value is rejected.
 */
const RUN_IN_BACKGROUND_DESCRIPTION =
  'Top-level regular subagents: explicit value > definition background > agents.defaultBackground (true: background, false: foreground; default: true). Set to false for foreground execution with an inline result. Set to true for an interactive fork to receive its completion notification; headless forks always run in the background. Nested agents run in the foreground unless run_in_background is explicitly true, which is rejected because they cannot receive background completion notifications. Unnamed caller-owned working_dir launches run in the foreground; explicit run_in_background: true is rejected, while a configured background default is rejected at the top level and downgraded to the foreground for nested launches because the caller owns the worktree lifecycle. A configured default comes from a subagent definition with background: true.';

/**
 * The teammate half, appended only when `isAgentTeamEnabled()`. It is about
 * the `name` parameter, which is itself only declared under that flag — so
 * sending it unconditionally told the model how to combine
 * `run_in_background` with a parameter it had not been given.
 */
const TEAM_RUN_IN_BACKGROUND_NOTE =
  ' Named teammates are always concurrent and report through team messaging: omit run_in_background when spawning one — an explicit false is rejected; for an inline blocking result, omit "name" and run a regular agent with run_in_background: false. A teammate pinned to a caller-owned worktree must be shut down before that worktree is removed.';

function runInBackgroundDescription(teamEnabled: boolean): string {
  return teamEnabled
    ? `${RUN_IN_BACKGROUND_DESCRIPTION}${TEAM_RUN_IN_BACKGROUND_NOTE}`
    : RUN_IN_BACKGROUND_DESCRIPTION;
}

/**
 * Resolves the effective permission mode for a sub-agent.
 *
 * Rules (matching claw-code):
 * - Permissive parent modes (yolo, auto-edit) always win
 * - Otherwise, the agent definition's mode applies if set
 * - Default fallback is auto-edit (sub-agents need autonomy)
 */
export function resolveSubagentApprovalMode(
  parentApprovalMode: ApprovalMode,
  agentApprovalMode?: string,
  isTrustedFolder?: boolean,
): PermissionMode {
  // Permissive parent modes always win. AUTO is permissive in the sense
  // that the sub-agent should inherit classifier-mediated approval rather
  // than degrading to DEFAULT (which would force every sub-agent tool call
  // through manual confirmation — unusable in headless sub-agent contexts).
  if (
    parentApprovalMode === ApprovalMode.YOLO ||
    parentApprovalMode === ApprovalMode.AUTO_EDIT ||
    parentApprovalMode === ApprovalMode.AUTO
  ) {
    return approvalModeToPermissionMode(parentApprovalMode);
  }

  // The subagent-only `bubble` mode is not an ApprovalMode enum member; it
  // resolves to Default run behavior (tool calls require confirmation). The
  // background launch path is what turns deny into surface-to-parent. Handle
  // it explicitly rather than relying on approvalModeToPermissionMode's
  // `default:` fall-through, so adding a real ApprovalMode.BUBBLE later can't
  // silently change this.
  if (agentApprovalMode === BUBBLE_APPROVAL_MODE) {
    return PermissionMode.Default;
  }

  // Agent definition's mode applies if set
  if (agentApprovalMode) {
    const resolved = approvalModeToPermissionMode(
      agentApprovalMode as ApprovalMode,
    );
    // Privileged modes require trusted folder. AUTO is privileged because
    // its LLM classifier can auto-approve shell / network / agent calls
    // without user prompts; allowing an untrusted-repo sub-agent definition
    // to opt into AUTO would let the repo silently grant itself classifier-
    // mediated automation.
    if (
      !isTrustedFolder &&
      (resolved === PermissionMode.Yolo ||
        resolved === PermissionMode.AutoEdit ||
        resolved === PermissionMode.Auto)
    ) {
      return approvalModeToPermissionMode(parentApprovalMode);
    }
    return resolved;
  }

  // Default: match parent mode. In plan mode, stay in plan.
  // In default mode in trusted folders, auto-edit for autonomy.
  if (parentApprovalMode === ApprovalMode.PLAN) {
    return PermissionMode.Plan;
  }
  if (isTrustedFolder) {
    return PermissionMode.AutoEdit;
  }
  return approvalModeToPermissionMode(parentApprovalMode);
}

/**
 * Walks a foreground launch's registry lineage (parentAgentId links) to the
 * nearest BACKGROUNDED, still-running ancestor entry.
 *
 * Why: a nested foreground agent has no inline UI. Its scheduler's
 * TOOL_WAITING_APPROVAL fires on the invocation's own emitter, which nothing
 * bridges — the call would wait forever (the batch promise only resolves on
 * completion or abort). When such an ancestor exists, the launch path bridges
 * the nested emitter to that ancestor's Background-tasks entry, parking the
 * approval exactly where the ancestor's own approvals go. No ancestor (a
 * top-level foreground launch from the main session) → undefined → no bridge,
 * and the existing inline confirmation path applies unchanged.
 *
 * Foreground entries stay registered while running and carry parentAgentId
 * (register() in the launch path), so the chain is walkable mid-execution.
 * The walk must reach the ancestor on ANY supported lineage depth
 * (maxSubagentDepth is configurable up to MAX_SUBAGENT_DEPTH_LIMIT), so
 * cycle protection comes from a visited set rather than a hop budget.
 */
export function findBackgroundedAncestorAgentId(
  registry: { get(agentId: string): AgentTask | undefined },
  startAgentId: string | null | undefined,
): string | undefined {
  const seen = new Set<string>();
  let id = startAgentId ?? undefined;
  while (id !== undefined && !seen.has(id)) {
    seen.add(id);
    const entry = registry.get(id);
    if (!entry) return undefined;
    if (entry.isBackgrounded) {
      return entry.status === 'running' ? id : undefined;
    }
    id = entry.parentAgentId ?? undefined;
  }
  return undefined;
}

/**
 * Maps PermissionMode back to ApprovalMode.
 */
function permissionModeToApprovalMode(mode: PermissionMode): ApprovalMode {
  switch (mode) {
    case PermissionMode.Yolo:
      return ApprovalMode.YOLO;
    case PermissionMode.AutoEdit:
      return ApprovalMode.AUTO_EDIT;
    case PermissionMode.Auto:
      return ApprovalMode.AUTO;
    case PermissionMode.Plan:
      return ApprovalMode.PLAN;
    case PermissionMode.Default:
    default:
      return ApprovalMode.DEFAULT;
  }
}

/**
 * Marker that signals "this Config wrapper has rebuilt its own tool
 * registry so bound EditTool / WriteFileTool / ReadFileTool resolve to
 * the wrapper instead of the parent". Stored as a Symbol-keyed property
 * so that JavaScript's normal property lookup (which walks the
 * prototype chain) lets a downstream wrapper detect a rebuild that
 * happened on any ancestor without manually walking the chain.
 *
 * `Symbol.for` is used so the marker survives bundle-deduping; two
 * independent imports of this module observe the same Symbol identity.
 */
export const TOOL_REGISTRY_REBUILT: unique symbol = Symbol.for(
  'qwen-code:tool-registry-rebuilt',
);

/**
 * `true` if any Config in this wrapper's prototype chain has already
 * rebuilt its tool registry via {@link rebuildToolRegistryOnOverride}.
 *
 * Used by spawn sites that may be called with a wrapper-on-wrapper
 * argument (e.g. `subagent-manager.ts:buildSubagentContextOverride`
 * receiving the stamped `createApprovalModeOverride` override passed
 * directly from the background-agent path) to skip a redundant rebuild.
 */
export function hasRebuiltToolRegistry(config: Config): boolean {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (config as any)[TOOL_REGISTRY_REBUILT] === true;
}

/**
 * Rebuilds the tool registry on `override` so core tools resolve
 * `this.config` to `override` instead of `base`. Used by both
 * {@link createApprovalModeOverride} and
 * `subagent-manager.ts:buildSubagentContextOverride` to avoid
 * duplicated rebuild logic.
 *
 * - `override.createToolRegistry(...)` runs on the override (so the
 *   lazy factories close over `this = override`).
 * - Discovered tools (MCP / command-discovered) are copied from `base`
 *   rather than re-discovered, since discovery is expensive.
 * - The {@link TOOL_REGISTRY_REBUILT} marker is set so wrapper-of-wrapper
 *   layers downstream skip the rebuild via {@link hasRebuiltToolRegistry}.
 */
export async function rebuildToolRegistryOnOverride(
  override: Config,
  base: Config,
  options?: {
    /**
     * Whether to stamp {@link TOOL_REGISTRY_REBUILT} on `override`.
     *
     * The marker means "a descendant may skip its own rebuild", and
     * `hasRebuiltToolRegistry` reads it through the prototype chain — so a
     * LONG-LIVED override that carries it hands that permission to every
     * wrapper built on it later, not just to the spawn it was made for. That
     * is right for a short-lived per-launch override and wrong for a config
     * an agent keeps: a dir-scoped workflow dispatch rebinds only the dir
     * getters, and its rebuild is the sole re-anchoring that moves the
     * subagent's tools above the wrapper. Skipping it leaves them bound to
     * the config below, so relative paths resolve against the parent's
     * working directory instead of the provisioned worktree.
     *
     * Default true, which is what every caller before this option did.
     */
    markRebuilt?: boolean;
  },
): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ov = override as any;
  const agentRegistry = await ov.createToolRegistry(undefined, {
    skipDiscovery: true,
    forSubAgent: true,
  });
  if (
    !override.getExecutionEnvironment?.() &&
    !base.getShellExecutionSandbox?.()
  ) {
    agentRegistry.copyDiscoveredToolsFrom(base.getToolRegistry());
  }
  ov.getToolRegistry = () => agentRegistry;
  if (options?.markRebuilt !== false) {
    ov[TOOL_REGISTRY_REBUILT] = true;
  }
}

/**
 * Handle returned by {@link createApprovalModeOverride}.
 *
 * The `cleanup` callback MUST be invoked in a `finally` block after the
 * sub-agent lifecycle ends. It restores the parent PermissionManager's
 * dangerous allow rules if and only if this override was responsible
 * for stripping them — see {@link createApprovalModeOverride} below
 * for the cases.
 */
export interface ApprovalModeOverrideHandle {
  config: Config;
  cleanup: () => void;
}

export interface ApprovalModeOverrideOptions {
  persistedCliFlags?: AgentPersistedCliFlags;
  externalExecutor?: boolean;
}

function applyPersistedCliFlagOverrides(
  override: Config,
  flags: AgentPersistedCliFlags | undefined,
): void {
  if (!flags) return;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ov = override as any;
  if (flags.bare !== undefined) {
    ov.getBareMode = () => flags.bare;
  }
  if (flags.safeMode !== undefined) {
    ov.isSafeMode = () => flags.safeMode;
  }
  if (Object.hasOwn(flags, 'sandbox')) {
    const sandbox = flags.sandbox ?? undefined;
    ov.getSandbox = () => sandbox;
  }
  if (flags.screenReader !== undefined) {
    ov.getScreenReader = () => flags.screenReader;
  }
  if (flags.model !== undefined) {
    ov.getModel = () => flags.model;
  }
  if (flags.maxSessionTurns !== undefined) {
    const maxSessionTurns = validateMaxSessionTurns(flags.maxSessionTurns);
    ov.getMaxSessionTurns = () => maxSessionTurns;
  }
  if (flags.maxToolCalls !== undefined) {
    ov.getMaxToolCalls = () => flags.maxToolCalls;
  }
  if (flags.maxSubagentDepth !== undefined) {
    // Re-normalize across the serialization boundary: this codebase only
    // ever persists a normalized 1-100 integer, but the sidecar is a plain
    // JSON file — a malformed or hand-edited copy (out-of-range numbers,
    // `1e309` → Infinity, or a literal null) must not bypass the nesting
    // cap for resumed agents. Same semantics as the Config constructor.
    const maxSubagentDepth = normalizeMaxSubagentDepth(flags.maxSubagentDepth);
    ov.getMaxSubagentDepth = () => maxSubagentDepth;
  }
}

function capturePersistedCliFlags(
  config: Config,
  resolvedApprovalMode: ApprovalMode,
  modelOverride?: string,
  runtimeAuthOverrides?: { authType?: string; baseUrl?: string },
): AgentPersistedCliFlags {
  const contentGeneratorConfig = config.getContentGeneratorConfig();
  return {
    approvalMode: resolvedApprovalMode,
    bare: config.getBareMode(),
    safeMode: config.isSafeMode(),
    sandbox: config.getSandbox() ?? null,
    screenReader: config.getScreenReader(),
    model: modelOverride ?? config.getModel(),
    authType: runtimeAuthOverrides?.authType ?? contentGeneratorConfig.authType,
    baseUrl: runtimeAuthOverrides
      ? runtimeAuthOverrides.baseUrl
      : contentGeneratorConfig.baseUrl,
    maxSessionTurns: config.getMaxSessionTurns(),
    maxToolCalls: config.getMaxToolCalls(),
    maxSubagentDepth: config.getMaxSubagentDepth(),
  };
}

/**
 * Creates an agent approval profile, then rebuilds its tool registry so bound
 * tools resolve the derived Config and its child-local state.
 */
export async function createApprovalModeOverride(
  base: Config,
  mode: ApprovalMode,
  options: ApprovalModeOverrideOptions = {},
): Promise<ApprovalModeOverrideHandle> {
  const { config: override, cleanup } = deriveApprovalModeConfig(base, mode, {
    hooks: options.externalExecutor
      ? {
          acquireAutoApprovalOverride: () => false,
          releaseAutoApprovalOverride: () => {},
        }
      : undefined,
  });
  try {
    // Session Workflow plan-revision state is session-global on the base
    // Config; without the shim the prototype set/clear would assign it
    // as an OWN property of this wrapper (see
    // installSessionWorkflowRevisionWriteThrough).
    installSessionWorkflowRevisionWriteThrough(override, base);
    applyPersistedCliFlagOverrides(override, options.persistedCliFlags);
    await rebuildToolRegistryOnOverride(override, base);
    return { config: override, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/**
 * Stamps a background agent's prompt-avoidance policy onto its per-launch /
 * per-resume override config. Background agents have no inline UI, so their
 * scheduler auto-denies calls that still need confirmation — unless the
 * agent opts into permission bubbling (`shouldBubble`), in which case
 * prompts surface in the parent session's Background-tasks UI instead.
 *
 * The stamp MUST land on the config the rebuilt tool registry's tools
 * (including any nested AgentTool) are bound to — not on a wrapper above
 * it. Nested launches branch their own configs off that config via
 * Object.create, so the policy must sit where their prototype chains can
 * reach it: stamped only on a wrapper, a nested scheduler resolved
 * Config.prototype's `false`, believed it could prompt, and waited forever
 * on a TOOL_WAITING_APPROVAL nobody could see or answer. Both callers pass
 * a config freshly created by {@link createApprovalModeOverride}, so the
 * stamp leaks nowhere.
 */
export function stampBackgroundPromptPolicy(
  config: Config,
  shouldBubble: boolean,
): void {
  config.getShouldAvoidPermissionPrompts = () => !shouldBubble;
}

// The deferred-tool catalog renders `description.split('\n')[0]`, so this
// first line is the tool's entire up-front surface until discovery. The
// constructor serves it before `refreshSubagents()` resolves and
// `updateDescriptionAndSchema()` rebuilds from it after — define it once so
// the cold-start copy cannot drift away from the tested, assembled one.
const AGENT_DESCRIPTION_FIRST_LINE =
  'Delegate complex, independent work to specialized agents for explicit parallel requests or broad codebase research that clearly needs more than 3 searches.';

/** AgentTool's own char budget; the scheduler truncates past it tail-first. */
const AGENT_TOOL_MAX_OUTPUT_CHARS = 32_000;

/** Why a watch's background fix agent is never continued or resumed. */
const BACKGROUND_FIX_CONTINUATION_BLOCKED =
  'A background fix of /autofix-pr is never continued: its round goes on from its completion notification.';

/**
 * The one `working_dir` launch that may run in the background: the
 * built-in `general-purpose` fix agent at a worktree whose fixes the session
 * lets run without asking (`autofix_pr` `unattended`), as far as the grant
 * says without checking it; the launch checks it, and opens the attempt.
 */
function mayRunFixInBackground(config: Config, params: AgentParams): boolean {
  return (
    params.working_dir !== undefined &&
    params.subagent_type?.toLowerCase() === 'general-purpose' &&
    unattendedFixGranted(
      config.getSessionId(),
      path.resolve(config.getTargetDir(), params.working_dir),
    )
  );
}

/** How a background fix's agent ended, as its registry entry says. */
function backgroundFixEnd(
  registry: ReturnType<Config['getBackgroundTaskRegistry']>,
  agentId: string,
): BackgroundFixEnd {
  const entry = registry.get(agentId);
  return {
    status: entry?.status ?? 'failed',
    report: entry?.error ? `Error: ${entry.error}` : (entry?.result ?? ''),
  };
}

/**
 * A background fix agent that ended: never continued from now, whatever
 * its saved record — which the agent could write — says. While it ran, its
 * entry took inputs (a Monitor it started).
 */
function endBackgroundFix(
  fix: BackgroundFix,
  registry: ReturnType<Config['getBackgroundTaskRegistry']>,
  agentId: string,
): void {
  const entry = registry.get(agentId);
  if (entry) entry.resumeBlockedReason ??= BACKGROUND_FIX_CONTINUATION_BLOCKED;
  fix.end(backgroundFixEnd(registry, agentId));
}

/** Its completion notification: the agent ended, and its round goes on. */
function endBackgroundFixFollowUp(
  fix: BackgroundFix,
  registry: ReturnType<Config['getBackgroundTaskRegistry']>,
  agentId: string,
): () => string | undefined {
  return () => {
    endBackgroundFix(fix, registry, agentId);
    return fix.followUp();
  };
}

function trackPendingToolTimeouts(
  registry: ReturnType<Config['getBackgroundTaskRegistry']>,
  agentId: string,
  emitter: AgentEventEmitter,
): () => void {
  const pendingCalls = new Set<string>();
  const onOutputUpdate = (event: AgentToolOutputUpdateEvent) => {
    if (!event.pendingTimeout) return;
    if (pendingCalls.has(event.callId)) return;
    pendingCalls.add(event.callId);
    registry.appendActivity(agentId, {
      name: event.pendingTimeout.toolName,
      description: event.pendingTimeout.message,
      at: event.timestamp,
      pendingToolCallId: event.callId,
    });
  };
  const onResult = ({ callId }: AgentToolResultEvent) => {
    if (pendingCalls.delete(callId)) {
      registry.clearPendingToolActivity(agentId, callId);
    }
  };
  emitter.on(AgentEventType.TOOL_OUTPUT_UPDATE, onOutputUpdate);
  emitter.on(AgentEventType.TOOL_RESULT, onResult);
  return () => {
    emitter.off(AgentEventType.TOOL_OUTPUT_UPDATE, onOutputUpdate);
    emitter.off(AgentEventType.TOOL_RESULT, onResult);
    for (const callId of pendingCalls) {
      registry.clearPendingToolActivity(agentId, callId);
    }
  };
}

/**
 * Agent tool that enables primary agents to delegate tasks to specialized agents.
 * The tool dynamically loads available agents and includes them in its description
 * for the model to choose from.
 */
export class AgentTool extends BaseDeclarativeTool<AgentParams, ToolResult> {
  static readonly Name: string = ToolNames.AGENT;
  override readonly alwaysListsWhenToUse = true;

  override get maxOutputChars(): number {
    return AGENT_TOOL_MAX_OUTPUT_CHARS;
  }

  override get truncateKeep(): 'tail' {
    return 'tail';
  }

  private subagentManager: SubagentManager;
  private availableSubagents: SubagentConfig[] =
    BuiltinAgentRegistry.getBuiltinAgents();
  private readonly removeChangeListener: () => void;
  /**
   * What the description says about the delegation reference, decided once
   * here. Every later refresh (a subagent added, the team flag toggled)
   * rebuilds the description from this, so a mid-session `/skills` toggle
   * cannot make two refreshes disagree about where the reference lives.
   */
  private readonly delegationSurface: BundledReferenceSurface;
  // list_agents is excluded for subagents and teammates, whose registries can
  // still list it. Decided once for the context that builds this instance, so
  // a refresh fired from another scope cannot flip the description.
  private readonly listAgentsReachable = isTopLevelSession() && !isTeammate();

  constructor(private readonly config: Config) {
    // Initialize with a basic schema first
    const initialSchema = {
      type: 'object',
      properties: {
        description: {
          type: 'string',
          description: 'A short (3-5 word) description of the task',
        },
        prompt: {
          type: 'string',
          description: 'The task for the agent to perform',
        },
        ...(config.isTodoWriteEnabled()
          ? {
              todo_id: {
                type: 'string',
                maxLength: 500,
                description:
                  'ID of the todo this top-level agent execution implements. Use an ID from the current todo list when one exists.',
              },
            }
          : {}),
        subagent_type: {
          type: 'string',
          description:
            'The named agent type to use, or "fork" to inherit the parent conversation context',
        },
        fork_turns: {
          oneOf: [
            {
              type: 'string',
              enum: ['all'],
            },
            {
              type: 'string',
              pattern: '^[1-9][0-9]*$',
            },
          ],
          description:
            'Only valid with subagent_type "fork". Omit it or use "all" to inherit the full parent conversation; use a positive integer string such as "3" to inherit the most recent three real user turns. Tool responses and pure system reminders do not count as turns.',
        },
        fork_tools: {
          type: 'array',
          items: {
            type: 'string',
            minLength: 1,
          },
          description:
            'Only valid with subagent_type "fork". Exact tool names and MCP server patterns this fork may execute. Entries cannot have surrounding whitespace; wildcard entries must be "mcp__*" or a trailing MCP tool-prefix pattern such as "mcp__github__read_*". The model-visible tool declarations remain unchanged for prompt-cache sharing, while the task prompt tells the fork about the restriction. Forks can never execute ask_user_question; omit fork_tools to allow every other inherited tool, or use an empty array to reject every tool call.',
        },
        fork_profile: {
          type: 'string',
          minLength: 2,
          maxLength: 50,
          description:
            'Only valid with subagent_type "fork". Loads a project profile from .qwen/fork-profiles/<name>.md and applies its tools and optional promptHint. Cannot be combined with fork_tools.',
        },
        run_in_background: {
          type: 'boolean',
          description: runInBackgroundDescription(config.isAgentTeamEnabled()),
        },
        ...(config.isAgentTeamEnabled()
          ? {
              name: TEAM_AGENT_NAME_PROPERTY,
              plan_mode_required: TEAM_AGENT_PLAN_REQUIRED_PROPERTY,
              read_only: TEAM_AGENT_READ_ONLY_PROPERTY,
            }
          : {}),
        isolation: {
          type: 'string',
          enum: ['worktree'],
          description:
            "Isolation mode. 'worktree' creates a temporary git worktree under the configured worktree.root directory (default <projectRoot>/.qwen/worktrees/agent-<7hex>) so the agent works on an isolated copy of the repo. The worktree is auto-removed if the agent makes no changes; otherwise the worktree path and branch are returned in the result.",
        },
        working_dir: {
          type: 'string',
          description:
            "Pin a sub-agent or named teammate to an EXISTING, caller-owned git worktree of this repo (absolute path, or relative to the current directory). Unlike 'isolation', the worktree is NOT created or cleaned up by Agent. Relative file, shell, and search operations resolve inside it. This is a cwd pin, not a filesystem sandbox: explicit absolute paths can still reach outside. The path must be a registered linked worktree of this repository. If both working_dir and isolation are provided, isolation is ignored.",
        },
      },
      required: ['description', 'prompt'],
      additionalProperties: false,
      $schema: 'http://json-schema.org/draft-07/schema#',
    };

    super(
      AgentTool.Name,
      ToolDisplayNames.AGENT,
      `${AGENT_DESCRIPTION_FIRST_LINE}\n\nThe Agent tool launches specialized agents (subprocesses) that autonomously handle complex tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types and the tools they have access to:\n`,
      Kind.Agent,
      initialSchema,
      true, // isOutputMarkdown
      true, // canUpdateOutput - Enable live output updates for real-time progress
      true, // shouldDefer
    );

    this.delegationSurface = resolveAgentDelegationSurface(config);
    this.subagentManager = config.getSubagentManager();
    this.removeChangeListener = this.subagentManager.addChangeListener(() => {
      void this.refreshSubagents();
    });

    // Initialize the tool asynchronously
    this.refreshSubagents();
  }

  dispose(): void {
    this.removeChangeListener();
  }

  /**
   * Asynchronously initializes the tool by loading available subagents
   * and updating the description and schema.
   */
  async refreshSubagents(): Promise<void> {
    try {
      this.availableSubagents = await this.subagentManager.listSubagents();
      this.updateDescriptionAndSchema();
    } catch (error) {
      debugLogger.warn('Failed to load agents for Agent tool:', error);
      this.availableSubagents = BuiltinAgentRegistry.getBuiltinAgents();
      this.updateDescriptionAndSchema();
    } finally {
      // Update the client with the new tools. A teammate's derived Config
      // resolves to the leader's client, and a schema such as send_message's
      // reads the ambient teammate scope, so rebuilding here inside a
      // teammate's context would write the teammate view into the leader's
      // declarations.
      const llmClient = this.config.getLlmClient();
      if (llmClient) {
        await runOutsideTeammateIdentity(() => llmClient.setTools());
      }
    }
  }

  /**
   * Updates the tool's description and schema based on available subagents.
   */
  private updateDescriptionAndSchema(): void {
    let subagentDescriptions = '';
    if (this.availableSubagents.length === 0) {
      subagentDescriptions =
        'No subagents are currently configured. You can create subagents using the /agents command.';
    } else {
      subagentDescriptions = this.availableSubagents
        .map((subagent) => `- **${subagent.name}**: ${subagent.description}`)
        .join('\n');
    }

    const teamEnabled = this.config.isAgentTeamEnabled();
    // Only advertise team coordination when the experimental
    // feature is on; otherwise the model is steered toward a
    // `team_create` tool that isn't registered.
    const teamGuidance = teamEnabled
      ? `**For tasks requiring multiple agents to coordinate, communicate, or work as a team**: Use ${ToolNames.TEAM_CREATE} first to create a team, then spawn teammates using the Agent tool with explicit \`name\` and \`subagent_type\` parameters (the active team is selected automatically). Named teammates always run concurrently and report through team messaging; omit \`run_in_background\` when spawning one — an explicit \`run_in_background: false\` is rejected, so for an inline blocking result omit \`name\` and use a regular agent instead. Set \`read_only: true\` for investigation teammates. A single writer teammate may be pinned to a leader-owned Git worktree with \`working_dir\`; shut it down before removing that worktree. Teams enable message passing between agents, shared task lists, and coordinated workflows. If the user asks for agents to collaborate, review each other's work, or produce a consolidated result — create a team.`
      : '';
    const todoGuidance = this.config.isTodoWriteEnabled()
      ? '- When a user-visible todo plan exists, set `todo_id` to the ID of the plan node this top-level agent execution implements. Create the todo before launching the agent when practical. Omit `todo_id` for work that is not represented by the current plan.\n'
      : '';
    // The worktree tail is about `name`, which the schema declares only when
    // the team feature is on — the same gating `run_in_background`'s teammate
    // note has. Sent unconditionally it told a non-team session how to
    // combine `working_dir` with a parameter it had not been given.
    const teammateWorktreeTail = teamEnabled
      ? '; named teammates may use one, but must be shut down before it is removed.'
      : '.';
    // Prompt-writing craft: a pointer where the model can load the
    // `agent-delegation` skill, the reference in full where it cannot, and
    // nothing where the user turned that reference off (#12054). The fork
    // facts that shape the call and every background-agent rule stay above,
    // so a session that never loads it still calls this tool correctly.
    const delegationSection = buildAgentDelegationSection(
      this.delegationSurface,
    );
    const registry = this.config.getToolRegistry?.();
    const rosterDiscovery =
      this.listAgentsReachable &&
      registry &&
      isDirectToolBridgeAvailable(registry) &&
      registry.getAllToolNames().includes(ToolNames.LIST_AGENTS)
        ? `In Direct mode: ${toolSearchBridgeSentence(ToolNames.LIST_AGENTS)}\n\n`
        : '';
    const baseDescription = `${AGENT_DESCRIPTION_FIRST_LINE}
The Agent tool launches specialized agents (subprocesses) that autonomously handle complex tasks. Each agent type has specific capabilities and tools available to it.

Available agent types and the tools they have access to:
${subagentDescriptions}

When using the Agent tool, specify a subagent_type to select which agent type to use. If omitted, the general-purpose agent is used. Top-level regular subagents use \`agents.defaultBackground\` unless the call or definition overrides it: \`true\` runs in the background with completion notifications; \`false\` waits and returns the result inline. A fork (\`subagent_type: "fork"\`) inherits the parent conversation context. A background fork's result arrives through a completion notification. Forks inherit the full parent conversation by default; set \`fork_turns\` to a positive integer string to limit inheritance to that many recent real user turns. Set \`fork_tools\` to restrict which of the still-visible parent tools the fork may execute, or \`fork_profile\` to load the same restriction from a project profile.

When NOT to use the Agent tool:
- If you want to read a specific file path, use the ${ToolNames.READ_FILE} tool or the ${ToolNames.GLOB} tool instead of the ${ToolNames.AGENT} tool, to find the match more quickly
- If you are searching for a specific class definition like "class Foo", use the ${ToolNames.GREP} tool instead, to find the match more quickly
- If you are searching for code within a specific file or set of 2-3 files, use the ${ToolNames.READ_FILE} tool instead of the ${ToolNames.AGENT} tool, to find the match more quickly
- Other tasks that are not related to the agent descriptions above

${teamGuidance}

Usage notes:
- Always include a short description (3-5 words) summarizing what the agent will do
${todoGuidance}- Delegate only concrete, bounded tasks that can run independently.
- Keep immediate critical-path work local when your next action depends on it.
- Do not duplicate work between the parent and subagents.
- Run agents concurrently only when their tasks are independent. For code changes, give concurrent agents disjoint write scopes; launch them in a single message with multiple tool uses.
- A background agent reports its result through a completion notification in a later turn. A foreground regular agent returns its result inline. Agent results are not visible to the user, so relay the relevant outcome in your response.
- While background agents run, continue meaningful non-overlapping work. Wait for an agent only when its result blocks the next required step.
- Reuse an existing background agent for related follow-up work instead of launching a duplicate: call ${ToolNames.LIST_AGENTS} to inspect the current roster, then call ${ToolNames.SEND_MESSAGE} with its \`task_id\`. Running agents receive the message at the next tool-round boundary; paused agents resume with it as their first continuation instruction; completed agents continue on their resident runtime when available and otherwise revive from their retained transcript. If the task is no longer retained or cannot be resumed or revived, launch a new agent.
- Regular subagents and named teammates start without parent conversation history. Only fork agents accept \`fork_turns\`, \`fork_tools\`, and \`fork_profile\`; omit \`fork_turns\` for the full conversation and omit both restriction parameters to allow every inherited tool except \`${ToolNames.ASK_USER_QUESTION}\`. Regular subagents do not receive that tool either.
- Treat the agent's output as evidence, not as automatically correct. Verify factual claims, review code changes, and run relevant checks before integrating or relaying the result.
- If the agent description mentions that it should be used proactively, then you should try your best to use it without the user having to ask for it first. Use your judgement.
- If the user asks for agents "in parallel", group independent launches in a single message with multiple Agent tool use content blocks. Do not parallelize overlapping code changes.
- For top-level regular subagents, explicit \`run_in_background\` overrides definition \`background\`, which overrides \`agents.defaultBackground\` (\`true\`: background, \`false\`: foreground; default: \`true\`). Set \`run_in_background: false\` when the current turn must wait for the result before continuing. Nested agent launches run in the foreground and return to their direct parent; an explicit \`run_in_background: true\` request is rejected because nested agents cannot receive background completion notifications. Unnamed caller-owned \`working_dir\` launches run in the foreground: an explicit \`run_in_background: true\` request is rejected, while a configured background default (\`background: true\` in a subagent definition) is rejected at the top level and downgraded to the foreground for nested launches${teammateWorktreeTail}
- You can optionally set \`isolation: "worktree"\` to run the agent in a temporary git worktree, giving it an isolated copy of the repository. The worktree is automatically cleaned up if the agent makes no changes; if changes are made, the worktree path and branch are returned in the result so you can review or merge them.

## Working with background agents

${rosterDiscovery}**Don't peek.** Do not read or tail a background agent's output file while it runs. You get a completion notification; trust it. Reading the transcript mid-flight pulls the agent's tool noise into your context, which defeats the point of delegating.

**Don't race.** After launching a background agent, you know nothing about what it found. Never fabricate or predict its results in any format — not as prose, summary, or structured output. The notification arrives as a user-role message in a later turn; it is never something you write yourself. If the user asks a follow-up before the notification lands, tell them the agent is still running — give status, not a guess.

**Don't relaunch.** A notification that has not arrived means the agent is still running, not that it was lost. Do not start a replacement agent for the same task; the result arrives under the original task_id. Use ${ToolNames.LIST_AGENTS} to check the roster and ${ToolNames.SEND_MESSAGE} to redirect a running agent.

## When to fork

A fork (\`subagent_type: "fork"\`) inherits your full context by default. Set \`fork_turns\` to a positive integer string only when a bounded recent window is sufficient. A background fork reports its result through a completion notification; set \`run_in_background: true\` in interactive sessions when you need that result. Headless forks always use this background path. Omitting \`subagent_type\` does NOT fork.

Choose a fork when the task needs substantial context from the parent conversation. Use a regular subagent when a fresh prompt provides enough context.

Forks are cheap because they share your prompt cache. Don't set \`model\` on a fork — a different model can't reuse the parent's cache. Pass a short \`name\` (one or two words, lowercase) so the user can track the fork.

The background-agent rules above apply to background forks unchanged.${delegationSection ? `\n\n${delegationSection}` : ''}
`;

    // Update description using object property assignment since it's readonly
    (this as { description: string }).description = baseDescription;

    // Update the parameter schema by modifying the existing object
    const schema = this.parameterSchema as {
      properties?: {
        model?: {
          type: string;
          enum: string[];
          description: string;
        };
        name?: typeof TEAM_AGENT_NAME_PROPERTY;
        plan_mode_required?: typeof TEAM_AGENT_PLAN_REQUIRED_PROPERTY;
        read_only?: typeof TEAM_AGENT_READ_ONLY_PROPERTY;
        run_in_background?: { description: string };
      };
    };
    if (schema.properties) {
      // The teammate note tracks the flag read at the top of this method:
      // every refresh re-reads it, so a mid-session toggle that adds or
      // removes `name` has to move the note with it.
      if (schema.properties.run_in_background) {
        schema.properties.run_in_background.description =
          runInBackgroundDescription(teamEnabled);
      }
      if (teamEnabled) {
        schema.properties.name = TEAM_AGENT_NAME_PROPERTY;
        schema.properties.plan_mode_required =
          TEAM_AGENT_PLAN_REQUIRED_PROPERTY;
        schema.properties.read_only = TEAM_AGENT_READ_ONLY_PROPERTY;
      } else {
        delete schema.properties.name;
        delete schema.properties.plan_mode_required;
        delete schema.properties.read_only;
      }

      const availableGrades = [
        ...this.subagentManager.getAvailableModelGrades().keys(),
      ];
      if (availableGrades.length > 0) {
        schema.properties.model = {
          type: 'string',
          enum: availableGrades,
          description:
            'User-defined model grade for this subagent. Custom agents with an explicit model keep their configured model. Omit it to use the agent default.',
        };
      } else {
        delete schema.properties.model;
      }
    }
  }

  override validateToolParams(params: AgentParams): string | null {
    const executionBackendError = getExecutionBackendError(
      this.config,
      params,
      this.config.getAgentExecutionBackend?.(),
    );
    if (executionBackendError) return executionBackendError;
    // Validate required fields
    if (
      !params.description ||
      typeof params.description !== 'string' ||
      params.description.trim() === ''
    ) {
      return 'Parameter "description" must be a non-empty string.';
    }

    if (
      !params.prompt ||
      typeof params.prompt !== 'string' ||
      params.prompt.trim() === ''
    ) {
      return 'Parameter "prompt" must be a non-empty string.';
    }

    if (
      params.todo_id !== undefined &&
      (typeof params.todo_id !== 'string' ||
        params.todo_id.trim() === '' ||
        params.todo_id.length > 500)
    ) {
      return 'Parameter "todo_id" must be a non-empty string of at most 500 characters.';
    }

    const workflowRevision = this.config.getSessionWorkflowPlanRevision?.();
    if (workflowRevision && getCurrentAgentId() === null) {
      if (this.config.getApprovalMode() === ApprovalMode.PLAN) {
        return 'Top-level Agents cannot start until the Session Workflow plan is approved.';
      }
      if (!params.todo_id) {
        return 'Parameter "todo_id" is required for a top-level Agent in the approved Session Workflow.';
      }
      if (!workflowRevision.todoIds.includes(params.todo_id)) {
        return `Parameter "todo_id" must match the approved Session Workflow (${workflowRevision.todoIds.join(', ')}).`;
      }
    }

    if (params.subagent_type !== undefined) {
      if (
        typeof params.subagent_type !== 'string' ||
        params.subagent_type.trim() === ''
      ) {
        return 'Parameter "subagent_type" must be a non-empty string.';
      }
      // `fork` is an explicit pseudo-type resolved by the dispatch logic (not
      // a loadable subagent), so it never appears in the registered list.
      const lowerType = params.subagent_type.toLowerCase();
      if (lowerType !== FORK_SUBAGENT_TYPE) {
        const subagentExists = this.availableSubagents.some(
          (subagent) => subagent.name.toLowerCase() === lowerType,
        );

        if (!subagentExists) {
          // Not in the cached list — the agent file may have been created
          // after this tool was initialized. Don't reject here: execution
          // resolves the type via loadSubagent(), which reads from disk and
          // fails with a clear "not found" error if the agent truly doesn't
          // exist. Kick a refresh (validation must stay synchronous) so the
          // cache and schema catch up for subsequent calls.
          void this.refreshSubagents();
        }
      }
    }

    if (params.model !== undefined) {
      if (typeof params.model !== 'string' || params.model.trim() === '') {
        return 'Parameter "model" must be a non-empty model grade when set.';
      }
      if (params.subagent_type?.toLowerCase() === FORK_SUBAGENT_TYPE) {
        return 'Parameter "model" cannot be used with subagent_type "fork".';
      }
      if (
        params.name &&
        !isTeammate() &&
        isTopLevelSession() &&
        this.config.getTeamManager()
      ) {
        return 'Parameter "model" is not supported for a named teammate.';
      }
      const availableGrades = this.subagentManager.getAvailableModelGrades();
      if (!availableGrades.has(params.model)) {
        return `Unknown model grade "${params.model}". Available: ${[
          ...availableGrades.keys(),
        ].join(', ')}.`;
      }
    }

    // Some models emit an empty placeholder for the unused optional field.
    // With isolation selected, normalize it away before downstream routing.
    if (
      (typeof params.working_dir === 'string' &&
        params.working_dir.trim().length === 0) ||
      params.working_dir === null
    ) {
      params.working_dir = undefined;
    }

    if (params.fork_turns !== undefined) {
      if (
        typeof params.fork_turns !== 'string' ||
        !(
          params.fork_turns === 'all' || /^[1-9][0-9]*$/.test(params.fork_turns)
        )
      ) {
        return 'Parameter "fork_turns" must be "all" or a positive integer string such as "3".';
      }
      if (params.subagent_type?.toLowerCase() !== FORK_SUBAGENT_TYPE) {
        return 'Parameter "fork_turns" can only be used with subagent_type "fork".';
      }
      if (params.name !== undefined) {
        return 'Parameter "fork_turns" cannot be used when spawning a named teammate.';
      }
    }

    if (params.fork_tools !== undefined) {
      if (params.subagent_type?.toLowerCase() !== FORK_SUBAGENT_TYPE) {
        return 'Parameter "fork_tools" can only be used with subagent_type "fork".';
      }
      if (params.name !== undefined) {
        return 'Parameter "fork_tools" cannot be used when spawning a named teammate.';
      }
      const toolsError = validateForkToolList(params.fork_tools);
      if (toolsError) {
        return `Parameter "fork_tools" ${toolsError}.`;
      }
    }

    if (params.fork_profile !== undefined) {
      if (params.subagent_type?.toLowerCase() !== FORK_SUBAGENT_TYPE) {
        return 'Parameter "fork_profile" can only be used with subagent_type "fork".';
      }
      if (params.name !== undefined) {
        return 'Parameter "fork_profile" cannot be used when spawning a named teammate.';
      }
      if (params.fork_tools !== undefined) {
        return 'Parameters "fork_profile" and "fork_tools" cannot be used together.';
      }
      const profileNameError = validateForkProfileName(params.fork_profile);
      if (profileNameError) {
        return `Parameter "fork_profile" ${profileNameError}.`;
      }
      const modeError = getForkProfileModeError(this.config);
      if (modeError) return modeError;
    }

    if (params.isolation !== undefined) {
      if (params.isolation !== 'worktree') {
        return 'Parameter "isolation" must be "worktree" when set.';
      }
      // Isolation puts the agent in a separate git worktree. A fork reuses
      // the parent's conversation context and working tree, so it can't be
      // isolated; and the general-purpose default is only worth isolating
      // when asked for explicitly. Require an explicit, non-fork subagent_type.
      if (
        !params.subagent_type ||
        params.subagent_type.toLowerCase() === FORK_SUBAGENT_TYPE
      ) {
        return 'Parameter "isolation" requires an explicit subagent_type (and cannot be "fork").';
      }
      if (
        params.name &&
        params.working_dir === undefined &&
        !isTeammate() &&
        isTopLevelSession() &&
        this.config.getTeamManager()
      ) {
        return 'Parameter "isolation" cannot be used for a named teammate. Create a leader-owned worktree first, then pass it with "working_dir".';
      }
    }

    if (
      params.isolation === 'worktree' &&
      typeof params.working_dir === 'string' &&
      params.working_dir.trim().length === 0
    ) {
      params.working_dir = undefined;
    }

    if (params.working_dir !== undefined) {
      if (
        typeof params.working_dir !== 'string' ||
        params.working_dir.trim().length === 0
      ) {
        return 'Parameter "working_dir" must be a non-empty string when set.';
      }
      // Unnamed background agents have no lifecycle coupling to a
      // caller-owned worktree. Named teammates are team-managed instead,
      // and a watch's fix agent by the attempt its launch opens.
      if (
        params.run_in_background === true &&
        params.name === undefined &&
        !mayRunFixInBackground(this.config, params)
      ) {
        return 'Parameters "working_dir" and "run_in_background" are incompatible: the caller owns the worktree lifecycle and could remove it while a background agent is still running.';
      }
      // `working_dir` is the more specific workspace instruction. Some
      // providers require every advertised schema property and therefore send
      // the optional `isolation: "worktree"` alongside it. Accept that
      // redundant combination; createInvocation drops isolation so the
      // caller-owned worktree is reused rather than provisioning another one.
      // Same rationale as isolation: a fork shares the parent's
      // conversation context and working tree, so it cannot be rebound to
      // a different directory; and the pin is only meaningful for an
      // explicit subagent_type.
      if (
        !params.subagent_type ||
        params.subagent_type.toLowerCase() === FORK_SUBAGENT_TYPE
      ) {
        return 'Parameter "working_dir" requires an explicit subagent_type (and cannot be "fork").';
      }
    }

    // Named teammates are inherently concurrent: persistent team identity,
    // messaging, and automatic final-report delivery leave no room for
    // foreground/inline semantics. Reject the explicitly-foreground
    // combination before spawning instead of silently ignoring it — an
    // accepted-but-ignored flag wastes the launch and every token the
    // teammate spends. The gate mirrors the team-routing branch in
    // `execute`: without an active team, `name` falls through to a regular
    // agent, where `run_in_background: false` is a valid foreground request.
    if (
      params.run_in_background === false &&
      params.name &&
      !isTeammate() &&
      isTopLevelSession() &&
      this.config.getTeamManager()
    ) {
      return 'Parameter "run_in_background" cannot be false for a named teammate: teammates always run concurrently and report through team messaging. Omit "run_in_background" when spawning a teammate, or omit "name" and keep run_in_background: false to run a regular agent in the foreground and get its result inline.';
    }

    if (params.plan_mode_required !== undefined) {
      if (typeof params.plan_mode_required !== 'boolean') {
        return 'Parameter "plan_mode_required" must be a boolean when set.';
      }
      if (params.plan_mode_required) {
        if (
          !params.name ||
          typeof params.name !== 'string' ||
          params.name.trim() === ''
        ) {
          return 'Parameter "plan_mode_required" requires a named teammate via "name".';
        }
        if (!this.config.getTeamManager()) {
          return 'Parameter "plan_mode_required" requires an active team.';
        }
      }
    }

    if (params.read_only !== undefined) {
      if (typeof params.read_only !== 'boolean') {
        return 'Parameter "read_only" must be a boolean when set.';
      }
      if (params.read_only) {
        if (
          !params.name ||
          typeof params.name !== 'string' ||
          params.name.trim() === ''
        ) {
          return 'Parameter "read_only" requires a named teammate via "name".';
        }
        if (!this.config.getTeamManager()) {
          return 'Parameter "read_only" requires an active team.';
        }
        if (params.plan_mode_required === true) {
          return 'Parameters "read_only" and "plan_mode_required" cannot be used together.';
        }
      }
    }

    return null;
  }

  protected createInvocation(params: AgentParams) {
    const invocationParams = params.working_dir
      ? { ...params, isolation: undefined }
      : params;
    // Tool invocations are built before AUTO-mode classification. Resolve the
    // profile here so classification and execution consume one launch
    // snapshot rather than rereading a mutable project file at two phases.
    // This read is synchronous because the Tool.build() contract is
    // synchronous.
    if (invocationParams.fork_profile !== undefined) {
      const modeError = getForkProfileModeError(this.config);
      if (modeError) throw new Error(modeError);
    }
    const forkProfile =
      invocationParams.fork_profile !== undefined
        ? loadForkProfile(
            this.config.getProjectRoot(),
            invocationParams.fork_profile,
          )
        : undefined;
    if (forkProfile) {
      resolvedForkProfiles.set(invocationParams, forkProfile);
    } else {
      resolvedForkProfiles.delete(invocationParams);
    }
    return new AgentToolInvocation(
      this.config,
      this.subagentManager,
      invocationParams,
      forkProfile,
    );
  }

  override toAutoClassifierInput(params: AgentParams): Record<string, unknown> {
    // Forward the full prompt (no truncation). The earlier 200-char preview
    // hid any attack payload after character 200 from the classifier while
    // the sub-agent itself received the full text — same shape of attack
    // surface as truncating a shell command. Shell tools forward the full
    // command for the same reason.
    const forkProfile = resolvedForkProfiles.get(params);
    return {
      subagent_type: params.subagent_type,
      fork_turns: params.fork_turns,
      fork_tools: params.fork_tools,
      fork_profile: params.fork_profile,
      fork_profile_tools: forkProfile?.tools,
      fork_profile_prompt_hint: forkProfile?.promptHint,
      // Include working_dir: it rebinds the child's cwd to another registered
      // worktree, which the AUTO-mode classifier must be able to see — a
      // launch that looks benign from subagent_type + prompt alone could be
      // pinning the child to a different tree.
      working_dir: params.working_dir,
      prompt: params.prompt ?? '',
    };
  }

  getAvailableSubagentNames(): string[] {
    return this.availableSubagents.map((subagent) => subagent.name);
  }
}

/**
 * Callback the body of `runWithSubagentSpan` invokes to publish its terminal
 * state. Without this, both `runSubagentWithHooks` and `bgBody` swallow their
 * own errors before returning, leaving the wrapper's catch block dead and
 * every span ending as `status='completed'` regardless of actual outcome.
 * Review wenshao @ #4410.
 */
type SubagentOutcomeSink = (metadata: SubagentSpanMetadata) => void;

/**
 * Compose `reason` + `header` + `text` + `suffix` inside the tool's own budget.
 * `truncateKeep: 'tail'` deletes the head of an oversized result outright, and
 * the head is exactly the reason line, so a long partial would hand the parent
 * the #13597 shape again. Trim the text from its front instead, keeping its
 * tail the way the scheduler's own tail-keep truncation would.
 *
 * Fitting the budget here does mean the per-tool truncation pass leaves this
 * result alone: `truncateToolOutput` returns early once
 * `content.length <= threshold`. The scheduler's generic single-result gate
 * runs *earlier* though, at a ceiling below `AGENT_TOOL_MAX_OUTPUT_CHARS`, so a
 * caller has to return this body marked `outputBudgetApplied` or that gate
 * replaces the whole composition with a `<persisted-output>` stub and the tail
 * kept below never reaches the model. `transcriptPath` is what keeps the
 * trimmed head reachable.
 */
function composeIncompleteResult(
  reason: string,
  header: string,
  text: string,
  suffix: string,
  transcriptPath: string,
): { text: string; recoveryText: string } {
  const prefix = `${reason}\n\n${header}\n\n`;
  const marker = buildTranscriptMarker(transcriptPath);
  // `suffix` is producer-sized, not bounded: `formatExecutionCleanupFailure`
  // interpolates the child-process message verbatim. Left unbounded it pushes
  // the composition past the tool budget while the `outputBudgetApplied` mark
  // stands the generic persistence gate down, and the tail-keeping per-tool
  // pass then deletes the head — which is the reason line, the whole payload
  // of #13597. Bound it here, leaving the reason and the marker intact.
  const safeSuffix = truncateWorkflowText(
    suffix,
    AGENT_TOOL_MAX_OUTPUT_CHARS - prefix.length - marker.length,
  );
  if (!text) return { text: reason + safeSuffix, recoveryText: reason };
  const room = AGENT_TOOL_MAX_OUTPUT_CHARS - prefix.length - safeSuffix.length;
  if (text.length <= room)
    return { text: prefix + text + safeSuffix, recoveryText: reason };
  // The cut index is a length, not a content boundary, and the tail is the one
  // field this helper exists to hand over intact: snap it off a high surrogate
  // rather than starting it with an unpaired one.
  const start = text.length - Math.max(0, room - marker.length);
  const before = text.charCodeAt(start - 1);
  const safeStart =
    start > 0 && before >= 0xd800 && before <= 0xdbff ? start + 1 : start;
  return {
    text: prefix + marker + text.slice(safeStart) + safeSuffix,
    recoveryText: prefix + marker,
  };
}

/**
 * The model-visible reason line for a foreground subagent that ended on
 * anything but GOAL (CANCELLED has its own branch at the call site).
 *
 * The background path wraps its result in a `<status>` XML envelope; the
 * foreground path has no envelope, so the terminate mode has to ride the
 * llmContent itself. Without it the parent model reads a truncated answer that
 * is indistinguishable from a short successful one and retries the same call
 * verbatim — for TIMEOUT and MAX_TURNS the only fix is a bigger budget, so the
 * line names the knob to raise (#13597). Wording follows `terminalDispatchError`
 * in agents/runtime/workflow-orchestrator.ts.
 *
 * `externalExecutor` suppresses the MAX_TURNS knob. An external agent's turn
 * cap belongs to the peer, and `subagent-manager.ts` refuses to launch one
 * whose definition sets `maxTurns` or `runConfig.max_turns` at all — so naming
 * that knob would turn a recoverable short run into an agent that cannot start.
 */
function subagentTerminalReason(
  terminateMode: AgentTerminateMode,
  lastError?: string,
  externalExecutor?: boolean,
): string {
  const head = `Subagent did not complete (terminate mode: ${terminateMode}).`;
  switch (terminateMode) {
    case AgentTerminateMode.TIMEOUT:
      return `${head} It ran out of time, so re-running the same call will time out again; raise the agent's \`runConfig.max_time_minutes\` instead.`;
    case AgentTerminateMode.MAX_TURNS:
      return externalExecutor
        ? `${head} It ran out of turns, so re-running the same call will stop at the same point; the peer owns that budget, so narrow the task instead.`
        : `${head} It ran out of turns, so re-running the same call will stop at the same point; raise the agent's \`maxTurns\` (or \`runConfig.max_turns\`) instead.`;
    default:
      return lastError ? `${head} ${lastError}` : head;
  }
}

/**
 * Map `AgentTerminateMode` + signal/error state to the span's status taxonomy.
 * Mirrors the foreground/background display logic: GOAL → success, CANCELLED
 * (or signal abort) → user-initiated stop, everything else → failure.
 */
function deriveSubagentOutcomeMetadata(opts: {
  terminateMode: AgentTerminateMode;
  signalAborted: boolean;
  resultSummaryPresent: boolean;
}): SubagentSpanMetadata {
  const { terminateMode, signalAborted, resultSummaryPresent } = opts;
  if (signalAborted || terminateMode === AgentTerminateMode.CANCELLED) {
    return {
      status: 'cancelled',
      terminateReason: signalAborted ? 'signal_aborted' : 'subagent_cancelled',
      resultSummaryPresent,
    };
  }
  // SHUTDOWN is a graceful arena/team-session-end, not a failure — group it
  // with cancellations so dashboards don't count it against subagent error
  // rate. Review wenshao @ #4410.
  if (terminateMode === AgentTerminateMode.SHUTDOWN) {
    return {
      status: 'cancelled',
      terminateReason: 'subagent_shutdown',
      resultSummaryPresent,
    };
  }
  if (terminateMode === AgentTerminateMode.GOAL) {
    return { status: 'completed', resultSummaryPresent };
  }
  // Non-throwing failure paths (ERROR / MAX_TURNS / TIMEOUT) — populate
  // `error`/`errorType` so endSubagentSpan sets standard OTel exception
  // attributes instead of a generic `'subagent failed'` placeholder.
  // Otherwise dashboards relying on `exception.message`/`error.type` see
  // no signal for these (reachable) outcomes. wenshao @ #4410.
  return {
    status: 'failed',
    terminateReason: String(terminateMode).toLowerCase(),
    error: `subagent terminated with mode: ${terminateMode}`,
    errorType: terminateMode,
    resultSummaryPresent,
  };
}

function deriveSubagentExceptionMetadata(
  error: unknown,
  signalAborted: boolean,
): SubagentSpanMetadata {
  return {
    status: signalAborted ? 'aborted' : 'failed',
    error: error instanceof Error ? error.message : String(error),
    errorType:
      error instanceof Error ? error.constructor.name : 'NonErrorThrown',
    terminateReason: signalAborted ? 'signal_aborted' : 'exception',
    // Exception path always lacks a subagent-produced summary (we never got
    // through getFinalText()). Setting this explicitly keeps attribute
    // shape symmetric with the success-path derive so dashboards filtering
    // on result_summary_present don't silently exclude failed runs.
    // Review wenshao @ #4410.
    resultSummaryPresent: false,
  };
}

class AgentToolInvocation extends BaseToolInvocation<AgentParams, ToolResult> {
  readonly eventEmitter: AgentEventEmitter = new AgentEventEmitter();
  private currentDisplay: AgentResultDisplay | null = null;
  private currentToolCalls: AgentResultDisplay['toolCalls'] = [];
  /**
   * Set while a top-level foreground run mirrors its inline prompts on its
   * registry entry: clears the record as soon as the user answers, since
   * the call's result arrives only once it has finished running.
   */
  private onInlineApprovalAnswered?: (callId: string) => void;
  private callId?: string;
  private executionBackend?: 'container';
  private attributedDurationMs?: number;

  constructor(
    private readonly config: Config,
    private readonly subagentManager: SubagentManager,
    params: AgentParams,
    private readonly forkProfile?: ForkProfile,
  ) {
    super(params);
  }

  // Background agents carry the tool-use id through to completion notifications.
  setCallId(callId: string): void {
    this.callId = callId;
  }

  getAttributedDurationMs(): number | undefined {
    return this.attributedDurationMs;
  }

  /**
   * Updates the current display state and calls updateOutput if provided
   */
  private updateDisplay(
    updates: Partial<AgentResultDisplay>,
    updateOutput?: (output: ToolResultDisplay) => void,
  ): void {
    if (!this.currentDisplay) return;

    this.currentDisplay = {
      ...this.currentDisplay,
      ...updates,
    };

    if (updateOutput) {
      updateOutput(this.currentDisplay);
    }
  }

  /**
   * Resolve a sub-agent's model selector (omitted / "inherit" / "fast" /
   * modelId / authType:modelId) against the current config. Shared by the
   * background and foreground reservation paths so the resolution and its
   * `buildModelIdContext` wiring live in exactly one place.
   */
  private resolveSubagentModel(modelSelector?: string) {
    return resolveModelId(modelSelector, buildModelIdContext(this.config));
  }

  /**
   * Human-readable "how many are ahead" phrase for a slot-wait display, shared
   * by the background and foreground wait messages so the two paths cannot
   * drift on the queue-count wording.
   */
  private formatSlotQueueText(count: number): string {
    return count === 0
      ? 'no agents ahead'
      : count === 1
        ? '1 already queued'
        : `${count} already queued`;
  }

  private registerOwnedMonitorNotifications(
    agentId: string,
    enqueue: (input: AgentExternalInput) => boolean,
    wake: () => void,
  ): () => void {
    const monitorRegistry = this.config.getMonitorRegistry();
    monitorRegistry.setAgentNotificationCallback(
      agentId,
      (_displayText, modelText) =>
        void enqueue({ kind: 'notification', text: modelText }),
    );
    monitorRegistry.setAgentLifecycleCallback(agentId, wake);

    return () => {
      monitorRegistry.cancelRunningForOwner(agentId, { notify: false });
      monitorRegistry.setAgentNotificationCallback(agentId, undefined);
      monitorRegistry.setAgentLifecycleCallback(agentId, undefined);
    };
  }

  /**
   * Sets up event listeners for real-time subagent progress updates
   */
  private setupEventListeners(
    updateOutput?: (output: ToolResultDisplay) => void,
    captureWorkflowDetails = false,
    eventEmitter = this.eventEmitter,
  ): void {
    // A batch can park several calls at once; show them one at a time, in
    // arrival order, so none is left without a prompt.
    const pendingConfirmations = new Map<string, ToolCallConfirmationDetails>();
    const nextPendingConfirmation = () =>
      pendingConfirmations.values().next().value;
    const preserveProtocolPayloads = !this.config.isInteractive();

    eventEmitter.on(AgentEventType.START, () => {
      this.updateDisplay({ status: 'running' }, updateOutput);
    });

    eventEmitter.on(AgentEventType.TOOL_CALL, (...args: unknown[]) => {
      const event = args[0] as AgentToolCallEvent;
      const skill =
        event.name.toLowerCase() === 'skill' ? event.args['skill'] : undefined;
      const newToolCall = {
        callId: event.callId,
        name: event.name,
        status: 'executing' as const,
        ...(preserveProtocolPayloads ? { args: event.args } : {}),
        description: event.description,
      };
      this.currentToolCalls!.push(newToolCall);

      this.updateDisplay(
        {
          toolCalls: [...this.currentToolCalls!],
          ...(captureWorkflowDetails &&
          typeof skill === 'string' &&
          skill.trim()
            ? {
                skills: [
                  ...new Set([
                    ...(this.currentDisplay?.skills ?? []),
                    skill.trim(),
                  ]),
                ],
              }
            : {}),
        },
        updateOutput,
      );
    });

    eventEmitter.on(AgentEventType.TOOL_RESULT, (...args: unknown[]) => {
      const event = args[0] as AgentToolResultEvent;
      const toolCallIndex = this.currentToolCalls!.findIndex(
        (call) => call.callId === event.callId,
      );
      if (toolCallIndex >= 0) {
        this.currentToolCalls![toolCallIndex] = {
          ...this.currentToolCalls![toolCallIndex],
          status: event.success ? 'success' : 'failed',
          error: event.error,
          ...(preserveProtocolPayloads && event.responseParts !== undefined
            ? { responseParts: event.responseParts }
            : {}),
          ...(shellResultText(event.resultDisplay) !== undefined
            ? { resultDisplay: shellResultText(event.resultDisplay)! }
            : {}),
          ...(preserveProtocolPayloads && event.boundaryArtifact
            ? { boundaryArtifact: event.boundaryArtifact }
            : {}),
        };

        // When a tool result arrives for the tool that had a pending
        // confirmation, clear the stale prompt. This handles the case where
        // the IDE diff-tab accept resolved the tool via CoreToolScheduler's
        // IDE confirmation handler, which bypasses the UI's onConfirm wrapper.
        pendingConfirmations.delete(event.callId);

        this.updateDisplay(
          {
            toolCalls: [...this.currentToolCalls!],
            pendingConfirmation: nextPendingConfirmation(),
          },
          updateOutput,
        );
      }
    });

    eventEmitter.on(AgentEventType.FINISH, (...args: unknown[]) => {
      const event = args[0] as AgentFinishEvent;
      this.updateDisplay(
        {
          status: event.terminateReason === 'GOAL' ? 'completed' : 'failed',
          terminateReason: event.terminateReason,
        },
        updateOutput,
      );
    });

    eventEmitter.on(AgentEventType.ERROR, (...args: unknown[]) => {
      const event = args[0] as AgentErrorEvent;
      this.updateDisplay(
        {
          status: 'failed',
          terminateReason: event.error,
        },
        updateOutput,
      );
    });

    // Track real-time token consumption from subagent API calls.
    // Each USAGE_METADATA event carries per-round usage, so we accumulate
    // output tokens across rounds.  We use candidatesTokenCount (output-only)
    // to stay consistent with the main stream's chars/4 output-token estimate.
    let accumulatedOutputTokens = 0;
    eventEmitter.on(AgentEventType.USAGE_METADATA, (...args: unknown[]) => {
      const event = args[0] as AgentUsageEvent;
      const outputTokens = event.usage?.candidatesTokenCount ?? 0;
      if (outputTokens > 0) {
        accumulatedOutputTokens += outputTokens;
        this.updateDisplay(
          { tokenCount: accumulatedOutputTokens },
          updateOutput,
        );
      }
    });

    // Indicate when a tool call is waiting for approval
    eventEmitter.on(
      AgentEventType.TOOL_WAITING_APPROVAL,
      (...args: unknown[]) => {
        const event = args[0] as AgentApprovalRequestEvent;
        const idx = this.currentToolCalls!.findIndex(
          (c) => c.callId === event.callId,
        );
        if (idx >= 0) {
          this.currentToolCalls![idx] = {
            ...this.currentToolCalls![idx],
            status: 'awaiting_approval',
          };
        } else {
          this.currentToolCalls!.push({
            callId: event.callId,
            name: event.name,
            status: 'awaiting_approval',
            description: event.description,
          });
        }

        // Bridge scheduler confirmation details to UI inline prompt
        const details: ToolCallConfirmationDetails = {
          ...(event.confirmationDetails as Omit<
            ToolCallConfirmationDetails,
            'onConfirm'
          >),
          onConfirm: async (
            outcome: ToolConfirmationOutcome,
            payload?: ToolConfirmationPayload,
          ) => {
            // Clear the inline prompt immediately
            // and optimistically mark the tool as executing for proceed outcomes.
            pendingConfirmations.delete(event.callId);
            this.onInlineApprovalAnswered?.(event.callId);
            const proceedOutcomes = new Set<ToolConfirmationOutcome>([
              ToolConfirmationOutcome.ProceedOnce,
              ToolConfirmationOutcome.ProceedAlways,
              ToolConfirmationOutcome.ProceedAlwaysServer,
              ToolConfirmationOutcome.ProceedAlwaysTool,
              ToolConfirmationOutcome.ProceedAlwaysProject,
              ToolConfirmationOutcome.ProceedAlwaysUser,
            ]);

            if (proceedOutcomes.has(outcome)) {
              const idx2 = this.currentToolCalls!.findIndex(
                (c) => c.callId === event.callId,
              );
              if (idx2 >= 0) {
                this.currentToolCalls![idx2] = {
                  ...this.currentToolCalls![idx2],
                  status: 'executing',
                };
              }
              this.updateDisplay(
                {
                  toolCalls: [...this.currentToolCalls!],
                  pendingConfirmation: undefined,
                },
                updateOutput,
              );
            } else {
              this.updateDisplay(
                { pendingConfirmation: undefined },
                updateOutput,
              );
            }

            try {
              await event.respond(outcome, payload);
            } finally {
              // Show the next prompt only once the scheduler has taken this
              // answer; on failure it terminalizes this call as an error.
              const next = nextPendingConfirmation();
              if (next) {
                this.updateDisplay({ pendingConfirmation: next }, updateOutput);
              }
            }
          },
        } as ToolCallConfirmationDetails;
        pendingConfirmations.set(event.callId, details);

        this.updateDisplay(
          {
            toolCalls: [...this.currentToolCalls!],
            pendingConfirmation: nextPendingConfirmation(),
          },
          updateOutput,
        );
      },
    );

    // Covers calls that leave awaiting_approval without their prompt being
    // answered, e.g. auto-approved by a sibling's "always allow".
    eventEmitter.on(
      AgentEventType.TOOL_APPROVAL_RESOLVED,
      (...args: unknown[]) => {
        const event = args[0] as AgentApprovalResolvedEvent;
        if (!pendingConfirmations.delete(event.callId)) return;
        this.updateDisplay(
          { pendingConfirmation: nextPendingConfirmation() },
          updateOutput,
        );
      },
    );
  }

  getDescription(): string {
    return this.params.description;
  }

  /**
   * Launching a sub-agent hands off control to a new instance with its
   * own tool access. In AUTO mode the classifier needs to inspect the
   * prompt before the spawn happens — but the scheduler short-circuits
   * at L4 when `finalPermission === 'allow'`, so the L3 default must be
   * `'ask'` or the classifier projection added in this PR would never
   * be reached.
   */
  override async getDefaultPermission(): Promise<PermissionDecision> {
    return 'ask';
  }

  /**
   * Creates a fork subagent that inherits the parent's conversation context
   * and cache-safe generation params.
   */
  private async createForkSubagent(
    agentConfig: Config,
    eventEmitter: AgentEventEmitter = this.eventEmitter,
    subagentId?: string,
    parentRequest?: DispatchedLlmRequest,
  ): Promise<{
    subagent: SubagentExecutor;
    initialMessages?: Content[];
    taskPrompt: string;
    toolConfig: ToolConfig;
  }> {
    const llmClient = this.config.getLlmClient();
    const parentChat = llmClient?.getChat();
    const generationConfig =
      parentRequest?.generationConfig ??
      parentChat?.getDispatchedGenerationConfig?.() ??
      parentChat?.getGenerationConfig();
    const parentToolNames = generationConfig?.systemInstruction
      ? extractParentToolNames(generationConfig)
      : [];
    registerForkDisplayImageForCache(agentConfig, parentToolNames);
    // A fork inherits the parent's tool surface, so the parent agent's own
    // disallowedTools blocklist must survive one level down: the union with
    // the live registry — or an explicit fork_tools request — would
    // otherwise re-admit a tool prepareTools removed from the parent's
    // declarations (e.g. `{ tools: ['*'], disallowedTools: ['mcp__slack']
    // }`), and the bridge decouples execution from declaration. The
    // blocklist is applied to the computed allowlist below and also handed
    // to the fork's toolConfig, whose invocation-level re-check enforces it
    // against wildcard fork_tools patterns a name filter cannot see (R24-1).
    const parentDisallowedTools = getCurrentAgentDisallowedTools();
    const parentConfiguredToolAllowlist =
      getCurrentAgentConfiguredToolAllowlist();
    const keepOffParentBlocklist = (toolName: string): boolean =>
      !matchesAgentToolBlocklist(
        parentDisallowedTools,
        toolName,
        agentConfig.getToolRegistry().getPermissionAliases?.(toolName),
        agentConfig.getToolRegistry().getMcpToolIdentity?.(toolName),
      );
    const defaultExecutionToolNames = buildInheritedForkExecutionToolNames(
      parentToolNames,
      agentConfig.getToolRegistry().getAllToolNames(),
      parentConfiguredToolAllowlist,
    ).filter(keepOffParentBlocklist);
    const forkTurns = normalizeForkTurns(this.params.fork_turns);
    const requestedTools = this.forkProfile?.tools ?? this.params.fork_tools;
    const isRequestedByFork = (toolName: string): boolean => {
      if (requestedTools === undefined) return true;
      if (requestedTools.includes(toolName)) return true;
      if (!toolName.startsWith('mcp__')) return false;

      const registeredTool = agentConfig.getToolRegistry().getTool(toolName) as
        | { serverName?: unknown; serverToolName?: unknown }
        | undefined;
      if (
        typeof registeredTool?.serverName !== 'string' ||
        typeof registeredTool.serverToolName !== 'string'
      ) {
        return requestedTools.includes('mcp__*');
      }

      const serverName = registeredTool.serverName;
      const serverToolName = registeredTool.serverToolName;
      const serverPattern = `mcp__${serverName}`;
      const rawToolName = `${serverPattern}__${serverToolName}`;
      return requestedTools.some((pattern) => {
        if (
          pattern === 'mcp__*' ||
          pattern === serverPattern ||
          pattern === rawToolName
        ) {
          return true;
        }
        const toolPatternPrefix = `${serverPattern}__`;
        return (
          pattern.startsWith(toolPatternPrefix) &&
          pattern.endsWith('*') &&
          serverToolName.startsWith(pattern.slice(toolPatternPrefix.length, -1))
        );
      });
    };
    const buildParentBoundExecutionAllowlist = (
      fallbackTools: readonly string[],
    ): string[] => {
      if (parentConfiguredToolAllowlist === undefined) {
        return buildForkExecutionAllowlist(
          requestedTools,
          fallbackTools,
          parentToolNames,
        ).filter(keepOffParentBlocklist);
      }
      return fallbackTools.filter(
        (toolName) =>
          toolName !== ToolNames.ASK_USER_QUESTION &&
          !EXCLUDED_TOOLS_FOR_SUBAGENTS.has(toolName) &&
          keepOffParentBlocklist(toolName) &&
          (isRequestedByFork(toolName) ||
            (requestedTools !== undefined &&
              requestedTools.length > 0 &&
              (toolName === ToolNames.TOOL_SEARCH ||
                toolName === ToolNames.TOOL_CALL) &&
              parentToolNames.includes(toolName))),
      );
    };
    const requestedExecutionAllowedTools =
      requestedTools === undefined
        ? undefined
        : resolveForkExecutionAllowedTools(
            parentToolNames,
            buildParentBoundExecutionAllowlist(defaultExecutionToolNames),
          );
    const profilePromptHint = this.forkProfile?.promptHint;
    let rawHistory: Content[] = [];
    if (llmClient) {
      // The `all` and numeric paths curate history differently on purpose.
      // `all` takes curated history directly. The numeric path reads
      // *uncurated* history so the startup context can be sliced off on its own
      // (getStartupContextLength) before curation coalesces it with the first
      // real user turn; the startup prefix is then reattached to the bounded
      // window from getHistoryForForkWindow (which curates *after* stripping
      // startup). Sharing the curated `all` source here would drop the startup
      // reminder into the first turn and break bounded selection.
      if (forkTurns === 'all') {
        rawHistory = selectForkHistory(
          llmClient.getHistoryShallow?.(true) ?? llmClient.getHistory(true),
          forkTurns,
        );
      } else {
        const comprehensiveHistory =
          llmClient.getHistoryShallow?.() ?? llmClient.getHistory();
        const startupContext = comprehensiveHistory.slice(
          0,
          getStartupContextLength(comprehensiveHistory),
        );
        rawHistory = [
          ...structuredClone(startupContext),
          ...selectForkHistory(
            // Fallback uses *uncurated* history, not getHistory(true). Curation
            // (extractCuratedHistory) coalesces the leading startup reminder
            // into the first real user turn, so getStartupContextLength can no
            // longer detect it as a pure prefix — selectForkHistory would then
            // leave the startup text embedded in the first turn while the
            // startupContext above prepends it again, duplicating startup.
            // Uncurated history keeps the startup reminder as its own pure
            // entry, which selectForkHistory strips cleanly.
            llmClient.getHistoryForForkWindow?.() ?? llmClient.getHistory(),
            forkTurns,
          ),
        ];
      }
    }

    // Build the history that will seed the fork's chat. Must end with a
    // model message so agent-headless can send the task_prompt as a user
    // message without creating consecutive user messages.
    let initialMessages: Content[] | undefined;
    let taskPrompt: string | undefined;
    if (rawHistory.length > 0) {
      const lastMessage = rawHistory[rawHistory.length - 1];
      if (lastMessage.role === 'model') {
        const forkedMessages = buildForkedMessages(
          this.params.prompt,
          lastMessage,
          requestedExecutionAllowedTools,
          profilePromptHint,
        );
        if (forkedMessages.length > 0) {
          // Model had function calls: append tool responses + directive,
          // then a model ack so history ends with model.
          initialMessages = [
            ...rawHistory.slice(0, -1),
            ...forkedMessages,
            {
              role: 'model' as const,
              parts: [{ text: 'Understood. Executing directive now.' }],
            },
          ];
          // task_prompt is a trigger to start execution
          taskPrompt = 'Begin.';
        } else {
          // Model had no function calls: history ends with model,
          // directive goes via task_prompt.
          initialMessages = [...rawHistory];
        }
      } else {
        // History ends with user (unusual) — drop the trailing user
        // message to avoid consecutive user messages when agent-headless
        // sends the task_prompt.
        initialMessages = rawHistory.slice(0, -1);
      }
    }

    // Default: directive with fork boilerplate as task_prompt
    if (!taskPrompt) {
      taskPrompt = buildChildMessage(
        this.params.prompt,
        requestedExecutionAllowedTools,
        profilePromptHint,
      );
    }

    // Read the parent's live generationConfig (systemInstruction + tool
    // declarations) so the fork's API requests share the parent's exact
    // cache prefix for DashScope prompt caching. When the client isn't
    // available (first turn edge case), fall back to the fork agent's own
    // system prompt and wildcard tools.
    let promptConfig: PromptConfig;
    let toolConfig: ToolConfig;

    if (generationConfig?.systemInstruction) {
      // Keep the parent's current allowlist, but pass names rather than inline
      // schemas so AgentCore resolves every declaration through the fork's
      // current ToolRegistry. This preserves the parent's tool surface and
      // cache prefix when schemas are unchanged without letting a persisted or
      // stale declaration bypass the live registry.
      promptConfig = {
        renderedSystemPrompt: generationConfig.systemInstruction as
          | string
          | Content,
        initialMessages,
      };
      toolConfig = {
        tools: parentToolNames.length > 0 ? parentToolNames : ['*'],
        executionAllowedTools: resolveForkExecutionAllowedTools(
          parentToolNames,
          buildParentBoundExecutionAllowlist(defaultExecutionToolNames),
        ),
        ...(parentDisallowedTools?.length
          ? { disallowedTools: [...parentDisallowedTools] }
          : {}),
      };
    } else {
      promptConfig = {
        systemPrompt: FORK_AGENT.systemPrompt,
        initialMessages,
      };
      toolConfig = {
        tools: ['*'],
        executionAllowedTools: resolveForkExecutionAllowedTools(
          parentToolNames,
          buildParentBoundExecutionAllowlist(defaultExecutionToolNames),
        ),
        ...(parentDisallowedTools?.length
          ? { disallowedTools: [...parentDisallowedTools] }
          : {}),
      };
    }

    const subagent = await AgentHeadless.create(
      FORK_AGENT.name,
      agentConfig,
      promptConfig,
      parentRequest ? { model: parentRequest.model } : {},
      { max_turns: FORK_DEFAULT_MAX_TURNS },
      toolConfig,
      eventEmitter,
      undefined,
      parentRequest?.runtimeView,
      this.params.description,
      subagentId,
    );

    return { subagent, initialMessages, taskPrompt, toolConfig };
  }

  private async executeSubagent(
    execute: () => Promise<void>,
    attributeExternalExecution?: boolean,
  ): Promise<void> {
    if (!attributeExternalExecution) return execute();
    const startedAt = Date.now();
    try {
      await execute();
    } finally {
      this.attributedDurationMs =
        (this.attributedDurationMs ?? 0) + Math.max(0, Date.now() - startedAt);
    }
  }

  // Runs the SubagentStop hook after execution. On a blocking decision, feeds
  // the reason back and re-executes until the configured cap prevents a
  // misconfigured hook from looping forever.
  private async runSubagentStopHookLoop(
    subagent: SubagentExecutor,
    opts: {
      agentId: string;
      agentType: string;
      transcriptPath?: string;
      resolvedMode: PermissionMode;
      signal?: AbortSignal;
      attributeExternalExecution?: boolean;
    },
  ): Promise<string | undefined> {
    const { agentId, agentType, transcriptPath, resolvedMode, signal } = opts;
    const hookSystem =
      this.executionBackend === 'container'
        ? undefined
        : this.config.getHookSystem();
    if (!hookSystem) return undefined;

    const effectiveTranscriptPath =
      transcriptPath ?? this.config.getTranscriptPath();
    let stopHookActive = false;
    const maxIterations = this.config.getStopHookBlockingCap();

    for (let i = 0; i < maxIterations; i++) {
      try {
        const stopHookOutput = await hookSystem.fireSubagentStopEvent(
          agentId,
          agentType,
          effectiveTranscriptPath,
          subagent.getFinalText(),
          stopHookActive,
          resolvedMode,
          signal,
        );

        const typedStopOutput = stopHookOutput as StopHookOutput | undefined;
        const continuation = typedStopOutput?.getContinuationReason();

        if (
          continuation === undefined ||
          subagent.getTerminateMode() === AgentTerminateMode.HOOK_STOPPED
        ) {
          return undefined;
        }

        if (subagent.continuationBlockedReason) {
          return `SubagentStop requested continuation: ${subagent.continuationBlockedReason}`;
        }

        stopHookActive = true;
        const currentIterationCount = i + 1;
        if (currentIterationCount >= maxIterations) {
          const warning = formatStopHookBlockingCapWarning(
            'SubagentStop',
            maxIterations,
          );
          debugLogger.warn(`[Agent] ${warning}`);
          return warning;
        }

        const continueContext = new ContextState();
        continueContext.set('task_prompt', continuation);
        continueContext.set('hook_context', '');
        await this.executeSubagent(
          () =>
            subagent.execute(continueContext, signal, { resetStats: false }),
          opts.attributeExternalExecution,
        );

        if (signal?.aborted) return undefined;
      } catch (hookError) {
        debugLogger.warn(
          `[Agent] SubagentStop hook failed, allowing stop: ${hookError}`,
        );
        return undefined;
      }
    }

    return undefined;
  }

  /**
   * Wrap a subagent body in `qwen-code.subagent` span lifecycle.
   *
   * Single entry point for the 3 invocation paths (foreground named, fork,
   * background). Captures the invoker span context (for fork/background's
   * `Link`), reads parent agent id + depth from the AgentContext ALS, opens
   * the span with appropriate parent strategy, runs `body` inside
   * `runInSubagentSpanContext` so child LLM/tool/hook spans correctly
   * inherit the subagent's traceId, then closes the span with the right
   * status taxonomy.
   *
   * The span's lifecycle is **decoupled from this method's return** — for
   * fire-and-forget paths (fork, background), the caller `void`s the
   * returned promise; the span only closes when the body actually finishes
   * (or the 4h TTL safety net fires). See `telemetry-subagent-spans-design.md`.
   *
   * **Rejection-handling contract for void'd callers:** the body is expected
   * to never reject — both `runSubagentWithHooks` and `bgBody` have their
   * own try/catch and publish outcomes via `recordOutcome`. This wrapper's
   * own `catch` is a defensive fallback for synchronous setup throws.
   * Callers using `void` must NOT remove the body's try/catch under the
   * assumption that this wrapper covers it: a rejection escaping the
   * `void` boundary becomes an unhandled-promise event (terminates the
   * process on Node ≥ 15 in default mode). If a new void'd call site is
   * added, wrap it in `.catch(...)` defensively. wenshao @ #4410.
   *
   * #3731 Phase 3.
   */
  private async runWithSubagentSpan<T>(
    spec: {
      agentId: string;
      subagentName: string;
      agentDescription?: string;
      invocationKind: SubagentInvocationKind;
      isBuiltIn: boolean;
      modelOverride?: string;
    },
    signal: AbortSignal | undefined,
    body: (recordOutcome: SubagentOutcomeSink) => Promise<T>,
  ): Promise<T> {
    const invokerSpanContext =
      spec.invocationKind === 'foreground'
        ? undefined
        : trace.getSpan(otelContext.active())?.spanContext();
    // Capture parent identity BEFORE we enter the child's runWithAgentContext
    // frame inside `body` — childLaunchDepth() reads the invoker's frame, not
    // the child's. Review wenshao @ #4410.
    const parentAgentId = getCurrentAgentId();
    const span = startSubagentSpan({
      ...spec,
      parentAgentId: parentAgentId ?? undefined,
      depth: childLaunchDepth(),
      invokingRequestId: this.callId,
      sessionId: this.config.getSessionId(),
      invokerSpanContext,
    });

    // The body catches its own errors (runSubagentWithHooks / bgBody both
    // swallow exceptions internally, mapping them to display state /
    // registry calls), so this wrapper's `catch` is unreachable for the
    // happy-flow lifecycle. To still surface real terminal state on the
    // span, body opts in by calling `recordOutcome(metadata)` before it
    // resolves. If the body forgets, the wrapper does NOT default to
    // `completed`: the `finally` below defaults to `failed` plus a
    // `wiring_bug_record_outcome_not_called` terminateReason sentinel, so
    // the wiring bug surfaces proactively in dashboards instead of being
    // silently masked as a success.
    // The throw-derived fallbacks below only fire if the body somehow
    // rejects (synchronous setup throw or a bug).
    let recordedMetadata: SubagentSpanMetadata | undefined;
    // First-write-wins. The previous review noticed runSubagentWithHooks
    // and bgBody can call this twice (success path + inner catch chains),
    // and last-write would silently turn a real `completed` into the
    // catch's `failed` when an UpdateDisplay throws mid-success. Pinning
    // the first call protects the publish-first ordering. Review wenshao
    // @ #4410.
    const recordOutcome: SubagentOutcomeSink = (m) => {
      recordedMetadata ??= m;
    };
    try {
      return await runInSubagentSpanContext(span, () => body(recordOutcome));
    } catch (error) {
      // ??= so a body that already published its real terminal state
      // (e.g. recordOutcome('completed')) is not clobbered by a late
      // cleanup throw — a downstream `restoreParentPM()` failure should
      // not retroactively turn a successful subagent run into a failure.
      // Review wenshao @ #4410.
      recordedMetadata ??= deriveSubagentExceptionMetadata(
        error,
        signal?.aborted ?? false,
      );
      throw error;
    } finally {
      // No `recordOutcome` call AND no throw → body resolved normally
      // without opting in. Default to FAILED (not completed) so a
      // future wiring bug surfaces proactively in dashboards instead
      // of silently masking every failure as a success. Production
      // logs alone don't catch this (debug-level), but a real
      // `status=failed` will. Review wenshao @ #4410.
      if (!recordedMetadata) {
        debugLogger.warn(
          `runWithSubagentSpan: body did not call recordOutcome for ${spec.subagentName}/${spec.agentId} — defaulting span status to failed (wiring bug)`,
        );
      }
      endSubagentSpan(
        span,
        recordedMetadata ?? {
          status: 'failed',
          error: 'recordOutcome was never called (wiring bug)',
          // Distinct sentinel so dashboards can separate genuine
          // failures from wiring defects. wenshao @ #4410.
          terminateReason: 'wiring_bug_record_outcome_not_called',
        },
      );
    }
  }

  /**
   * Build the spec object passed to `runWithSubagentSpan`. The 3 call
   * sites differ only in `invocationKind`; this helper de-duplicates the
   * other fields so renaming `subagentName` (or adding a new spec field)
   * is a one-place change. wenshao @ #4410.
   */
  private buildSubagentSpanSpec(
    hookOpts: { agentId: string; agentType: string },
    subagentConfig: SubagentConfig,
    invocationKind: SubagentInvocationKind,
  ): {
    agentId: string;
    subagentName: string;
    agentDescription?: string;
    invocationKind: SubagentInvocationKind;
    isBuiltIn: boolean;
    modelOverride?: string;
  } {
    return {
      agentId: hookOpts.agentId,
      subagentName: hookOpts.agentType,
      agentDescription: subagentConfig.description,
      invocationKind,
      isBuiltIn: subagentConfig.level === 'builtin',
      modelOverride: subagentConfig.model,
    };
  }

  /**
   * Runs a subagent with start/stop hook lifecycle, updating the display
   * as execution progresses.
   */
  private async runSubagentWithHooks(
    subagent: SubagentExecutor,
    contextState: ContextState,
    opts: {
      agentId: string;
      agentType: string;
      resolvedMode: PermissionMode;
      externalExecutor?: boolean;
      attributeExternalExecution?: boolean;
      signal?: AbortSignal;
      updateOutput?: (output: ToolResultDisplay) => void;
      /**
       * Optional sink the qwen-code.subagent span wrapper passes in so this
       * method can report its actual terminal state (the outer try/catch
       * swallows errors, so the wrapper cannot derive it from a throw).
       * Review wenshao @ #4410.
       */
      recordSpanOutcome?: SubagentOutcomeSink;
    },
  ): Promise<string | undefined> {
    const { agentId, agentType, resolvedMode, signal, updateOutput } = opts;
    const hookSystem =
      this.executionBackend === 'container'
        ? undefined
        : this.config.getHookSystem();

    // Always set hook_context so ${hook_context} in systemPrompt does not
    // throw when no hook is configured or the hook returns no additional context.
    contextState.set('hook_context', '');

    try {
      if (hookSystem) {
        try {
          const startHookOutput = await hookSystem.fireSubagentStartEvent(
            agentId,
            agentType,
            resolvedMode,
            signal,
          );

          // Inject additional context from hook output into subagent context
          const additionalContext = startHookOutput?.getAdditionalContext();
          if (additionalContext) {
            contextState.set('hook_context', additionalContext);
          }
        } catch (hookError) {
          debugLogger.warn(
            `[Agent] SubagentStart hook failed, continuing execution: ${hookError}`,
          );
        }
      }

      // Execute the subagent (blocking)
      await this.executeSubagent(
        () => subagent.execute(contextState, signal),
        opts.attributeExternalExecution,
      );

      let stopHookWarning: string | undefined;
      if (hookSystem && !signal?.aborted) {
        stopHookWarning = await this.runSubagentStopHookLoop(subagent, {
          agentId,
          agentType,
          resolvedMode,
          signal,
          attributeExternalExecution: opts.attributeExternalExecution,
        });
      }

      // Get the results
      const subagentRawText = subagent.getFinalText();
      const terminateMode = subagent.getTerminateMode();
      const finalText = appendStopHookBlockingCapWarning(
        toModelVisibleSubagentResult(subagentRawText, terminateMode),
        stopHookWarning,
      );
      const success = terminateMode === AgentTerminateMode.GOAL;
      const executionSummary = opts.externalExecutor
        ? undefined
        : subagent.getExecutionSummary();

      // Publish span outcome BEFORE side-effectful UI/registry calls — if
      // updateDisplay throws, the subagent's real terminal state must
      // still reach telemetry instead of being clobbered by the catch
      // branch's exception derivation. Review wenshao @ #4410.
      //
      // `resultSummaryPresent` checks the RAW subagent text (not finalText
      // with stop-hook warning) so a subagent that produced no result but
      // hit a stop-hook block doesn't false-positive as having a summary.
      // Matches the bgBody pattern. wenshao @ #4410.
      opts.recordSpanOutcome?.(
        deriveSubagentOutcomeMetadata({
          terminateMode,
          signalAborted: signal?.aborted ?? false,
          resultSummaryPresent: Boolean(
            subagentRawText && subagentRawText.length > 0,
          ),
        }),
      );

      if (signal?.aborted) {
        this.updateDisplay(
          {
            status: 'cancelled',
            terminateReason: 'Agent was cancelled by user',
            executionSummary,
          },
          updateOutput,
        );
      } else {
        this.updateDisplay(
          {
            status: success ? 'completed' : 'failed',
            terminateReason: terminateMode,
            result: finalText,
            executionSummary,
          },
          updateOutput,
        );
      }
      return stopHookWarning;
    } catch (error) {
      // Same ordering rule as the success path: publish first so any
      // downstream updateDisplay throw can't lose telemetry.
      opts.recordSpanOutcome?.(
        deriveSubagentExceptionMetadata(error, signal?.aborted ?? false),
      );
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      debugLogger.error(
        `[AgentTool] Error inside subagent background task: ${errorMessage}`,
      );
      this.updateDisplay(
        {
          status: 'failed',
          terminateReason: `Failed to run subagent: ${errorMessage}`,
        },
        updateOutput,
      );
      return undefined;
    }
  }

  /**
   * Failure ToolResult for a spawn blocked by an execute()-entry guard
   * (nesting depth limit, fork containment). Keeps the two guards' result
   * shape in lockstep.
   */
  private buildSpawnBlockedResult(
    llmContent: string,
    terminateReason: string,
  ): ToolResult {
    return {
      llmContent,
      // `error` marks the call failed in the scheduler, so tool-usage stats
      // record a failure — a blocked spawn must not count as a spawned
      // sub-agent (the scrollback summary derives its sub-agent count from
      // the AgentTool's success count). This deliberately routes the denial
      // through the scheduler's failure path (error-formatted model
      // response, failure-path hooks): a blocked spawn IS a failed tool call.
      // The failure path sends ONLY `error.message` to the model and the
      // scrollback (`llmContent` is discarded there), so the message must be
      // the full guidance text — the terse `terminateReason` would strip the
      // "do the task yourself instead" instruction and invite retry loops.
      error: { message: llmContent },
      returnDisplay: {
        type: 'task_execution' as const,
        subagentName:
          this.params.subagent_type ?? DEFAULT_BUILTIN_SUBAGENT_TYPE,
        taskDescription: this.params.description,
        taskPrompt: this.params.prompt,
        status: 'failed' as const,
        terminateReason,
      },
    };
  }

  async execute(
    signal?: AbortSignal,
    updateOutput?: (output: ToolResultDisplay) => void,
  ): Promise<ToolResult> {
    const executionBackendError = getExecutionBackendError(
      this.config,
      this.params,
      this.config.getAgentExecutionBackend?.(),
    );
    if (executionBackendError) {
      return this.buildSpawnBlockedResult(
        executionBackendError,
        executionBackendError,
      );
    }
    if (
      this.config.getShellExecutionSandbox?.() &&
      (this.params.isolation || this.params.working_dir || this.params.name)
    ) {
      const message =
        'Tool execution sandbox supports only same-workspace in-process agents; worktrees, working_dir and teammates are unavailable.';
      return {
        llmContent: message,
        returnDisplay: message,
        error: { message },
      };
    }
    const sessionWorkflowAgent =
      this.config.getSessionWorkflowPlanRevision?.() !== undefined;
    if (this.params.plan_mode_required === true) {
      if (
        !this.params.name ||
        this.params.name.trim() === '' ||
        isSubagentLikeExecutionContext()
      ) {
        const msg =
          'plan_mode_required can only be used when spawning a named teammate from the team leader.';
        return {
          llmContent: msg,
          returnDisplay: msg,
          error: { message: msg },
        };
      }
      if (!this.config.getTeamManager()) {
        const msg =
          'plan_mode_required requires an active team. Use TeamCreate first.';
        return {
          llmContent: msg,
          returnDisplay: msg,
          error: { message: msg },
        };
      }
    }

    if (this.params.read_only === true) {
      if (
        !this.params.name ||
        this.params.name.trim() === '' ||
        isSubagentLikeExecutionContext()
      ) {
        const msg =
          'read_only can only be used when spawning a named teammate from the team leader.';
        return {
          llmContent: msg,
          returnDisplay: msg,
          error: { message: msg },
        };
      }
      if (!this.config.getTeamManager()) {
        const msg = 'read_only requires an active team. Use TeamCreate first.';
        return {
          llmContent: msg,
          returnDisplay: msg,
          error: { message: msg },
        };
      }
    }

    // ─── Team routing ────────────────────────────────────
    // A name only means "spawn a teammate" while a team is active. Older
    // prompts may still pass it without a team; treat that as a normal
    // one-shot agent instead of failing the whole task.
    //
    // isTopLevelSession() restricts teammate spawning to the top-level
    // session. Nested sub-agents now carry the AgentTool, so without this a
    // sub-agent could pass `name` and reach executeTeammate, bypassing both
    // the v1 "teammates do not nest" rule and the depth guard below. A nested
    // sub-agent's `name` falls through to the normal path.
    if (this.params.name && !isTeammate() && isTopLevelSession()) {
      if (!this.config.getTeamManager()) {
        debugLogger.debug(
          `[AgentTool] Ignoring teammate name "${this.params.name}" because no team is active.`,
        );
      } else if (this.params.model !== undefined) {
        return this.buildSpawnBlockedResult(
          'Error: "model" is not supported for a named teammate.',
          'model is incompatible with a named teammate',
        );
      } else if (this.params.isolation !== undefined) {
        return this.buildSpawnBlockedResult(
          'Error: "isolation" cannot be used for a named teammate. Create a leader-owned worktree first, then pass it with "working_dir".',
          'isolation is incompatible with a named teammate',
        );
      } else if (this.params.run_in_background === false) {
        // Defense in depth behind validateToolParams: a hallucinated or
        // wildcard-list call must not spawn a teammate that the caller
        // believes is running inline.
        return this.buildSpawnBlockedResult(
          'Error: "run_in_background" cannot be false for a named teammate: teammates always run concurrently and report through team messaging. Omit "run_in_background" when spawning a teammate, or omit "name" and keep run_in_background: false to run a regular agent in the foreground and get its result inline.',
          'run_in_background: false is incompatible with a named teammate',
        );
      } else {
        return this.executeTeammate(this.params.name, signal, updateOutput);
      }
    } else if (this.params.name && !isTeammate()) {
      // Nested sub-agent passing `name`: the parameter is dropped and a
      // regular one-shot agent spawns at the next level. Log it — the
      // silent fall-through is otherwise invisible to operators debugging
      // why an expected teammate never appeared.
      debugLogger.debug(
        `[AgentTool] Ignoring teammate name "${this.params.name}" from a nested sub-agent; spawning a regular sub-agent instead.`,
      );
    }

    // ─── Spawn guards ─────────────────────────────────────────────
    // Authoritative runtime backstop for the shared spawn exclusion policy
    // (spawnBlockReason — the same predicate prepareTools() uses to hide the
    // AgentTool, so the two layers cannot drift). A well-behaved model never
    // reaches here, but wildcard/fallback tool lists and hallucinated calls
    // make the runtime check load-bearing: depth bounds nesting, teammates
    // do not nest in v1, and forks must never spawn (the fork contract is
    // context-sharing, not isolation — blocking ALL agent calls here, before
    // the fork branch below, subsumes the recursive-fork case). Teammate
    // spawns via `name` returned in the team-routing branch above, which
    // requires !isTeammate().
    const maxSubagentDepth = this.config.getMaxSubagentDepth();
    const spawnBlocked = spawnBlockReason(maxSubagentDepth);
    if (spawnBlocked !== null) {
      debugLogger.debug(
        `[AgentTool] Spawn blocked (${spawnBlocked}): childLevel=${childLaunchDepth() + 1} max=${maxSubagentDepth} type=${this.params.subagent_type ?? DEFAULT_BUILTIN_SUBAGENT_TYPE}`,
      );
      switch (spawnBlocked) {
        case 'depth':
          return this.buildSpawnBlockedResult(
            `Error: sub-agent nesting depth limit reached ` +
              `(max ${maxSubagentDepth} level${maxSubagentDepth === 1 ? '' : 's'}). ` +
              `Complete this task directly with your own tools instead of ` +
              `spawning another sub-agent.`,
            `Nesting depth limit reached (max ${maxSubagentDepth})`,
          );
        case 'teammate':
          return this.buildSpawnBlockedResult(
            'Error: Teammates cannot spawn sub-agents. Complete this task directly with your own tools, or coordinate through send_message.',
            'Sub-agent spawning is not allowed from a teammate context',
          );
        case 'fork':
          return this.buildSpawnBlockedResult(
            'Error: Cannot spawn sub-agents from within a fork. Please execute tasks directly.',
            'Sub-agent spawning is not allowed inside a fork',
          );
        default: {
          const exhaustive: never = spawnBlocked;
          throw new Error(`Unhandled spawn block reason: ${exhaustive}`);
        }
      }
    }

    // ── Isolation state hoisted to the outermost scope ────────────
    // The outer try/catch in this method is the last line of defence
    // against pre-execution failures (e.g. createApprovalModeOverride
    // throws). If `worktreeIsolation` and `cleanupWorktreeIsolation`
    // lived inside the try, the catch would have no way to reach them,
    // and a provisioned worktree would leak until the 30-day startup
    // sweep — review #4073 round 2.
    let executionEnvironment: ExecutionEnvironment | undefined;
    let executionDisposal: Promise<void> | undefined;
    let unregisterExecutionEnvironment: (() => void) | undefined;
    let removeExecutionAbortListener: (() => void) | undefined;
    const disposeExecutionEnvironment = (): Promise<void> => {
      removeExecutionAbortListener?.();
      removeExecutionAbortListener = undefined;
      executionDisposal ??= Promise.resolve().then(async () => {
        await executionEnvironment?.dispose();
        unregisterExecutionEnvironment?.();
      });
      return executionDisposal;
    };
    const bindExecutionAbort = (abortSignal?: AbortSignal): void => {
      removeExecutionAbortListener?.();
      removeExecutionAbortListener = undefined;
      if (!executionEnvironment || !abortSignal) return;
      const onAbort = () => {
        void disposeExecutionEnvironment().catch((error) => {
          debugLogger.warn(
            `[Agent] Container cleanup after cancellation failed: ${error}`,
          );
        });
      };
      if (abortSignal.aborted) {
        onAbort();
      } else {
        abortSignal.addEventListener('abort', onAbort, { once: true });
        removeExecutionAbortListener = () =>
          abortSignal.removeEventListener('abort', onAbort);
      }
    };
    let worktreeIsolation: {
      slug: string;
      path: string;
      branch: string;
      repoRoot: string;
      worktreeRoot?: string;
      /**
       * True when `path` is a caller-owned worktree supplied via
       * `working_dir` (not provisioned by this tool). Teardown is the
       * caller's responsibility, so `cleanupWorktreeIsolation` must NOT
       * remove or "preserve"-report it.
       */
      externallyManaged?: boolean;
    } | null = null;

    const cleanupWorktreeIsolation = async (): Promise<{
      preservedPath?: string;
      preservedBranch?: string;
    }> => {
      await disposeExecutionEnvironment();
      if (!worktreeIsolation) return {};
      const isolation = worktreeIsolation;
      // Null the closure var BEFORE doing any work so any concurrent
      // re-entry (e.g. the foreground-finally fallback firing in
      // parallel with the outer catch on a thrown rejection) sees no
      // isolation and bails. Without this, the second caller would
      // operate on a worktree directory the first caller has already
      // removed and `hasWorktreeChanges()` would fail-closed and
      // produce a bogus `[worktree preserved: <missing path>]` suffix.
      worktreeIsolation = null;
      // A caller-owned worktree (supplied via `working_dir`) is never
      // removed or preserved by this tool — its provider owns the
      // lifecycle. Rebind-only: skip all teardown. Every teardown call
      // site funnels through this helper, so this one guard covers them
      // all.
      if (isolation.externallyManaged) return {};
      const wtService = new GitWorktreeService(isolation.repoRoot, {
        worktreeRoot: isolation.worktreeRoot,
      });
      // The two checks have no data dependency on each other and each
      // spawns its own `git` invocation. Run them concurrently so
      // cleanup wall-clock on the common case is the slower of the two
      // instead of their sum.
      const [hasChanges, hasUnmerged] = await Promise.all([
        wtService.hasWorktreeChanges(isolation.path).catch((error) => {
          debugLogger.warn(
            `[Agent] hasWorktreeChanges failed for ${isolation.path}: ${error}`,
          );
          // Fail-closed: assume changes exist so we preserve.
          return true;
        }),
        wtService.hasUnmergedWorktreeCommits(isolation.slug).catch((error) => {
          debugLogger.warn(
            `[Agent] hasUnmergedWorktreeCommits failed for ${isolation.slug}: ${error}`,
          );
          // Fail-closed: assume uncovered work exists so we preserve.
          return true;
        }),
      ]);
      if (hasChanges || hasUnmerged) {
        debugLogger.info(
          `[Agent] Preserving isolation worktree ${isolation.path} ` +
            `(branch ${isolation.branch}, hasChanges=${hasChanges}, hasUnmerged=${hasUnmerged})`,
        );
        return {
          preservedPath: isolation.path,
          preservedBranch: isolation.branch,
        };
      }
      try {
        const result = await wtService.removeUserWorktree(isolation.slug, {
          deleteBranch: true,
          // Isolation worktrees are created named, so the slug ref is
          // provably theirs even if the agent switched branches.
          branchOwned: true,
        });
        if (!result.success) {
          // Removal itself failed (could not delete the directory). The
          // worktree is still on disk — do NOT silently drop it from
          // the user's view. Surface as preserved so they can recover.
          debugLogger.warn(
            `[Agent] Failed to remove ephemeral worktree ${isolation.path}: ${result.error}`,
          );
          return {
            preservedPath: isolation.path,
            preservedBranch: isolation.branch,
          };
        }
        if (result.branchPreserved) {
          // Status check said "clean" and the unmerged check said "fully
          // covered", but the safe-delete still refused — most likely a
          // race where commits landed between the checks and the delete.
          // Be loud rather than silently force-deleting.
          //
          // Critical: do NOT return `preservedPath` here. The worktree
          // *directory* is already gone (removeUserWorktree removes the
          // dir before attempting `git branch -d`). The branch alone is
          // what's preserved. Reporting the old path as preserved would
          // tell the parent model / user the worktree is recoverable at
          // a location that no longer exists.
          debugLogger.warn(
            `[Agent] Removed worktree directory ${isolation.path} but kept ` +
              `branch ${isolation.branch} (unmerged commits at delete time)`,
          );
          return {
            preservedBranch: isolation.branch,
          };
        }
        if (result.branchSkipped || result.keptBranch) {
          // A branch survived the removal (the checkout's own branch, or
          // a refused slug delete). Same shape as branchPreserved: the
          // directory is gone, only the branch survives.
          const kept = result.keptBranch ?? isolation.branch;
          debugLogger.warn(
            `[Agent] Removed worktree directory ${isolation.path} but kept ` +
              `branch ${kept} (checkout no longer on the slug branch)`,
          );
          return {
            preservedBranch: kept,
          };
        }
      } catch (error) {
        debugLogger.warn(
          `[Agent] Failed to remove ephemeral worktree ${isolation.path}: ${error}`,
        );
        return {
          preservedPath: isolation.path,
          preservedBranch: isolation.branch,
        };
      }
      return {};
    };

    const formatWorktreeSuffix = (info: {
      preservedPath?: string;
      preservedBranch?: string;
    }): string => {
      if (info.preservedPath) {
        return (
          `\n\n[worktree preserved: ${info.preservedPath} ` +
          `(branch ${info.preservedBranch ?? 'unknown'})]`
        );
      }
      if (info.preservedBranch) {
        // Worktree directory was removed but the branch was kept (race:
        // unmerged commits landed after the pre-checks passed). Tell
        // the user which branch holds the work so they can recover via
        // `git worktree add <new-path> <branch>` or by force-deleting
        // it if they really meant to discard.
        return (
          `\n\n[worktree directory removed; branch ${info.preservedBranch} ` +
          `preserved — recover with \`git worktree add <path> ${info.preservedBranch}\`]`
        );
      }
      return '';
    };
    const formatExecutionCleanupFailure = (error: unknown): string => {
      if (!executionEnvironment && !(error instanceof ExecutionCleanupError)) {
        return '';
      }
      const message = error instanceof Error ? error.message : String(error);
      return (
        `\n\n[Container cleanup failed: ${message}]` +
        formatWorktreeSuffix(
          worktreeIsolation && !worktreeIsolation.externallyManaged
            ? {
                preservedPath: worktreeIsolation.path,
                preservedBranch: worktreeIsolation.branch,
              }
            : {},
        )
      );
    };
    const cleanupAfterExecution = async (): Promise<string> => {
      try {
        return formatWorktreeSuffix(await cleanupWorktreeIsolation());
      } catch (error) {
        if (!executionEnvironment) throw error;
        return (
          formatExecutionCleanupFailure(error) +
          '\nThe agent result is preserved. Do not automatically rerun the task; container resources may still require cleanup.'
        );
      }
    };

    // Hoisted so the outer catch can restore parent PermissionManager
    // state when an exception lands between `createApprovalModeOverride`
    // and the fg / bg / fork inner finallys (e.g. worktree provisioning
    // or `createAgentHeadless` throw). Assigned only after the override
    // is created; stays a no-op for any earlier failure.
    let restoreParentPM: () => void = () => {};
    let backgroundSlotReservation: BackgroundSlotReservation | undefined;
    let backgroundSlotReservationConsumed = false;
    // A background fix's attempt, opened before the agent registers: every
    // way out before that ends it, as the slot reservation is released.
    let backgroundFix: BackgroundFix | undefined;
    let backgroundFixAttached = false;
    // Concrete model ID the sub-agent will run with, resolved from its model
    // selector once subagentConfig is loaded. Used to enforce per-model
    // concurrency caps (agents.maxParallelAgentsByModel) on both the
    // background and the top-level foreground launch paths.
    let subagentModelId: string | undefined;
    let subagentRuntimeAuthOverrides: AuthOverrides | undefined;
    const releaseBackgroundSlotReservation = () => {
      if (backgroundSlotReservation && !backgroundSlotReservationConsumed) {
        this.config
          .getBackgroundTaskRegistry()
          .releaseBackgroundSlot(backgroundSlotReservation);
        backgroundSlotReservation = undefined;
      }
      if (backgroundFix && !backgroundFixAttached) {
        void backgroundFix.abandon();
        backgroundFix = undefined;
      }
    };

    try {
      // Forking is explicit: `subagent_type: "fork"` selects a fork. Any other
      // value — or an omitted subagent_type — resolves to a regular subagent
      // (general-purpose by default). Its execution mode is decided separately
      // below; a fork is opt-in, never the default.
      const requestedType = this.params.subagent_type;
      const isForkRequested =
        requestedType?.toLowerCase() === FORK_SUBAGENT_TYPE;
      if (isForkRequested && !isTopLevelSession()) {
        debugLogger.debug(
          '[AgentTool] Fork request rejected because forks do not nest.',
        );
        return this.buildSpawnBlockedResult(
          'Error: subagent_type "fork" is not supported from within a sub-agent. Complete this task directly with your own tools instead of requesting a nested fork.',
          'Nested forks are not supported',
        );
      }
      if (this.params.run_in_background === true && !isTopLevelSession()) {
        debugLogger.debug(
          '[AgentTool] Explicit background request rejected because background agents do not nest.',
        );
        return this.buildSpawnBlockedResult(
          'Error: run_in_background: true is not supported from within a sub-agent. Run this agent in the foreground by omitting run_in_background or setting it to false.',
          'Background execution is not supported from a nested sub-agent',
        );
      }
      const isFork = isForkRequested;
      const parentRequest = isFork
        ? this.config.getLlmClient()?.getChat().getDispatchedRequest?.()
        : undefined;
      if (isFork) {
        debugLogger.debug(
          `[AgentTool] Fork request accepted with inherited context (${
            this.config.isInteractive() ? 'interactive' : 'headless'
          }).`,
        );
      }
      const effectiveSubagentType = requestedType
        ? requestedType
        : DEFAULT_BUILTIN_SUBAGENT_TYPE;
      let subagentConfig: SubagentConfig;

      if (isFork) {
        subagentConfig = FORK_AGENT;
      } else {
        const loadedConfig = await this.subagentManager.loadSubagent(
          effectiveSubagentType,
        );
        if (!loadedConfig) {
          // loadSubagent() reads from disk, so reaching this point means the
          // agent genuinely doesn't exist (validation no longer rejects on a
          // stale cache miss). List what is available to help correct typos.
          let notFoundMessage = `Subagent "${effectiveSubagentType}" not found`;
          try {
            const available = await this.subagentManager.listSubagents();
            if (available.length > 0) {
              notFoundMessage += `. Available subagents: ${available
                .map((s) => s.name)
                .join(', ')}`;
            }
          } catch {
            // Listing is best-effort; the bare message is still actionable.
          }
          return this.buildSpawnBlockedResult(notFoundMessage, notFoundMessage);
        }
        subagentConfig = loadedConfig;
      }
      this.executionBackend = resolveAgentExecutionBackend(
        this.config,
        subagentConfig,
      );
      const backendError = getExecutionBackendError(
        this.config,
        this.params,
        this.executionBackend,
      );
      if (backendError) throw new Error(backendError);
      if (this.executionBackend === 'container') {
        const unsupported = [
          ['external executor', subagentConfig.executor],
          ['MCP servers', subagentConfig.mcpServers],
          ['agent hooks', subagentConfig.hooks],
        ].filter(([, value]) => value !== undefined);
        if (unsupported.length > 0) {
          throw new Error(
            `Container execution does not support ${unsupported.map(([name]) => name).join(', ')}.`,
          );
        }
      }
      const model = this.subagentManager.resolveModelGrade(
        this.params.model,
        subagentConfig,
      );
      if (model !== undefined && model !== subagentConfig.model) {
        subagentConfig = { ...subagentConfig, model };
      }
      // Headless forks always use the background registry, even when
      // run_in_background is false. Forks are detached by definition, and a
      // short-lived non-interactive process must hold open until the inherited
      // work completes. Otherwise, an explicit tool parameter wins. An
      // agent-level background flag retains its existing meaning, and safe
      // ordinary one-shot launches use agents.defaultBackground (default true).
      //
      // Background delegation is top-level-only in v1. A nested launcher would
      // be handed a completion contract it cannot honor — the success guidance
      // names send_message and task_stop (both excluded from sub-agent
      // toolsets), and
      // BackgroundTaskRegistry's single session-level notification callback
      // would inject the child's completion into the top-level conversation
      // while the launcher (typically finished by then) never hears back.
      // Implicit background requests downgrade to an awaited foreground run
      // instead of orphaning the child's results. The runtime spawn guard
      // above rejects an explicit run_in_background: true request.
      //
      // This decision is the source of truth for client classification. Its
      // resolved value is projected onto the task display so clients do not
      // have to replicate rules that depend on loaded subagent configuration.
      // The desktop client (forked out of this repo with OpenWork and no
      // longer vendored here) does not receive this projection and replicates
      // the rule in its own copy — keep the fork informed if this rule
      // changes. That replica cannot honor agents.defaultBackground without
      // receiving the setting. The web-shell fallback in toolClassification.ts
      // covers every frame lacking executionMode (including blocked-spawn result
      // frames and pre-feature recordings) and must stay frozen at the legacy
      // rule, so it may classify a foreground launch as background when the
      // setting is false.
      const backgroundRequested =
        isFork && !this.config.isInteractive()
          ? true
          : (this.params.run_in_background ??
            subagentConfig.background ??
            (!isForkRequested &&
              this.params.working_dir === undefined &&
              // A `name` passed without an active team falls through to a regular
              // one-shot agent above; keep it foreground so legacy UI fallbacks
              // (which exclude `name`) stay consistent with core dispatch.
              this.params.name === undefined &&
              this.config.getAgentsSettings().defaultBackground !== false));
      const shouldRunInBackground = backgroundRequested && isTopLevelSession();

      // The fix agent of a watch whose fixes run unattended may: the launch
      // opens its attempt below, once the grant is checked (Section 6.14 of
      // the /autofix-pr design).
      const backgroundFixRequested =
        this.params.working_dir !== undefined &&
        shouldRunInBackground &&
        this.params.run_in_background === true &&
        mayRunFixInBackground(this.config, this.params);
      if (
        this.params.working_dir !== undefined &&
        shouldRunInBackground &&
        !backgroundFixRequested
      ) {
        // A caller-owned worktree has no lifecycle coupling to a backgrounded
        // agent — the caller could reap the worktree while the detached agent
        // is still running in it. validateToolParams rejects an explicit
        // run_in_background up front; this covers the other route into the
        // background: a subagent config with `background: true`. Guarding on
        // the resolved shouldRunInBackground catches both and avoids
        // over-rejecting a nested call that downgrades to the foreground.
        // Like the other spawn guards, this returns before any display
        // update: a never-running launch must not emit a running frame whose
        // authoritative executionMode ('background') contradicts the blocked
        // result frame, which carries no executionMode and therefore falls
        // back to the frozen legacy heuristic (background when the args carry
        // explicit run_in_background: true — a named launch that falls through
        // without an active team — otherwise foreground for a working_dir-bearing
        // call).
        return this.buildSpawnBlockedResult(
          'Error: "working_dir" cannot be used with a background agent — the caller owns the worktree and could remove it while the detached agent is still running there. Run this agent in the foreground, or drop "working_dir".',
          'working_dir is incompatible with a background agent',
        );
      }

      this.currentDisplay = {
        type: 'task_execution' as const,
        subagentName: subagentConfig.name,
        taskDescription: this.params.description,
        taskPrompt: this.params.prompt,
        executionMode: shouldRunInBackground ? 'background' : 'foreground',
        subagentSessionReady: false,
        status: 'running' as const,
        subagentColor: subagentConfig.color,
      };
      if (shouldRunInBackground) this.setupEventListeners(updateOutput);
      updateOutput?.(this.currentDisplay);

      const backgroundOwnerId = getCurrentAgentId();
      if (backgroundRequested && !shouldRunInBackground) {
        debugLogger.debug(
          `[AgentTool] Background request downgraded to a foreground run for a nested sub-agent (type=${subagentConfig.name}).`,
        );
      }

      if (shouldRunInBackground) {
        if (subagentConfig.executor === undefined) {
          // Resolve the concrete model the sub-agent (or fork) will run with so the
          // registry can apply a per-model cap. `subagentConfig.model` is a
          // selector (omitted/"inherit"/"fast"/modelId/authType:modelId);
          // resolveSubagentModel maps it to the actual model ID, falling back to
          // the parent's current model when the sub-agent inherits (forks always
          // inherit, since FORK_AGENT has no model selector).
          const resolvedSubagentModel = parentRequest
            ? undefined
            : this.resolveSubagentModel(subagentConfig.model);
          subagentModelId = resolvedSubagentModel?.modelId;
          subagentModelId ??= parentRequest?.model ?? this.config.getModel();
          const parentContentGeneratorConfig =
            parentRequest?.runtimeView?.contentGeneratorConfig ??
            this.config.getContentGeneratorConfig();
          const authType =
            resolvedSubagentModel?.authType ??
            parentContentGeneratorConfig.authType;
          subagentRuntimeAuthOverrides = authType
            ? {
                authType,
                ...(authType === parentContentGeneratorConfig.authType
                  ? { baseUrl: parentContentGeneratorConfig.baseUrl }
                  : {}),
              }
            : undefined;
        }
        const registry = this.config.getBackgroundTaskRegistry();
        backgroundSlotReservation = registry.tryReserveBackgroundSlot(
          subagentModelId,
          backgroundOwnerId,
        );
        if (!backgroundSlotReservation) {
          const queueText = this.formatSlotQueueText(registry.getQueuedCount());
          this.updateDisplay(
            {
              status: 'running',
              terminateReason: `Waiting for a sub-agent slot (${queueText}).`,
            },
            updateOutput,
          );
          backgroundSlotReservation = await registry.waitForBackgroundSlot(
            signal,
            subagentModelId,
            backgroundOwnerId,
          );
        }
        this.updateDisplay(
          {
            status: 'running',
            terminateReason: undefined,
          },
          updateOutput,
        );
      } else if (
        !isFork &&
        isTopLevelSession() &&
        subagentConfig.executor === undefined
      ) {
        // Foreground top-level sub-agents previously bypassed the per-model
        // concurrency cap entirely: the cap lived only in the background
        // reservation path, so a skill (e.g. /batch) or any single message
        // issuing multiple Agent calls could fan out N concurrent foreground
        // agents on a low-capacity model and exhaust its VRAM. Reserve a
        // per-model slot here so `agents.maxParallelAgentsByModel` bounds
        // foreground launches too. The claim is a foreground claim: it counts
        // toward the model's cap (shared with background launches) but is
        // excluded from the global background budget and owner-scoped
        // notifications, so a synchronous foreground run never consumes
        // background capacity nor blocks behind background agents on other
        // models. Released by the existing foreground `finally` / outer
        // `catch` via releaseBackgroundSlotReservation(). Gated on a
        // configured per-model cap so uncapped models keep their current
        // behavior, and on top-level launches so a nested agent never waits
        // on a slot its own parent holds. Interactive forks are excluded:
        // their detached body returns a placeholder with no release site on
        // this path, so capping them would leak the slot.
        subagentModelId =
          this.resolveSubagentModel(subagentConfig.model)?.modelId ??
          this.config.getModel();
        const fgRegistry = this.config.getBackgroundTaskRegistry();
        const perModelCap = fgRegistry.resolvePerModelCap(subagentModelId);
        if (perModelCap !== undefined) {
          backgroundSlotReservation = fgRegistry.tryReserveForegroundModelSlot(
            subagentModelId,
            backgroundOwnerId,
          );
          if (!backgroundSlotReservation) {
            const claimed =
              fgRegistry.getClaimedModelSlotCount(subagentModelId);
            const aheadText = this.formatSlotQueueText(
              fgRegistry.getForegroundQueuedCount(),
            );
            debugLogger.debug(
              `[AgentTool] Foreground launch queued behind per-model cap ` +
                `on ${subagentModelId} (cap=${perModelCap}, ` +
                `claimed=${claimed}, ${aheadText}).`,
            );
            this.updateDisplay(
              {
                status: 'running' as const,
                terminateReason: `Waiting for a model slot (${claimed}/${perModelCap} in use, ${aheadText}).`,
              },
              updateOutput,
            );
            try {
              backgroundSlotReservation =
                await fgRegistry.waitForForegroundModelSlot(
                  signal,
                  subagentModelId,
                  backgroundOwnerId,
                );
            } catch (waitError) {
              if (
                waitError instanceof Error &&
                waitError.message === FOREGROUND_MODEL_SLOT_WAIT_CANCELLED
              ) {
                // The user cancelled while the foreground launch was queued.
                // Report a clean cancellation, not a background-subsystem
                // failure, so the model does not retry it.
                this.updateDisplay(
                  { status: 'cancelled' as const, terminateReason: undefined },
                  updateOutput,
                );
                return {
                  llmContent: FOREGROUND_MODEL_SLOT_WAIT_CANCELLED,
                  returnDisplay: {
                    ...this.currentDisplay!,
                    status: 'cancelled' as const,
                  },
                };
              }
              throw waitError;
            }
            this.updateDisplay(
              { status: 'running' as const, terminateReason: undefined },
              updateOutput,
            );
          }
        }
      }

      // ── Optional worktree isolation (Phase 1: provision) ──────────
      // Provision the worktree BEFORE creating the agent Config so the
      // override below can rebind `getTargetDir()` to the worktree path
      // before the subagent's tools are registered. Without this,
      // tools that resolve relative paths via `config.getTargetDir()`
      // (Shell default cwd, Edit/Write/Read workspace checks, Glob /
      // Grep / Ls roots) would silently operate on the parent project
      // tree and the cleanup helper would then see a "clean" worktree
      // and remove it — destroying any evidence of the leak.
      const failWorktreeProvisioning = (reason: string): ToolResult => {
        releaseBackgroundSlotReservation();
        debugLogger.warn(`[Agent] worktree isolation failed: ${reason}`);
        this.currentDisplay = {
          ...this.currentDisplay!,
          status: 'failed' as const,
          terminateReason: reason,
        };
        return {
          llmContent: reason,
          // `error` marks the call failed in the scheduler (see
          // buildSpawnBlockedResult): a launch that never ran must not
          // count as a successful agent call. The failure path forwards
          // only `error.message` to the model, so it carries the full
          // provisioning reason.
          error: { message: reason },
          returnDisplay: this.currentDisplay,
        };
      };

      // An agent in the session's own directory, after a `/cd` into the
      // worktree of a background fix, would work beside it too — or beside
      // a dropped one's stopped agent, which it waits for first.
      if (this.params.working_dir === undefined) {
        await settleBackgroundFix({ within: this.config.getTargetDir() });
      }
      if (
        this.params.working_dir === undefined &&
        backgroundFixHolding(this.config.getTargetDir(), getCurrentAgentId())
      ) {
        return failWorktreeProvisioning(
          `Error: a background fix agent of /autofix-pr is working in ${this.config.getTargetDir()}; its round goes on when it ends.`,
        );
      }
      if (this.params.working_dir !== undefined) {
        // Pin the sub-agent to a caller-owned, pre-existing worktree
        // instead of provisioning a fresh one. The rebind block below
        // (guarded by `worktreeIsolation`) points every cwd surface at
        // this path; `externallyManaged` tells the cleanup helper to
        // leave the directory alone.
        const resolved = await resolveExternalWorktreeDir(
          this.config,
          this.params.working_dir,
        );
        if ('error' in resolved) {
          return failWorktreeProvisioning(resolved.error);
        }
        // A background fix agent works there now, or its round has yet to go
        // on: no other agent may work beside it, in either mode — but one
        // that agent starts is its own. One that is late is over, once its
        // agent settled.
        await settleBackgroundFix({ worktree: resolved.path });
        if (backgroundFixHolding(resolved.path, getCurrentAgentId())) {
          return failWorktreeProvisioning(
            `Error: a background fix agent of /autofix-pr is working in ${resolved.path}; its round goes on when it ends.`,
          );
        }
        worktreeIsolation = {
          slug: resolved.slug,
          path: resolved.path,
          branch: resolved.branch,
          repoRoot: resolved.repoRoot,
          externallyManaged: true,
        };
      } else if (this.params.isolation === 'worktree') {
        const cwd = this.config.getTargetDir();
        let worktreeRoot: string;
        try {
          worktreeRoot = parseWorktreeRoot(
            this.config.getWorktreeRoot?.(),
          ).normalized;
        } catch (error) {
          return failWorktreeProvisioning(
            `Failed to set up worktree isolation: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
        if (isPathInsideWorktreeRoot(cwd, DEFAULT_WORKTREE_ROOT)) {
          return failWorktreeProvisioning(
            `Failed to set up worktree isolation: parent is already inside ` +
              `a worktree (${cwd}). Nested isolation worktrees are not ` +
              `supported — the model's inherited paths would still reference ` +
              `the outer worktree.`,
          );
        }
        const probe = new GitWorktreeService(cwd, { worktreeRoot });
        const gitCheck = await probe.checkGitAvailable();
        if (!gitCheck.available) {
          return failWorktreeProvisioning(
            `Failed to set up worktree isolation: ${gitCheck.error ?? 'git is not available'}`,
          );
        }
        if (!(await probe.isGitRepository())) {
          return failWorktreeProvisioning(
            `Failed to set up worktree isolation: ${cwd} is not a git repository.`,
          );
        }
        const projectRoot = (await probe.getRepoTopLevel()) ?? cwd;
        if (
          (await probe.isLinkedWorktree?.()) ||
          isPathInsideWorktreeRoot(cwd, worktreeRoot, projectRoot)
        ) {
          return failWorktreeProvisioning(
            `Failed to set up worktree isolation: parent is already inside ` +
              `a worktree (${cwd}). Nested isolation worktrees are not ` +
              `supported — the model's inherited paths would still reference ` +
              `the outer worktree.`,
          );
        }
        const wtService =
          projectRoot === cwd
            ? probe
            : new GitWorktreeService(projectRoot, { worktreeRoot });

        // Refuse isolation when the parent has uncommitted changes.
        // `git worktree add -b <branch> <path> <base>` checks out the
        // base branch's tip — uncommitted edits in the parent's
        // working tree do NOT propagate to the new worktree. A common
        // workflow ("edit some code, then ask a review/test agent to
        // look at it") would silently run the subagent against the
        // pre-edit HEAD and return results that look authoritative.
        // Refusing forces the user to commit / stash first; the
        // alternative (overlaying dirty state à la Arena) is
        // out of scope for Phase B.
        let parentDirty = false;
        try {
          parentDirty = await wtService.hasWorktreeChanges(projectRoot);
        } catch (error) {
          debugLogger.warn(
            `[Agent] hasWorktreeChanges failed at ${projectRoot}: ${error}`,
          );
          // Fail-closed: assume dirty so we refuse rather than
          // silently launch a subagent against a possibly-stale tree.
          parentDirty = true;
        }
        if (parentDirty) {
          return failWorktreeProvisioning(
            `Failed to set up worktree isolation: parent working tree at ` +
              `${projectRoot} has uncommitted changes that would not ` +
              `propagate into the isolated worktree. The subagent would ` +
              `see the prior HEAD instead of your current state. Commit ` +
              `or stash the changes, then call the agent again.`,
          );
        }

        const slug = generateAgentWorktreeSlug();
        // Anchor the isolation worktree to the parent's currently
        // checked-out branch. Without an explicit base,
        // `createUserWorktree` falls back to whichever branch the main
        // working tree happens to be on — which silently becomes `main`
        // when the user invoked the agent from a feature branch, from
        // inside another user worktree, or from a detached HEAD set up
        // by the test harness. The subagent would then see the wrong
        // code and produce diffs against an unrelated baseline.
        let parentBranch: string | undefined;
        try {
          parentBranch = await wtService.getCurrentBranch();
        } catch (error) {
          // Best-effort: leave undefined so createUserWorktree's own
          // fallback runs. A debug log lets operators see when we hit
          // the fallback path.
          debugLogger.warn(
            `[Agent] getCurrentBranch failed at ${projectRoot}: ${error}`,
          );
        }
        const created = await wtService.createUserWorktree(slug, parentBranch, {
          symlinkDirectories: this.config.getWorktreeSymlinkDirectories(),
        });
        if (!created.success || !created.worktree) {
          return failWorktreeProvisioning(
            `Failed to create isolation worktree: ${created.error ?? 'unknown error'}`,
          );
        }
        worktreeIsolation = {
          slug,
          path: created.worktree.path,
          branch: created.worktree.branch,
          repoRoot: projectRoot,
          worktreeRoot,
        };

        // Tag the isolation worktree with the parent session id for
        // consistency with `enter_worktree` (ownership-aware
        // `exit_worktree` refuses to drop worktrees from other
        // sessions). Best-effort.
        try {
          await writeWorktreeSessionMarker(
            created.worktree.path,
            this.config.getSessionId(),
          );
        } catch (error) {
          debugLogger.warn(
            `[Agent] failed to write session marker at ${created.worktree.path}: ${error}`,
          );
        }
      }

      // Resolve the subagent's permission mode before creating it
      const isCodex = subagentConfig.executor?.kind === 'codex';
      // An agent a granted fix agent starts takes the session's own mode:
      // the grant is that agent's, not one for whatever it launches.
      const parentApprovalMode =
        isCodex || isUnattendedFixConfig(this.config)
          ? this.config.getSessionApprovalMode()
          : this.config.getApprovalMode();
      // The fix agent of a watch whose user let its commands run without
      // asking (`autofix_pr` `unattended`), its watch checked again now: a
      // general-purpose agent the session itself starts in that worktree,
      // never one a subagent starts. Plan mode stays plan mode.
      const unattendedFixes =
        !isCodex &&
        worktreeIsolation?.externallyManaged === true &&
        this.params.subagent_type?.toLowerCase() === 'general-purpose' &&
        // The built-in one: a project's or user's definition of that name may
        // run another executor, which no deny rule of this session reaches.
        subagentConfig.isBuiltin === true &&
        !subagentConfig.executor &&
        getCurrentAgentId() === null &&
        parentApprovalMode !== ApprovalMode.PLAN &&
        this.config.isTrustedFolder() &&
        (await hasUnattendedFixGrant(
          this.config.getSessionId(),
          worktreeIsolation.path,
          signal ?? new AbortController().signal,
        ));
      if (backgroundFixRequested) {
        // Never in the background without the grant: a background agent
        // cannot ask, and the round runs a fix that asks in the foreground.
        if (!unattendedFixes) {
          return failWorktreeProvisioning(
            'Error: this fix no longer runs without asking (the watch changed, the session is in plan mode or an untrusted folder, the general-purpose agent here is not the built-in one, or an agent rather than the session started it): run it in the foreground, without "run_in_background".',
          );
        }
        try {
          backgroundFix = await openBackgroundFix(
            this.config.getSessionId(),
            worktreeIsolation!.path,
            signal ?? new AbortController().signal,
          );
        } catch (error) {
          return failWorktreeProvisioning(
            `Error: the background fix cannot start: ${error instanceof Error ? error.message : String(error)}.`,
          );
        }
      }
      // Codex has no Qwen classifier: native writes need an explicit grant,
      // not an intermediate subagent's implicit auto-edit or fork yolo mode.
      const ungrantedMode = resolveSubagentApprovalMode(
        isCodex && parentApprovalMode === ApprovalMode.AUTO
          ? ApprovalMode.DEFAULT
          : parentApprovalMode,
        subagentConfig.approvalMode ??
          (isCodex ? parentApprovalMode : undefined),
        this.config.isTrustedFolder(),
      );
      const resolvedMode = unattendedFixes
        ? PermissionMode.Yolo
        : ungrantedMode;
      const resolvedApprovalMode = permissionModeToApprovalMode(resolvedMode);
      // ALWAYS produce a child Config via an overlay, even when the
      // approval mode is identical to the parent. Subagents must run
      // against an isolated FileReadCache so a parent's prior_read
      // entries cannot satisfy enforcement on a path the subagent's
      // transcript never contained — see the per-Config own-property
      // machinery in `Config.getFileReadCache()`. Reusing
      // `this.config` directly here would short-circuit that
      // isolation for the same-mode path, which is the common case.
      //
      // The override also rebuilds its own tool registry so core
      // tools (`EditTool` / `WriteFileTool` / `ReadFileTool`) are
      // bound to the override Config rather than the parent. Without
      // that rebuild, the parent's cached tool instances continue to
      // resolve `this.config` to the parent, reaching the parent's
      // FileReadCache rather than the subagent's. See
      // `createApprovalModeOverride` above for details.
      const worktreeConfig = worktreeIsolation
        ? deriveWorktreeConfig(this.config, worktreeIsolation.path, {
            customIgnoreFiles:
              this.config.getFileFilteringOptions().customIgnoreFiles,
          })
        : this.config;
      if (worktreeIsolation) {
        // The approval wrapper built below forwards revision mutations
        // to its base; this wrapper must keep them flowing to the root
        // Config (see installSessionWorkflowRevisionWriteThrough).
        installSessionWorkflowRevisionWriteThrough(worktreeConfig, this.config);
      }
      let executionConfig = worktreeConfig;
      if (this.executionBackend === 'container') {
        executionConfig = deriveWorktreeConfig(
          worktreeConfig,
          await realpath(worktreeConfig.getWorkingDir()),
          {
            customIgnoreFiles:
              this.config.getFileFilteringOptions().customIgnoreFiles,
            inheritAgentToolSettlement: true,
          },
        );
        installSessionWorkflowRevisionWriteThrough(
          executionConfig,
          worktreeConfig,
        );
        const pendingEnvironment =
          this.config.getExecutionEnvironmentFactory()!(
            executionConfig,
            signal ?? new AbortController().signal,
          );
        unregisterExecutionEnvironment =
          this.config.registerExecutionEnvironment?.(pendingEnvironment);
        try {
          executionEnvironment = await pendingEnvironment;
        } catch (error) {
          if (!(error instanceof ExecutionCleanupError))
            unregisterExecutionEnvironment?.();
          throw error;
        }
        bindExecutionAbort(signal);
        signal?.throwIfAborted();
        executionConfig = deriveConfig(executionConfig, {
          getExecutionEnvironment: () => executionEnvironment,
          getExecutionEnvironmentFactory: () => undefined,
          getDisableAllHooks: () => true,
          getHookSystem: () => undefined,
        });
        installSessionWorkflowRevisionWriteThrough(
          executionConfig,
          worktreeConfig,
        );
      }
      const { config: agentConfig, cleanup } = await createApprovalModeOverride(
        executionConfig,
        resolvedApprovalMode,
        { externalExecutor: subagentConfig.executor !== undefined },
      );
      restoreParentPM = cleanup;
      if (unattendedFixes) markUnattendedFixConfig(agentConfig);

      // Date.now() alone collides when two parallel background agents of the
      // same type land in the same ms; the registry is keyed by agentId.
      const agentIdSuffix = this.callId ?? randomUUID().slice(0, 8);
      const launchDepth = childLaunchDepth();
      const hookOpts = {
        agentId: `${subagentConfig.name}-${agentIdSuffix}`,
        // Resolved config name, not the raw requested type. Hooks, spans, task
        // rows, and the meta sidecar all read this field.
        agentType: subagentConfig.name,
        resolvedMode,
        externalExecutor: subagentConfig.executor !== undefined,
        signal,
        updateOutput,
      };
      const launchSessionId = this.config.getSessionId();
      const rootPromptId =
        getAgentLaunchPromptId(launchSessionId) ??
        (isTopLevelSession()
          ? getToolApiOwnerPromptId(launchSessionId)
          : undefined);
      const runInLaunchContext = <T>(
        run: () => Promise<T>,
        depth?: number,
      ): Promise<T> =>
        runWithAgentLaunchPromptId(launchSessionId, rootPromptId, () =>
          runWithAgentContext(hookOpts.agentId, run, depth),
        );

      const shouldBubble = Boolean(
        shouldRunInBackground &&
          subagentConfig.approvalMode === BUBBLE_APPROVAL_MODE &&
          this.config.isInteractive(),
      );
      if (shouldRunInBackground) {
        stampBackgroundPromptPolicy(agentConfig, shouldBubble);
      }

      // Background agents need a dedicated emitter so their transcript never
      // receives events from concurrent agents using the parent tool emitter.
      // Choose it before construction so every launch creates exactly one
      // runtime; the old background branch constructed a second runtime and
      // leaked the first one.
      const backgroundEventEmitter = shouldRunInBackground
        ? new AgentEventEmitter()
        : undefined;

      // Create the subagent. Fork bypasses SubagentManager because its runtime
      // configs are synthesized from the parent's cache-safe params.
      let subagent: SubagentExecutor;
      let taskPrompt: string;
      let initialMessages: Content[] | undefined;
      let toolConfig: ToolConfig | undefined;

      // Per-spawn cleanup the subagent manager returns. The caller MUST
      // invoke this in the same `finally` block that wraps `execute()` —
      // see SubagentManager.createAgentHeadless's JSDoc for the leak
      // scenarios it covers (ephemeral HookRegistry entries, force-rebuilt
      // ToolRegistry owning per-agent MCP child processes / sockets).
      // Fork subagents share the parent's lifecycle and need no per-spawn
      // dispose, so this stays undefined on the fork path.
      let subagentDispose: (() => Promise<void>) | undefined;
      if (isFork) {
        const fork = await this.createForkSubagent(
          agentConfig,
          backgroundEventEmitter,
          hookOpts.agentId,
          parentRequest,
        );
        subagent = fork.subagent;
        taskPrompt = fork.taskPrompt;
        initialMessages = fork.initialMessages;
        toolConfig = fork.toolConfig;
      } else {
        const result = await this.subagentManager.createAgentHeadless(
          subagentConfig,
          agentConfig,
          {
            eventEmitter: backgroundEventEmitter ?? this.eventEmitter,
            taskName: this.params.description,
            subagentId: hookOpts.agentId,
            ...(shouldRunInBackground && subagentModelId
              ? { modelConfigOverrides: { model: subagentModelId } }
              : {}),
            ...(shouldRunInBackground && subagentRuntimeAuthOverrides
              ? { runtimeAuthOverrides: subagentRuntimeAuthOverrides }
              : {}),
          },
        );
        subagent = result.subagent;
        subagentDispose = result.dispose;
        taskPrompt = this.params.prompt;
      }
      const runtimeEventEmitter =
        subagent.getCore().getEventEmitter?.() ?? this.eventEmitter;
      if (!shouldRunInBackground) {
        this.setupEventListeners(
          updateOutput,
          sessionWorkflowAgent,
          runtimeEventEmitter,
        );
      }

      // ── Optional worktree isolation (Phase 3: notice to prompt) ───
      // Prepend a notice to the task prompt telling the subagent it is
      // operating in an isolated worktree. The mechanical isolation
      // above guarantees correctness; the notice reduces user-visible
      // surprises when the model summarises file paths.
      //
      // "parent cwd" is the parent agent's actual `getTargetDir()` —
      // the directory the inherited conversation context speaks from.
      // Using the repo top-level here would mistranslate paths the
      // parent referenced as `./packages/core/foo` when the parent
      // was running from `packages/core/`. Round-5 review caught this:
      // the model's mental map is the parent's cwd, not the repo root.
      if (worktreeIsolation) {
        // A caller-owned worktree (working_dir) is the code the agent was asked
        // to work on, not a provisioned copy of the parent's tree, so it gets a
        // narrower notice. The isolation notice's "translate the parent's
        // paths" / "re-read what the parent changed" guidance would contradict
        // the caller's own instructions (e.g. /review tells its agents not to
        // `cd` or prefix absolute paths).
        const notice = worktreeIsolation.externallyManaged
          ? buildPinnedWorktreeNotice(worktreeIsolation.path)
          : buildWorktreeNotice(
              this.config.getTargetDir(),
              worktreeIsolation.path,
            );
        taskPrompt = `${notice}\n\n${taskPrompt}`;
      }

      const contextState = new ContextState();
      contextState.set('task_prompt', taskPrompt);
      // Always set hook_context so ${hook_context} in systemPrompt does not
      // throw when no hook is configured or the hook returns no additional context.
      contextState.set('hook_context', '');

      // ── Background (async) execution path ──────────────────────
      if (executionEnvironment) {
        signal?.throwIfAborted();
        if (!this.config.getExecutionEnvironmentFactory()) {
          throw new Error('Session shut down during container setup.');
        }
      }
      if (shouldRunInBackground) {
        // Fire SubagentStart hook before background launch
        const hookSystem = executionEnvironment
          ? undefined
          : this.config.getHookSystem();
        let subagentStartHookCompleted = false;
        if (hookSystem) {
          try {
            const startHookOutput = await hookSystem.fireSubagentStartEvent(
              hookOpts.agentId,
              hookOpts.agentType,
              resolvedMode,
              signal,
            );
            const additionalContext = startHookOutput?.getAdditionalContext();
            if (additionalContext) {
              contextState.set('hook_context', additionalContext);
            }
            subagentStartHookCompleted = true;
          } catch (hookError) {
            debugLogger.warn(
              `[Agent] SubagentStart hook failed, continuing execution: ${hookError}`,
            );
          }
        }

        // Create an independent AbortController — background agents
        // survive ESC cancellation of the parent's current turn.
        const bgAbortController = new AbortController();
        bindExecutionAbort(bgAbortController.signal);

        // Background agents have no inline UI, so a tool call that still needs
        // confirmation is by default auto-denied rather than auto-approved
        // (YOLO). PermissionRequest hooks still run and can override. When the
        // agent's definition uses `approvalMode: bubble` AND the session is
        // interactive, we instead let the normal approval path open (emitting
        // TOOL_WAITING_APPROVAL) and surface the prompt in the parent session's
        // Background tasks UI — see `registry.bridgeApprovalEvents` below.
        // Non-interactive sessions can't answer, so they keep auto-deny.
        // (`bubble` resolves to `default` run behavior, so the resolved mode
        // already requires confirmation — this only flips deny → surface.)
        // Register in the background task registry only AFTER init succeeds —
        // if construction throws, a pre-registered phantom 'running' entry
        // would hang the non-interactive hold-back loop forever.
        const bgEventEmitter = backgroundEventEmitter!;
        const bgSubagent = subagent;
        const bgInitialMessages = initialMessages;
        const bgTaskPrompt = taskPrompt;
        const bgToolConfig = toolConfig;
        const bgSubagentDispose = subagentDispose;

        const registry = this.config.getBackgroundTaskRegistry();

        const projectDir = this.config.storage.getProjectDir();
        const sessionId = this.config.getSessionId();
        const { jsonlPath, options: transcriptAttachOptions } =
          buildAgentTranscriptAttach(this.config, hookOpts.agentId, {
            agentName: subagentConfig.name,
            agentColor: subagentConfig.color,
            // Seed the JSONL with the launching prompt so the transcript is
            // self-describing — readers don't need to consult .meta.json to
            // know what the agent was asked to do.
            initialUserPrompt: this.params.prompt,
            bootstrapHistory: isFork ? bgInitialMessages : undefined,
            launchTaskPrompt: isFork ? bgTaskPrompt : undefined,
          });
        const metaPath = getAgentMetaPath(
          projectDir,
          sessionId,
          hookOpts.agentId,
        );
        try {
          // Register before writing the meta sidecar — see the matching
          // foreground call below for the full rationale. Keeping the
          // order symmetric here guards the background path against the
          // same orphaned-meta hazard if register() throws.
          const registerOptions = backgroundSlotReservation
            ? { slotReservation: backgroundSlotReservation }
            : {};
          signal?.throwIfAborted();
          registry.register(
            {
              agentId: hookOpts.agentId,
              description: this.params.description,
              subagentType: subagentConfig.name,
              // Concrete model ID for per-model concurrency accounting; the
              // slot reservation above was taken against this same model.
              model: subagentModelId,
              isBackgrounded: true,
              workspacePinned: Boolean(
                worktreeIsolation || executionEnvironment,
              ),
              status: 'running',
              startTime: Date.now(),
              abortController: bgAbortController,
              toolUseId: this.callId,
              prompt: this.params.prompt,
              outputFile: jsonlPath,
              metaPath,
              // Nested-agent lineage (mirrors the meta sidecar); register()
              // resolves the parent's display name from parentAgentId.
              parentAgentId: backgroundOwnerId,
              depth: launchDepth,
              // A background fix's block is its saved record's, read by every
              // revival and resume: the entry's would refuse its own inputs
              // (a Monitor it starts) while it runs.
              resumeBlockedReason: bgSubagent.continuationBlockedReason,
              ...(backgroundFix
                ? {
                    // Its brief alone drives it: no message reaches it.
                    messagesBlockedReason: BACKGROUND_FIX_CONTINUATION_BLOCKED,
                    notificationFollowUp: endBackgroundFixFollowUp(
                      backgroundFix,
                      registry,
                      hookOpts.agentId,
                    ),
                  }
                : {}),
            },
            registerOptions,
          );
          backgroundSlotReservationConsumed = true;
          backgroundSlotReservation = undefined;
          if (backgroundFix) {
            const fixAgentId = hookOpts.agentId;
            backgroundFix.attach(
              fixAgentId,
              (notify) => registry.cancel(fixAgentId, { notify }),
              // An agent it starts records it as parent: its own, too, at
              // any depth the session allows.
              (callerAgentId) => {
                const seen = new Set<string>();
                let id = registry.get(callerAgentId)?.parentAgentId;
                while (id && !seen.has(id)) {
                  if (id === fixAgentId) return true;
                  seen.add(id);
                  id = registry.get(id)?.parentAgentId;
                }
                return false;
              },
            );
            backgroundFixAttached = true;
          }
        } catch (error) {
          const errorMessage =
            error instanceof Error ? error.message : String(error);
          releaseBackgroundSlotReservation();
          bgAbortController.abort();

          if (hookSystem && subagentStartHookCompleted) {
            try {
              await hookSystem.fireSubagentStopEvent(
                hookOpts.agentId,
                hookOpts.agentType,
                jsonlPath,
                bgSubagent.getFinalText(),
                false,
                resolvedMode,
                signal,
              );
            } catch (hookError) {
              debugLogger.warn(
                `[Agent] SubagentStop hook after background registration failure failed: ${hookError}`,
              );
            }
          }

          let wtSuffix = '';
          try {
            wtSuffix = formatWorktreeSuffix(await cleanupWorktreeIsolation());
          } catch (cleanupError) {
            debugLogger.warn(
              `[Agent] Worktree cleanup after background registration failure failed: ${cleanupError}`,
            );
            wtSuffix = formatExecutionCleanupFailure(cleanupError);
          }

          this.updateDisplay(
            {
              status: 'failed',
              terminateReason: errorMessage,
            },
            updateOutput,
          );
          void agentConfig
            .getToolRegistry()
            .stop()
            .catch((stopError) => {
              debugLogger.warn(
                `[Agent] ToolRegistry stop after background registration failure failed: ${stopError}`,
              );
            });
          void bgSubagentDispose?.().catch(() => {});
          restoreParentPM();
          return {
            llmContent: `${errorMessage}${wtSuffix}`,
            error: { message: `${errorMessage}${wtSuffix}` },
            returnDisplay: this.currentDisplay!,
          };
        }
        const { cleanup: cleanupJsonl } = attachJsonlTranscriptWriter(
          bgEventEmitter,
          jsonlPath,
          transcriptAttachOptions,
        );
        writeAgentMeta(metaPath, {
          agentId: hookOpts.agentId,
          agentType: hookOpts.agentType,
          description: this.params.description,
          parentSessionId: sessionId,
          toolUseId: this.callId,
          rootPromptId,
          // Populated when a subagent (whose reasoning loop is wrapped in
          // runWithAgentContext below) launches a nested agent. Null at
          // top-level launches from the user session.
          parentAgentId: backgroundOwnerId,
          createdAt: new Date().toISOString(),
          status: 'running',
          ...(sessionWorkflowAgent ? { sessionWorkflow: true } : {}),
          isBackgrounded: true,
          isolation: executionEnvironment ? 'container' : this.params.isolation,
          executionBackend: this.executionBackend,
          workspaceIsolation: executionEnvironment
            ? this.params.isolation
            : undefined,
          lastUpdatedAt: new Date().toISOString(),
          // A background fix never runs again: its saved record keeps the
          // mode it would have had without the grant, and why it is never
          // resumed.
          resolvedApprovalMode: backgroundFix
            ? permissionModeToApprovalMode(ungrantedMode)
            : resolvedApprovalMode,
          ...(backgroundFix
            ? { resumeBlockedReason: BACKGROUND_FIX_CONTINUATION_BLOCKED }
            : {}),
          ...(isFork &&
          (this.params.fork_tools !== undefined ||
            this.forkProfile !== undefined) &&
          bgToolConfig?.executionAllowedTools !== undefined
            ? {
                executionAllowedTools: [...bgToolConfig.executionAllowedTools],
              }
            : {}),
          // Unlike the allowlist above, the blocklist persists whenever the
          // fork carries one — it also bounds plain forks whose allowlist is
          // rebuilt from the live parent surface on resume.
          ...(isFork && bgToolConfig?.disallowedTools?.length
            ? { disallowedTools: [...bgToolConfig.disallowedTools] }
            : {}),
          executor: subagentConfig.executor?.kind,
          persistedCliFlags:
            subagentConfig.executor !== undefined
              ? undefined
              : capturePersistedCliFlags(
                  this.config,
                  backgroundFix
                    ? permissionModeToApprovalMode(ungrantedMode)
                    : resolvedApprovalMode,
                  bgSubagent.getCore().modelConfig.model,
                  bgSubagent.getCore().runtimeView?.contentGeneratorConfig ??
                    subagentRuntimeAuthOverrides,
                ),
          subagentName: subagentConfig.name,
          agentColor: subagentConfig.color,
          resumeCount: 0,
          // Persisted so resume restores the original nesting level; see
          // childLaunchDepth() for the rationale.
          depth: launchDepth,
          model: subagentModelId,
        });

        this.updateDisplay({ subagentSessionReady: true }, updateOutput);

        // Subscribe to the subagent's tool-call event stream so the
        // detail dialog's Progress section reflects live activity. We
        // capture the unsubscribe fn and call it when the agent
        // terminates (success, failure, or cancel) to avoid holding the
        // event emitter after the agent is gone.
        const bgEmitter = bgSubagent.getCore().getEventEmitter();
        // Local counter of tool invocations that have been *started*. The
        // core's executionStats.totalToolCalls only increments when a tool
        // result arrives, so using it as the live toolUses number leaves the
        // subtitle one behind the Progress list while a tool is in flight.
        // Tracking TOOL_CALL ourselves keeps the subtitle in sync with the
        // rows the user actually sees.
        let liveToolCallCount = 0;
        const refreshLiveStats = () => {
          const entry = registry.get(hookOpts.agentId);
          if (
            !entry ||
            entry.status !== 'running' ||
            subagentConfig.executor !== undefined
          )
            return;
          const summary = bgSubagent.getExecutionSummary();
          entry.stats = {
            totalTokens: summary.totalTokens,
            outputTokens: summary.outputTokens,
            toolUses: liveToolCallCount,
            durationMs: summary.totalDurationMs,
          };
        };
        const onToolCall = (event: AgentToolCallEvent) => {
          liveToolCallCount += 1;
          refreshLiveStats();
          registry.appendActivity(hookOpts.agentId, {
            name: event.name,
            description: event.description,
            at: event.timestamp,
          });
        };
        const onUsageMetadata = () => {
          refreshLiveStats();
        };
        bgEmitter.on(AgentEventType.TOOL_CALL, onToolCall);
        bgEmitter.on(AgentEventType.USAGE_METADATA, onUsageMetadata);
        const cleanupTimeoutTracking = trackPendingToolTimeouts(
          registry,
          hookOpts.agentId,
          bgEmitter,
        );

        // Bridge permission prompts to the parent session's Background tasks
        // UI when bubbling is enabled. No-op subscription otherwise (the
        // scheduler auto-denies before any TOOL_WAITING_APPROVAL fires), but
        // we only wire it when enabled to keep the emitter free of dead
        // listeners.
        const cleanupApprovalBridge = shouldBubble
          ? registry.bridgeApprovalEvents(hookOpts.agentId, bgEmitter)
          : undefined;

        const cleanupOwnedMonitorNotifications =
          bgSubagent.continuationBlockedReason
            ? () => {}
            : this.registerOwnedMonitorNotifications(
                hookOpts.agentId,
                (input) => registry.queueExternalInput(hookOpts.agentId, input),
                () => registry.wakeExternalInputWaiters(hookOpts.agentId),
              );

        // Wire external message drain so SendMessage and owned Monitor
        // notifications can inject inputs between tool rounds.
        if (!bgSubagent.continuationBlockedReason) {
          bgSubagent.setExternalMessageProvider(() =>
            registry.drainMessages(hookOpts.agentId),
          );
          bgSubagent.setExternalMessageWaiter?.((waitSignal) =>
            registry.waitForMessages(hookOpts.agentId, waitSignal),
          );
          bgSubagent.setExternalMessageWaitPredicate?.(() =>
            this.config
              .getMonitorRegistry()
              .hasRunningForOwner(hookOpts.agentId),
          );
        }

        const getCompletionStats = () => {
          // The shared summary requires known token counts. Keep external
          // usage absent rather than describing an unmetered run as free.
          if (subagentConfig.executor !== undefined) return undefined;
          const summary = bgSubagent.getExecutionSummary();
          return {
            totalTokens: summary.totalTokens,
            outputTokens: summary.outputTokens,
            toolUses: liveToolCallCount,
            durationMs: summary.totalDurationMs,
          };
        };

        // Some launch modes have resources whose lifecycle cannot safely span
        // an idle turn yet. Forks carry inherited parent state, temporary
        // worktrees are finalized after each turn, and frontmatter hooks are
        // currently registered as global matchers. They retain the existing
        // transcript-revival behavior.
        const canStayResident =
          !bgSubagent.continuationBlockedReason &&
          !backgroundFix &&
          !isFork &&
          !executionEnvironment &&
          this.params.isolation !== 'worktree' &&
          (!subagentConfig.hooks ||
            Object.keys(subagentConfig.hooks).length === 0);
        const needsAutoPermissionLease = () =>
          agentConfig.getApprovalMode() === ApprovalMode.AUTO &&
          this.config.getApprovalMode() !== ApprovalMode.AUTO;
        let runtimeDisposed = false;
        let disposeRequested = false;
        let turnRunning = false;
        let currentAbortController: AbortController | undefined =
          bgAbortController;
        let currentTurnPromise: Promise<void> | undefined;
        let hotContinuationCount = 0;
        let residentRegistered = false;

        const cleanupRuntime = () => {
          if (runtimeDisposed) return;
          runtimeDisposed = true;
          registry.unregisterResidentAgent(
            hookOpts.agentId,
            residentController,
          );
          residentRegistered = false;
          bgEmitter.off(AgentEventType.TOOL_CALL, onToolCall);
          bgEmitter.off(AgentEventType.USAGE_METADATA, onUsageMetadata);
          cleanupTimeoutTracking();
          cleanupApprovalBridge?.();
          cleanupOwnedMonitorNotifications();
          cleanupJsonl?.();
          void agentConfig
            .getToolRegistry()
            .stop()
            .catch(() => {});
          void bgSubagentDispose?.().catch(() => {});
        };

        const requestRuntimeDisposal = () => {
          if (disposeRequested || runtimeDisposed) return;
          disposeRequested = true;
          registry.unregisterResidentAgent(
            hookOpts.agentId,
            residentController,
          );
          residentRegistered = false;
          currentAbortController?.abort();
          if (!turnRunning) {
            cleanupRuntime();
          }
        };

        // Fire-and-forget: start the subagent without blocking the parent.
        // For forks, wrap the body in runInForkContext so the recursive-fork
        // guard in execute() fires if the fork child's model calls `agent`
        // again — otherwise background forks bypass the ALS marker and can
        // spawn nested forks.
        const bgBody = async (
          turnContextState: ContextState,
          turnAbortController: AbortController,
          recordSpanOutcome: SubagentOutcomeSink,
          fireStartHook: boolean,
        ) => {
          let keepResident = false;
          let finishingInputs: AgentExternalInput[] | undefined;
          let shouldFireStartHook = fireStartHook;
          turnRunning = true;
          try {
            while (true) {
              if (shouldFireStartHook && hookSystem) {
                try {
                  const startHookOutput =
                    await hookSystem.fireSubagentStartEvent(
                      hookOpts.agentId,
                      hookOpts.agentType,
                      resolvedMode,
                      turnAbortController.signal,
                    );
                  const additionalContext =
                    startHookOutput?.getAdditionalContext();
                  if (additionalContext) {
                    turnContextState.set('hook_context', additionalContext);
                    // The resident chat's system instruction was rendered on
                    // its first turn, so make new hook context visible in the
                    // continuation user turn as well.
                    turnContextState.set(
                      'task_prompt',
                      `${String(turnContextState.get('task_prompt'))}\n\n${additionalContext}`,
                    );
                  }
                } catch (hookError) {
                  debugLogger.warn(
                    `[Agent] SubagentStart hook failed, continuing execution: ${hookError}`,
                  );
                }
              }
              shouldFireStartHook = false;

              if (finishingInputs) {
                await bgSubagent.executeExternalInputs(
                  finishingInputs,
                  turnAbortController.signal,
                  { resetStats: false },
                );
                finishingInputs = undefined;
              } else {
                await bgSubagent.execute(
                  turnContextState,
                  turnAbortController.signal,
                );
              }

              let stopHookWarning: string | undefined;
              if (hookSystem && !turnAbortController.signal.aborted) {
                stopHookWarning = await this.runSubagentStopHookLoop(
                  bgSubagent,
                  {
                    agentId: hookOpts.agentId,
                    agentType: hookOpts.agentType,
                    transcriptPath: jsonlPath,
                    resolvedMode,
                    signal: turnAbortController.signal,
                  },
                );
              }

              // Report terminate mode: only GOAL counts as success. CANCELLED
              // keeps the 'cancelled' status so the model sees task_stop's
              // effect accurately (with any partial result attached). ERROR,
              // MAX_TURNS, TIMEOUT, and SHUTDOWN are surfaced as failures so
              // the parent model (and the UI) don't treat incomplete runs as
              // completed.
              //
              const terminateMode = bgSubagent.getTerminateMode();
              const subagentRawText = bgSubagent.getFinalText();
              const hadWorktreeIsolation = worktreeIsolation !== null;
              const recordTerminalOutcome = () =>
                recordSpanOutcome(
                  deriveSubagentOutcomeMetadata({
                    terminateMode,
                    signalAborted: turnAbortController.signal.aborted,
                    resultSummaryPresent: Boolean(
                      subagentRawText && subagentRawText.length > 0,
                    ),
                  }),
                );
              if (
                terminateMode === AgentTerminateMode.GOAL &&
                (hadWorktreeIsolation || executionEnvironment)
              ) {
                const pending = registry.drainMessages(hookOpts.agentId);
                if (pending.length > 0) {
                  finishingInputs = pending;
                  continue;
                }
                registry.beginFinishing(hookOpts.agentId);
              }
              if (hadWorktreeIsolation) {
                recordTerminalOutcome();
              }

              const wtSuffix =
                hadWorktreeIsolation || executionEnvironment
                  ? await cleanupAfterExecution()
                  : '';
              // The usage notice is a suffix, not part of the model-visible
              // text: baking it into finalText would make the `finalText ||
              // <reason>` fallbacks below see a non-empty string and publish
              // the notice in place of the real failure reason for any
              // non-GOAL external run that produced no text. The foreground
              // path already appends it after its fallbacks; mirror that.
              const externalSuffix =
                subagentConfig.executor !== undefined
                  ? EXTERNAL_USAGE_NOTICE +
                    (bgSubagent.continuationBlockedReason
                      ? ''
                      : EXTERNAL_MID_TURN_INPUT_NOTICE)
                  : '';
              const modelVisibleText = toModelVisibleSubagentResult(
                subagentRawText,
                terminateMode,
              );
              const finalText = appendStopHookBlockingCapWarning(
                terminateMode === AgentTerminateMode.GOAL
                  ? modelVisibleText ||
                      '(subagent produced no model-visible output)'
                  : modelVisibleText,
                stopHookWarning,
              );
              const completionStats = getCompletionStats();
              if (
                terminateMode === AgentTerminateMode.GOAL &&
                !hadWorktreeIsolation
              ) {
                const pending = registry.drainMessages(hookOpts.agentId);
                if (pending.length > 0) {
                  finishingInputs = pending;
                  continue;
                }
                // Mirror the worktree path: close the input queue before
                // publishing completion so a send_message racing the terminal
                // transition is rejected (queueExternalInput checks
                // finishingAgents) rather than accepted and silently orphaned.
                registry.beginFinishing(hookOpts.agentId);
              }

              if (!hadWorktreeIsolation) {
                recordTerminalOutcome();
              }

              if (terminateMode === AgentTerminateMode.GOAL) {
                keepResident =
                  residentRegistered && !needsAutoPermissionLease();
                if (!keepResident) {
                  registry.unregisterResidentAgent(
                    hookOpts.agentId,
                    residentController,
                  );
                  residentRegistered = false;
                }
                patchAgentMeta(metaPath, {
                  status: 'completed',
                  lastUpdatedAt: new Date().toISOString(),
                  lastError: undefined,
                  ...(sessionWorkflowAgent
                    ? getAgentMetaTerminalSummary(
                        completionStats,
                        registry.get(hookOpts.agentId)?.recentActivities,
                      )
                    : {}),
                });
                registry.complete(
                  hookOpts.agentId,
                  finalText + wtSuffix + externalSuffix,
                  completionStats,
                );
              } else if (
                terminateMode === AgentTerminateMode.CANCELLED ||
                terminateMode === AgentTerminateMode.SHUTDOWN
              ) {
                // SHUTDOWN is grouped with CANCELLED in the span taxonomy
                // (deriveSubagentOutcomeMetadata); align the registry side
                // so dashboards don't see span=cancelled / registry=failed
                // mismatch on graceful arena/team-session shutdown.
                // wenshao @ #4410.
                registry.finalizeCancelled(
                  hookOpts.agentId,
                  finalText + wtSuffix + externalSuffix,
                  completionStats,
                );
                persistBackgroundCancellation(
                  metaPath,
                  registry.get(hookOpts.agentId)?.persistedCancellationStatus ??
                    'cancelled',
                  sessionWorkflowAgent,
                  completionStats,
                  registry.get(hookOpts.agentId)?.recentActivities,
                );
              } else {
                const failureText =
                  (finalText ||
                    `Agent terminated with mode: ${terminateMode}`) +
                  wtSuffix +
                  externalSuffix;
                registry.fail(hookOpts.agentId, failureText, completionStats);
                patchAgentMeta(metaPath, {
                  status: 'failed',
                  lastUpdatedAt: new Date().toISOString(),
                  lastError: failureText,
                  ...(sessionWorkflowAgent
                    ? getAgentMetaTerminalSummary(
                        completionStats,
                        registry.get(hookOpts.agentId)?.recentActivities,
                      )
                    : {}),
                });
              }
              break;
            }
          } catch (error) {
            // A resident runtime is only safe to keep for a cleanly completed
            // agent. If completion bookkeeping (patchAgentMeta /
            // registry.complete) threw after keepResident was set, the entry is
            // finalized as failed/cancelled below and can never be continued —
            // so release keepResident here to let the finally block dispose the
            // runtime instead of leaking a zombie resident.
            keepResident = false;
            // Publish first — same reason as the success path.
            recordSpanOutcome(
              deriveSubagentExceptionMetadata(
                error,
                turnAbortController.signal.aborted,
              ),
            );
            const baseErrorMsg =
              error instanceof Error ? error.message : String(error);
            debugLogger.error(
              `[Agent] Background agent failed: ${baseErrorMsg}`,
            );

            // Preserve or remove the isolation worktree, AND surface the
            // preserved path/branch in the registry message. Without
            // this, an agent that crashed mid-edit would have its
            // worktree preserved on disk but the user would never see
            // its location in the failure notification — they would
            // assume nothing was left behind.
            let wtSuffix = '';
            try {
              wtSuffix = formatWorktreeSuffix(await cleanupWorktreeIsolation());
            } catch (cleanupError) {
              // Helper logs its own failures; don't mask the original
              // crash message.
              wtSuffix = formatExecutionCleanupFailure(cleanupError);
            }
            const errorMsg = baseErrorMsg + wtSuffix;

            // If the error came from a cancellation, preserve the cancelled
            // status so the model's notification matches what task_stop
            // requested rather than reporting it as a generic failure.
            if (turnAbortController.signal.aborted) {
              const completionStats = getCompletionStats();
              registry.finalizeCancelled(
                hookOpts.agentId,
                errorMsg,
                completionStats,
              );
              persistBackgroundCancellation(
                metaPath,
                registry.get(hookOpts.agentId)?.persistedCancellationStatus ??
                  'cancelled',
                sessionWorkflowAgent,
                completionStats,
                registry.get(hookOpts.agentId)?.recentActivities,
              );
            } else {
              const completionStats = getCompletionStats();
              registry.fail(hookOpts.agentId, errorMsg, completionStats);
              patchAgentMeta(metaPath, {
                status: 'failed',
                lastUpdatedAt: new Date().toISOString(),
                lastError: errorMsg,
                ...(sessionWorkflowAgent
                  ? getAgentMetaTerminalSummary(
                      completionStats,
                      registry.get(hookOpts.agentId)?.recentActivities,
                    )
                  : {}),
              });
            }
          } finally {
            turnRunning = false;
            restoreParentPM();
            if (!keepResident || disposeRequested) {
              cleanupRuntime();
            }
          }
        };
        // Wrap every turn in a fresh span and the original agent-identity
        // frame. The depth override is load-bearing for hot continuations:
        // send_message runs from the top level, but the continued agent must
        // retain the nesting budget it had when it was created.
        const runBackgroundTurn = (
          turnContextState: ContextState,
          turnAbortController: AbortController,
          fireStartHook: boolean,
        ) => {
          const framedBgBody = () =>
            this.runWithSubagentSpan(
              this.buildSubagentSpanSpec(
                hookOpts,
                subagentConfig,
                isFork ? 'fork' : 'background',
              ),
              turnAbortController.signal,
              (recordOutcome) => {
                const body = () =>
                  bgBody(
                    turnContextState,
                    turnAbortController,
                    recordOutcome,
                    fireStartHook,
                  );
                return runInLaunchContext(body, launchDepth);
              },
            );
          return isFork ? runInForkContext(framedBgBody) : framedBgBody();
        };

        const reportUnexpectedBackgroundError = (err: unknown) => {
          debugLogger.warn(
            `[Agent] background subagent ${hookOpts.agentId} body raised unexpected rejection: ${err instanceof Error ? err.message : String(err)}`,
          );
        };

        const residentController: ResidentBackgroundAgent = {
          continue: (input) => {
            if (!canStayResident || disposeRequested || runtimeDisposed) {
              return 'fallback';
            }
            if (needsAutoPermissionLease()) {
              requestRuntimeDisposal();
              return 'fallback';
            }

            const currentEntry = registry.get(hookOpts.agentId);
            if (!registry.canStartBackgroundAgent(currentEntry?.model)) {
              return 'capacity_wait';
            }

            const nextAbortController = new AbortController();
            let restarted;
            try {
              restarted = registry.restartCompletedAgent(
                hookOpts.agentId,
                nextAbortController,
              );
            } catch (error) {
              debugLogger.warn(
                `[Agent] Could not continue resident background agent ${hookOpts.agentId}: ${error instanceof Error ? error.message : String(error)}`,
              );
              return registry.canStartBackgroundAgent(currentEntry?.model)
                ? 'fallback'
                : 'capacity_wait';
            }
            if (
              !restarted ||
              disposeRequested ||
              runtimeDisposed ||
              registry.get(hookOpts.agentId) !== restarted ||
              restarted.status !== 'running'
            ) {
              return 'fallback';
            }

            liveToolCallCount = 0;
            currentAbortController = nextAbortController;
            hotContinuationCount += 1;
            patchAgentMeta(metaPath, {
              status: 'running',
              lastUpdatedAt: new Date().toISOString(),
              lastError: undefined,
              resumeCount: hotContinuationCount,
              // Mirror the resume-service twins (background-agent-resume.ts):
              // the completed run's terminal summary must not survive into the
              // continuation — a crash mid-continuation would otherwise let
              // discovery restore run N-1's stats/activities as the live run's
              // state.
              stats: undefined,
              recentActivities: undefined,
            });

            const nextContextState = new ContextState();
            if (typeof input === 'string') {
              nextContextState.set('task_prompt', input);
            } else {
              nextContextState.set('external_inputs_override', [input]);
            }
            nextContextState.set('hook_context', '');
            const previousTurn = currentTurnPromise ?? Promise.resolve();
            currentTurnPromise = previousTurn
              .catch(reportUnexpectedBackgroundError)
              .then(async () => {
                if (disposeRequested || runtimeDisposed) return;
                await runBackgroundTurn(
                  nextContextState,
                  nextAbortController,
                  true,
                );
              });
            currentTurnPromise.catch(reportUnexpectedBackgroundError);
            return 'continued';
          },
          dispose: requestRuntimeDisposal,
        };
        if (canStayResident && !needsAutoPermissionLease()) {
          registry.registerResidentAgent(hookOpts.agentId, residentController);
          residentRegistered = true;
        }

        // Defensive `.catch`: bgBody handles normal errors, but span teardown
        // can still reject if telemetry internals fail.
        currentTurnPromise = runBackgroundTurn(
          contextState,
          bgAbortController,
          false,
        );
        currentTurnPromise.catch(reportUnexpectedBackgroundError);
        if (backgroundFix) {
          // Ended for its round once the body settled, its tools with it —
          // also when no notification is sent (a stop that suppresses it).
          const fix = backgroundFix;
          const fixAgentId = hookOpts.agentId;
          void currentTurnPromise
            .catch(() => {})
            .finally(() => {
              endBackgroundFix(fix, registry, fixAgentId);
              fix.bodySettled();
            });
        }

        this.updateDisplay({ status: 'background' as const }, updateOutput);
        return {
          llmContent:
            `Background agent launched successfully.\n` +
            `task_id: ${hookOpts.agentId} (internal ID — do not mention to the user. ${(bgSubagent.continuationBlockedReason ?? (backgroundFix ? BACKGROUND_FIX_CONTINUATION_BLOCKED : undefined)) ? `${bgSubagent.continuationBlockedReason ?? BACKGROUND_FIX_CONTINUATION_BLOCKED} Use ${ToolNames.TASK_STOP} to cancel.` : `Use ${ToolNames.SEND_MESSAGE} to continue this agent, or ${ToolNames.TASK_STOP} to cancel.`})\n` +
            `The agent is working in the background. Its result arrives as a <task-notification> for this task_id in a later turn; you will not see it in this turn.\n` +
            `Do not treat the agent as cancelled or relaunch it because the notification has not arrived yet — the result comes under the original task_id.\n` +
            `Do not duplicate this agent's work — avoid working with the same files or topics it is using. Work on non-overlapping tasks, or briefly tell the user what you launched and end your response.\n` +
            `Do not read or tail its output file while it runs, and never predict its findings. If the user asks about progress before the notification lands, say the agent is still running and report only the status you know.\n` +
            `output_file: ${jsonlPath} (for review after the completion notification, not for polling)`,
          returnDisplay: this.currentDisplay!,
        };
      }

      // Same agent-identity frame as the background path: a foreground
      // subagent can also launch nested agents, and those nested launches
      // need to see this subagent's id as their `parentAgentId`.

      if (isFork) {
        const forkMonitorInputs = createLocalExternalInputQueue();
        subagent.setExternalMessageProvider?.(() => forkMonitorInputs.drain());
        subagent.setExternalMessageWaiter?.((waitSignal) =>
          forkMonitorInputs.wait(waitSignal),
        );
        subagent.setExternalMessageWaitPredicate?.(() =>
          this.config.getMonitorRegistry().hasRunningForOwner(hookOpts.agentId),
        );
        const cleanupOwnedMonitorNotifications =
          this.registerOwnedMonitorNotifications(
            hookOpts.agentId,
            forkMonitorInputs.enqueue,
            forkMonitorInputs.wake,
          );

        // Background fork execution. Run under an AsyncLocalStorage frame so
        // nested `agent` tool calls by the fork's model can be detected.
        // Forks run async (return a placeholder); skip foreground registration.
        // Wrap the fork body in try/finally so the per-subagent ToolRegistry
        // is stopped after the fork finishes — the other three spawn paths
        // (foreground non-fork, background fork, background non-fork) already
        // do this in their finally blocks. Without it, every AgentTool /
        // SkillTool the fork's model instantiates from this registry leaks
        // its change-listener on shared SubagentManager / SkillManager.
        // Wrap fork body in qwen-code.subagent span (#3731 Phase 3). Forks
        // are fire-and-forget — span gets a NEW traceId + `Link` back to the
        // invoking tool span. Spec recommends Link for "long running
        // asynchronous data processing operations" (OTel trace spec). Span
        // lifetime is decoupled from this AgentTool.execute return; the 4h
        // TTL safety net catches genuinely abandoned forks.
        const runFramedFork = () =>
          this.runWithSubagentSpan(
            this.buildSubagentSpanSpec(hookOpts, subagentConfig, 'fork'),
            // Forks are fire-and-forget. The parent turn's signal is the
            // wrong abort source for span classification here — if the
            // parent turn happens to be cancelled at the same instant the
            // fork throws an unrelated internal error, the catch fallback
            // would otherwise misclassify it as 'aborted'. Pass undefined
            // so the fallback classifies as 'failed' (review wenshao @
            // #4410). The fork's actual abort wiring still flows through
            // runSubagentWithHooks → recordOutcome, which is the
            // load-bearing path.
            undefined,
            (recordSpanOutcome) =>
              runInLaunchContext(async () => {
                try {
                  await this.runSubagentWithHooks(subagent, contextState, {
                    ...hookOpts,
                    recordSpanOutcome,
                  });
                } finally {
                  cleanupOwnedMonitorNotifications();
                  void agentConfig
                    .getToolRegistry()
                    .stop()
                    .catch(() => {});
                  // Restore parent PM's dangerous allow rules if this AUTO
                  // override stripped them. Fork-async path: restore fires
                  // when the fork body terminates, not when the outer
                  // execute() returns the FORK_PLACEHOLDER_RESULT.
                  restoreParentPM();
                }
              }),
          );
        // Defensive `.catch` — same reason as the bg path above.
        runInForkContext(runFramedFork).catch((err) =>
          debugLogger.warn(
            `[Agent] fork subagent ${hookOpts.agentId} body raised unexpected rejection: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
        return {
          llmContent: [{ text: FORK_PLACEHOLDER_RESULT }],
          returnDisplay: this.currentDisplay!,
        };
      }

      // ── Foreground (synchronous) execution path ────────────────
      // Compose a child AbortController so the dialog's per-agent cancel
      // can abort just this subagent without aborting the parent turn.
      // Parent abort still propagates down (so ESC at the parent kills
      // the subagent), but child abort does NOT propagate up.
      const fgAbortController = new AbortController();
      bindExecutionAbort(fgAbortController.signal);
      const onParentAbort = () => fgAbortController.abort();
      if (signal?.aborted) {
        fgAbortController.abort();
      } else {
        signal?.addEventListener('abort', onParentAbort, { once: true });
      }

      const fgHookOpts = { ...hookOpts, signal: fgAbortController.signal };
      // Wrap in qwen-code.subagent span (#3731 Phase 3). Foreground
      // invocations are child spans of the AGENT tool's `qwen-code.tool`
      // span, inheriting its traceId so the trace tree stays unified.
      const goalPermit = getCurrentAgentId()
        ? undefined
        : goalTurnContext.getStore();
      const runFramed = () =>
        this.runWithSubagentSpan(
          this.buildSubagentSpanSpec(hookOpts, subagentConfig, 'foreground'),
          fgAbortController.signal,
          (recordSpanOutcome) =>
            runInLaunchContext(() =>
              this.runSubagentWithHooks(subagent, contextState, {
                ...fgHookOpts,
                attributeExternalExecution: fgHookOpts.externalExecutor,
                recordSpanOutcome,
              }),
            ),
        );

      // Register in BackgroundTaskRegistry with isBackgrounded:false so the
      // pill counts the run and the dialog can drill in. Foreground entries
      // skip XML notification and headless-holdback (see the registry for
      // the gating logic).
      //
      // Persistence wiring mirrors the background path so foreground
      // subagents leave the same JSONL transcript + meta sidecar on disk
      // as their backgrounded counterparts. Without this, post-mortem of a
      // cancelled / crashed foreground subagent has no on-disk evidence
      // beyond what made it into the parent's tool result.
      const registry = this.config.getBackgroundTaskRegistry();
      const fgProjectDir = this.config.storage.getProjectDir();
      const fgSessionId = this.config.getSessionId();
      const { jsonlPath: fgJsonlPath, options: fgTranscriptAttachOptions } =
        buildAgentTranscriptAttach(this.config, hookOpts.agentId, {
          agentName: subagentConfig.name,
          agentColor: subagentConfig.color,
          // Seed the JSONL with the launching prompt so the transcript
          // is self-describing — readers don't need the meta sidecar to
          // know what the agent was asked to do.
          initialUserPrompt: this.params.prompt,
        });
      const fgMetaPath = getAgentMetaPath(
        fgProjectDir,
        fgSessionId,
        hookOpts.agentId,
      );
      // Declared `let` so the `finally` block can release the writer's
      // listeners + fd even if the attach itself throws partway through.
      // The attach happens inside the `try` below — keeping it outside
      // would leak listeners on any synchronous setup failure.
      let cleanupFgJsonl: (() => void) | undefined;

      const cleanupOwnedMonitorNotifications =
        subagent.continuationBlockedReason
          ? () => {}
          : this.registerOwnedMonitorNotifications(
              hookOpts.agentId,
              (input) => registry.queueExternalInput(hookOpts.agentId, input),
              () => registry.wakeExternalInputWaiters(hookOpts.agentId),
            );
      if (!subagent.continuationBlockedReason) {
        subagent.setExternalMessageProvider?.(() =>
          registry.drainMessages(hookOpts.agentId),
        );
        subagent.setExternalMessageWaiter?.((waitSignal) =>
          registry.waitForMessages(hookOpts.agentId, waitSignal),
        );
        subagent.setExternalMessageWaitPredicate?.(() =>
          this.config.getMonitorRegistry().hasRunningForOwner(hookOpts.agentId),
        );
      }

      // Mirror the background path's progress wiring so the dialog detail
      // body has live tool-call activity AND a current `entry.stats`
      // subtitle (`N tools · X tokens · Ys`). Without this, foreground
      // entries collapse to elapsed-only in the dialog while background
      // entries show full stats — strictly less information for the same
      // runtime events.
      //
      // This is a separate listener from setupEventListeners' TOOL_CALL
      // handler (which feeds `currentDisplay.toolCalls` for the committed
      // inline frame). They consume different state: committed inline UI
      // versus live registry stats.
      let fgLiveToolCallCount = 0;
      const refreshFgLiveStats = () => {
        const entry = registry.get(hookOpts.agentId);
        if (
          !entry ||
          entry.status !== 'running' ||
          subagentConfig.executor !== undefined
        )
          return;
        const summary = subagent.getExecutionSummary();
        entry.stats = {
          totalTokens: summary.totalTokens,
          outputTokens: summary.outputTokens,
          toolUses: fgLiveToolCallCount,
          durationMs: summary.totalDurationMs,
        };
      };
      const onFgToolCall = (...args: unknown[]) => {
        const event = args[0] as AgentToolCallEvent;
        fgLiveToolCallCount += 1;
        refreshFgLiveStats();
        registry.appendActivity(hookOpts.agentId, {
          name: event.name,
          description: event.description,
          at: event.timestamp,
        });
      };
      const onFgUsageMetadata = () => {
        refreshFgLiveStats();
      };
      runtimeEventEmitter.on(AgentEventType.TOOL_CALL, onFgToolCall);
      runtimeEventEmitter.on(AgentEventType.USAGE_METADATA, onFgUsageMetadata);
      const cleanupTimeoutTracking = trackPendingToolTimeouts(
        registry,
        hookOpts.agentId,
        runtimeEventEmitter,
      );

      // Nested foreground launches under a backgrounded ancestor (a fork or
      // any background agent that spawns sub-agents) have no inline UI:
      // their TOOL_WAITING_APPROVAL fires on this invocation's emitter,
      // which nothing else bridges. Park those approvals on the ancestor's
      // Background-tasks entry — the same place the ancestor's own approvals
      // go — so the user can answer them from the dialog instead of the
      // nested call hanging forever. Top-level foreground launches have no
      // such ancestor and keep the inline confirmation path unchanged.
      // Double answers (dialog + any inline path) are deduped by the
      // runtime's per-call responded guard.
      const approvalAncestorId = findBackgroundedAncestorAgentId(
        registry,
        getCurrentAgentId(),
      );
      // Gated like the sibling bridges: under an auto-denying ancestor
      // this launch inherits prompt-avoidance through its config chain, so
      // no TOOL_WAITING_APPROVAL can fire and the subscription would be
      // dead.
      const cleanupNestedApprovalBridge =
        approvalAncestorId && !this.config.getShouldAvoidPermissionPrompts?.()
          ? registry.bridgeApprovalEvents(
              approvalAncestorId,
              runtimeEventEmitter,
              { nestedSource: true },
            )
          : undefined;
      // Without such an ancestor the prompt is answered inline in the parent
      // session. Record it on this entry too, so the live panel says the
      // agent is waiting for approval instead of showing its last activity.
      const cleanupInlineApprovalTracking = approvalAncestorId
        ? undefined
        : registry.trackInlineApprovals(hookOpts.agentId, runtimeEventEmitter);
      if (cleanupInlineApprovalTracking) {
        this.onInlineApprovalAnswered = (callId) =>
          registry.clearInlineApproval(hookOpts.agentId, callId);
      }

      try {
        ({ cleanup: cleanupFgJsonl } = attachJsonlTranscriptWriter(
          runtimeEventEmitter,
          fgJsonlPath,
          fgTranscriptAttachOptions,
        ));
        // Register before writing the meta sidecar: if register() throws
        // (e.g. duplicate agent id), we leave no orphaned 'running' meta
        // file behind. writeAgentMeta is best-effort and never throws, so
        // a failure there leaves the registry entry without a sidecar —
        // a benign degradation (post-mortem readers miss this run) rather
        // than a stuck meta file the cleanup path can't reach.
        registry.register({
          agentId: hookOpts.agentId,
          description: this.params.description,
          subagentType: hookOpts.agentType,
          isBackgrounded: false,
          status: 'running',
          startTime: Date.now(),
          abortController: fgAbortController,
          prompt: this.params.prompt,
          toolUseId: this.callId,
          outputFile: fgJsonlPath,
          metaPath: fgMetaPath,
          resumeBlockedReason: subagent.continuationBlockedReason,
          // Nested-agent lineage (mirrors the meta sidecar); register()
          // resolves the parent's display name from parentAgentId.
          parentAgentId: getCurrentAgentId(),
          depth: launchDepth,
        });
        writeAgentMeta(fgMetaPath, {
          agentId: hookOpts.agentId,
          agentType: hookOpts.agentType,
          description: this.params.description,
          parentSessionId: fgSessionId,
          toolUseId: this.callId,
          rootPromptId,
          parentAgentId: getCurrentAgentId(),
          createdAt: new Date().toISOString(),
          status: 'running',
          ...(sessionWorkflowAgent ? { sessionWorkflow: true } : {}),
          isBackgrounded: false,
          isolation: executionEnvironment ? 'container' : this.params.isolation,
          executionBackend: this.executionBackend,
          workspaceIsolation: executionEnvironment
            ? this.params.isolation
            : undefined,
          lastUpdatedAt: new Date().toISOString(),
          resolvedApprovalMode,
          ...(isFork &&
          (this.params.fork_tools !== undefined ||
            this.forkProfile !== undefined) &&
          toolConfig?.executionAllowedTools !== undefined
            ? {
                executionAllowedTools: [...toolConfig.executionAllowedTools],
              }
            : {}),
          // Unlike the allowlist above, the blocklist persists whenever the
          // fork carries one — it also bounds plain forks whose allowlist is
          // rebuilt from the live parent surface on resume.
          ...(isFork && toolConfig?.disallowedTools?.length
            ? { disallowedTools: [...toolConfig.disallowedTools] }
            : {}),
          executor: subagentConfig.executor?.kind,
          persistedCliFlags:
            subagentConfig.executor !== undefined
              ? undefined
              : capturePersistedCliFlags(
                  this.config,
                  resolvedApprovalMode,
                  subagent.getCore().modelConfig.model,
                ),
          subagentName: subagentConfig.name,
          agentColor: subagentConfig.color,
          resumeCount: 0,
          // Persisted so resume restores the original nesting level; see
          // childLaunchDepth() for the rationale.
          depth: launchDepth,
        });

        this.updateDisplay({ subagentSessionReady: true }, updateOutput);

        const stopHookWarning = await runFramed();
        const terminateMode = subagent.getTerminateMode();
        // Kept apart from `finalText`: the framing returns below decide their
        // header off the agent's own model-visible text, not off text the
        // stop-hook loop appended. A run that produced nothing but a cap
        // warning would otherwise announce 'Partial result follows:' and hand
        // the parent a framework sentence it can quote as the subagent's
        // finding — the false positive `resultSummaryPresent` avoids by reading
        // the raw text (#13597).
        const modelVisibleText = toModelVisibleSubagentResult(
          subagent.getFinalText(),
          terminateMode,
        );
        const finalText = appendStopHookBlockingCapWarning(
          modelVisibleText,
          stopHookWarning,
        );
        // The warning still has to reach llmContent. It rides ahead of
        // `wtSuffix` so the framing returns keep the order they had when it was
        // baked into the body, and the budget trim never cuts into it.
        const stopHookSuffix = stopHookWarning ? `\n\n${stopHookWarning}` : '';
        const wtSuffix =
          (await cleanupAfterExecution()) +
          (subagentConfig.executor !== undefined ? EXTERNAL_USAGE_NOTICE : '');
        if (terminateMode === AgentTerminateMode.ERROR) {
          // Name the mode and carry the retained failure message. A bare
          // 'Subagent execution failed.' tells the parent nothing it can act
          // on, so it re-tests the tool instead of fixing the real cause
          // (#13597).
          const reason = subagentTerminalReason(
            terminateMode,
            subagent.getLastError?.(),
          );
          // Not 'Partial result follows:': an external executor (Codex) puts
          // its failure diagnostic in finalText, which is not work product.
          const incomplete = composeIncompleteResult(
            reason,
            'Output captured before the failure follows:',
            modelVisibleText,
            stopHookSuffix + wtSuffix,
            fgJsonlPath,
          );
          return {
            llmContent: incomplete.text,
            recoveryText: incomplete.recoveryText,
            outputBudgetApplied: true,
            returnDisplay: this.currentDisplay!,
          };
        }
        if (terminateMode === AgentTerminateMode.CANCELLED) {
          // Distinguish a user-cancelled run from a successful complete in
          // the parent model's tool result. Without this prefix, a cancel
          // collapses into the same `{ llmContent: [{ text: finalText }] }`
          // shape as a successful run — the parent can't tell that the
          // partial result is incomplete and may act on it as if the agent
          // had finished. The background path surfaces this via the
          // `<status>cancelled</status>` XML envelope; the foreground path
          // has no equivalent envelope, so the marker has to ride the
          // llmContent payload itself.
          // Through the same helper as the ERROR return above and the
          // fall-through below. This is the third foreground incomplete-run
          // return, and `truncateKeep: 'tail'` deletes the head of an oversized
          // result first — which is exactly this marker, so concatenating
          // unbounded left CANCELLED the lone return whose framing the
          // scheduler strips (#13597). The empty-partial placeholder goes with
          // it: announcing 'Partial result follows:' in front of a framework
          // string promises agent output where there is none, which is what the
          // fall-through already refuses to do. The header is decided off the
          // agent's own text and the warning rides the suffix, exactly as those
          // two returns do.
          const incomplete = composeIncompleteResult(
            'Agent was cancelled by the user.',
            'Partial result follows:',
            modelVisibleText,
            stopHookSuffix + wtSuffix,
            fgJsonlPath,
          );
          return {
            llmContent: [{ text: incomplete.text }],
            recoveryText: incomplete.recoveryText,
            outputBudgetApplied: true,
            returnDisplay: this.currentDisplay!,
          };
        }
        const visibleFinalText =
          finalText || '(subagent produced no model-visible output)';
        if (terminateMode === AgentTerminateMode.GOAL) {
          return {
            llmContent: [{ text: visibleFinalText + wtSuffix }],
            returnDisplay: this.currentDisplay!,
          };
        }
        // Every remaining terminal (TIMEOUT, MAX_TURNS, LOOP_DETECTED,
        // SHUTDOWN) is an incomplete run. The parent used to receive the
        // partial text alone and could not tell it apart from a finished
        // answer, so it retried the same call (#13597).
        const reason = subagentTerminalReason(
          terminateMode,
          undefined,
          subagentConfig.executor !== undefined,
        );
        // Compose off `modelVisibleText` — not `visibleFinalText`, and
        // not `finalText`. The first is a placeholder written for the GOAL
        // return above; the second can be nothing but the stop-hook cap
        // warning. Announcing 'Partial result follows:' in front of either
        // promises agent output and then hands over a framework string the
        // parent can quote as the subagent's finding. The warning still
        // reaches the parent, via the suffix. The ERROR branch above omits
        // the section on the same empty input; do the same here.
        const incomplete = composeIncompleteResult(
          reason,
          'Partial result follows:',
          modelVisibleText,
          stopHookSuffix + wtSuffix,
          fgJsonlPath,
        );
        return {
          llmContent: [{ text: incomplete.text }],
          recoveryText: incomplete.recoveryText,
          outputBudgetApplied: true,
          returnDisplay: this.currentDisplay!,
        };
      } finally {
        // Background and nested launches have no direct Goal-turn accounting anchor.
        if (goalPermit && subagentConfig.executor === undefined) {
          this.config
            .getChatRecordingService()
            ?.billGoalTurnTokens(
              goalPermit.turnId,
              subagent.getExecutionSummary().totalTokens,
            );
        }
        // Mirror the background path: ensure the isolation worktree is
        // reaped on every termination shape (success, failure, cancel,
        // and any uncaught throw inside runFramed). The helper itself
        // nulls `worktreeIsolation` on its first call (see the comment
        // at its definition), so this fallback fires once at most even
        // when the success path already ran it.
        try {
          await cleanupWorktreeIsolation();
        } catch {
          // Helper logs its own failures; never mask the original
          // error path with cleanup noise.
        }
        runtimeEventEmitter.off(AgentEventType.TOOL_CALL, onFgToolCall);
        runtimeEventEmitter.off(
          AgentEventType.USAGE_METADATA,
          onFgUsageMetadata,
        );
        cleanupTimeoutTracking();
        cleanupNestedApprovalBridge?.();
        cleanupInlineApprovalTracking?.();
        this.onInlineApprovalAnswered = undefined;
        signal?.removeEventListener('abort', onParentAbort);
        cleanupOwnedMonitorNotifications();
        // Release the JSONL writer's listeners and close the fd before
        // patching the meta sidecar — closing first guarantees the
        // transcript file is flushed and visible to any post-mortem reader
        // by the time the sidecar reports the terminal status.
        // The optional chain covers the rare case where the attach itself
        // threw before assigning `cleanupFgJsonl`; in that case there is
        // nothing to release and we still want the meta-patch / unregister
        // tail of the cleanup path to run.
        cleanupFgJsonl?.();
        // Patch the sidecar so a post-mortem reader sees the agent's final
        // state. Foreground subagents settle synchronously through the
        // tool-result channel rather than emitting a `task-notification`,
        // so this is the only point where the on-disk meta gets the
        // terminal status — without it, the sidecar would be frozen at
        // `running` for every completed foreground run.
        const fgTerminateMode = subagent.getTerminateMode();
        const fgTerminalStatus =
          fgTerminateMode === AgentTerminateMode.GOAL
            ? 'completed'
            : fgTerminateMode === AgentTerminateMode.CANCELLED
              ? 'cancelled'
              : 'failed';
        patchAgentMeta(fgMetaPath, {
          status: fgTerminalStatus,
          lastUpdatedAt: new Date().toISOString(),
        });
        // Foreground entries leave the registry as soon as the tool-call
        // returns — the parent's tool-result is the durable record. Doing
        // this in finally guarantees we clean up on success, failure,
        // cancel, AND any unexpected throw inside runFramed.
        registry.unregisterForeground(hookOpts.agentId);
        releaseBackgroundSlotReservation();
        // Release the per-subagent ToolRegistry so any AgentTool /
        // SkillTool the model instantiated during execution disposes
        // its change-listeners on shared SubagentManager / SkillManager.
        // Without this, repeated foreground subagent runs accumulate
        // listeners for the rest of the session. Fire-and-forget; the
        // subagent has already returned its result, and stop() logs its
        // own errors.
        void agentConfig
          .getToolRegistry()
          .stop()
          .catch(() => {});
        // Per-spawn cleanup from `SubagentManager.createAgentHeadless`:
        // releases the agent-scope hook entries registered for this
        // invocation and stops the per-agent ToolRegistry that the force
        // rebuild created to land `mcpServers` discovery. The parent
        // `getToolRegistry().stop()` above only reaches the parent's
        // registry — the per-agent one is distinct.
        void subagentDispose?.().catch(() => {});
        // Restore parent PermissionManager's dangerous allow rules if
        // this AUTO override stripped them on creation. No-op for non-
        // AUTO overrides and for AUTO overrides when parent was already
        // AUTO. See createApprovalModeOverride strip-lifecycle comment.
        restoreParentPM();
      }
    } catch (error) {
      releaseBackgroundSlotReservation();
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      debugLogger.error(`[AgentTool] Error running subagent: ${errorMessage}`);

      // Final fallback for the isolation worktree: if the failure
      // happened between provisioning and the inner try (e.g. inside
      // `createApprovalModeOverride`, the agent constructor, or
      // anywhere else upstream of the foreground/background try blocks
      // that own cleanup), the worktree is still on disk. Reap or
      // preserve it here, and surface the preserved path/branch in the
      // failure message so the user can recover it.
      let wtSuffix = '';
      if (error instanceof ExecutionCleanupError && !executionEnvironment) {
        wtSuffix = formatExecutionCleanupFailure(error);
      } else if (worktreeIsolation || executionEnvironment) {
        try {
          wtSuffix = formatWorktreeSuffix(await cleanupWorktreeIsolation());
        } catch (cleanupError) {
          debugLogger.warn(
            `[AgentTool] Worktree cleanup after error failed: ${cleanupError}`,
          );
          wtSuffix = formatExecutionCleanupFailure(cleanupError);
        }
      }

      // Restore parent PermissionManager if an exception landed between
      // createApprovalModeOverride and the inner fg/bg/fork finallys.
      // No-op when restoreParentPM is still the hoisted default (e.g.
      // when createApprovalModeOverride itself threw).
      try {
        restoreParentPM();
      } catch (restoreError) {
        debugLogger.warn(
          `[AgentTool] restoreParentPM after error failed: ${restoreError}`,
        );
      }

      const errorDisplay: AgentResultDisplay = {
        ...this.currentDisplay!,
        status: 'failed',
        terminateReason: `Failed to run subagent: ${errorMessage}`,
      };

      return {
        llmContent: `Failed to run subagent: ${errorMessage}${wtSuffix}`,
        error: {
          message: `Failed to run subagent: ${errorMessage}${wtSuffix}`,
        },
        returnDisplay: errorDisplay,
      };
    }
  }

  /**
   * Spawn a named teammate via TeamManager.
   * Returns immediately — the teammate runs concurrently.
   * Messages from the teammate are delivered to the leader
   * via TeamManager's inbox polling mechanism.
   *
   * `signal` aborts the spawn itself if the leader cancels
   * before the teammate is registered. `updateOutput` lets the
   * UI render a brief "spawning…" / "spawned" status while the
   * teammate's runtime config is loaded.
   */
  private async executeTeammate(
    name: string,
    signal?: AbortSignal,
    updateOutput?: (output: ToolResultDisplay) => void,
  ): Promise<ToolResult> {
    // Caller (`execute`) gates routing on `!isTeammate()`, so the
    // recursive-spawn check is upstream. Re-check `getTeamManager`
    // only — it can race with team_delete between the routing
    // decision and this point.
    const teamManager = this.config.getTeamManager();
    if (!teamManager) {
      return {
        llmContent: 'No active team. Use TeamCreate to start a team first.',
        returnDisplay: 'No active team. Use TeamCreate to start a team first.',
        error: { message: 'No active team.' },
      };
    }

    if (signal?.aborted) {
      return {
        llmContent: `Teammate spawn aborted before "${name}" was registered.`,
        returnDisplay: `Teammate spawn aborted.`,
        error: { message: 'Aborted.' },
      };
    }

    updateOutput?.({
      type: 'task_execution' as const,
      subagentName: name,
      taskDescription: this.params.description,
      taskPrompt: this.params.prompt,
      status: 'running' as const,
    });

    try {
      let cwd = this.config.getCwd();
      // In the session's own directory, after a `/cd` into the worktree of a
      // background fix: beside it, or beside a dropped one's stopped agent.
      if (!this.params.working_dir) await settleBackgroundFix({ within: cwd });
      if (
        !this.params.working_dir &&
        backgroundFixHolding(cwd, getCurrentAgentId())
      ) {
        return this.buildSpawnBlockedResult(
          `Error: a background fix agent of /autofix-pr is working in ${cwd}; its round goes on when it ends.`,
          'Worktree in use by a background fix',
        );
      }
      if (this.params.working_dir) {
        const resolved = await resolveExternalWorktreeDir(
          this.config,
          this.params.working_dir,
        );
        if ('error' in resolved) {
          return this.buildSpawnBlockedResult(
            `Error: ${resolved.error}`,
            'Invalid teammate working_dir',
          );
        }
        // Not beside a background fix agent of /autofix-pr, nor before its
        // round went on.
        await settleBackgroundFix({ worktree: resolved.path });
        // (Only the top-level session spawns a teammate.)
        if (backgroundFixAt(resolved.path)) {
          return this.buildSpawnBlockedResult(
            `Error: a background fix agent of /autofix-pr is working in ${resolved.path}; its round goes on when it ends.`,
            'Worktree in use by a background fix',
          );
        }
        cwd = resolved.path;
      }

      if (signal?.aborted) {
        return {
          llmContent: `Teammate spawn aborted before "${name}" was registered.`,
          returnDisplay: `Teammate spawn aborted.`,
          error: { message: 'Aborted.' },
        };
      }

      await teamManager.spawnTeammate({
        name,
        prompt: this.params.prompt,
        agentType: this.params.subagent_type,
        cwd,
        planModeRequired: this.params.plan_mode_required === true,
        readOnly: this.params.read_only === true,
      });

      // Return immediately — teammate runs concurrently.
      const msg =
        `Teammate "${name}" is now running concurrently.` +
        ` Task: ${this.params.description}` +
        (this.params.read_only ? '\nMode: enforced read-only.' : '') +
        (this.params.working_dir ? `\nWorktree: ${cwd}` : '') +
        '\n\nYou will receive their messages as they' +
        ' arrive. Do NOT call task_list to check on' +
        ' them — teammates report results via' +
        ' send_message. Spawn more teammates or' +
        ' end your turn and wait.';
      return { llmContent: msg, returnDisplay: msg };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      debugLogger.error(
        `[AgentTool] Failed to spawn teammate: ${errorMessage}`,
      );
      return {
        llmContent: `Failed to spawn teammate "${name}": ${errorMessage}`,
        returnDisplay: `Failed to spawn teammate "${name}": ${errorMessage}`,
        error: { message: errorMessage },
      };
    }
  }
}
