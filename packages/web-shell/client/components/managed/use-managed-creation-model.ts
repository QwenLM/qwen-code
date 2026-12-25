import { useEffect, useRef, useState } from 'react';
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

function isUnsupportedPreferencesError(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('status' in error)) {
    return false;
  }
  const status = (error as { status?: unknown }).status;
  return status === 404 || status === 405 || status === 501;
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
  const supportedRef = useRef<NonNullable<typeof preferences> | undefined>(
    undefined,
  );
  const knownRef = useRef<
    | {
        preferences: NonNullable<typeof preferences>;
        models: ManagedModelPreferencesSnapshot['models'];
        user?: ManagedModelPreferencesSnapshot['user'];
        workspaces: Map<string, ManagedModelPreferencesSnapshot['workspace']>;
      }
    | undefined
  >(undefined);
  useEffect(() => {
    if (!preferences || !workspaceId) {
      setState(undefined);
      return;
    }
    let request: AbortController;
    const refresh = () => {
      request?.abort();
      request = new AbortController();
      const { signal } = request;
      setState({ preferences, workspaceId, status: 'loading' });
      void preferences
        .query({ workspaceId }, { signal })
        .then((value) => {
          if (signal.aborted) return;
          let known = knownRef.current;
          if (!known || known.preferences !== preferences) {
            known = {
              preferences,
              models: value.models,
              user: value.user,
              workspaces: new Map(),
            };
            knownRef.current = known;
          } else {
            known.models = value.models;
            known.user = value.user;
          }
          known.workspaces.set(workspaceId, value.workspace);
          supportedRef.current = preferences;
          setState({ preferences, workspaceId, status: 'ready', value });
        })
        .catch((error: unknown) => {
          if (signal.aborted) return;
          const unsupported =
            isUnsupportedPreferencesError(error) &&
            (!workspaceId || supportedRef.current !== preferences);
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
  }, [preferences, workspaceId, retryCount]);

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
      : failed && known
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
        ) &&
        (!selection.reasoningEffort ||
          (effortSupported &&
            catalog
              .get(selection.modelId)
              ?.reasoningEfforts?.includes(selection.reasoningEffort))),
    );
  const handoff =
    models.find((item) => item.agentId === handoffAgent) ??
    (handoffAgent === fallback.agentId ? fallbackOption : undefined);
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
  return {
    availableModels: models,
    selectedPreset,
    selectedModel: selectedPreset.key,
    setSelectedModel: select,
    reasoningEffort: inherited?.reasoningEffort,
    loading,
    failed,
    retryRequired: failed && (manualUnresolved || (!manual && !workspaceKnown)),
    retry: () => setRetryCount((count) => count + 1),
  };
}
