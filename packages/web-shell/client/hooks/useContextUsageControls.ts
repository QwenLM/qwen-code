import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonConnectionState,
  DaemonSessionActions,
  DaemonSessionContextUsageStatus,
  DaemonSessionOwnerGuard,
  DaemonSessionOwnerSnapshot,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { isGoalGateBlocked } from '../utils/goalGate';
import {
  resolveWebShellBackendCapabilities,
  useWebShellCustomization,
  type WebShellBackendCapabilities,
} from '../customization';

type CompressionResult =
  | { kind: 'completed'; usage: DaemonSessionContextUsageStatus }
  | { kind: 'noop' | 'failed' | 'cancelled' | 'refreshFailed' | 'interrupted' };

export interface ContextCompressionControls {
  canCompress: boolean;
  compressing: boolean;
  canCancel?: boolean;
  result?: CompressionResult | { kind: 'compressed' | 'noop' };
  compress(): Promise<void>;
  cancelCompress?(): boolean;
}

export interface ContextUsageControls extends ContextCompressionControls {
  sessionId: string;
  result?: CompressionResult;
  captureOwner(): DaemonSessionOwnerSnapshot;
  getContextUsage: DaemonSessionActions['getContextUsage'];
}

export type RegisterContextUsageControls = (
  controls: ContextUsageControls,
) => () => void;

