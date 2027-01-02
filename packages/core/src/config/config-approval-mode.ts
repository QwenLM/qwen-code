/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getToolApprovalMode } from '../core/permissionFlow.js';
import {
  createDenialState,
  resetDenialState,
  type AutoModeDenialState,
} from '../permissions/denialTracking.js';
import type { ClassifierHealth } from '../permissions/classifier-health.js';
import type { PermissionManager } from '../permissions/permission-manager.js';
import { ToolNames } from '../tools/tool-names.js';
import {
  ApprovalMode,
  getTrustedDerivedApprovalMode,
  TrustGateError,
} from './approval-mode.js';
import type { Config } from './config.js';
import { deriveConfig, isDerivedConfig } from './config-derive.js';

/**
 * Why `Config.setApprovalMode` refuses a privileged mode in a session-agents
 * session: every write or command an agent runs there asks the person in the
 * chat session (see `Config.markSessionAgentSession`).
 */
export const SESSION_AGENT_APPROVAL_MODE_ERROR =
  'A session agent always asks before writing or running commands; its approval mode stays "default".';

export type ManualPlanExitNoticeEventKind = 'clear' | 'manual-exit';

export interface ManualPlanExitNoticeEventState {
  version: number;
  kind: ManualPlanExitNoticeEventKind;
}

export interface ManualPlanExitNoticeCursorState {
  seenVersion: number;
}

export interface SetApprovalModeOptions {
  /** @deprecated Model origin no longer changes plan-exit approval. */
  enteredByModel?: boolean;
  /**
   * Set by ExitPlanModeTool for user/leader-approved plan exits. Only the
   * root Session Config may stamp the session-global workflow revision;
   * derived agent configs still clear their local plan-exit notice.
   * Every other PLAN → non-PLAN transition (Shift+Tab, /approval-mode,
   * /plan, ACP setSessionMode, confirm-and-switch) is a manual exit the
   * model was never told about, and queues a one-shot system reminder.
   */
  fromApprovedPlanExit?: boolean;
  /** Suppress a synthetic restore exit notice without approving the plan. */
  fromSessionRestore?: boolean;
}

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
  /** Re-acquire the AUTO dangerous-rule strip lease for a turn (idempotent). */
  acquireAutoApprovalOverride: () => void;
}

interface ApprovalModeConfigState {
  approvalMode: ApprovalMode;
  prePlanMode?: ApprovalMode;
  planExecutionMode?: ApprovalMode;
  approvalModeRevision: number;
  manualPlanExitNoticeEventState: ManualPlanExitNoticeEventState;
  manualPlanExitNoticeCursorState?: ManualPlanExitNoticeCursorState;
  autoModeDenialState: AutoModeDenialState;
  classifierHealth?: { scope: string; health: ClassifierHealth };
  permissionManager: PermissionManager | null;
  goalProposalApprovalController?: AbortController;
  isSessionAgentSession?: () => boolean;
  isTrustedFolder: () => boolean;
  getPlanExecutionMode?: () => ApprovalMode | undefined;
  getPrePlanMode?: () => ApprovalMode;
  approveSessionWorkflowPlanRevision?: () => void;
  notifyApprovalModeChangeListeners?: () => void;
}

export function getConfigApprovalMode(this: Config): ApprovalMode {
  return (this as unknown as ApprovalModeConfigState).approvalMode;
}

export function getConfigPlanExecutionMode(
  this: Config,
): ApprovalMode | undefined {
  return Object.hasOwn(this, 'planExecutionMode')
    ? (this as unknown as ApprovalModeConfigState).planExecutionMode
    : undefined;
}

export function updateConfigAutoModePermissionRules(
  target: Config,
  previous: ApprovalMode,
  next: ApprovalMode,
): void {
  const state = target as unknown as ApprovalModeConfigState;
  if (next === ApprovalMode.AUTO && previous !== ApprovalMode.AUTO) {
    state.permissionManager?.stripDangerousRulesForAutoMode();
  } else if (previous === ApprovalMode.AUTO && next !== ApprovalMode.AUTO) {
    state.permissionManager?.restoreDangerousRules();
  }
}

export function getConfigManualPlanExitNoticeEventState(
  target: Config,
): ManualPlanExitNoticeEventState {
  const state = target as unknown as ApprovalModeConfigState;
  if (
    !Object.prototype.hasOwnProperty.call(
      target,
      'manualPlanExitNoticeEventState',
    ) &&
    Object.prototype.hasOwnProperty.call(target, 'approvalMode')
  ) {
    const inheritedEvent = state.manualPlanExitNoticeEventState;
    state.manualPlanExitNoticeEventState = inheritedEvent
      ? { ...inheritedEvent }
      : { version: 0, kind: 'clear' };
  }
  return state.manualPlanExitNoticeEventState;
}

export function getOwnConfigManualPlanExitNoticeCursorState(
  target: Config,
): ManualPlanExitNoticeCursorState {
  const state = target as unknown as ApprovalModeConfigState;
  if (
    !Object.prototype.hasOwnProperty.call(
      target,
      'manualPlanExitNoticeCursorState',
    )
  ) {
    state.manualPlanExitNoticeCursorState = { seenVersion: 0 };
  }
  return state.manualPlanExitNoticeCursorState!;
}

