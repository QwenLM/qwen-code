/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, type RefObject } from 'react';
import type {
  DaemonInputHistoryKind,
  DaemonInputHistorySnapshot,
  DaemonWorkspaceActions,
} from '../daemon/workspace/types';
import { subscribeSidechannelRemotePrompt } from '../utils/remote-prompt-sidechannel';
import {
  getPromptHistoryStorageKey,
  getShellHistoryStorageKey,
  type useInputHistory,
} from './useInputHistory';

export interface InputHistoryTarget {
  workspaceId: string | undefined;
  targetKey: string;
  workspaceCwd: string | undefined;
}

type InputHistoryHandle = ReturnType<typeof useInputHistory>;

export interface UseRemoteInputHistoryOptions {
  target: InputHistoryTarget | undefined;
  supportsMetadata: boolean;
  actions:
    | Pick<
        DaemonWorkspaceActions,
        'loadInputHistory' | 'setInputHistoryPinned' | 'deleteInputHistoryEntry'
      >
    | undefined;
  defaultPrimaryScopeRef: RefObject<boolean>;
  storageScopeRef: RefObject<string | undefined>;
  shellMode: boolean;
  shellModeRef: RefObject<boolean>;
  sessionId: string | undefined;
  promptHistoryRef: RefObject<InputHistoryHandle>;
  shellHistoryRef: RefObject<InputHistoryHandle>;
  onHistoryChanged: (kind: DaemonInputHistoryKind) => void;
}

