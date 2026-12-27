/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

export type NewSessionModelPolicyMode =
  | 'default'
  | 'pinned'
  | 'last-used'
  | 'inherit'
  | 'unavailable';

export type NewSessionEffortPolicyMode =
  | 'default'
  | 'last-used'
  | 'inherit'
  | 'lowest'
  | 'balanced'
  | 'highest'
  | 'none'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max';

export type NewSessionPolicyScope = 'user' | 'workspace';

export type NewSessionReasoningTier =
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max';

export type NewSessionReasoningSelection =
  | 'none'
  | 'default'
  | NewSessionReasoningTier;

export interface NewSessionReasoningPreview {
  enabled: boolean;
  effort: NewSessionReasoningSelection;
  efforts: readonly NewSessionReasoningTier[];
  defaultEffort?: NewSessionReasoningTier;
  enableValue?: 'default';
  canEnable?: false;
  canDisable?: boolean;
}

export interface NewSessionPolicyPreviewInput {
  modelMode: NewSessionModelPolicyMode;
  modelId?: string;
  modelScope?: NewSessionPolicyScope;
  effortMode: NewSessionEffortPolicyMode;
  reasoningEffort?: NewSessionReasoningSelection;
  effortScope?: NewSessionPolicyScope;
}

export interface NewSessionPolicyStorageScope {
  daemonBaseUrl?: string;
  workspaceCwd?: string;
  providerKey?: string;
  workspaceId?: string | null;
}

export interface ModelRouteIdentity {
  id: string;
  authType?: string;
  baseUrl?: string;
  envKey?: string;
}

export interface WelcomePolicyModelCandidate extends ModelRouteIdentity {
  disabled?: boolean;
  reasoningPreview?: NewSessionReasoningPreview;
}

export interface StoredLastUsedSessionSelection {
  modelRouteDigest?: string;
  modelId?: string;
  reasoningEffort?: NewSessionReasoningSelection;
  updatedAt: number;
}

export interface LastUsedSessionSelectionPatch {
  modelRouteDigest?: string;
  modelId?: string;
  model?: ModelRouteIdentity;
  reasoningEffort?: NewSessionReasoningSelection;
  updatedAt?: number;
}

export interface ActiveSessionPolicySnapshot {
  workspaceCwd?: string;
  modelId?: string;
  modelRouteDigest?: string;
  reasoningEffort?: NewSessionReasoningSelection;
}

export interface CaptureActiveSessionSelectionInput {
  workspaceCwd?: string;
  modelId?: string;
  modelRouteDigest?: string;
  modelRoutes?: ReadonlyMap<string, string>;
  availableModels?: readonly WelcomePolicyModelCandidate[];
  reasoningEffort?: NewSessionReasoningSelection;
  reasoning?: Pick<
    NewSessionReasoningPreview,
    'enabled' | 'effort' | 'efforts' | 'enableValue'
  >;
}

export interface ResolveEffortPolicyInput {
  effortMode: NewSessionEffortPolicyMode;
  reasoningPreview?: NewSessionReasoningPreview;
  lastUsedEffort?: NewSessionReasoningSelection;
  inheritedEffort?: NewSessionReasoningSelection;
}

export interface ResolvedEffortPolicy {
  reasoningEffort?: NewSessionReasoningSelection;
  clamped?: boolean;
  applied: boolean;
}

export type WelcomeNewSessionModelSource =
  | 'agent-default'
  | 'pinned-user'
  | 'pinned-workspace'
  | 'last-used'
  | 'inherit'
  | 'unavailable-fallback';

export type WelcomeNewSessionEffortSource =
  | 'model-default'
  | 'policy-user'
  | 'policy-workspace'
  | 'last-used'
  | 'inherit';

