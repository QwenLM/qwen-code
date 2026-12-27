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

export type ContextCompressionDisabledReason =
  | 'disconnected'
  | 'loading'
  | 'catching_up'
  | 'busy'
  | 'write_blocked'
  | 'commands_loading'
  | 'goal_loading'
  | 'goal_blocked'
  | 'unsupported';

export type CompressionResult =
  | {
      kind: 'completed';
      usage: DaemonSessionContextUsageStatus;
      beforeTokens?: number;
      beforeContextWindow?: number;
      afterTokens?: number;
      contextWindow?: number;
    }
  | { kind: 'failed'; message?: string }
  | {
      kind: 'noop' | 'cancelled' | 'refreshFailed' | 'interrupted';
    };

export interface CompressContextOptions {
  instructions?: string;
}

export interface ContextCompressionControls {
  canCompress: boolean;
  disabledReason?: ContextCompressionDisabledReason;
  startedAt?: number;
  compressing: boolean;
  canCancel?: boolean;
  cancelling?: boolean;
  cancel?: () => Promise<void>;
  result?: CompressionResult | { kind: 'compressed' | 'noop' };
  supportsCustomInstructions?: boolean;
  compress(options?: CompressContextOptions): Promise<CompressOutcome | void>;
  cancelCompress?(): boolean;
}

export type CompressOutcome =
  | 'completed'
  | 'compressed'
  | 'noop'
  | 'failed'
  | 'cancelled'
  | 'refreshFailed'
  | 'interrupted'
  | 'skipped';

export interface ContextUsageControls extends ContextCompressionControls {
  sessionId: string;
  result?: CompressionResult;
  captureOwner(): DaemonSessionOwnerSnapshot;
  getContextUsage: DaemonSessionActions['getContextUsage'];
}

export type RegisterContextUsageControls = (
  controls: ContextUsageControls,
) => () => void;

const MAX_COMPRESSION_ERROR_LENGTH = 160;

function compressionErrorText(error: unknown): string | undefined {
  if (typeof error === 'string') return error;
  if (error instanceof Error) {
    const body = (error as { body?: unknown }).body;
    if (body && typeof body === 'object') {
      const nested = (body as { error?: unknown }).error;
      if (typeof nested === 'string' && nested) return nested;
      if (
        nested &&
        typeof nested === 'object' &&
        'message' in nested &&
        typeof nested.message === 'string' &&
        nested.message
      ) {
        return nested.message;
      }
      const message = (body as { message?: unknown }).message;
      if (typeof message === 'string' && message) return message;
    }
    return error.message;
  }
  if (
    error &&
    typeof error === 'object' &&
    'message' in error &&
    typeof error.message === 'string'
  ) {
    return error.message;
  }
  return undefined;
}

