/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import type { DaemonConnectionState } from '../daemon/session/types.js';
import { modelRouteKeys } from '../components/model-shortcuts.js';
import {
  buildNewSessionPolicyHint,
  type NewSessionPolicyTranslate,
} from '../components/new-session-policy-hint.js';
import { reasoningPreviewSupports } from '../components/use-composer-effort.js';
import {
  captureActiveSessionSelection,
  newSessionLastUsedStorageKey,
  readLastUsedSessionSelection,
  recordLastUsedSessionSelection,
  resolveWelcomeNewSessionDraft,
  type ActiveSessionPolicySnapshot,
  type NewSessionReasoningSelection,
} from '../utils/new-session-policy.js';

type SessionContextLike = DaemonConnectionState['sessionContext'];

export interface FirstPromptPolicyDecision {
  useWorkspaceDefault: boolean;
  effectiveReasoningEffort: NewSessionReasoningSelection | undefined;
  startupModel: string | undefined;
  recordIfExplicit: () => void;
}

export function resolveFirstPromptPolicyDecision(input: {
  creationSessionContext: SessionContextLike;
  catalogWorkspaceCwd: string | undefined;
  connection: DaemonConnectionState;
  modelId: string | undefined;
  explicitWelcomeModel: string | undefined;
  subscriptionDraftModel: string | undefined;
  reasoningEffort: NewSessionReasoningSelection | undefined;
  welcomePolicy: ReturnType<typeof useWelcomeNewSessionPolicy> | null;
}): FirstPromptPolicyDecision {
  const isStandalone = input.creationSessionContext?.kind === 'standalone';
  const draftProviders = input.connection.providers;
  const draftLastUsedKey =
    !isStandalone && input.catalogWorkspaceCwd
      ? newSessionLastUsedStorageKey({
          daemonBaseUrl: input.welcomePolicy?.daemonBaseUrl ?? '',
          workspaceCwd: input.catalogWorkspaceCwd,
        })
      : undefined;
  const providersMatch =
    !isStandalone &&
    Boolean(input.catalogWorkspaceCwd) &&
    draftProviders?.workspaceCwd === input.catalogWorkspaceCwd;
  const draftPolicyResolved = providersMatch
    ? resolveWelcomeNewSessionDraft({
        policy: draftProviders?.newSessionPolicy,
        agentDefaultModelId: draftProviders?.current?.modelId,
        availableModels: input.connection.models ?? [],
        lastUsed: readLastUsedSessionSelection(draftLastUsedKey),
        inherited: input.welcomePolicy?.inheritedSelectionRef.current,
        workspaceCwd: input.catalogWorkspaceCwd,
      })
    : undefined;
  const supportsStartupConfig =
    input.connection.capabilities?.features?.includes(
      'session_startup_config',
    ) === true;
  const userExplicitlyPickedModel =
    input.explicitWelcomeModel !== undefined &&
    input.explicitWelcomeModel === input.modelId;
  const draftExplicitModel = userExplicitlyPickedModel
    ? input.modelId
    : undefined;
  const draftExplicitModelDigest = draftExplicitModel
    ? modelRouteKeys(input.connection.models).get(draftExplicitModel)
    : undefined;
  const clientPolicyMatchedModel =
    !userExplicitlyPickedModel &&
    draftPolicyResolved !== undefined &&
    draftPolicyResolved.modelId === input.modelId;
  const explicitPolicyMatchedModel =
    userExplicitlyPickedModel &&
    draftPolicyResolved !== undefined &&
    draftPolicyResolved.modelId === input.modelId;
  const clientPolicyEffort =
    !input.reasoningEffort &&
    ((clientPolicyMatchedModel &&
      draftPolicyResolved.requiresExplicitEffortSubmit) ||
      (explicitPolicyMatchedModel &&
        draftPolicyResolved.reasoningEffort !== undefined))
      ? draftPolicyResolved.reasoningEffort
      : undefined;
  const effectiveReasoningEffort = input.reasoningEffort ?? clientPolicyEffort;
  const clientPolicyModelRequiresSubmit =
    clientPolicyMatchedModel && draftPolicyResolved.requiresExplicitModelSubmit;
  const clientPolicyModelStartup =
    clientPolicyModelRequiresSubmit && supportsStartupConfig;
  const effectivePolicyModelId =
    draftPolicyResolved?.modelId ?? draftProviders?.current?.modelId;
  const matchesAgentDefault =
    draftProviders?.workspaceCwd === input.catalogWorkspaceCwd &&
    draftProviders?.current?.modelId === input.modelId;
  const useWorkspaceDefault =
    !effectiveReasoningEffort &&
    !clientPolicyModelRequiresSubmit &&
    draftProviders?.workspaceCwd === input.catalogWorkspaceCwd &&
    effectivePolicyModelId === input.modelId;
  const explicitDefault =
    !effectiveReasoningEffort &&
    (useWorkspaceDefault || matchesAgentDefault) &&
    Boolean(input.catalogWorkspaceCwd) &&
    userExplicitlyPickedModel &&
    supportsStartupConfig;
  const startupModel =
    input.subscriptionDraftModel ??
    (clientPolicyModelStartup || explicitDefault ? input.modelId : undefined);

  return {
    useWorkspaceDefault,
    effectiveReasoningEffort,
    startupModel,
    recordIfExplicit: () => {
      if (
        isStandalone ||
        !draftLastUsedKey ||
        (!draftExplicitModel && !input.reasoningEffort)
      ) {
        return;
      }
      recordLastUsedSessionSelection(draftLastUsedKey, {
        ...(draftExplicitModel
          ? {
              modelId: draftExplicitModel,
              modelRouteDigest: draftExplicitModelDigest,
            }
          : {}),
        ...(input.reasoningEffort
          ? { reasoningEffort: input.reasoningEffort }
          : {}),
      });
      input.welcomePolicy?.bumpLastUsedVersion();
    },
  };
}

