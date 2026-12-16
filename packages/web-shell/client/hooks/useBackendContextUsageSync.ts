import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonConnectionState,
  DaemonSessionActions,
  DaemonSessionOwnerGuard,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import type { ComposerToolbarAction } from '../components/ChatEditor';
import { resolveWebShellBackendCapabilities } from '../customization';
import type {
  ResolvedWebShellBackendCapabilities,
  WebShellBackendCapabilities,
} from '../customization';
import {
  useContextUsageControls,
  type ContextUsageControls,
  type RegisterContextUsageControls,
} from './useContextUsageControls';
import { useContextCompressionReconcile } from './useContextCompressionReconcile';
import { formatError } from '../utils/errorDetail';
import { shouldBlockComposerSubmit } from '../utils/composerInputState';

export function isBackendSlashCommandBlocked(
  commandName: string,
  capabilities: Pick<
    ResolvedWebShellBackendCapabilities,
    'plan' | 'contextUsage' | 'approval'
  > & { tasks?: boolean },
): boolean {
  return (
    (commandName === 'plan' && !capabilities.plan) ||
    (commandName === 'context' && !capabilities.contextUsage) ||
    (commandName === 'approval-mode' && !capabilities.approval) ||
    (commandName === 'tasks' && capabilities.tasks === false)
  );
}

export function filterBackendToolbarActions(
  actions: readonly ComposerToolbarAction[],
  capabilities: Pick<
    ResolvedWebShellBackendCapabilities,
    'plan' | 'contextUsage' | 'approval'
  >,
  contextWindow: number | undefined,
  modelUnavailable = false,
): ComposerToolbarAction[] {
  return actions.filter(
    (action) =>
      (action !== 'model' || !modelUnavailable) &&
      (action !== 'plan' || capabilities.plan) &&
      (action !== 'approvalMode' || capabilities.approval) &&
      (action !== 'contextUsage' ||
        capabilities.contextUsage ||
        (contextWindow ?? 0) > 0),
  );
}

export function getContextUsageAvailability(
  connection: Pick<
    DaemonConnectionState,
    'status' | 'sessionId' | 'contextWindow'
  >,
  supportsContextUsage: boolean,
): { contextUsageAvailable: boolean; observedContextUsageAvailable: boolean } {
  const ready = !shouldBlockComposerSubmit({
    connectionStatus: connection.status,
    hasSession: Boolean(connection.sessionId),
  });
  const contextUsageAvailable = supportsContextUsage && ready;
  const observedContextUsageAvailable =
    contextUsageAvailable || (ready && (connection.contextWindow ?? 0) > 0);
  return { contextUsageAvailable, observedContextUsageAvailable };
}

export function formatDeliveryUncertainToast(
  uncertainMessage: string,
  error: unknown,
): string {
  const detail = formatError(error, '');
  return detail ? `${uncertainMessage} · ${detail}` : uncertainMessage;
}

export function runBackendCompressSlashCommand(
  controls: ContextUsageControls | undefined,
  notify: (
    key: 'contextUsage.compressing' | 'contextUsage.compressUnavailable',
  ) => void,
): void {
  if (!controls?.canCompress) {
    notify(
      controls?.compressing
        ? 'contextUsage.compressing'
        : 'contextUsage.compressUnavailable',
    );
    return;
  }
  void controls.compress();
}

/**
 * Backfills the context window once on initial connect and after each settled
 * turn. Opt-in through `backendCapabilities.contextUsageSync`: backends that
 * push `usage_update` or report the window through workspace metadata already
 * have it, and the daemon must not gain a request per turn.
 */
export function useBackendContextUsageSync({
  enabled,
  connection,
  busy,
  sessionActions,
}: {
  enabled: boolean;
  connection: Pick<
    DaemonConnectionState,
    | 'sessionId'
    | 'status'
    | 'loadingTranscript'
    | 'catchingUp'
    | 'contextWindow'
  >;
  busy: boolean;
  sessionActions: Pick<DaemonSessionActions, 'getContextUsage'>;
}): void {
  const syncRef = useRef<{
    sessionId?: string;
    initialFetchedSessionId?: string;
    wasBusy: boolean;
  }>({ wasBusy: false });

  useEffect(() => {
    const sid = connection.sessionId;
    if (
      !enabled ||
      !sid ||
      connection.status !== 'connected' ||
      connection.loadingTranscript ||
      connection.catchingUp
    ) {
      return;
    }
    const state = syncRef.current;
    if (state.sessionId !== sid) {
      state.sessionId = sid;
      state.initialFetchedSessionId = undefined;
      state.wasBusy = busy;
    }
    const needsInitial =
      !busy &&
      state.initialFetchedSessionId !== sid &&
      !(connection.contextWindow && connection.contextWindow > 0);
    const turnFinished = !busy && state.wasBusy;
    state.wasBusy = busy;
    if (needsInitial || turnFinished) {
      state.initialFetchedSessionId = sid;
      void sessionActions
        .getContextUsage({
          detail: false,
          silent: true,
          syncCounters: true,
          syncContextWindow: true,
        })
        .catch(() => undefined);
    }
  }, [
    enabled,
    connection.sessionId,
    connection.status,
    connection.loadingTranscript,
    connection.catchingUp,
    connection.contextWindow,
    busy,
    sessionActions,
  ]);
}

