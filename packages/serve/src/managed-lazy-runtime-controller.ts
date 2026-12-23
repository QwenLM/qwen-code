/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface ManagedLazyDrainInspection {
  pendingStarts: number;
  pendingInvocations: number;
  hasActivity: boolean;
}

export interface ManagedLazyRuntime {
  sealAdmission(): void;
  getDrainInspection(): ManagedLazyDrainInspection;
  close(): Promise<void>;
}

export interface LazyRuntimeController<T extends ManagedLazyRuntime> {
  readonly loaded: T | undefined;
  ensureLoaded(runtimeSessionId?: string): Promise<T>;
  withRuntime<TOutcome>(
    runtimeSessionId: string | undefined,
    action: (runtime: T) => TOutcome,
  ): Promise<Awaited<TOutcome>>;
  sealAdmission(): void;
  getDrainInspection(): ManagedLazyDrainInspection;
  hasPendingSession(runtimeSessionId: string): boolean;
  close(): Promise<void>;
}

/**
 * Shared load, seal-replay, pending-hold, and close state for the lazy MCP,
 * Hook, and Provider runtime proxies. Keeps drain observation and
 * close-during-load races in one place while subsystem-specific state is
 * replayed once constructed.
 */
export function createLazyRuntimeController<
  T extends ManagedLazyRuntime,
>(options: {
  readonly load: () => Promise<T>;
  readonly replay?: (runtime: T) => void;
}): LazyRuntimeController<T> {
  let loaded: T | undefined;
  let loading: Promise<T> | undefined;
  let admissionSealed = false;
  let closed = false;
  let pendingLoads = 0;
  const pendingSessionLoads = new Map<string, number>();

  const trackPendingStart = (runtimeSessionId?: string) => {
    pendingLoads++;
    if (runtimeSessionId) {
      pendingSessionLoads.set(
        runtimeSessionId,
        (pendingSessionLoads.get(runtimeSessionId) ?? 0) + 1,
      );
    }
  };

  const trackPendingEnd = (runtimeSessionId?: string) => {
    pendingLoads--;
    if (runtimeSessionId) {
      const next = (pendingSessionLoads.get(runtimeSessionId) ?? 1) - 1;
      if (next <= 0) pendingSessionLoads.delete(runtimeSessionId);
      else pendingSessionLoads.set(runtimeSessionId, next);
    }
  };

  const loadRuntime = async (): Promise<T> => {
    if (loaded) return loaded;
    if (!loading) {
      loading = options
        .load()
        .then(async (runtime) => {
          if (admissionSealed) runtime.sealAdmission();
          options.replay?.(runtime);
          if (closed) {
            await runtime.close();
          }
          loaded = runtime;
          return runtime;
        })
        .catch((error) => {
          loading = undefined;
          throw error;
        });
    }
    return loading;
  };

  const ensureLoaded = async (runtimeSessionId?: string): Promise<T> => {
    if (loaded) return loaded;
    trackPendingStart(runtimeSessionId);
    try {
      return await loadRuntime();
    } finally {
      trackPendingEnd(runtimeSessionId);
    }
  };

  const withRuntime = async <TOutcome>(
    runtimeSessionId: string | undefined,
    action: (runtime: T) => TOutcome,
  ): Promise<Awaited<TOutcome>> => {
    trackPendingStart(runtimeSessionId);
    let outcome!: TOutcome;
    try {
      const runtime = await loadRuntime();
      // Hold pendingLoads across the synchronous entry into the runtime call
      // so drain inspection cannot observe a handoff gap before it records
      // its own pending start or running operation.
      outcome = action(runtime);
    } finally {
      trackPendingEnd(runtimeSessionId);
    }
    return outcome as Awaited<TOutcome>;
  };

  return {
    get loaded() {
      return loaded;
    },
    ensureLoaded,
    withRuntime,
    sealAdmission() {
      admissionSealed = true;
      loaded?.sealAdmission();
    },
    getDrainInspection() {
      const inner = loaded?.getDrainInspection();
      return {
        pendingStarts: inner?.pendingStarts ?? 0,
        pendingInvocations: (inner?.pendingInvocations ?? 0) + pendingLoads,
        hasActivity: (inner?.hasActivity ?? false) || pendingLoads > 0,
      };
    },
    hasPendingSession(runtimeSessionId: string) {
      return (pendingSessionLoads.get(runtimeSessionId) ?? 0) > 0;
    },
    async close() {
      closed = true;
      if (loaded) {
        await loaded.close();
      } else if (loading) {
        const runtime = await loading.catch(() => undefined);
        await runtime?.close();
      }
    },
  };
}
