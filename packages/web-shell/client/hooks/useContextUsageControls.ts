import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonConnectionState,
  DaemonSessionActions,
  DaemonSessionContextUsageStatus,
  DaemonSessionOwnerGuard,
  DaemonSessionOwnerSnapshot,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import { parseContextCompressionMeta } from '../utils/contextCompression';
import { isGoalGateBlocked } from '../utils/goalGate';
import {
  resolveWebShellBackendCapabilities,
  useWebShellCustomization,
  type WebShellBackendCapabilities,
} from '../customization';

type CompressionResult =
  | { kind: 'completed'; usage: DaemonSessionContextUsageStatus }
  | { kind: 'noop' | 'failed' | 'cancelled' | 'refreshFailed' | 'interrupted' };

export interface CompressContextOptions {
  mode?: 'summarize' | 'fast';
  instructions?: string;
}

export interface ContextCompressionControls {
  canCompress: boolean;
  compressing: boolean;
  result?: CompressionResult | { kind: 'compressed' | 'noop' };
  canFastCompress?: boolean;
  supportsCustomInstructions?: boolean;
  compress(options?: CompressContextOptions): Promise<CompressOutcome | void>;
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

export function useContextUsageControls({
  connection,
  actions,
  ownerGuard,
  busy,
  writeBlocked,
  onBeforeCompress,
  backendCapabilities,
  getTranscriptBlocks,
}: {
  connection: DaemonConnectionState;
  actions: DaemonSessionActions;
  ownerGuard: DaemonSessionOwnerGuard;
  busy: boolean;
  writeBlocked: boolean;
  onBeforeCompress: () => void;
  backendCapabilities?: WebShellBackendCapabilities;
  getTranscriptBlocks?: () => readonly DaemonTranscriptBlock[];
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
  const hasCompressFastCommand =
    connection.commands?.some(
      (command) =>
        command.name === 'compress-fast' &&
        command.source === 'builtin-command',
    ) === true;
  const daemonCompressPath = !backendCompressContext && hasCompressCommand;
  const fastCompressAvailable = daemonCompressPath && hasCompressFastCommand;
  const available =
    supportsContextUsage &&
    Boolean(connection.sessionId) &&
    connection.status === 'connected' &&
    !connection.loadingTranscript &&
    !connection.catchingUp &&
    !busy &&
    !writeBlocked &&
    !isGoalGateBlocked(connection) &&
    (Boolean(backendCompressContext) || hasCompressCommand);
  const sessionId = connection.sessionId;
  const workspaceCwd = connection.workspaceCwd;
  const scope = useMemo(
    () => ({ sessionId, workspaceCwd }),
    [sessionId, workspaceCwd],
  );
  const latest = useRef({
    available,
    scope,
    fastCompressAvailable,
    daemonCompressPath,
    getTranscriptBlocks,
  });
  latest.current = {
    available,
    scope,
    fastCompressAvailable,
    daemonCompressPath,
    getTranscriptBlocks,
  };
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const pending = useRef<typeof scope | undefined>(undefined);
  const [operation, setOperation] = useState<{
    scope: typeof scope;
    result?: CompressionResult;
  }>();
  const currentOperation = operation?.scope === scope ? operation : undefined;
  const compress = useCallback(
    async (options?: CompressContextOptions) => {
      if (
        !mounted.current ||
        !latest.current.available ||
        latest.current.scope !== scope ||
        pending.current === scope
      ) {
        return 'skipped';
      }
      const mode = options?.mode ?? 'summarize';
      if (mode === 'fast' && !latest.current.fastCompressAvailable) {
        return 'skipped';
      }
      let prompt = '/compress';
      if (mode === 'fast') {
        prompt = '/compress-fast';
      } else if (latest.current.daemonCompressPath) {
        const instructions = (options?.instructions ?? '')
          .replace(/[\r\n]+/g, ' ')
          .trim();
        if (instructions) prompt = `/compress ${instructions}`;
      }
      const blocksBefore =
        mode === 'fast' ? latest.current.getTranscriptBlocks?.() : undefined;
      const previousBlockId = blocksBefore?.[blocksBefore.length - 1]?.id;
      const owner = ownerGuard.capture();
      pending.current = scope;
      setOperation({ scope });
      const isCurrent = () => mounted.current && latest.current.scope === scope;
      let outcome: CompressOutcome = 'skipped';
      const settle = (result: CompressionResult): CompressOutcome => {
        const finalResult: CompressionResult = owner.isCurrent()
          ? result
          : { kind: 'interrupted' };
        outcome = finalResult.kind;
        if (isCurrent()) {
          setOperation({ scope, result: finalResult });
        }
        return outcome;
      };
      try {
        onBeforeCompress();
        if (backendCompressContext && sessionId) {
          const compressed = await backendCompressContext(sessionId);
          if (!isCurrent()) return outcome;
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
          if (
            mode === 'fast' &&
            latestCompressionPhase(
              latest.current.getTranscriptBlocks?.(),
              previousBlockId,
            ) === 'noop'
          ) {
            return settle({ kind: 'noop' });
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
              ? { kind: 'completed', usage }
              : { kind: 'refreshFailed' },
          );
        } catch {
          return settle({ kind: 'refreshFailed' });
        }
      } catch {
        return settle({ kind: 'failed' });
      } finally {
        if (pending.current === scope) pending.current = undefined;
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

  const compressing = Boolean(currentOperation && !currentOperation.result);
  const result = currentOperation?.result;
  const canFastCompress = available && !compressing && fastCompressAvailable;
  const supportsCustomInstructions = daemonCompressPath;
  return useMemo(
    () =>
      supportsContextUsage && sessionId
        ? {
            sessionId,
            canCompress: available && !compressing,
            compressing,
            result,
            canFastCompress,
            supportsCustomInstructions,
            compress,
            getContextUsage: actions.getContextUsage,
            captureOwner: () => ownerGuard.capture({ includeRecovery: true }),
          }
        : undefined,
    [
      supportsContextUsage,
      sessionId,
      available,
      compressing,
      result,
      canFastCompress,
      supportsCustomInstructions,
      compress,
      actions,
      ownerGuard,
    ],
  );
}

function latestCompressionPhase(
  blocks: readonly DaemonTranscriptBlock[] | undefined,
  previousBlockId: string | undefined,
): 'done' | 'noop' | undefined {
  if (!blocks?.length) return undefined;
  if (
    previousBlockId !== undefined &&
    !blocks.some((block) => block.id === previousBlockId)
  ) {
    return undefined;
  }
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index];
    if (previousBlockId !== undefined && block.id === previousBlockId) {
      return undefined;
    }
    if (block.kind !== 'assistant') continue;
    const meta = parseContextCompressionMeta(
      (block as { meta?: Record<string, unknown> }).meta?.[
        'contextCompression'
      ],
    );
    if (meta?.phase === 'done' || meta?.phase === 'noop') return meta.phase;
  }
  return undefined;
}
