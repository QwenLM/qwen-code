import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';

export const ESCAPE_BANDS = [
  'popup',
  'modal',
  'drawer',
  'page',
  'fallback',
] as const;

export type EscapeBand = (typeof ESCAPE_BANDS)[number];

export type OverlayId = string | object;

export interface OverlayLayerOptions {
  id: OverlayId;
  band: EscapeBand;
  dismissOnEscape?: boolean;
  canHandleEscape?: (event: KeyboardEvent) => boolean;
  onEscape?: (event: KeyboardEvent) => void;
  preserveImeEscape?: boolean;
}

export interface OverlaySnapshot {
  readonly entries: ReadonlyArray<Readonly<OverlayLayerOptions>>;
  readonly counts: Readonly<Record<EscapeBand, number>>;
  readonly topId: OverlayId | null;
}

export interface UseOverlayLayerOptions
  extends Omit<OverlayLayerOptions, 'id'> {
  id?: OverlayId;
  active?: boolean;
  stack?: OverlayStack;
}

interface InternalOverlayRecord {
  token: object;
  options: OverlayLayerOptions;
  releaseImeMask: (() => void) | null;
}

export function isImeComposingEscape(
  event: Pick<KeyboardEvent, 'key' | 'isComposing' | 'keyCode'>,
): boolean {
  return event.key === 'Escape' && (event.isComposing || event.keyCode === 229);
}

interface PendingImeRestore {
  event: KeyboardEvent;
  restore: () => void;
}

let activeImeMaskCount = 0;
const pendingImeRestores = new Set<PendingImeRestore>();

function flushFinishedImeRestores(): void {
  for (const entry of Array.from(pendingImeRestores)) {
    if (entry.event.eventPhase === 0) {
      entry.restore();
    }
  }
}

function maskImeEscapeForRadix(event: KeyboardEvent): void {
  flushFinishedImeRestores();
  if (!isImeComposingEscape(event)) return;
  // Events dispatched directly on `window` never pass through `document`,
  // where Radix/vaul listen in capture phase, so masking would leave
  // `event.key` mutated with no document-capture phase to restore it.
  // Compare against `event.currentTarget` as well because Proxy-wrapped
  // globals (e.g. jsdom realms) may not satisfy `event.target === window`.
  if (event.target === event.currentTarget || event.target === window) return;

  const previousDescriptor = Object.getOwnPropertyDescriptor(event, 'key');
  if (previousDescriptor && !previousDescriptor.configurable) return;

  const targetDocument =
    event.target instanceof Document
      ? event.target
      : ((event.target instanceof Node ? event.target.ownerDocument : null) ??
        document);

  // Radix/vaul dismiss layers listen on document capture and check only
  // `event.key === 'Escape'`. Mask the key until after document capture so
  // cancelling an IME candidate list does not close the overlay or swallow
  // the native composition cancel.
  Object.defineProperty(event, 'key', {
    configurable: true,
    value: 'Process',
  });

  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    targetDocument.removeEventListener('keydown', onDocumentCapture, {
      capture: true,
    });
    pendingImeRestores.delete(pendingEntry);
    if (previousDescriptor) {
      Object.defineProperty(event, 'key', previousDescriptor);
    } else {
      Reflect.deleteProperty(event, 'key');
    }
  };
  const onDocumentCapture = (currentEvent: KeyboardEvent) => {
    if (currentEvent === event) {
      restore();
    }
  };
  const pendingEntry: PendingImeRestore = { event, restore };
  pendingImeRestores.add(pendingEntry);
  targetDocument.addEventListener('keydown', onDocumentCapture, {
    capture: true,
  });
  // Guarantee restoration and listener cleanup even if an earlier capture
  // listener aborts propagation with stopPropagation / stopImmediatePropagation.
  // Defer the fallback to the next macrotask as defensive ordering so the window
  // to document capture path is not restored between capture phases.
  setTimeout(restore, 0);
}

export function acquireImeEscapeMask(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return () => {};
  }
  activeImeMaskCount += 1;
  if (activeImeMaskCount === 1) {
    window.addEventListener('keydown', maskImeEscapeForRadix, {
      capture: true,
    });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeImeMaskCount = Math.max(0, activeImeMaskCount - 1);
    if (activeImeMaskCount === 0) {
      window.removeEventListener('keydown', maskImeEscapeForRadix, {
        capture: true,
      });
      flushFinishedImeRestores();
    }
  };
}

function createBandRecord<T>(
  createValue: (band: EscapeBand) => T,
): Record<EscapeBand, T> {
  return Object.fromEntries(
    ESCAPE_BANDS.map((band) => [band, createValue(band)]),
  ) as Record<EscapeBand, T>;
}