export function setConfigApprovalMode(
  target: Config,
  mode: ApprovalMode,
  options: SetApprovalModeOptions | undefined,
  isRootConfig: boolean,
): void {
  const state = target as unknown as ApprovalModeConfigState;
  // Specialized execution overlays install an own method that owns
  // child-local approval state; a bare derived Config must stay immutable.
  if (
    isDerivedConfig(target) &&
    !Object.prototype.hasOwnProperty.call(target, 'setApprovalMode')
  ) {
    throw new Error('Derived Configs cannot change approval mode');
  }
  if (
    // Optional call: per-agent configs built over a partial parent (e.g.
    // InProcessBackend's) may not carry the method.
    state.isSessionAgentSession?.() === true &&
    mode !== ApprovalMode.DEFAULT &&
    mode !== ApprovalMode.PLAN
  ) {
    throw new Error(SESSION_AGENT_APPROVAL_MODE_ERROR);
  }
  if (
    !state.isTrustedFolder() &&
    mode !== ApprovalMode.DEFAULT &&
    mode !== ApprovalMode.PLAN
  ) {
    throw new TrustGateError(
      'Cannot enable privileged approval modes in an untrusted folder.',
    );
  }
  // Strip over-broad allow rules (Bash interpreter wildcards, any Agent /
  // Skill allow) on AUTO entry; restore them on AUTO exit. Settings on
  // disk are NEVER touched — this is a runtime-only adjustment of the
  // active PermissionManager rule set. The PermissionManager is `null`
  // until initialize() is called, so skip the hook on early-startup
  // mode changes (the strip will happen via initialize for AUTO-default
  // sessions).
  const fromMode = state.approvalMode;
  const previousPolicy = getToolApprovalMode(target, ToolNames.SHELL);
  const nextPolicy =
    mode === ApprovalMode.PLAN
      ? (state.getPlanExecutionMode?.() ??
        (fromMode === ApprovalMode.PLAN
          ? (state.getPrePlanMode?.() ?? ApprovalMode.DEFAULT)
          : fromMode))
      : mode;
  updateConfigAutoModePermissionRules(target, previousPolicy, nextPolicy);
  // Update all mode bookkeeping only after fallible transition work has
  // succeeded, so callers never observe a partially applied mode change.
  let noticeEvent = getConfigManualPlanExitNoticeEventState(target);
  if (!Object.prototype.hasOwnProperty.call(target, 'approvalMode')) {
    noticeEvent = { ...noticeEvent };
    state.manualPlanExitNoticeEventState = noticeEvent;
  }
  if (mode === ApprovalMode.PLAN && fromMode !== ApprovalMode.PLAN) {
    if (!isDerivedConfig(target)) {
      state.goalProposalApprovalController?.abort();
    }
    state.prePlanMode = fromMode;
    noticeEvent.version++;
    noticeEvent.kind = 'clear';
  } else if (mode !== ApprovalMode.PLAN && fromMode === ApprovalMode.PLAN) {
    state.prePlanMode = undefined;
    noticeEvent.version++;
    noticeEvent.kind =
      options?.fromApprovedPlanExit || options?.fromSessionRestore
        ? 'clear'
        : 'manual-exit';
    if (options?.fromApprovedPlanExit && isRootConfig) {
      state.approveSessionWorkflowPlanRevision?.();
    }
  }
  // Any deliberate mode change invalidates the AUTO denialTracking signal.
  if (fromMode !== mode) {
    state.autoModeDenialState = resetDenialState();
  }
  state.approvalMode = mode;
  if (mode !== ApprovalMode.PLAN) state.planExecutionMode = undefined;
  if (fromMode !== mode) {
    state.approvalModeRevision++;
    if (!isDerivedConfig(target)) {
      state.notifyApprovalModeChangeListeners?.();
    }
  }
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

  const derived = deriveConfig(base, {
    getApprovalMode: getConfigApprovalMode,
    getPlanExecutionMode: getConfigPlanExecutionMode,
  });
  const state = derived as unknown as {
    approvalMode: ApprovalMode;
    prePlanMode?: ApprovalMode;
    planExecutionMode?: ApprovalMode;
    approvalModeRevision: number;
    manualPlanExitNoticeEventState: ManualPlanExitNoticeEventState;
    autoModeDenialState: AutoModeDenialState;
    classifierHealth?: { scope: string; health: ClassifierHealth };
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
  // A local revision restarts at 0, so never inherit the parent's earlier scope.
  state.classifierHealth = undefined;

  Object.defineProperty(derived, 'setApprovalMode', {
    value: (
      nextMode: ApprovalMode,
      setOptions?: SetApprovalModeOptions,
    ): void => {
      const beforePolicy = getToolApprovalMode(derived, ToolNames.SHELL);
      const hadOwnPermissionManager = Object.hasOwn(
        derived,
        'permissionManager',
      );
      const ownPermissionManager = state.permissionManager;
      state.permissionManager = null;
      try {
        setConfigApprovalMode(derived, nextMode, setOptions, false);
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

  return {
    config: derived,
    cleanup: releaseAutoOverride,
    acquireAutoApprovalOverride: () => {
      if (getToolApprovalMode(derived, ToolNames.SHELL) === ApprovalMode.AUTO) {
        acquireAutoOverride();
      }
    },
  };
}