function sanitizeCompressionError(error: unknown): string | undefined {
  const raw = compressionErrorText(error);
  if (!raw) return undefined;
  const cleaned = raw
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return undefined;
  const characters = Array.from(cleaned);
  return characters.length > MAX_COMPRESSION_ERROR_LENGTH
    ? `${characters.slice(0, MAX_COMPRESSION_ERROR_LENGTH - 1).join('')}…`
    : cleaned;
}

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
  const hasCompressCommand =
    connection.commands?.some(
      (command) =>
        command.name === 'compress' && command.source === 'builtin-command',
    ) === true;
  const supportsCompressCommand =
    Boolean(backendCompressContext) || hasCompressCommand;
  const daemonCompressPath = !backendCompressContext && hasCompressCommand;
  const unavailableReason: ContextCompressionDisabledReason | undefined =
    !supportsContextUsage || !connection.sessionId
      ? undefined
      : connection.status !== 'connected'
        ? 'disconnected'
        : connection.loadingTranscript
          ? 'loading'
          : connection.catchingUp
            ? 'catching_up'
            : busy
              ? 'busy'
              : writeBlocked
                ? 'write_blocked'
                : !backendCompressContext && connection.commands === undefined
                  ? 'commands_loading'
                  : !supportsCompressCommand
                    ? 'unsupported'
                    : connection.goalState == null
                      ? 'goal_loading'
                      : isGoalGateBlocked(connection)
                        ? 'goal_blocked'
                        : undefined;
  const available =
    supportsContextUsage &&
    Boolean(connection.sessionId) &&
    unavailableReason === undefined;
  const beforeTokens =
    typeof connection.tokenCount === 'number' &&
    Number.isFinite(connection.tokenCount) &&
    connection.tokenCount >= 0
      ? connection.tokenCount
      : undefined;
  const beforeContextWindow =
    typeof connection.contextWindow === 'number' &&
    Number.isFinite(connection.contextWindow) &&
    connection.contextWindow > 0
      ? connection.contextWindow
      : undefined;
  const sessionId = connection.sessionId;
  const workspaceCwd = connection.workspaceCwd;
  const scope = useMemo(
    () => ({ sessionId, workspaceCwd }),
    [sessionId, workspaceCwd],
  );
  const latest = useRef({
    available,
    scope,
    beforeTokens,
    beforeContextWindow,
    daemonCompressPath,
  });
  latest.current = {
    available,
    scope,
    beforeTokens,
    beforeContextWindow,
    daemonCompressPath,
  };
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const pending = useRef<typeof scope | undefined>(undefined);
  const cancelRequest = useRef<symbol | undefined>(undefined);
  const activeBackendAbort = useRef<AbortController | undefined>(undefined);
  const activePromptCompression = useRef<typeof scope | undefined>(undefined);
  const activePromptDispatch = useRef<typeof scope | undefined>(undefined);
  const [cancelableScope, setCancelableScope] = useState<typeof scope>();
  const [operation, setOperation] = useState<{
    scope: typeof scope;
    startedAt: number;
    result?: CompressionResult;
    cancelling?: boolean;
  }>();
  const currentOperation = operation?.scope === scope ? operation : undefined;
  const compress = useCallback(
    async (
      options?: CompressContextOptions,
    ): Promise<CompressOutcome | void> => {
      if (
        !mounted.current ||
        !latest.current.available ||
        latest.current.scope !== scope ||
        pending.current === scope
      ) {
        return 'skipped';
      }
      let prompt = '/compress';
      if (latest.current.daemonCompressPath) {
        const instructions = (options?.instructions ?? '')
          .replace(/[\r\n]+/g, ' ')
          .trim();
        if (instructions) prompt = `/compress ${instructions}`;
      }
      const owner = ownerGuard.capture();
      const startedAt = Date.now();
      const snapshotBeforeTokens = latest.current.beforeTokens;
      const snapshotBeforeContextWindow = latest.current.beforeContextWindow;
      pending.current = scope;
      cancelRequest.current = undefined;
      setOperation({ scope, startedAt });
      const isCurrent = () => mounted.current && latest.current.scope === scope;
      let outcome: CompressOutcome = 'skipped';
      const settle = (result: CompressionResult): CompressOutcome => {
        const finalResult: CompressionResult = owner.isCurrent()
          ? result
          : { kind: 'interrupted' };
        outcome = finalResult.kind;
        if (isCurrent()) {
          cancelRequest.current = undefined;
          setOperation({
            scope,
            startedAt,
            result: finalResult,
          });
        }
        return outcome;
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
              return settle({ kind: 'cancelled' });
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
          if (!isCurrent()) return outcome;
          if (abort.signal.aborted) {
            return settle({ kind: 'cancelled' });
          }
          if (!owner.isCurrent()) {
            return settle({ kind: 'interrupted' });
          }
          if (compressed.outcome === 'noop') {
            void actions
              .getContextUsage({
                detail: true,
                silent: true,
                syncCounters: true,
              })
              .catch(() => undefined);
            return settle({ kind: 'noop' });
          }
        } else {
          activePromptCompression.current = scope;
          activePromptDispatch.current = scope;
          setCancelableScope(scope);
          try {
            const result = await actions.sendPrompt(prompt, {
              suppressInputHistory: true,
            });
            if (!isCurrent()) return outcome;
            if (!owner.isCurrent()) {
              return settle({ kind: 'interrupted' });
            }
            if (result.stopReason === 'cancelled') {
              return settle({ kind: 'cancelled' });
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
          return settle(
            usage.sessionId === sessionId && usage.usage.contextWindowSize > 0
              ? {
                  kind: 'completed',
                  usage,
                  ...(snapshotBeforeTokens !== undefined
                    ? { beforeTokens: snapshotBeforeTokens }
                    : {}),
                  ...(snapshotBeforeContextWindow !== undefined
                    ? { beforeContextWindow: snapshotBeforeContextWindow }
                    : {}),
                  afterTokens: usage.usage.totalTokens,
                  contextWindow: usage.usage.contextWindowSize,
                }
              : { kind: 'refreshFailed' },
          );
        } catch {
          return settle({ kind: 'refreshFailed' });
        }
      } catch (error) {
        const message = sanitizeCompressionError(error);
        return settle(
          message ? { kind: 'failed', message } : { kind: 'failed' },
        );
      } finally {
        if (pending.current === scope) pending.current = undefined;
        if (activePromptDispatch.current === scope) {
          activePromptDispatch.current = undefined;
        }
        setCancelableScope((current) =>
          current === scope ? undefined : current,
        );
      }
    },
    [
      actions,
      backendCompressContext,
      onBeforeCompress,
      ownerGuard,
      sessionId,
      scope,
    ],
  );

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

  const supportsCancel =
    !backendCompressContext && typeof actions.cancel === 'function';
  const cancel = useCallback(async () => {
    if (
      !mounted.current ||
      !supportsCancel ||
      latest.current.scope !== scope ||
      pending.current !== scope ||
      activePromptDispatch.current !== scope ||
      cancelRequest.current !== undefined
    ) {
      return;
    }
    const token = Symbol('cancel');
    cancelRequest.current = token;
    setOperation((current) =>
      current?.scope === scope && !current.result
        ? { ...current, cancelling: true }
        : current,
    );
    try {
      await actions.cancel();
    } catch {
      if (cancelRequest.current === token) {
        cancelRequest.current = undefined;
        if (mounted.current && latest.current.scope === scope) {
          setOperation((current) =>
            current?.scope === scope && !current.result
              ? { ...current, cancelling: false }
              : current,
          );
        }
      }
    }
  }, [actions, scope, supportsCancel]);

  const compressing = Boolean(currentOperation && !currentOperation.result);
  const canCancel =
    compressing &&
    cancelableScope === scope &&
    (Boolean(backendCompressContext) || supportsCancel);
  const result = currentOperation?.result;
  const startedAt = currentOperation?.startedAt;
  const cancelling = Boolean(currentOperation?.cancelling);
  const disabledReason = compressing ? undefined : unavailableReason;
  const supportsCustomInstructions = daemonCompressPath;
  return useMemo(
    () =>
      supportsContextUsage && sessionId
        ? {
            sessionId,
            canCompress: available && !compressing,
            disabledReason,
            startedAt,
            canCancel,
            cancelling,
            ...(supportsCancel ? { cancel } : {}),
            compressing,
            result,
            supportsCustomInstructions,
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
      disabledReason,
      startedAt,
      canCancel,
      cancelling,
      supportsCancel,
      cancel,
      compressing,
      result,
      supportsCustomInstructions,
      compress,
      cancelCompress,
      actions,
      ownerGuard,
    ],
  );
}