export class OverlayStack {
  private readonly bands = createBandRecord<InternalOverlayRecord[]>(() => []);
  private readonly listeners = new Set<() => void>();
  private snapshot: OverlaySnapshot = {
    entries: [],
    counts: createBandRecord<number>(() => 0),
    topId: null,
  };

  register(options: OverlayLayerOptions): () => void {
    this.removeById(options.id, false);
    const token = {};
    const normalized: OverlayLayerOptions = {
      ...options,
      dismissOnEscape: options.dismissOnEscape ?? true,
      preserveImeEscape: Boolean(options.preserveImeEscape),
    };
    const record: InternalOverlayRecord = {
      token,
      options: normalized,
      releaseImeMask: normalized.preserveImeEscape
        ? acquireImeEscapeMask()
        : null,
    };
    this.bands[normalized.band].push(record);
    this.commit();

    return () => {
      const list = this.bands[normalized.band];
      const index = list.findIndex((item) => item.token === token);
      if (index < 0) return;
      const [removed] = list.splice(index, 1);
      removed.releaseImeMask?.();
      removed.releaseImeMask = null;
      this.commit();
    };
  }

  update(
    id: OverlayId,
    patch: Partial<Omit<OverlayLayerOptions, 'id' | 'band'>>,
  ): void {
    const record = this.findById(id);
    if (!record) return;
    const prev = record.options;
    const prevDismiss = prev.dismissOnEscape !== false;
    const nextDismiss =
      'dismissOnEscape' in patch
        ? patch.dismissOnEscape !== false
        : prevDismiss;
    const prevMask = Boolean(prev.preserveImeEscape);
    const nextMask =
      'preserveImeEscape' in patch
        ? Boolean(patch.preserveImeEscape)
        : prevMask;
    const nextCanHandle =
      'canHandleEscape' in patch ? patch.canHandleEscape : prev.canHandleEscape;
    const nextOnEscape = 'onEscape' in patch ? patch.onEscape : prev.onEscape;
    if (
      prevDismiss === nextDismiss &&
      prevMask === nextMask &&
      prev.canHandleEscape === nextCanHandle &&
      prev.onEscape === nextOnEscape
    ) {
      return;
    }
    record.options = {
      id: prev.id,
      band: prev.band,
      dismissOnEscape: nextDismiss,
      preserveImeEscape: nextMask,
      canHandleEscape: nextCanHandle,
      onEscape: nextOnEscape,
    };
    if (prevMask !== nextMask) {
      if (nextMask) {
        record.releaseImeMask = acquireImeEscapeMask();
      } else {
        record.releaseImeMask?.();
        record.releaseImeMask = null;
      }
    }
    this.commit();
  }

  getTopEntry(): Readonly<OverlayLayerOptions> | undefined {
    for (const band of ESCAPE_BANDS) {
      const list = this.bands[band];
      if (list.length > 0) {
        return list[list.length - 1].options;
      }
    }
    return undefined;
  }

  isTopOverlay(id: OverlayId): boolean {
    return this.getTopEntry()?.id === id;
  }

  isTopInBand(band: EscapeBand, id: OverlayId): boolean {
    const list = this.bands[band];
    return list.length > 0 && list[list.length - 1].options.id === id;
  }

  hasOpenOverlay(band?: EscapeBand): boolean {
    if (band !== undefined) {
      return this.bands[band].length > 0;
    }
    return ESCAPE_BANDS.some((b) => this.bands[b].length > 0);
  }

  dispatchEscape(event: KeyboardEvent): boolean {
    if (
      event.defaultPrevented ||
      event.key !== 'Escape' ||
      isImeComposingEscape(event)
    ) {
      return false;
    }
    const top = this.getTopEntry();
    if (!top) return false;
    if (top.dismissOnEscape === false) return false;
    if (!top.onEscape) return false;
    if (top.canHandleEscape && !top.canHandleEscape(event)) return false;
    event.preventDefault();
    top.onEscape(event);
    return true;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): OverlaySnapshot => this.snapshot;

  clear(): void {
    let changed = false;
    for (const band of ESCAPE_BANDS) {
      const list = this.bands[band];
      if (list.length === 0) continue;
      changed = true;
      for (const record of list) {
        record.releaseImeMask?.();
        record.releaseImeMask = null;
      }
      list.length = 0;
    }
    if (changed) this.commit();
  }

  private findById(id: OverlayId): InternalOverlayRecord | undefined {
    for (const band of ESCAPE_BANDS) {
      const found = this.bands[band].find((item) => item.options.id === id);
      if (found) return found;
    }
    return undefined;
  }

  private removeById(id: OverlayId, notify: boolean): boolean {
    for (const band of ESCAPE_BANDS) {
      const list = this.bands[band];
      const index = list.findIndex((item) => item.options.id === id);
      if (index >= 0) {
        const [removed] = list.splice(index, 1);
        removed.releaseImeMask?.();
        removed.releaseImeMask = null;
        if (notify) this.commit();
        return true;
      }
    }
    return false;
  }