export function useWelcomeNewSessionPolicy(input: {
  daemonBaseUrl: string;
  activeWorkspaceCwd: string | undefined;
  sessionIsStandalone: boolean;
  hasAuthoritativeReasoningContext: boolean;
  connection: DaemonConnectionState;
  currentModel: string;
  hasExplicitWelcomeSelection: boolean;
  validPendingReasoningIntent:
    | { modelId: string; value: NewSessionReasoningSelection }
    | undefined;
  t: NewSessionPolicyTranslate;
}) {
  const {
    daemonBaseUrl,
    activeWorkspaceCwd,
    sessionIsStandalone,
    hasAuthoritativeReasoningContext,
    connection,
    currentModel,
    hasExplicitWelcomeSelection,
    validPendingReasoningIntent,
    t,
  } = input;
  const providerCurrentModelId = connection.providers?.current?.modelId;
  const newSessionLastUsedKey = useMemo(
    () =>
      newSessionLastUsedStorageKey({
        daemonBaseUrl,
        workspaceCwd: activeWorkspaceCwd,
      }),
    [daemonBaseUrl, activeWorkspaceCwd],
  );
  const [lastUsedVersion, setLastUsedVersion] = useState(0);
  const bumpLastUsedVersion = useCallback(
    () => setLastUsedVersion((v) => v + 1),
    [],
  );
  const [inheritedSelection, setInheritedSelection] = useState<
    ActiveSessionPolicySnapshot | undefined
  >(undefined);
  const inheritedSelectionRef = useRef<ActiveSessionPolicySnapshot | undefined>(
    undefined,
  );
  inheritedSelectionRef.current = inheritedSelection;

  const isWelcomeDraft =
    !connection.sessionId &&
    !connection.context &&
    !sessionIsStandalone &&
    connection.sessionContext?.kind !== 'live';
  const providersMatch =
    connection.providers !== undefined &&
    (!connection.providers.workspaceCwd ||
      !activeWorkspaceCwd ||
      connection.providers.workspaceCwd === activeWorkspaceCwd);
  const activePolicy = isWelcomeDraft
    ? connection.providers !== undefined
      ? providersMatch
        ? connection.providers.newSessionPolicy
        : undefined
      : connection.newSessionPolicy
    : undefined;
  const lastUsed = useMemo(
    () =>
      isWelcomeDraft
        ? readLastUsedSessionSelection(newSessionLastUsedKey)
        : undefined,
    // `lastUsedVersion` invalidates same-tab localStorage writes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [isWelcomeDraft, newSessionLastUsedKey, lastUsedVersion],
  );
  const draft = useMemo(
    () =>
      isWelcomeDraft
        ? resolveWelcomeNewSessionDraft({
            policy: activePolicy,
            agentDefaultModelId: providersMatch
              ? providerCurrentModelId
              : connection.currentModel,
            availableModels: connection.models ?? [],
            lastUsed,
            inherited: inheritedSelection,
            workspaceCwd: activeWorkspaceCwd,
          })
        : undefined,
    [
      isWelcomeDraft,
      activePolicy,
      providersMatch,
      providerCurrentModelId,
      connection.currentModel,
      connection.models,
      lastUsed,
      inheritedSelection,
      activeWorkspaceCwd,
    ],
  );
  const policyModelId =
    draft &&
    (draft.modelSource === 'pinned-workspace' ||
      draft.modelSource === 'pinned-user' ||
      draft.modelSource === 'last-used' ||
      draft.modelSource === 'inherit')
      ? draft.modelId
      : undefined;
  const welcomeReasoningPreview =
    !connection.sessionId && !connection.context
      ? connection.models?.find((model) => model.id === currentModel)
          ?.reasoningPreview
      : undefined;
  const effectivePolicyReasoningSelection =
    !validPendingReasoningIntent &&
    draft?.reasoningEffort &&
    draft.modelId &&
    currentModel === draft.modelId &&
    welcomeReasoningPreview &&
    reasoningPreviewSupports(welcomeReasoningPreview, draft.reasoningEffort)
      ? draft.reasoningEffort
      : undefined;
  const modelPolicyHint =
    isWelcomeDraft &&
    !hasExplicitWelcomeSelection &&
    !validPendingReasoningIntent &&
    draft &&
    (!draft.modelId || currentModel === draft.modelId)
      ? buildNewSessionPolicyHint(draft, t)
      : undefined;

  const captureInherited = useCallback(
    (
      previousConnection: DaemonConnectionState,
      nextContext: SessionContextLike,
    ) => {
      const captured =
        previousConnection.sessionId &&
        previousConnection.sessionContext?.kind !== 'standalone' &&
        nextContext?.kind !== 'standalone'
          ? captureActiveSessionSelection({
              workspaceCwd: previousConnection.workspaceCwd,
              modelId: previousConnection.currentModel,
              modelRoutes: modelRouteKeys(previousConnection.models),
              reasoning: previousConnection.reasoning,
            })
          : undefined;
      inheritedSelectionRef.current = captured;
      setInheritedSelection(captured);
    },
    [],
  );

  const recordConfirmedModel = useCallback(
    (
      sessionContextKind: NonNullable<SessionContextLike>['kind'] | undefined,
      modelId: string,
      routes: ReadonlyMap<string, string>,
    ) => {
      if (sessionContextKind === 'standalone') return;
      recordLastUsedSessionSelection(newSessionLastUsedKey, {
        modelId,
        modelRouteDigest: routes.get(modelId),
      });
      bumpLastUsedVersion();
    },
    [newSessionLastUsedKey, bumpLastUsedVersion],
  );

  const recordConfirmedEffort = useCallback(
    (
      sessionContextKind: NonNullable<SessionContextLike>['kind'] | undefined,
      value: NewSessionReasoningSelection,
    ) => {
      if (sessionContextKind === 'standalone') return;
      recordLastUsedSessionSelection(newSessionLastUsedKey, {
        reasoningEffort: value,
      });
      bumpLastUsedVersion();
    },
    [newSessionLastUsedKey, bumpLastUsedVersion],
  );

  const agentDefaultModelId =
    isWelcomeDraft && providersMatch ? providerCurrentModelId : undefined;
  const settingsDefaultModelId =
    isWelcomeDraft && policyModelId !== undefined && providerCurrentModelId
      ? providerCurrentModelId
      : undefined;
  const settingsModelConnection = settingsDefaultModelId
    ? {
        sessionId: connection.sessionId,
        currentModel: settingsDefaultModelId,
      }
    : connection;
  const settingsModelCurrent =
    settingsDefaultModelId && currentModel === policyModelId
      ? settingsDefaultModelId
      : currentModel;

  const effectiveWelcomeReasoningSelection =
    validPendingReasoningIntent?.value ?? effectivePolicyReasoningSelection;
  const displayedReasoning = hasAuthoritativeReasoningContext
    ? connection.reasoning
    : welcomeReasoningPreview
      ? {
          ...welcomeReasoningPreview,
          enabled: effectiveWelcomeReasoningSelection
            ? effectiveWelcomeReasoningSelection !== 'none'
            : welcomeReasoningPreview.enabled,
          effort:
            effectiveWelcomeReasoningSelection === 'none' ||
            effectiveWelcomeReasoningSelection === 'default'
              ? (welcomeReasoningPreview.defaultEffort ?? 'default')
              : (effectiveWelcomeReasoningSelection ??
                welcomeReasoningPreview.effort),
        }
      : undefined;

  return {
    daemonBaseUrl,
    isWelcomeDraft,
    policyModelId,
    agentDefaultModelId,
    displayedReasoning,
    modelPolicyHint,
    settingsModelConnection,
    settingsModelCurrent,
    inheritedSelectionRef,
    bumpLastUsedVersion,
    captureInherited,
    recordConfirmedModel,
    recordConfirmedEffort,
  };
}