export function useRemoteInputHistory({
  target,
  supportsMetadata,
  actions,
  defaultPrimaryScopeRef,
  storageScopeRef,
  shellMode,
  shellModeRef,
  sessionId,
  promptHistoryRef,
  shellHistoryRef,
  onHistoryChanged,
}: UseRemoteInputHistoryOptions) {
  const targetRef = useRef(target);
  targetRef.current = target;
  const targetKey = target?.targetKey;
  const supportsMetadataRef = useRef(supportsMetadata);
  supportsMetadataRef.current = supportsMetadata;
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  const onHistoryChangedRef = useRef(onHistoryChanged);
  onHistoryChangedRef.current = onHistoryChanged;

  const etagRef = useRef<{
    targetKey?: string;
    workspaceCwd?: string;
    prompt?: string;
    shell?: string;
  }>({});
  const targetVersionRef = useRef({
    targetKey,
    workspaceCwd: target?.workspaceCwd,
    version: 0,
  });
  if (
    targetVersionRef.current.targetKey !== targetKey ||
    targetVersionRef.current.workspaceCwd !== target?.workspaceCwd
  ) {
    targetVersionRef.current = {
      targetKey,
      workspaceCwd: target?.workspaceCwd,
      version: targetVersionRef.current.version + 1,
    };
  }
  const inFlightRef = useRef<{
    prompt?: { targetKey: string; targetVersion: number };
    shell?: { targetKey: string; targetVersion: number };
  }>({});
  const pendingRef = useRef<{ prompt?: boolean; shell?: boolean }>({});
  const mutationInFlightRef = useRef(false);
  const pendingMutationsRef = useRef<Array<() => Promise<void>>>([]);
  const unmountedRef = useRef(false);
  const focusAtRef = useRef(0);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      pendingMutationsRef.current = [];
    };
  }, []);

  const scopeMatchesTarget = useCallback(
    (activeTarget: InputHistoryTarget, kind: DaemonInputHistoryKind) => {
      const implicitPrimaryScope =
        defaultPrimaryScopeRef.current &&
        activeTarget.workspaceId === undefined;
      if (implicitPrimaryScope) return true;
      return kind === 'prompt'
        ? getPromptHistoryStorageKey(activeTarget.workspaceCwd) ===
            getPromptHistoryStorageKey(storageScopeRef.current)
        : getShellHistoryStorageKey(activeTarget.workspaceCwd) ===
            getShellHistoryStorageKey(storageScopeRef.current);
    },
    [defaultPrimaryScopeRef, storageScopeRef],
  );

  const syncRemoteHistory = useCallback(
    async (kind: DaemonInputHistoryKind) => {
      const activeTarget = targetRef.current;
      const loadInputHistory = actionsRef.current?.loadInputHistory;
      if (!activeTarget || typeof loadInputHistory !== 'function') return;
      if (!scopeMatchesTarget(activeTarget, kind)) return;
      if (
        etagRef.current.targetKey !== activeTarget.targetKey ||
        etagRef.current.workspaceCwd !== activeTarget.workspaceCwd
      ) {
        etagRef.current = {
          targetKey: activeTarget.targetKey,
          workspaceCwd: activeTarget.workspaceCwd,
        };
        inFlightRef.current = {};
        pendingRef.current = {};
      }
      const targetVersion = targetVersionRef.current.version;
      if (kind === 'prompt' && mutationInFlightRef.current) {
        pendingRef.current.prompt = true;
        return;
      }
      const active = inFlightRef.current[kind];
      if (
        active?.targetKey === activeTarget.targetKey &&
        active.targetVersion === targetVersion
      ) {
        pendingRef.current[kind] = true;
        return;
      }
      const history =
        kind === 'shell' ? shellHistoryRef.current : promptHistoryRef.current;
      const mutationVersion = history.getMutationVersion();
      const ifNoneMatch = etagRef.current[kind];
      // A key can repeat after an A → B → A switch, so route completion by
      // the immutable request identity, not just by its workspace key.
      const request = { targetKey: activeTarget.targetKey, targetVersion };
      const isCurrentRequest = () =>
        inFlightRef.current[kind] === request &&
        targetVersionRef.current.version === targetVersion &&
        targetRef.current?.targetKey === activeTarget.targetKey &&
        targetRef.current?.workspaceCwd === activeTarget.workspaceCwd;
      inFlightRef.current[kind] = request;
      pendingRef.current[kind] = false;
      try {
        const result = await loadInputHistory({
          kind,
          workspaceId: activeTarget.workspaceId,
          ...(ifNoneMatch ? { ifNoneMatch } : {}),
        });
        if (!isCurrentRequest()) return;
        if (result.notModified) {
          // 304 validates the remote ETag, but says nothing about a local write
          // that previously failed under storage quota/privacy restrictions.
          history.retryPendingPersistence();
          return;
        }
        if (history.getMutationVersion() !== mutationVersion) return;
        if (result.revision) {
          etagRef.current[kind] = `"v1:${result.revision}"`;
        }
        const changed = history.applyRemoteEntries(
          result.entries,
          mutationVersion,
          result.revision,
          result.items,
        );
        if (changed) {
          onHistoryChangedRef.current(kind);
        }
      } catch {
        // Best-effort sync; keep localStorage history working offline.
      } finally {
        if (inFlightRef.current[kind] === request) {
          inFlightRef.current[kind] = undefined;
          if (
            pendingRef.current[kind] &&
            targetVersionRef.current.version === targetVersion &&
            targetRef.current?.targetKey === activeTarget.targetKey &&
            targetRef.current?.workspaceCwd === activeTarget.workspaceCwd
          ) {
            pendingRef.current[kind] = false;
            void syncRemoteHistoryRef.current(kind);
          }
        }
      }
    },
    [promptHistoryRef, scopeMatchesTarget, shellHistoryRef],
  );
  const syncRemoteHistoryRef = useRef(syncRemoteHistory);
  syncRemoteHistoryRef.current = syncRemoteHistory;

  const mutatePromptHistory = useCallback(
    (
      applyLocal: () => boolean,
      applyRemote: (
        workspaceId?: string,
      ) => Promise<DaemonInputHistorySnapshot> | undefined,
    ) => {
      if (shellModeRef.current) return;
      if (!applyLocal()) return;
      onHistoryChangedRef.current('prompt');
      const activeTarget = targetRef.current;
      if (!activeTarget || !supportsMetadataRef.current) return;
      if (!scopeMatchesTarget(activeTarget, 'prompt')) return;
      const mutationVersion = promptHistoryRef.current.getMutationVersion();
      const targetVersion = targetVersionRef.current.version;
      const targetWorkspaceId = activeTarget.workspaceId;
      // Serialize remote PATCH/DELETE calls per hook instance so rapid user
      // actions (e.g. pin -> delete) reach the daemon in click order instead
      // of letting a delayed earlier PATCH resurrect a deleted entry. Keep
      // sending queued mutations even if the active workspace switches before
      // they drain (each carries its captured workspaceId), and guard only the
      // local response application against target/version drift.
      const runQueued = async () => {
        const promise = applyRemote(targetWorkspaceId);
        if (!promise) return;
        const snapshot = await promise;
        if (
          targetVersionRef.current.version !== targetVersion ||
          targetRef.current?.targetKey !== activeTarget.targetKey ||
          targetRef.current?.workspaceCwd !== activeTarget.workspaceCwd
        ) {
          return;
        }
        if (promptHistoryRef.current.getMutationVersion() !== mutationVersion) {
          return;
        }
        if (snapshot.revision) {
          etagRef.current.prompt = `"v1:${snapshot.revision}"`;
        }
        const changed = promptHistoryRef.current.applyRemoteEntries(
          snapshot.entries,
          mutationVersion,
          snapshot.revision,
          snapshot.items,
        );
        if (changed) {
          onHistoryChangedRef.current('prompt');
        }
      };

      const drain = (task: () => Promise<void>) => {
        mutationInFlightRef.current = true;
        void task()
          .catch(() => {})
          .finally(() => {
            if (unmountedRef.current) {
              mutationInFlightRef.current = false;
              pendingMutationsRef.current = [];
              return;
            }
            const next = pendingMutationsRef.current.shift();
            if (next) {
              drain(next);
            } else {
              mutationInFlightRef.current = false;
              if (pendingRef.current.prompt) {
                pendingRef.current.prompt = false;
                void syncRemoteHistoryRef.current('prompt');
              }
            }
          });
      };

      if (mutationInFlightRef.current) {
        pendingMutationsRef.current.push(runQueued);
      } else {
        drain(runQueued);
      }
    },
    [promptHistoryRef, scopeMatchesTarget, shellModeRef],
  );

  const toggleHistoryPin = useCallback(
    (entry: string, pinned: boolean) => {
      mutatePromptHistory(
        () => promptHistoryRef.current.setPinned(entry, pinned),
        (workspaceId) =>
          actionsRef.current?.setInputHistoryPinned?.({
            entry,
            pinned,
            workspaceId,
          }),
      );
    },
    [mutatePromptHistory, promptHistoryRef],
  );

  const deleteHistoryEntry = useCallback(
    (entry: string) => {
      mutatePromptHistory(
        () => promptHistoryRef.current.remove(entry),
        (workspaceId) =>
          actionsRef.current?.deleteInputHistoryEntry?.({
            entry,
            workspaceId,
          }),
      );
    },
    [mutatePromptHistory, promptHistoryRef],
  );

  useEffect(() => {
    if (!targetKey) return;
    void syncRemoteHistory('prompt');
  }, [targetKey, target?.workspaceCwd, syncRemoteHistory]);

  useEffect(() => {
    if (!targetKey || !shellMode) return;
    void syncRemoteHistory('shell');
  }, [targetKey, target?.workspaceCwd, shellMode, syncRemoteHistory]);

  useEffect(() => {
    if (!targetKey || typeof window === 'undefined') return;
    const onForeground = () => {
      if (
        typeof document !== 'undefined' &&
        document.visibilityState === 'hidden'
      ) {
        return;
      }
      const now = Date.now();
      if (now - focusAtRef.current < 1500) return;
      focusAtRef.current = now;
      void syncRemoteHistory(shellModeRef.current ? 'shell' : 'prompt');
    };
    window.addEventListener('focus', onForeground);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onForeground);
    }
    return () => {
      window.removeEventListener('focus', onForeground);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onForeground);
      }
    };
  }, [targetKey, target?.workspaceCwd, shellModeRef, syncRemoteHistory]);

  useEffect(() => {
    if (!targetKey || !sessionId) return;
    return subscribeSidechannelRemotePrompt((event) => {
      if (event.sessionId !== sessionId) return;
      void syncRemoteHistory(event.kind);
    });
  }, [targetKey, target?.workspaceCwd, sessionId, syncRemoteHistory]);

  return {
    syncRemoteHistory,
    syncRemoteHistoryRef,
    toggleHistoryPin,
    deleteHistoryEntry,
  };
}
