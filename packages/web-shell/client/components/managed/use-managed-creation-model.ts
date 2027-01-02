/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import { isUnsupportedModelPreferencesError } from './managed-agent-provider';
import type {
  ManagedAgentProvider,
  ManagedModelPreferencesSnapshot,
  ManagedModelPreset,
} from './managed-agent-provider';

export type ManagedCreationModelOption = ManagedModelPreset & { key: string };

export function managedModelKey(item: {
  agentId: string;
  modelId?: string;
}): string {
  return item.modelId === undefined
    ? `agent:${encodeURIComponent(item.agentId)}`
    : `model:${encodeURIComponent(item.agentId)}:${encodeURIComponent(item.modelId)}`;
}

type LoadState = {
  preferences: ManagedAgentProvider['modelPreferences'];
  workspaceId: string;
  status: 'loading' | 'ready' | 'failed' | 'unsupported';
  value?: ManagedModelPreferencesSnapshot;
};

export function useManagedCreationModel(
  preferences: ManagedAgentProvider['modelPreferences'],
  workspaceId: string,
  presets: readonly ManagedModelPreset[],
  fallback: ManagedModelPreset,
  effortSupported: boolean,
  handoffAgent?: string,
) {
  const [explicit, select] = useState<string>();
  const [state, setState] = useState<LoadState>();
  const [retryCount, setRetryCount] = useState(0);
  const knownRef = useRef<
    | {
        preferences: NonNullable<typeof preferences>;
        models: ManagedModelPreferencesSnapshot['models'];
        user?: ManagedModelPreferencesSnapshot['user'];
        workspaces: Map<string, ManagedModelPreferencesSnapshot['workspace']>;
      }
    | undefined
  >(undefined);
  const presetsKey = presets.map(managedModelKey).sort().join('|');
  useEffect(() => {
    if (!preferences) {
      setState(undefined);
      return;
    }
    const remember = (
      value: ManagedModelPreferencesSnapshot,
      scope?: string,
    ) => {
      const previous = knownRef.current;
      const workspaces =
        previous?.preferences === preferences
          ? previous.workspaces
          : new Map<string, ManagedModelPreferencesSnapshot['workspace']>();
      if (scope) workspaces.set(scope, value.workspace);
      knownRef.current = {
        preferences,
        models: value.models,
        user: value.user,
        workspaces,
      };
    };
    let request: AbortController | undefined;
    const refresh = (
      saved?: ManagedModelPreferencesSnapshot,
      scope?: string,
    ) => {
      if (saved) remember(saved, scope);
      // Keep listening for confirmed saves while Settings hides the form.
      if (!workspaceId) {
        setState(undefined);
        return;
      }
      request?.abort();
      request = new AbortController();
      const { signal } = request;
      setState({ preferences, workspaceId, status: 'loading' });
      void preferences
        .query({ workspaceId }, { signal })
        .then((value) => {
          if (signal.aborted) return;
          remember(value, workspaceId);
          setState({ preferences, workspaceId, status: 'ready', value });
        })
        .catch((error: unknown) => {
          if (signal.aborted) return;
          const unsupported =
            isUnsupportedModelPreferencesError(error) &&
            knownRef.current?.preferences !== preferences;
          setState({
            preferences,
            workspaceId,
            status: unsupported ? 'unsupported' : 'failed',
          });
        });
    };
    refresh();
    const unsubscribe = preferences.subscribe?.(refresh);
    return () => {
      unsubscribe?.();
      request?.abort();
    };
  }, [preferences, workspaceId, retryCount, presetsKey]);

  const current =
    state &&
    state.preferences === preferences &&
    state.workspaceId === workspaceId
      ? state
      : undefined;
  const loading = Boolean(
    preferences && workspaceId && (!current || current.status === 'loading'),
  );
  const failed = current?.status === 'failed';
  const known =
    knownRef.current && knownRef.current.preferences === preferences
      ? knownRef.current
      : undefined;
  const workspaceKnown = Boolean(known?.workspaces.has(workspaceId));
  const workspacePreference = known?.workspaces.get(workspaceId);
  const snapshot =
    current?.status === 'ready'
      ? current.value
      : workspaceId &&
          known &&
          (failed || current?.status === 'loading' || !current)
        ? {
            models: known.models,
            ...(known.user ? { user: known.user } : {}),
            ...(workspacePreference ? { workspace: workspacePreference } : {}),
          }
        : undefined;
  const catalog = new Map(
    snapshot?.models.map((model) => [model.modelId, model]),
  );
  const fallbackOption: ManagedCreationModelOption = {
    ...fallback,
    key: managedModelKey(fallback),
  };
  const models: ManagedCreationModelOption[] = presets
    .filter(
      (item) =>
        !snapshot ||
        !item.modelId ||
        item.agentId !== fallback.agentId ||
        catalog.has(item.modelId),
    )
    .map((item) => ({ ...item, key: managedModelKey(item) }));
  if (!models.length) models.push(fallbackOption);
  for (const model of snapshot?.models ?? []) {
    if (
      !models.some(
        (item) =>
          item.modelId === model.modelId && item.agentId === fallback.agentId,
      )
    ) {
      const option = {
        agentId: fallback.agentId,
        modelId: model.modelId,
        label: model.label,
      };
      models.push({ ...option, key: managedModelKey(option) });
    }
  }
  const preferred =
    snapshot &&
    [snapshot.workspace, snapshot.user].find(
      (selection) =>
        selection &&
        models.some(
          (item) =>
            item.modelId === selection.modelId &&
            item.agentId === fallback.agentId,
        ),
    );
  const handoffPreset = handoffAgent
    ? presets.find((item) => item.agentId === handoffAgent)
    : undefined;
  const handoff =
    (handoffPreset &&
      models.find((item) => item.key === managedModelKey(handoffPreset))) ??
    (handoffAgent === fallback.agentId
      ? (models.find((item) => item.key === fallbackOption.key) ??
        fallbackOption)
      : undefined);
  if (handoff && !models.some((item) => item.key === handoff.key)) {
    models.push(handoff);
  }
  const manual = models.find((item) => item.key === explicit);
  const manualUnresolved = Boolean(explicit) && !manual;
  const inherited = manual || handoff ? undefined : preferred;
  const selectedPreset =
    manual ??
    handoff ??
    (inherited &&
      models.find(
        (item) =>
          item.modelId === inherited.modelId &&
          item.agentId === fallback.agentId,
      )) ??
    models.find((item) => item.agentId === fallback.agentId) ??
    models[0]!;
  const inheritedEffort =
    inherited?.reasoningEffort &&
    effortSupported &&
    catalog
      .get(inherited.modelId)
      ?.reasoningEfforts?.includes(inherited.reasoningEffort)
      ? inherited.reasoningEffort
      : undefined;
  // Both the mobile sheet and the empty-session select ignore the active row.
  const selectedModel = manualUnresolved ? '' : selectedPreset.key;
  return {
    availableModels: models,
    selectedPreset,
    selectedModel,
    setSelectedModel: (key: string) => {
      if (key === selectedModel) return;
      select(key);
    },
    reasoningEffort: inheritedEffort,
    loading,
    failed,
    retryRequired: manualUnresolved || (failed && !manual && !workspaceKnown),
    retry: () => setRetryCount((count) => count + 1),
  };
}