export function useContextUsageControls({
  connection,
  actions,
  ownerGuard,
  busy,
  writeBlocked,
  onBeforeCompress,
  backendCapabilities,
}: {
  connection: DaemonConnectionState;
  actions: DaemonSessionActions;
  ownerGuard: DaemonSessionOwnerGuard;
  busy: boolean;
  writeBlocked: boolean;
  onBeforeCompress: () => void;
  backendCapabilities?: WebShellBackendCapabilities;
}): ContextUsageControls | undefined {
  const customization = useWebShellCustomization();
  const {
    contextUsage: supportsContextUsage,
    compressContext: backendCompressContext,
  } = resolveWebShellBackendCapabilities(
    backendCapabilities ?? customization.backendCapabilities,
  );
  const available =
    supportsContextUsage &&
    Boolean(connection.sessionId) &&
    connection.status === 'connected' &&
    !connection.loadingTranscript &&
    !connection.catchingUp &&
    !busy &&
    !writeBlocked &&
    !isGoalGateBlocked(connection) &&
    (Boolean(backendCompressContext) ||
      connection.commands?.some(
        (command) =>
          command.name === 'compress' && command.source === 'builtin-command',
      ) === true);
  const sessionId = connection.sessionId;
  const workspaceCwd = connection.workspaceCwd;
  const scope = useMemo(
    () => ({ sessionId, workspaceCwd }),
    [sessionId, workspaceCwd],
  );
  const latest = useRef({ available, scope });
  latest.current = { available, scope };
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const pending = useRef<typeof scope | undefined>(undefined);
  const activeBackendAbort = useRef<AbortController | undefined>(undefined);
  const activePromptCompression = useRef<typeof scope | undefined>(undefined);
  const activePromptDispatch = useRef<typeof scope | undefined>(undefined);
  const [cancelableScope, setCancelableScope] = useState<typeof scope>();
  const [operation, setOperation] = useState<{
    scope: typeof scope;
    result?: CompressionResult;
  }>();
  const currentOperation = operation?.scope === scope ? operation : undefined;
  const compress = useCallback(async () => {
    if (
      !mounted.current ||
      !latest.current.available ||
      latest.current.scope !== scope ||
      pending.current === scope
    ) {
      return;
    }
    const owner = ownerGuard.capture();
    pending.current = scope;
    setOperation({ scope });
    const isCurrent = () => mounted.current && latest.current.scope === scope;
    const settle = (result: CompressionResult) => {
      if (isCurrent()) {
        setOperation({
          scope,
          result: owner.isCurrent() ? result : { kind: 'interrupted' },
        });
      }
    };
    try {
      onBeforeCompress();
      if (backendCompressContext && sessionId) {
        const abort = new AbortController();
        activeBackendAbort.current = abort;
        setCancelableScope(scope);
        const aborted = new Promise<never>((_, reject) => {
          abort.signal.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
        let compressed: Awaited<ReturnType<typeof backendCompressContext>>;
        try {
          compressed = await Promise.race([
            backendCompressContext(sessionId, abort.signal),
            aborted,
          ]);
        } catch (error) {
          if (abort.signal.aborted) {
            settle({ kind: 'cancelled' });
            return;
          }
          throw error;
        } finally {
          if (activeBackendAbort.current === abort) {
            activeBackendAbort.current = undefined;
          }
          setCancelableScope((current) =>
            current === scope ? undefined : current,
          );
        }
        if (!isCurrent()) return;
        if (abort.signal.aborted) {
          settle({ kind: 'cancelled' });
          return;
        }
        if (!owner.isCurrent()) {
          settle({ kind: 'interrupted' });
          return;
        }
        if (compressed.outcome === 'noop') {
          void actions
            .getContextUsage({ detail: true, silent: true, syncCounters: true })
            .catch(() => undefined);
          settle({ kind: 'noop' });
          return;
        }
      } else {
        activePromptCompression.current = scope;
        activePromptDispatch.current = scope;
        setCancelableScope(scope);
        try {
          const result = await actions.sendPrompt('/compress', {
            suppressInputHistory: true,
          });
          if (!isCurrent()) return;
          if (!owner.isCurrent()) {
            settle({ kind: 'interrupted' });
            return;
          }
          if (result.stopReason === 'cancelled') {
            settle({ kind: 'cancelled' });
            return;
          }
        } finally {
          if (activePromptDispatch.current === scope) {
            activePromptDispatch.current = undefined;
          }
          if (activePromptCompression.current === scope) {
            activePromptCompression.current = undefined;
          }
          setCancelableScope((current) =>
            current === scope ? undefined : current,
          );
        }
      }
      try {
        const usage = await actions.getContextUsage({
          detail: true,
          silent: true,
          syncCounters: true,
          ...(backendCompressContext ? { syncContextWindow: true } : {}),
        });
        settle(
          usage.sessionId === sessionId && usage.usage.contextWindowSize > 0
            ? { kind: 'completed', usage }
            : { kind: 'refreshFailed' },
        );
      } catch {
        settle({ kind: 'refreshFailed' });
      }
    } catch {
      settle({ kind: 'failed' });
    } finally {
      if (pending.current === scope) pending.current = undefined;
      if (activePromptDispatch.current === scope) {
        activePromptDispatch.current = undefined;
      }
      setCancelableScope((current) =>
        current === scope ? undefined : current,
      );
    }
  }, [
    actions,
    backendCompressContext,
    onBeforeCompress,
    ownerGuard,
    sessionId,
    scope,
  ]);

  const cancelCompress = useCallback(() => {
    const abort = activeBackendAbort.current;
    if (abort) {
      if (abort.signal.aborted) return false;
      abort.abort();
      setCancelableScope(undefined);
      return true;
    }
    const activeScope = activePromptCompression.current;
    if (
      !mounted.current ||
      !activeScope ||
      latest.current.scope !== activeScope
    ) {
      return false;
    }
    activePromptCompression.current = undefined;
    setCancelableScope(undefined);
    void actions.cancel().catch(() => {
      if (
        mounted.current &&
        activePromptDispatch.current === activeScope &&
        latest.current.scope === activeScope
      ) {
        activePromptCompression.current = activeScope;
        setCancelableScope(activeScope);
      }
    });
    return true;
  }, [actions]);

  const compressing = Boolean(currentOperation && !currentOperation.result);
  const canCancel = compressing && cancelableScope === scope;
  const result = currentOperation?.result;
  return useMemo(
    () =>
      supportsContextUsage && sessionId
        ? {
            sessionId,
            canCompress: available && !compressing,
            compressing,
            canCancel,
            result,
            compress,
            cancelCompress,
            getContextUsage: actions.getContextUsage,
            captureOwner: () => ownerGuard.capture({ includeRecovery: true }),
          }
        : undefined,
    [
      supportsContextUsage,
      sessionId,
      available,
      compressing,
      canCancel,
      result,
      compress,
      cancelCompress,
      actions,
      ownerGuard,
    ],
  );
}