function isSessionPolicySettingKey(key: string): boolean {
  return (
    key === 'serve.newSessionModel' ||
    key === 'serve.subSessionModel' ||
    key === 'serve.newSessionEffort' ||
    key === 'serve.subSessionEffort'
  );
}

export async function refreshPolicyPreviewAfterSettingSave(
  sessionActions: {
    refreshModels: (
      beforeRefresh?: undefined,
      options?: { reloadProviders?: boolean },
    ) => Promise<unknown>;
  },
  key: string,
): Promise<void> {
  if (!isSessionPolicySettingKey(key)) return;
  try {
    await sessionActions.refreshModels(undefined, { reloadProviders: false });
  } catch {
    // Preview refresh is best-effort; the saved value remains on disk.
  }
}

export function withPolicyPreviewRefresh<
  T extends {
    setValue?: (
      scope: 'workspace' | 'user',
      key: string,
      value: unknown,
    ) => Promise<unknown>;
    unsetValue?: (scope: 'workspace' | 'user', key: string) => Promise<unknown>;
  },
>(
  settingsState: T,
  sessionActions: Parameters<typeof refreshPolicyPreviewAfterSettingSave>[0],
  options: { includeWorkspaceScope?: boolean } = {},
): T {
  const includeWorkspaceScope = options.includeWorkspaceScope ?? true;
  const refreshAfterSave = async (scope: 'workspace' | 'user', key: string) => {
    if (!includeWorkspaceScope && scope === 'workspace') return;
    await refreshPolicyPreviewAfterSettingSave(sessionActions, key);
  };
  const setValue = settingsState.setValue;
  const unsetValue = settingsState.unsetValue;
  const wrapped = {
    ...settingsState,
    ...(setValue
      ? {
          setValue: async (
            scope: 'workspace' | 'user',
            key: string,
            value: unknown,
          ) => {
            const result = await setValue(scope, key, value);
            await refreshAfterSave(scope, key);
            return result;
          },
        }
      : {}),
    ...(unsetValue
      ? {
          unsetValue: async (scope: 'workspace' | 'user', key: string) => {
            const result = await unsetValue(scope, key);
            await refreshAfterSave(scope, key);
            return result;
          },
        }
      : {}),
  };
  return wrapped as T;
}

