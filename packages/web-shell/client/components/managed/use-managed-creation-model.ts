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
        byWorkspace: Map<string, ManagedModelPreferencesSnapshot>;
        last?: ManagedModelPreferencesSnapshot;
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
      setState((previous) => {
        const retained =
          previous?.preferences === preferences &&
          previous.workspaceId === workspaceId
            ? previous.value
            : undefined;
        return {
          preferences,
          workspaceId,
          status: 'loading',
          ...(retained ? { value: retained } : {}),
        };
      });
      void preferences
        .query({ workspaceId }, { signal })
        .then((value) => {
          if (signal.aborted) return;
          let known = knownRef.current;
          if (!known || known.preferences !== preferences) {
            known = { preferences, byWorkspace: new Map() };
            knownRef.current = known;
          }
          known.byWorkspace.set(workspaceId, value);
          known.last = value;
          supportedRef.current = preferences;
          setState({ preferences, workspaceId, status: 'ready', value });
        })
        .catch((error: unknown) => {
          if (signal.aborted) return;
          setState((previous) => {
            const unsupported =
              isUnsupportedPreferencesError(error) &&
              (!workspaceId || supportedRef.current !== preferences);
            const retained =
              !unsupported &&
              previous?.preferences === preferences &&
              previous.workspaceId === workspaceId
                ? previous.value
                : undefined;
            return {
              preferences,
              workspaceId,
              status: unsupported ? 'unsupported' : 'failed',
              ...(retained ? { value: retained } : {}),
            };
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
  const knownWorkspace = known?.byWorkspace.get(workspaceId);
  const knownLast = known?.last;
  const snapshot =
    current?.status === 'ready'
      ? current.value
      : failed
        ? (current.value ??
          knownWorkspace ??
          (knownLast
            ? { models: knownLast.models, user: knownLast.user }
            : undefined))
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
    retryRequired: failed && !manual && !current?.value && !knownWorkspace,
    retry: () => setRetryCount((count) => count + 1),
  };
}
