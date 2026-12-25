import { useEffect, useState } from 'react';
import type {
  ManagedAgentProvider,
  ManagedModelPreferencesSnapshot,
  ManagedModelPreset,
} from './managed-agent-provider';

export function useManagedCreationModel(
  preferences: ManagedAgentProvider['modelPreferences'],
  workspaceId: string,
  presets: readonly ManagedModelPreset[],
  fallback: ManagedModelPreset,
  effortSupported: boolean,
  handoffAgent?: string,
) {
  const [explicit, select] = useState<string>();
  const [result, setResult] = useState<{
    preferences: typeof preferences;
    workspaceId: string;
    value?: ManagedModelPreferencesSnapshot;
  }>();
  useEffect(() => {
    if (!preferences || !workspaceId) {
      setResult(undefined);
      return;
    }
    let request: AbortController;
    const refresh = () => {
      request?.abort();
      request = new AbortController();
      const { signal } = request;
      setResult(undefined);
      void preferences
        .query({ workspaceId }, { signal })
        .catch(() => undefined)
        .then((value) => {
          if (!signal.aborted) setResult({ preferences, workspaceId, value });
        });
    };
    refresh();
    const unsubscribe = preferences.subscribe?.(refresh);
    return () => {
      unsubscribe?.();
      request.abort();
    };
  }, [preferences, workspaceId]);

  const current =
    result?.preferences === preferences && result?.workspaceId === workspaceId
      ? result
      : undefined;
  const snapshot = current?.value;
  const catalog = new Map(
    snapshot?.models.map((model) => [model.modelId, model]),
  );
  const models = presets.filter(
    (item) =>
      !snapshot ||
      !item.modelId ||
      item.agentId !== fallback.agentId ||
      catalog.has(item.modelId),
  );
  if (!models.length) models.push(fallback);
  for (const model of snapshot?.models ?? []) {
    if (
      !models.some((item) => (item.modelId ?? item.agentId) === model.modelId)
    ) {
      models.push({
        agentId: fallback.agentId,
        modelId: model.modelId,
        label: model.label,
      });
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
        ) &&
        (!selection.reasoningEffort ||
          (effortSupported &&
            catalog
              .get(selection.modelId)
              ?.reasoningEfforts?.includes(selection.reasoningEffort))),
    );
  const handoff =
    models.find((item) => item.agentId === handoffAgent) ??
    (handoffAgent === fallback.agentId ? fallback : undefined);
  const manual = models.find(
    (item) => (item.modelId ?? item.agentId) === explicit,
  );
  const inherited = manual || handoff ? undefined : preferred;
  const selectedPreset =
    manual ??
    handoff ??
    (inherited && models.find((item) => item.modelId === inherited.modelId)) ??
    models.find((item) => item.agentId === fallback.agentId) ??
    models[0]!;
  const selectedModel = selectedPreset.modelId ?? selectedPreset.agentId;
  return {
    availableModels: models,
    selectedPreset,
    selectedModel,
    setSelectedModel: select,
    reasoningEffort: inherited?.reasoningEffort,
    loading: Boolean(preferences && workspaceId && !current),
  };
}