export function useSyncWelcomePolicyModel(input: {
  welcomePolicy: ReturnType<typeof useWelcomeNewSessionPolicy>;
  connection: DaemonConnectionState;
  logicalSessionKey: string | undefined;
  explicitWelcomeSelection: MutableRefObject<string | undefined>;
  subscriptionDraftModelRef: MutableRefObject<
    { modelId: string; sourceVersion: number } | undefined
  >;
  composerSourceVersionRef: MutableRefObject<number>;
  setCurrentModel: Dispatch<SetStateAction<string>>;
}) {
  const {
    welcomePolicy,
    connection,
    logicalSessionKey,
    explicitWelcomeSelection,
    subscriptionDraftModelRef,
    composerSourceVersionRef,
    setCurrentModel,
  } = input;
  const { isWelcomeDraft, policyModelId, agentDefaultModelId } = welcomePolicy;
  const effectiveConnectionModel =
    isWelcomeDraft && policyModelId ? policyModelId : connection.currentModel;
  const prevConnectionModelRef = useRef(effectiveConnectionModel);
  const prevWelcomePolicyModelRef = useRef(policyModelId);
  const draft = subscriptionDraftModelRef.current;
  const staleDraft =
    draft && draft.sourceVersion !== composerSourceVersionRef.current;
  useLayoutEffect(() => {
    const policyCleared =
      prevWelcomePolicyModelRef.current !== undefined &&
      policyModelId === undefined;
    const next =
      policyCleared && agentDefaultModelId
        ? agentDefaultModelId
        : effectiveConnectionModel;
    // A late standalone options publish lands as an undefined→value change;
    // never let it overwrite a model the user already picked while waiting.
    const wasLateHydration =
      prevConnectionModelRef.current === undefined && next !== undefined;
    prevConnectionModelRef.current = next;
    prevWelcomePolicyModelRef.current = policyModelId;
    if (connection.sessionId) {
      explicitWelcomeSelection.current = undefined;
    }
    const draft = subscriptionDraftModelRef.current;
    if (
      !connection.sessionId &&
      draft?.sourceVersion === composerSourceVersionRef.current
    ) {
      return;
    }
    if (!connection.sessionId && explicitWelcomeSelection.current) {
      return;
    }
    if (staleDraft) subscriptionDraftModelRef.current = undefined;
    setCurrentModel((prev) => (wasLateHydration && prev ? prev : (next ?? '')));
  }, [
    staleDraft,
    effectiveConnectionModel,
    policyModelId,
    agentDefaultModelId,
    connection.sessionId,
    logicalSessionKey,
    explicitWelcomeSelection,
    subscriptionDraftModelRef,
    composerSourceVersionRef,
    setCurrentModel,
  ]);
}