  private commit(): void {
    const entries: OverlayLayerOptions[] = [];
    const counts = createBandRecord<number>(() => 0);
    for (const band of ESCAPE_BANDS) {
      const list = this.bands[band];
      counts[band] = list.length;
      for (let i = list.length - 1; i >= 0; i -= 1) {
        entries.push(list[i].options);
      }
    }
    this.snapshot = {
      entries,
      counts,
      topId: entries.length > 0 ? entries[0].id : null,
    };
    for (const listener of Array.from(this.listeners)) {
      if (this.listeners.has(listener)) {
        listener();
      }
    }
  }
}

export function createOverlayStack(): OverlayStack {
  return new OverlayStack();
}

export const overlayStack = createOverlayStack();

export function registerOverlay(options: OverlayLayerOptions): () => void {
  return overlayStack.register(options);
}

export function isTopOverlay(id: OverlayId): boolean {
  return overlayStack.isTopOverlay(id);
}

export function isTopInBand(band: EscapeBand, id: OverlayId): boolean {
  return overlayStack.isTopInBand(band, id);
}

export function hasOpenOverlay(band?: EscapeBand): boolean {
  return overlayStack.hasOpenOverlay(band);
}

export function dispatchOverlayEscape(
  event: KeyboardEvent,
  stack: OverlayStack = overlayStack,
): boolean {
  return stack.dispatchEscape(event);
}

/**
 * Escape delegation for a Radix/vaul dismiss layer that is not the stack top.
 * Consumes the event when delegation handled it, or when the higher layer is
 * locked or declined; only a dismissible externally managed top (no `onEscape`)
 * leaves the event to Radix's native dismissal.
 */
export function delegateOverlayEscape(event: KeyboardEvent): void {
  if (!dispatchOverlayEscape(event)) {
    const top = overlayStack.getTopEntry();
    if (top && top.dismissOnEscape !== false && top.onEscape === undefined) {
      return;
    }
  }
  event.preventDefault();
}

export const subscribe = overlayStack.subscribe;
export const getSnapshot = overlayStack.getSnapshot;

export function useOverlayLayer({
  id,
  band,
  active = true,
  dismissOnEscape = true,
  canHandleEscape,
  onEscape,
  preserveImeEscape = false,
  stack = overlayStack,
}: UseOverlayLayerOptions): OverlayId {
  const autoIdRef = useRef<object | null>(null);
  if (autoIdRef.current === null) autoIdRef.current = {};
  const resolvedId = id ?? autoIdRef.current;

  const hasOnEscape = onEscape !== undefined;
  const hasCanHandleEscape = canHandleEscape !== undefined;

  const latestRef = useRef({
    dismissOnEscape,
    preserveImeEscape,
    canHandleEscape,
    onEscape,
    hasCanHandleEscape,
    hasOnEscape,
  });
  latestRef.current = {
    dismissOnEscape,
    preserveImeEscape,
    canHandleEscape,
    onEscape,
    hasCanHandleEscape,
    hasOnEscape,
  };

  const canHandleEscapeWrapperRef = useRef(
    (event: KeyboardEvent) =>
      latestRef.current.canHandleEscape?.(event) ?? true,
  );
  const onEscapeWrapperRef = useRef((event: KeyboardEvent) => {
    latestRef.current.onEscape?.(event);
  });

  useEffect(() => {
    if (!active) return;
    const current = latestRef.current;
    return stack.register({
      id: resolvedId,
      band,
      dismissOnEscape: current.dismissOnEscape,
      preserveImeEscape: current.preserveImeEscape,
      canHandleEscape: current.hasCanHandleEscape
        ? canHandleEscapeWrapperRef.current
        : undefined,
      onEscape: current.hasOnEscape ? onEscapeWrapperRef.current : undefined,
    });
  }, [active, band, resolvedId, stack]);

  useEffect(() => {
    if (!active) return;
    stack.update(resolvedId, {
      dismissOnEscape,
      preserveImeEscape,
      canHandleEscape: hasCanHandleEscape
        ? canHandleEscapeWrapperRef.current
        : undefined,
      onEscape: hasOnEscape ? onEscapeWrapperRef.current : undefined,
    });
  }, [
    active,
    dismissOnEscape,
    hasCanHandleEscape,
    hasOnEscape,
    preserveImeEscape,
    resolvedId,
    stack,
  ]);

  return resolvedId;
}

export function useOverlayBandOpen(
  band?: EscapeBand,
  stack: OverlayStack = overlayStack,
): boolean {
  const getBandSnapshot = useCallback(
    () => stack.hasOpenOverlay(band),
    [band, stack],
  );
  return useSyncExternalStore(
    stack.subscribe,
    getBandSnapshot,
    getBandSnapshot,
  );
}