export function useAppContextUsageRegistry({
  connection,
  sessionActions,
  sessionOwnerGuard,
  onBeforeCompress,
  busy,
  writeBlocked,
  backendCapabilities,
  supportsContextUsage,
  blocks,
  getTranscriptBlocks,
  mainView,
  splitSessionIds,
}: {
  connection: DaemonConnectionState;
  sessionActions: DaemonSessionActions;
  sessionOwnerGuard: DaemonSessionOwnerGuard;
  onBeforeCompress: () => void;
  busy: boolean;
  writeBlocked: boolean;
  backendCapabilities?: WebShellBackendCapabilities;
  supportsContextUsage: boolean;
  blocks: readonly DaemonTranscriptBlock[];
  getTranscriptBlocks: () => readonly DaemonTranscriptBlock[];
  mainView: string;
  splitSessionIds: readonly string[];
}): {
  primaryContextControls: ContextUsageControls | undefined;
  contextUsageControls: Record<string, ContextUsageControls>;
  registerContextUsageControls: RegisterContextUsageControls;
} {
  const primaryContextControls = useContextUsageControls({
    connection,
    actions: sessionActions,
    ownerGuard: sessionOwnerGuard,
    onBeforeCompress,
    busy,
    writeBlocked,
    backendCapabilities,
    getTranscriptBlocks,
  });
  const { contextUsageSync } =
    resolveWebShellBackendCapabilities(backendCapabilities);
  useBackendContextUsageSync({
    enabled: contextUsageSync,
    connection,
    busy,
    sessionActions,
  });
  const [paneContextControls, setPaneContextControls] = useState<
    Record<string, ContextUsageControls>
  >({});
  const registerContextUsageControls =
    useCallback<RegisterContextUsageControls>((controls) => {
      setPaneContextControls((current) => ({
        ...current,
        [controls.sessionId]: controls,
      }));
      return () =>
        setPaneContextControls((current) => {
          if (current[controls.sessionId] !== controls) return current;
          const next = { ...current };
          delete next[controls.sessionId];
          return next;
        });
    }, []);
  const [compressionResults, setCompressionResults] = useState<
    Record<string, NonNullable<ContextUsageControls['result']>>
  >({});
  const observedCompressionResults = useRef(
    new WeakSet<NonNullable<ContextUsageControls['result']>>(),
  );
  const reconciledContextReaders = useRef(
    new WeakMap<
      ContextUsageControls['getContextUsage'],
      {
        result: NonNullable<ContextUsageControls['result']>;
        owner: ReturnType<ContextUsageControls['captureOwner']>;
      }
    >(),
  );
  useEffect(() => {
    const updates: typeof compressionResults = {};
    const owners = [
      primaryContextControls,
      ...Object.values(paneContextControls),
    ];
    for (const controls of owners) {
      const result = controls?.result;
      if (result && !observedCompressionResults.current.has(result)) {
        observedCompressionResults.current.add(result);
        updates[controls.sessionId] = result;
        reconciledContextReaders.current.set(controls.getContextUsage, {
          result,
          owner: controls.captureOwner(),
        });
      }
    }
    if (Object.keys(updates).length > 0)
      setCompressionResults((current) => ({ ...current, ...updates }));
    for (const controls of owners) {
      const result =
        controls &&
        (updates[controls.sessionId] ?? compressionResults[controls.sessionId]);
      const reconciled =
        controls &&
        reconciledContextReaders.current.get(controls.getContextUsage);
      if (
        !controls?.canCompress ||
        !result ||
        result.kind === 'failed' ||
        (reconciled?.result === result && reconciled.owner.isCurrent())
      )
        continue;
      reconciledContextReaders.current.set(controls.getContextUsage, {
        result,
        owner: controls.captureOwner(),
      });
      // Reattachment can restore old replay counters even on the same reader.
      // Reconcile through its current owner, never copy another one's counters.
      void controls
        .getContextUsage({ silent: true, syncCounters: true })
        .catch(() => undefined);
    }
  }, [primaryContextControls, paneContextControls, compressionResults]);
  // A compression typed into the composer never reaches the controls above, so
  // the transcript outcome reconciles the ring for both entry points.
  useContextCompressionReconcile({
    blocks,
    sessionId: connection.sessionId,
    live:
      supportsContextUsage &&
      connection.status === 'connected' &&
      !connection.catchingUp &&
      !connection.loadingTranscript,
    currentModel: connection.currentModel ?? undefined,
    contextWindow: connection.contextWindow ?? undefined,
    getContextUsage: sessionActions.getContextUsage,
  });
  const reconciledContextControls = useRef(
    new WeakMap<ContextUsageControls, ContextUsageControls>(),
  );
  const contextUsageControls = useMemo(() => {
    const live =
      primaryContextControls &&
      (mainView !== 'split' ||
        !splitSessionIds.includes(primaryContextControls.sessionId))
        ? {
            ...paneContextControls,
            [primaryContextControls.sessionId]: primaryContextControls,
          }
        : paneContextControls;
    return Object.fromEntries(
      Object.entries(live).map(([id, controls]) => {
        const result = controls.compressing
          ? undefined
          : controls.result &&
              !observedCompressionResults.current.has(controls.result)
            ? controls.result
            : (compressionResults[id] ?? controls.result);
        const previous = reconciledContextControls.current.get(controls);
        const reconciled =
          previous && previous.result === result
            ? previous
            : { ...controls, result };
        reconciledContextControls.current.set(controls, reconciled);
        return [id, reconciled];
      }),
    );
  }, [
    mainView,
    splitSessionIds,
    paneContextControls,
    primaryContextControls,
    compressionResults,
  ]);

  return {
    primaryContextControls,
    contextUsageControls,
    registerContextUsageControls,
  };
}