export interface ResolveWelcomeNewSessionDraftInput {
  policy?: NewSessionPolicyPreviewInput;
  agentDefaultModelId?: string;
  availableModels: readonly WelcomePolicyModelCandidate[];
  lastUsed?: StoredLastUsedSessionSelection;
  inherited?: ActiveSessionPolicySnapshot;
  workspaceCwd?: string;
}

export interface ResolvedWelcomeNewSessionDraft {
  modelId?: string;
  modelSource: WelcomeNewSessionModelSource;
  requiresExplicitModelSubmit: boolean;
  reasoningEffort?: NewSessionReasoningSelection;
  effortSource: WelcomeNewSessionEffortSource;
  effortMode: NewSessionEffortPolicyMode;
  requiresExplicitEffortSubmit: boolean;
  policyUnavailable?: boolean;
  effortClamped?: boolean;
}

export type NewSessionPolicyStorage = Pick<Storage, 'getItem' | 'setItem'>;

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

const REASONING_EFFORT_RANKS: Record<NewSessionReasoningTier, number> = {
  low: 20,
  medium: 30,
  high: 40,
  xhigh: 60,
  max: 70,
};

const VALID_REASONING_SELECTIONS = new Set<string>([
  'none',
  'default',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

function digest(value: string): string {
  return bytesToHex(sha256(value));
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_RE.test(value);
}

function isReasoningSelection(
  value: unknown,
): value is NewSessionReasoningSelection {
  return typeof value === 'string' && VALID_REASONING_SELECTIONS.has(value);
}

function isReasoningTier(value: unknown): value is NewSessionReasoningTier {
  return typeof value === 'string' && value in REASONING_EFFORT_RANKS;
}

function normalizeDaemonBaseUrl(baseUrl: string): [string, string] | undefined {
  const trimmed = baseUrl.trim();
  if (!trimmed) {
    return typeof window === 'undefined'
      ? undefined
      : [window.location.origin, ''];
  }
  try {
    const url = new URL(
      trimmed,
      typeof window === 'undefined' ? undefined : window.location.href,
    );
    return [url.origin, url.pathname.replace(/\/+$/, '')];
  } catch {
    return undefined;
  }
}

function resolveDefaultStorage(): NewSessionPolicyStorage | undefined {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

export function newSessionLastUsedStorageKey(
  scope: NewSessionPolicyStorageScope,
): string | undefined {
  if (scope.providerKey && scope.workspaceId) {
    return `qwen:new-session-last-used:managed:${digest(
      JSON.stringify([scope.providerKey, scope.workspaceId]),
    )}`;
  }
  if (scope.workspaceCwd && scope.daemonBaseUrl !== undefined) {
    const endpoint = normalizeDaemonBaseUrl(scope.daemonBaseUrl);
    if (!endpoint) return undefined;
    return `qwen:new-session-last-used:daemon:${digest(
      JSON.stringify([...endpoint, scope.workspaceCwd]),
    )}`;
  }
  return undefined;
}

export function computeModelRouteDigest(model: ModelRouteIdentity): string {
  return digest(
    JSON.stringify([
      model.id,
      model.authType,
      model.baseUrl?.split(/[?#]/, 1)[0],
      model.envKey,
    ]),
  );
}

function parseStoredLastUsed(
  raw: string | null,
): StoredLastUsedSessionSelection | undefined {
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  const modelRouteDigest = isSha256Hex(record['modelRouteDigest'])
    ? record['modelRouteDigest']
    : undefined;
  const modelId =
    modelRouteDigest &&
    typeof record['modelId'] === 'string' &&
    record['modelId'].trim().length > 0
      ? record['modelId']
      : undefined;
  const reasoningEffort = isReasoningSelection(record['reasoningEffort'])
    ? record['reasoningEffort']
    : undefined;
  if (!modelRouteDigest && !reasoningEffort) {
    return undefined;
  }
  const rawUpdatedAt = record['updatedAt'];
  const updatedAt =
    typeof rawUpdatedAt === 'number' &&
    Number.isFinite(rawUpdatedAt) &&
    rawUpdatedAt >= 0
      ? rawUpdatedAt
      : 0;
  return {
    ...(modelRouteDigest ? { modelRouteDigest } : {}),
    ...(modelId ? { modelId } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    updatedAt,
  };
}

export function readLastUsedSessionSelection(
  storageKey: string | undefined,
  storage: NewSessionPolicyStorage | undefined = resolveDefaultStorage(),
): StoredLastUsedSessionSelection | undefined {
  if (!storageKey || !storage) return undefined;
  let raw: string | null;
  try {
    raw = storage.getItem(storageKey);
  } catch {
    return undefined;
  }
  return parseStoredLastUsed(raw);
}

export function recordLastUsedSessionSelection(
  storageKey: string | undefined,
  selection: LastUsedSessionSelectionPatch,
  storage: NewSessionPolicyStorage | undefined = resolveDefaultStorage(),
): StoredLastUsedSessionSelection | undefined {
  if (!storageKey || !storage) return undefined;

  const hasModelIdentity = Boolean(selection.model?.id?.trim());
  const nextModelDigest = hasModelIdentity
    ? computeModelRouteDigest(selection.model!)
    : isSha256Hex(selection.modelRouteDigest)
      ? selection.modelRouteDigest
      : undefined;
  const nextModelId = hasModelIdentity
    ? selection.model!.id
    : nextModelDigest &&
        typeof selection.modelId === 'string' &&
        selection.modelId.trim().length > 0
      ? selection.modelId
      : undefined;
  const nextEffort = isReasoningSelection(selection.reasoningEffort)
    ? selection.reasoningEffort
    : undefined;

  if (!nextModelDigest && !nextEffort) {
    return undefined;
  }

  const existing = readLastUsedSessionSelection(storageKey, storage);
  const modelRouteDigest = nextModelDigest ?? existing?.modelRouteDigest;
  let modelId: string | undefined;
  if (nextModelDigest) {
    modelId =
      nextModelId ??
      (existing?.modelRouteDigest === nextModelDigest
        ? existing.modelId
        : undefined);
  } else {
    modelId = existing?.modelId;
  }
  const reasoningEffort = nextEffort ?? existing?.reasoningEffort;
  const updatedAt =
    typeof selection.updatedAt === 'number' &&
    Number.isFinite(selection.updatedAt) &&
    selection.updatedAt >= 0
      ? selection.updatedAt
      : Date.now();

  const merged: StoredLastUsedSessionSelection = {
    ...(modelRouteDigest ? { modelRouteDigest } : {}),
    ...(modelId ? { modelId } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    updatedAt,
  };

  try {
    storage.setItem(storageKey, JSON.stringify(merged));
    return merged;
  } catch {
    return undefined;
  }
}

function findCandidateByRouteDigest<T extends WelcomePolicyModelCandidate>(
  routeDigest: string | undefined,
  expectedModelId: string | undefined,
  availableModels: readonly T[],
): T | undefined {
  if (!isSha256Hex(routeDigest)) return undefined;
  for (const candidate of availableModels) {
    if (!candidate.id || candidate.disabled) continue;
    if (expectedModelId && expectedModelId !== candidate.id) continue;
    if (computeModelRouteDigest(candidate) === routeDigest) {
      return candidate;
    }
  }
  return undefined;
}

export function matchLastUsedModel<T extends WelcomePolicyModelCandidate>(
  stored: StoredLastUsedSessionSelection | undefined,
  availableModels: readonly T[],
): T | undefined {
  return findCandidateByRouteDigest(
    stored?.modelRouteDigest,
    stored?.modelId,
    availableModels,
  );
}

export function captureActiveSessionSelection(
  input: CaptureActiveSessionSelectionInput,
): ActiveSessionPolicySnapshot | undefined {
  const modelId = input.modelId?.trim() || undefined;
  let modelRouteDigest: string | undefined;
  if (isSha256Hex(input.modelRouteDigest)) {
    modelRouteDigest = input.modelRouteDigest;
  } else if (modelId) {
    const mapped = input.modelRoutes?.get(modelId);
    if (isSha256Hex(mapped)) {
      modelRouteDigest = mapped;
    } else if (input.availableModels) {
      const matched = input.availableModels.find(
        (candidate) => !candidate.disabled && candidate.id === modelId,
      );
      if (matched) {
        modelRouteDigest = computeModelRouteDigest(matched);
      }
    }
  }

  let reasoningEffort: NewSessionReasoningSelection | undefined;
  if (isReasoningSelection(input.reasoningEffort)) {
    reasoningEffort = input.reasoningEffort;
  } else if (input.reasoning) {
    if (!input.reasoning.enabled) {
      reasoningEffort = 'none';
    } else if (
      input.reasoning.efforts.length === 0 ||
      input.reasoning.enableValue === 'default'
    ) {
      reasoningEffort = 'default';
    } else {
      reasoningEffort = isReasoningTier(input.reasoning.effort)
        ? input.reasoning.effort
        : 'default';
    }
  }

  if (!modelId && !modelRouteDigest && !reasoningEffort) {
    return undefined;
  }

  return {
    ...(input.workspaceCwd ? { workspaceCwd: input.workspaceCwd } : {}),
    ...(modelId ? { modelId } : {}),
    ...(modelRouteDigest ? { modelRouteDigest } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

export function matchInheritedModel<T extends WelcomePolicyModelCandidate>(
  inherited: ActiveSessionPolicySnapshot | undefined,
  availableModels: readonly T[],
  workspaceCwd?: string,
): T | undefined {
  if (!inherited) return undefined;
  if (
    workspaceCwd &&
    inherited.workspaceCwd &&
    inherited.workspaceCwd !== workspaceCwd
  ) {
    return undefined;
  }

  if (inherited.modelRouteDigest !== undefined) {
    return findCandidateByRouteDigest(
      inherited.modelRouteDigest,
      inherited.modelId,
      availableModels,
    );
  }

  if (!inherited.modelId) return undefined;
  return availableModels.find(
    (candidate) =>
      Boolean(candidate.id) &&
      !candidate.disabled &&
      candidate.id === inherited.modelId,
  );
}

function getRankedEfforts(
  efforts: readonly NewSessionReasoningTier[],
): NewSessionReasoningTier[] {
  const unique = new Set<NewSessionReasoningTier>();
  for (const tier of efforts) {
    if (isReasoningTier(tier)) {
      unique.add(tier);
    }
  }
  return [...unique].sort(
    (a, b) => REASONING_EFFORT_RANKS[a] - REASONING_EFFORT_RANKS[b],
  );
}

function analyzeReasoningPreview(preview: NewSessionReasoningPreview) {
  const ranked = getRankedEfforts(preview.efforts);
  return {
    ranked,
    canDisable: preview.canDisable !== false,
    canSelectEnabled: !(preview.canEnable === false && !preview.enabled),
    toggleOnly:
      ranked.length === 0 ||
      preview.enableValue === 'default' ||
      preview.canEnable === false,
  };
}

function clampTierToSupported(
  requested: NewSessionReasoningTier,
  rankedSupported: readonly NewSessionReasoningTier[],
): { tier: NewSessionReasoningTier; clamped: boolean } {
  if (rankedSupported.includes(requested)) {
    return { tier: requested, clamped: false };
  }
  const requestedRank = REASONING_EFFORT_RANKS[requested];
  for (const tier of rankedSupported) {
    if (REASONING_EFFORT_RANKS[tier] >= requestedRank) {
      return { tier, clamped: true };
    }
  }
  return { tier: rankedSupported[rankedSupported.length - 1]!, clamped: true };
}

function clampSelectionToPreview(
  selection: NewSessionReasoningSelection,
  preview: NewSessionReasoningPreview,
): ResolvedEffortPolicy {
  const { ranked, canDisable, canSelectEnabled, toggleOnly } =
    analyzeReasoningPreview(preview);

  if (selection === 'none') {
    if (canDisable) {
      return { reasoningEffort: 'none', applied: true };
    }
    if (!toggleOnly && ranked.length > 0 && canSelectEnabled) {
      return { reasoningEffort: ranked[0], clamped: true, applied: true };
    }
    return { applied: false };
  }

  if (!canSelectEnabled) {
    return { applied: false };
  }

  if (selection === 'default') {
    return { reasoningEffort: 'default', applied: true };
  }

  if (toggleOnly) {
    return { reasoningEffort: 'default', clamped: true, applied: true };
  }

  const { tier, clamped } = clampTierToSupported(selection, ranked);
  return {
    reasoningEffort: tier,
    ...(clamped ? { clamped: true } : {}),
    applied: true,
  };
}

export function resolveEffortPolicyForPreview(
  input: ResolveEffortPolicyInput,
): ResolvedEffortPolicy {
  const { effortMode, reasoningPreview, lastUsedEffort, inheritedEffort } =
    input;

  if (effortMode === 'default' || !reasoningPreview) {
    return { applied: false };
  }

  if (effortMode === 'last-used') {
    return isReasoningSelection(lastUsedEffort)
      ? clampSelectionToPreview(lastUsedEffort, reasoningPreview)
      : { applied: false };
  }

  if (effortMode === 'inherit') {
    return isReasoningSelection(inheritedEffort)
      ? clampSelectionToPreview(inheritedEffort, reasoningPreview)
      : { applied: false };
  }

  const { ranked, canDisable, canSelectEnabled, toggleOnly } =
    analyzeReasoningPreview(reasoningPreview);

  if (effortMode === 'lowest') {
    if (canDisable) {
      return { reasoningEffort: 'none', applied: true };
    }
    if (!toggleOnly && ranked.length > 0 && canSelectEnabled) {
      return { reasoningEffort: ranked[0], applied: true };
    }
    return { applied: false };
  }

  if (effortMode === 'balanced') {
    if (!canSelectEnabled) {
      return { applied: false };
    }
    if (toggleOnly) {
      return { reasoningEffort: 'default', applied: true };
    }
    const balanced = ranked.includes('medium')
      ? 'medium'
      : ranked[Math.floor((ranked.length - 1) / 2)]!;
    return { reasoningEffort: balanced, applied: true };
  }

  if (effortMode === 'highest') {
    if (!canSelectEnabled) {
      return { applied: false };
    }
    if (toggleOnly) {
      return { reasoningEffort: 'default', applied: true };
    }
    return { reasoningEffort: ranked[ranked.length - 1]!, applied: true };
  }

  return clampSelectionToPreview(effortMode, reasoningPreview);
}

export function resolveWelcomeNewSessionDraft(
  input: ResolveWelcomeNewSessionDraftInput,
): ResolvedWelcomeNewSessionDraft {
  const {
    policy,
    agentDefaultModelId,
    availableModels,
    lastUsed,
    inherited,
    workspaceCwd,
  } = input;

  const findEnabledById = (
    id: string | undefined,
  ): WelcomePolicyModelCandidate | undefined =>
    id
      ? availableModels.find(
          (candidate) =>
            Boolean(candidate.id) && !candidate.disabled && candidate.id === id,
        )
      : undefined;

  const agentDefaultCandidate = findEnabledById(agentDefaultModelId);
  const fallbackModelId = agentDefaultCandidate?.id ?? agentDefaultModelId;
  const scopedInherited =
    inherited &&
    (!workspaceCwd ||
      !inherited.workspaceCwd ||
      inherited.workspaceCwd === workspaceCwd)
      ? inherited
      : undefined;

  const modelMode = policy?.modelMode ?? 'default';
  let modelId: string | undefined = fallbackModelId;
  let selectedCandidate: WelcomePolicyModelCandidate | undefined =
    agentDefaultCandidate;
  let modelSource: WelcomeNewSessionModelSource = 'agent-default';
  let policyUnavailable = false;

  if (modelMode === 'unavailable') {
    modelSource = 'unavailable-fallback';
    policyUnavailable = true;
  } else if (modelMode === 'pinned') {
    const pinnedId = policy?.modelId?.trim();
    const pinnedCandidate = findEnabledById(pinnedId);
    if (pinnedCandidate) {
      modelId = pinnedCandidate.id;
      selectedCandidate = pinnedCandidate;
      modelSource =
        policy?.modelScope === 'workspace' ? 'pinned-workspace' : 'pinned-user';
    } else if (pinnedId && availableModels.length === 0) {
      modelId = pinnedId;
      selectedCandidate = undefined;
      modelSource =
        policy?.modelScope === 'workspace' ? 'pinned-workspace' : 'pinned-user';
    } else {
      modelSource = 'unavailable-fallback';
      policyUnavailable = true;
    }
  } else if (modelMode === 'last-used') {
    const matched = matchLastUsedModel(lastUsed, availableModels);
    if (matched) {
      modelId = matched.id;
      selectedCandidate = matched;
      modelSource = 'last-used';
    }
  } else if (modelMode === 'inherit') {
    const matched = matchInheritedModel(
      scopedInherited,
      availableModels,
      workspaceCwd,
    );
    if (matched) {
      modelId = matched.id;
      selectedCandidate = matched;
      modelSource = 'inherit';
    }
  }

  const requiresExplicitModelSubmit =
    policyUnavailable ||
    ((modelSource === 'last-used' || modelSource === 'inherit') &&
      Boolean(modelId) &&
      modelId !== agentDefaultModelId);

  const effortMode: NewSessionEffortPolicyMode =
    policy?.effortMode ?? 'default';
  let reasoningEffort: NewSessionReasoningSelection | undefined;
  let effortSource: WelcomeNewSessionEffortSource = 'model-default';
  let effortClamped = false;

  if (effortMode !== 'default') {
    if (selectedCandidate?.reasoningPreview) {
      const resolvedEffort = resolveEffortPolicyForPreview({
        effortMode,
        reasoningPreview: selectedCandidate.reasoningPreview,
        lastUsedEffort: lastUsed?.reasoningEffort,
        inheritedEffort: scopedInherited?.reasoningEffort,
      });
      if (resolvedEffort.applied && resolvedEffort.reasoningEffort) {
        reasoningEffort = resolvedEffort.reasoningEffort;
        effortClamped = resolvedEffort.clamped === true;
        if (effortMode === 'last-used' || effortMode === 'inherit') {
          effortSource = effortMode;
        } else {
          effortSource =
            policy?.effortScope === 'workspace'
              ? 'policy-workspace'
              : 'policy-user';
        }
      }
    } else if (
      selectedCandidate?.reasoningPreview === undefined &&
      effortMode !== 'last-used' &&
      effortMode !== 'inherit' &&
      isReasoningSelection(policy?.reasoningEffort)
    ) {
      reasoningEffort = policy.reasoningEffort;
      effortSource =
        policy.effortScope === 'workspace' ? 'policy-workspace' : 'policy-user';
    }
  }

  const requiresExplicitEffortSubmit =
    reasoningEffort !== undefined &&
    (effortSource === 'last-used' ||
      effortSource === 'inherit' ||
      requiresExplicitModelSubmit);

  return {
    ...(modelId !== undefined ? { modelId } : {}),
    modelSource,
    requiresExplicitModelSubmit,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    effortSource,
    effortMode,
    requiresExplicitEffortSubmit,
    ...(policyUnavailable ? { policyUnavailable: true } : {}),
    ...(effortClamped ? { effortClamped: true } : {}),
  };
}
