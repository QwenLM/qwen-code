/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getToolApprovalMode } from '../core/permissionFlow.js';
import {
  createDenialState,
  type AutoModeDenialState,
} from '../permissions/denialTracking.js';
import type { PermissionManager } from '../permissions/permission-manager.js';
import { assertShellSandboxCwd } from '../sandbox/runtime-shell-policy.js';
import { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import { inheritUsageHistory } from '../telemetry/usage-history.js';
import { ToolNames } from '../tools/tool-names.js';
import { FatalConfigError } from '../utils/errors.js';
import { WorkspaceContext } from '../utils/workspaceContext.js';
import {
  ApprovalMode,
  getTrustedDerivedApprovalMode,
} from './approval-mode.js';
import type { Config, ManualPlanExitNoticeEventState } from './config.js';
import { ConditionalRulesRegistry } from './rulesDiscovery.js';

const DERIVED_CONFIG = Symbol('derivedConfig');

type ConfigApprovalPrototype = Pick<
  Config,
  'getApprovalMode' | 'getPlanExecutionMode' | 'setApprovalMode'
>;

let registeredConfigPrototype: ConfigApprovalPrototype | null = null;

/**
 * Registered once by `config.ts` so `deriveApprovalModeConfig` can invoke
 * `Config.prototype` methods without importing `config.ts` at runtime.
 */
export function registerConfigPrototype(proto: ConfigApprovalPrototype): void {
  registeredConfigPrototype = proto;
}

function getConfigPrototype(base: Config): ConfigApprovalPrototype {
  if (registeredConfigPrototype) {
    return registeredConfigPrototype;
  }
  let proto = Object.getPrototypeOf(base) as Record<string, unknown> | null;
  while (proto && proto !== Object.prototype) {
    const parent = Object.getPrototypeOf(proto) as Record<
      string,
      unknown
    > | null;
    if (!parent || parent === Object.prototype) {
      return proto as unknown as ConfigApprovalPrototype;
    }
    proto = parent;
  }
  return base;
}

/**
 * Validates the session-turn limit at config and persisted-agent boundaries.
 */
export function validateMaxSessionTurns(value: number | undefined): number {
  const resolved = value ?? -1;
  if (!Number.isInteger(resolved)) {
    throw new FatalConfigError(
      `Invalid maxSessionTurns: must be an integer, got ${String(resolved)}`,
    );
  }
  return resolved;
}

export function isDerivedConfig(config: Config): boolean {
  return (
    (config as Config & { [DERIVED_CONFIG]?: boolean })[DERIVED_CONFIG] === true
  );
}

export type DerivedConfigOverrides = Partial<
  Pick<
    Config,
    | 'getTargetDir'
    | 'getExecutionEnvironment'
    | 'getExecutionEnvironmentFactory'
    | 'getCwd'
    | 'getWorkingDir'
    | 'getProjectRoot'
    | 'requiresAgentToolSettlement'
    | 'getProjectMemoryOwner'
    | 'getPlanFilePath'
    | 'getWorkspaceContext'
    | 'getFileService'
    | 'getEffectiveInputModalities'
    | 'isOmniEnabled'
    | 'getFileReadCache'
    | 'getConditionalRulesRegistry'
    | 'getFileHistoryService'
    | 'getToolRegistry'
    | 'getPermissionManager'
    | 'getApprovalMode'
    | 'getPlanExecutionMode'
    | 'getShouldAvoidPermissionPrompts'
    | 'getMcpServers'
    | 'getBareMode'
    | 'isSafeMode'
    | 'getSandbox'
    | 'getScreenReader'
    | 'getModel'
    | 'getMaxSessionTurns'
    | 'getMaxToolCalls'
    | 'getMaxSubagentDepth'
    | 'getChatRecordingService'
    | 'getTranscriptPath'
    | 'getDisableAllHooks'
    | 'getHookSystem'
    | 'getMessageBus'
    | 'getToolInvocationGuard'
    | 'getAutoMemoryPrompt'
    | 'getUserMemory'
  >
>;

export interface DerivedApprovalModeConfigHooks {
  acquireAutoApprovalOverride(): boolean;
  releaseAutoApprovalOverride(): void;
}

export interface DerivedApprovalModeConfigOptions {
  hooks?: DerivedApprovalModeConfigHooks;
}

export interface DerivedApprovalModeConfigHandle {
  config: Config;
  cleanup: () => void;
}

export interface DerivedAgentConfigOptions {
  customIgnoreFiles?: string[];
  getPlanFilePath?: Config['getPlanFilePath'];
}

export interface DerivedAgentConfigHandle {
  config: Config;
  fileService: FileDiscoveryService;
  workspaceContext: WorkspaceContext;
}

export interface DerivedWorktreeConfigOptions {
  customIgnoreFiles?: string[];
  inheritAgentToolSettlement?: boolean;
}

/**
 * Derives a Config with child-local approval state while preserving the
 * canonical PermissionManager's AUTO strip/restore lifecycle.
 */
export function deriveApprovalModeConfig(
  base: Config,
  mode: ApprovalMode,
  options: DerivedApprovalModeConfigOptions = {},
): DerivedApprovalModeConfigHandle {
  const baseApprovalMode = base.getApprovalMode();
  const initialMode = getTrustedDerivedApprovalMode(base, mode);
  let autoOverrideAcquired = false;
  const autoOverrideOwner = {};
  const acquireAutoOverride = () => {
    if (autoOverrideAcquired) {
      return;
    }
    if (options.hooks) {
      autoOverrideAcquired = options.hooks.acquireAutoApprovalOverride();
      return;
    }
    base
      .getPermissionManager?.()
      ?.stripDangerousRulesForAutoMode(autoOverrideOwner);
    autoOverrideAcquired = true;
  };
  const releaseAutoOverride = () => {
    if (!autoOverrideAcquired) return;
    if (options.hooks) {
      options.hooks.releaseAutoApprovalOverride();
    } else {
      base.getPermissionManager?.()?.restoreDangerousRules(autoOverrideOwner);
    }
    autoOverrideAcquired = false;
  };

  const configProto = getConfigPrototype(base);
  const derived = deriveConfig(base, {
    getApprovalMode: configProto.getApprovalMode,
    getPlanExecutionMode: configProto.getPlanExecutionMode,
  });
  const state = derived as unknown as {
    approvalMode: ApprovalMode;
    prePlanMode?: ApprovalMode;
    planExecutionMode?: ApprovalMode;
    approvalModeRevision: number;
    manualPlanExitNoticeEventState: ManualPlanExitNoticeEventState;
    autoModeDenialState: AutoModeDenialState;
    permissionManager: PermissionManager | null;
  };
  state.approvalMode = initialMode;
  state.planExecutionMode =
    initialMode === ApprovalMode.PLAN
      ? getToolApprovalMode(base, ToolNames.SHELL)
      : undefined;
  state.prePlanMode =
    initialMode === ApprovalMode.PLAN
      ? baseApprovalMode === ApprovalMode.PLAN
        ? base.getPrePlanMode()
        : baseApprovalMode
      : undefined;
  state.approvalModeRevision = 0;
  state.manualPlanExitNoticeEventState = {
    ...((
      base as unknown as {
        manualPlanExitNoticeEventState?: ManualPlanExitNoticeEventState;
      }
    ).manualPlanExitNoticeEventState ?? { version: 0, kind: 'clear' }),
  };
  state.autoModeDenialState = createDenialState();

  Object.defineProperty(derived, 'setApprovalMode', {
    value: (
      nextMode: ApprovalMode,
      setOptions?: Parameters<Config['setApprovalMode']>[1],
    ): void => {
      const beforePolicy = getToolApprovalMode(derived, ToolNames.SHELL);
      const hadOwnPermissionManager = Object.hasOwn(
        derived,
        'permissionManager',
      );
      const ownPermissionManager = state.permissionManager;
      state.permissionManager = null;
      try {
        configProto.setApprovalMode.call(derived, nextMode, setOptions);
      } finally {
        if (hadOwnPermissionManager) {
          state.permissionManager = ownPermissionManager;
        } else {
          delete (state as Partial<typeof state>).permissionManager;
        }
      }

      const afterPolicy = getToolApprovalMode(derived, ToolNames.SHELL);
      if (
        beforePolicy !== ApprovalMode.AUTO &&
        afterPolicy === ApprovalMode.AUTO
      ) {
        acquireAutoOverride();
      } else if (
        beforePolicy === ApprovalMode.AUTO &&
        afterPolicy !== ApprovalMode.AUTO
      ) {
        releaseAutoOverride();
      }
    },
    writable: true,
    configurable: true,
    enumerable: true,
  });

  if (getToolApprovalMode(derived, ToolNames.SHELL) === ApprovalMode.AUTO) {
    acquireAutoOverride();
  }

  return { config: derived, cleanup: releaseAutoOverride };
}

/** Track delivery per agent, following registry replacements on /memory refresh. */
export function createAgentRulesGetter(
  base: Config,
  matchRoot?: string,
): Config['getConditionalRulesRegistry'] {
  let source: ConditionalRulesRegistry | undefined;
  let local: ConditionalRulesRegistry | undefined;
  return () => {
    const current = base.getConditionalRulesRegistry();
    if (current !== source) {
      source = current;
      local = current && new ConditionalRulesRegistry(current, matchRoot);
    }
    return local;
  };
}

/**
 * Derives the workspace and optional approval-mode state for one agent.
 */
export function deriveAgentConfig(
  base: Config,
  workingDirectory: string,
  options: DerivedAgentConfigOptions = {},
): DerivedAgentConfigHandle {
  const fileService = new FileDiscoveryService(
    workingDirectory,
    options.customIgnoreFiles,
  );
  const workspaceContext = new WorkspaceContext(workingDirectory);
  const derived = deriveConfig(base, {
    getTargetDir: () => workingDirectory,
    getCwd: () => workingDirectory,
    getWorkingDir: () => workingDirectory,
    getProjectRoot: () => workingDirectory,
    // A teammate started in the same subdirectory keeps the discovered Git root.
    getConditionalRulesRegistry: createAgentRulesGetter(
      base,
      workingDirectory === base.getTargetDir() ? undefined : workingDirectory,
    ),
    getPlanFilePath: options.getPlanFilePath,
    getPlanExecutionMode: () => base.getPlanExecutionMode?.(),
    // The in-process agent can dequeue another message as soon as a round ends.
    requiresAgentToolSettlement: () => true,
    getFileService: () => fileService,
    getWorkspaceContext: () => workspaceContext,
  });
  const workspaceState = derived as unknown as {
    targetDir: string;
    cwd: string;
    fileDiscoveryService: FileDiscoveryService;
    workspaceContext: WorkspaceContext;
  };
  workspaceState.targetDir = workingDirectory;
  workspaceState.cwd = workingDirectory;
  workspaceState.fileDiscoveryService = fileService;
  workspaceState.workspaceContext = workspaceContext;
  return {
    config: derived,
    fileService,
    workspaceContext,
  };
}

/**
 * Derives a Config whose workspace-bound state resolves to one directory.
 * Public getter overrides and Config's private field reads are rebound as a
 * single operation so callers cannot accidentally mix parent and child paths.
 */
export function deriveWorktreeConfig(
  base: Config,
  worktreePath: string,
  options: DerivedWorktreeConfigOptions = {},
): Config {
  const fileService = new FileDiscoveryService(
    worktreePath,
    options.customIgnoreFiles,
  );
  const workspaceContext = new WorkspaceContext(worktreePath);
  const memoryOwner = base.getProjectMemoryOwner();
  const derived = deriveConfig(base, {
    getTargetDir: () => worktreePath,
    getCwd: () => worktreePath,
    getWorkingDir: () => worktreePath,
    getProjectRoot: () => worktreePath,
    getConditionalRulesRegistry: createAgentRulesGetter(base, worktreePath),
    ...(!options.inheritAgentToolSettlement && {
      requiresAgentToolSettlement: () => true,
    }),
    getProjectMemoryOwner: () => memoryOwner,
    getPlanExecutionMode: () => base.getPlanExecutionMode?.(),
    getFileService: () => fileService,
    getWorkspaceContext: () => workspaceContext,
  });
  const workspaceState = derived as unknown as {
    targetDir: string;
    cwd: string;
    fileDiscoveryService: FileDiscoveryService;
    workspaceContext: WorkspaceContext;
  };
  workspaceState.targetDir = worktreePath;
  workspaceState.cwd = worktreePath;
  workspaceState.fileDiscoveryService = fileService;
  workspaceState.workspaceContext = workspaceContext;
  return derived;
}

/**
 * Creates a Config overlay while keeping prototype delegation inside one
 * reviewable boundary. Callers supply only public getter overrides; Config's
 * child-local and prohibited runtime state remains enforced by its accessors.
 * Named profiles layer any private-state rebinding and cleanup contract above
 * this generic factory.
 */
export function deriveConfig(
  base: Config,
  overrides: DerivedConfigOverrides = {},
): Config {
  const shellSandbox = base.getShellExecutionSandbox?.();
  if (shellSandbox) {
    for (const key of [
      'getTargetDir',
      'getCwd',
      'getWorkingDir',
      'getProjectRoot',
    ] as const) {
      assertShellSandboxCwd(shellSandbox, overrides[key]?.() ?? base[key]());
    }
  }
  const derived = Object.create(base) as Config;
  for (const key in overrides) {
    if (!Object.hasOwn(overrides, key)) continue;
    const override = overrides[key as keyof DerivedConfigOverrides];
    if (override !== undefined) {
      Object.defineProperty(derived, key, {
        value: override,
        writable: true,
        configurable: true,
        enumerable: true,
      });
    }
  }
  inheritUsageHistory(base, derived);
  return Object.defineProperty(derived, DERIVED_CONFIG, { value: true });
}

/**
 * Install the Session Workflow plan-revision write-through shims on a
 * prototype-wrapper Config (`Object.create(base)`).
 *
 * Plan-revision state is session-global and lives on the root Config. The
 * Config prototype methods assign `this.sessionWorkflowPlanRevision`, which
 * on a wrapper lands as an OWN property and shadows the base value — e.g. a
 * subagent's divergent todo_write clearing the approved revision only for
 * itself while the parent keeps rejecting Agent launches against a plan that
 * no longer exists. The shims forward set/clear to the wrapped Config (which
 * may itself be a write-through wrapper — the chain bottoms out at the root
 * Config); reads keep walking the prototype.
 *
 * Apply at EVERY wrapper builder — `createApprovalModeOverride` and the
 * AgentTool isolation-worktree wrapper (tools/agent/agent.ts),
 * `buildSubagentContextOverride` (subagents/subagent-manager.ts),
 * `InProcessBackend.createPerAgentConfig`, and the dir-scoped dispatch
 * wrappers + `createSchemaConfigOverride`
 * (agents/runtime/workflow-orchestrator.ts) — otherwise the un-shimmed
 * family silently diverges the session-global revision. A wrapper ABOVE a
 * shimmed one needs no shim of its own: the inner shim stays reachable
 * through the prototype chain.
 */
export function installSessionWorkflowRevisionWriteThrough(
  wrapper: Config,
  base: Config,
): void {
  // The shims intentionally mirror Config's TS-private field name through
  // the prototype method signatures; keep the any-cast local.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ov = wrapper as any;
  ov.setSessionWorkflowPlanRevision = (
    revision: Parameters<Config['setSessionWorkflowPlanRevision']>[0],
  ): void => {
    base.setSessionWorkflowPlanRevision(revision);
  };
  ov.clearSessionWorkflowPlanRevision = (): void => {
    base.clearSessionWorkflowPlanRevision();
  };
}
