import type { components } from './generated/managed-agent-api';
import type {
  LoadedToolDetails,
  ToolDetailsLoader,
  ToolDetailsNote,
} from '../messages/tools/ToolDetailsContext';
import type { ManagedAgentProvider } from './managed-agent-provider';
import { decodeChildScopedItemId } from './managed-trajectory-subagents';

export const MANAGED_TOOL_DETAILS_MAX_BATCH_ITEMS = 20;

export interface ManagedToolDetailsTarget {
  readonly sessionId: string;
  readonly itemId: string;
}

interface PendingWaiter {
  readonly signal: AbortSignal;
  readonly resolve: (value: LoadedToolDetails) => void;
  readonly reject: (reason: unknown) => void;
  settled: boolean;
  onAbort?: () => void;
}

function abortError(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason;
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

function isBatchRouteUnsupported(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const status = (error as { status?: unknown }).status;
  const code = (error as { code?: unknown }).code;
  return status === 404 && (code === 'not_found' || code === 'http_404');
}

function safeCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return fn();
  } catch (error) {
    return Promise.reject(error);
  }
}

function mapToolDetails(
  detail: components['schemas']['WebShellToolDetails'],
  truncatedLabel: string,
): LoadedToolDetails {
  const notes: ToolDetailsNote[] = [];
  if (detail.inputStatus === 'too_large') notes.push('input_too_large');
  if (detail.resultStatus === 'unavailable') notes.push('result_unavailable');
  if (detail.mediaOmitted) notes.push('media_omitted');
  const text = detail.output ?? detail.error;
  return {
    args: detail.input ?? undefined,
    rawOutput:
      detail.shellResult ??
      (text == null
        ? undefined
        : text + (detail.truncated ? `\n${truncatedLabel}` : '')),
    notes,
  };
}

function detachWaiter(waiter: PendingWaiter): void {
  if (waiter.onAbort) {
    waiter.signal.removeEventListener('abort', waiter.onAbort);
    waiter.onAbort = undefined;
  }
}

export function managedToolDetailsLoader(
  reader: NonNullable<ManagedAgentProvider['toolDetails']>,
  sessionId: string,
  clientId: string,
  truncatedLabel: string,
  options?: { stripTurnPrefix?: boolean },
): ToolDetailsLoader {
  const stripTurnPrefix = options?.stripTurnPrefix ?? true;
  const configuredBatchItems = reader.maxBatchItems;
  const maxBatchItems =
    typeof configuredBatchItems === 'number' &&
    Number.isFinite(configuredBatchItems) &&
    configuredBatchItems >= 1
      ? Math.min(
          MANAGED_TOOL_DETAILS_MAX_BATCH_ITEMS,
          Math.floor(configuredBatchItems),
        )
      : MANAGED_TOOL_DETAILS_MAX_BATCH_ITEMS;
  let batchUnsupported = !reader.getBatch;
  let flushScheduled = false;
  const pendingBySession = new Map<string, Map<string, PendingWaiter[]>>();

  const attachAbort = (
    waiters: readonly PendingWaiter[],
    controller: AbortController,
  ) => {
    for (const waiter of waiters) {
      const onAbort = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        detachWaiter(waiter);
        waiter.reject(abortError(waiter.signal));
        if (waiters.every((entry) => entry.settled)) {
          controller.abort();
        }
      };
      waiter.onAbort = onAbort;
      if (waiter.signal.aborted) {
        onAbort();
      } else {
        waiter.signal.addEventListener('abort', onAbort, { once: true });
      }
    }
  };

  const resolveWaiters = (
    waiters: readonly PendingWaiter[],
    detail: components['schemas']['WebShellToolDetails'],
    detach: boolean,
  ) => {
    if (detach) {
      for (const waiter of waiters) detachWaiter(waiter);
    }
    let mapped: LoadedToolDetails;
    try {
      mapped = mapToolDetails(detail, truncatedLabel);
    } catch (error) {
      for (const waiter of waiters) {
        if (waiter.settled) continue;
        waiter.settled = true;
        waiter.reject(error);
      }
      return;
    }
    for (const waiter of waiters) {
      if (waiter.settled) continue;
      waiter.settled = true;
      waiter.resolve(mapped);
    }
  };

  const runSingle = (
    targetSessionId: string,
    itemId: string,
    waiters: readonly PendingWaiter[],
  ) => {
    const active = waiters.filter((waiter) => !waiter.settled);
    if (active.length === 0) return;
    if (active.length === 1) {
      const waiter = active[0];
      if (waiter.signal.aborted) {
        waiter.settled = true;
        waiter.reject(abortError(waiter.signal));
        return;
      }
      void safeCall(() =>
        reader.get(targetSessionId, itemId, {
          clientId,
          signal: waiter.signal,
        }),
      ).then(
        (detail) => resolveWaiters([waiter], detail, false),
        (error: unknown) => {
          if (waiter.settled) return;
          waiter.settled = true;
          waiter.reject(error);
        },
      );
      return;
    }
    const controller = new AbortController();
    attachAbort(active, controller);
    if (controller.signal.aborted) return;
    void safeCall(() =>
      reader.get(targetSessionId, itemId, {
        clientId,
        signal: controller.signal,
      }),
    ).then(
      (detail) => resolveWaiters(active, detail, true),
      (error: unknown) => {
        for (const waiter of active) {
          detachWaiter(waiter);
          if (waiter.settled) continue;
          waiter.settled = true;
          waiter.reject(error);
        }
      },
    );
  };

  const runBatchChunk = (
    targetSessionId: string,
    chunk: ReadonlyArray<readonly [string, PendingWaiter[]]>,
  ) => {
    if (!reader.getBatch || batchUnsupported) {
      for (const [itemId, waiters] of chunk) {
        runSingle(targetSessionId, itemId, waiters);
      }
      return;
    }
    const allWaiters: PendingWaiter[] = [];
    for (const [, waiters] of chunk) {
      for (const waiter of waiters) {
        if (!waiter.settled) allWaiters.push(waiter);
      }
    }
    if (allWaiters.length === 0) return;
    const controller = new AbortController();
    attachAbort(allWaiters, controller);
    if (controller.signal.aborted) return;
    const itemIds = chunk.map(([itemId]) => itemId);
    void safeCall(() =>
      reader.getBatch!(targetSessionId, itemIds, {
        clientId,
        signal: controller.signal,
      }),
    ).then(
      (response) => {
        for (const waiter of allWaiters) detachWaiter(waiter);
        const items = response?.items ?? {};
        for (const [itemId, waiters] of chunk) {
          const entry = Object.prototype.hasOwnProperty.call(items, itemId)
            ? items[itemId]
            : undefined;
          if (entry?.status === 'available' && entry.details) {
            resolveWaiters(waiters, entry.details, false);
          } else if (entry?.status === 'limit_exceeded') {
            runSingle(targetSessionId, itemId, waiters);
          } else {
            const error = new Error('Tool details are unavailable.');
            for (const waiter of waiters) {
              if (waiter.settled) continue;
              waiter.settled = true;
              waiter.reject(error);
            }
          }
        }
      },
      (error: unknown) => {
        for (const waiter of allWaiters) detachWaiter(waiter);
        if (!controller.signal.aborted && isBatchRouteUnsupported(error)) {
          batchUnsupported = true;
          for (const [itemId, waiters] of chunk) {
            runSingle(targetSessionId, itemId, waiters);
          }
          return;
        }
        for (const waiter of allWaiters) {
          if (waiter.settled) continue;
          waiter.settled = true;
          waiter.reject(error);
        }
      },
    );
  };

  const flush = () => {
    flushScheduled = false;
    const batches = Array.from(pendingBySession.entries());
    pendingBySession.clear();
    for (const [targetSessionId, itemsById] of batches) {
      const entries = Array.from(itemsById.entries());
      for (const [, waiters] of entries) {
        for (const waiter of waiters) detachWaiter(waiter);
      }
      const activeEntries = entries
        .map(
          ([itemId, waiters]) =>
            [itemId, waiters.filter((waiter) => !waiter.settled)] as const,
        )
        .filter(([, waiters]) => waiters.length > 0);
      if (activeEntries.length === 0) continue;
      if (activeEntries.length === 1 || batchUnsupported || !reader.getBatch) {
        for (const [itemId, waiters] of activeEntries) {
          runSingle(targetSessionId, itemId, waiters);
        }
        continue;
      }
      for (
        let offset = 0;
        offset < activeEntries.length;
        offset += maxBatchItems
      ) {
        runBatchChunk(
          targetSessionId,
          activeEntries.slice(offset, offset + maxBatchItems),
        );
      }
    }
  };

  return (callId, signal) => {
    const target = decodeChildScopedItemId(callId);
    if (!target && callId.startsWith('managed-child:')) {
      // Never send a synthetic trajectory ID to the parent session.
      return Promise.resolve({});
    }
    const targetSessionId = target ? target.sessionId : sessionId;
    const itemId = target
      ? target.itemId
      : stripTurnPrefix
        ? callId.slice(callId.lastIndexOf(':') + 1)
        : callId;
    if (signal.aborted) {
      return Promise.reject(abortError(signal));
    }
    if (batchUnsupported || !reader.getBatch) {
      return safeCall(() =>
        reader.get(targetSessionId, itemId, { clientId, signal }),
      ).then((detail) => mapToolDetails(detail, truncatedLabel));
    }
    return new Promise<LoadedToolDetails>((resolve, reject) => {
      const waiter: PendingWaiter = {
        signal,
        resolve,
        reject,
        settled: false,
      };
      let byId = pendingBySession.get(targetSessionId);
      if (!byId) {
        byId = new Map();
        pendingBySession.set(targetSessionId, byId);
      }
      let waiters = byId.get(itemId);
      if (!waiters) {
        waiters = [];
        byId.set(itemId, waiters);
      }
      waiters.push(waiter);
      const onQueuedAbort = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        detachWaiter(waiter);
        const list = pendingBySession.get(targetSessionId)?.get(itemId);
        if (list) {
          const index = list.indexOf(waiter);
          if (index >= 0) list.splice(index, 1);
          if (list.length === 0) {
            pendingBySession.get(targetSessionId)?.delete(itemId);
            if (pendingBySession.get(targetSessionId)?.size === 0) {
              pendingBySession.delete(targetSessionId);
            }
          }
        }
        reject(abortError(signal));
      };
      waiter.onAbort = onQueuedAbort;
      signal.addEventListener('abort', onQueuedAbort, { once: true });
      if (!flushScheduled) {
        flushScheduled = true;
        queueMicrotask(flush);
      }
    });
  };
}
