import { useEffect, useRef, useSyncExternalStore } from 'react';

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

let activeImeMaskCount = 0;

function maskImeEscapeForRadix(event: KeyboardEvent): void {
  if (!isImeComposingEscape(event)) return;
  // Radix/vaul dismiss layers listen on document capture and check only
  // `event.key === 'Escape'`. Mask the key until after document capture so
  // cancelling an IME candidate list does not close the overlay or swallow
  // the native composition cancel.
  Object.defineProperty(event, 'key', {
    configurable: true,
    value: 'Process',
  });
  document.addEventListener(
    'keydown',
    (currentEvent) => {
      if (currentEvent === event) Reflect.deleteProperty(event, 'key');
    },
    { capture: true, once: true },
  );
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
    }
  };
}

function createEmptyBands(): Record<EscapeBand, InternalOverlayRecord[]> {
  return {
    popup: [],
    modal: [],
    drawer: [],
    page: [],
    fallback: [],
  };
}

export class OverlayStack {
  private readonly bands: Record<EscapeBand, InternalOverlayRecord[]> =
    createEmptyBands();
  private readonly listeners = new Set<() => void>();
  private snapshot: OverlaySnapshot = {
    entries: [],
    counts: { popup: 0, modal: 0, drawer: 0, page: 0, fallback: 0 },
    topId: null,
  };

  register(options: OverlayLayerOptions): () => void {
    this.removeById(options.id, false);
    const token = {};
    const record: InternalOverlayRecord = {
      token,
      options: { ...options },
      releaseImeMask: options.preserveImeEscape ? acquireImeEscapeMask() : null,
    };
    this.bands[options.band].push(record);
    this.commit();

    return () => {
      const list = this.bands[options.band];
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
    const next: OverlayLayerOptions = { ...prev, ...patch };
    const prevMask = Boolean(prev.preserveImeEscape);
    const nextMask = Boolean(next.preserveImeEscape);
    if (
      prev.dismissOnEscape === next.dismissOnEscape &&
      prevMask === nextMask &&
      prev.canHandleEscape === next.canHandleEscape &&
      prev.onEscape === next.onEscape
    ) {
      return;
    }
    record.options = next;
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
    if (top.canHandleEscape && !top.canHandleEscape(event)) return false;
    if (!top.onEscape) return false;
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
    const counts: Record<EscapeBand, number> = {
      popup: 0,
      modal: 0,
      drawer: 0,
      page: 0,
      fallback: 0,
    };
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
      listener();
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

  const justRegisteredRef = useRef(false);

  useEffect(() => {
    if (!active) return;
    const current = latestRef.current;
    justRegisteredRef.current = true;
    return stack.register({
      id: resolvedId,
      band,
      dismissOnEscape: current.dismissOnEscape,
      preserveImeEscape: current.preserveImeEscape,
      canHandleEscape: current.hasCanHandleEscape
        ? (event) => latestRef.current.canHandleEscape?.(event) ?? true
        : undefined,
      onEscape: current.hasOnEscape
        ? (event) => latestRef.current.onEscape?.(event)
        : undefined,
    });
  }, [active, band, resolvedId, stack]);

  useEffect(() => {
    if (!active) return;
    if (justRegisteredRef.current) {
      justRegisteredRef.current = false;
      return;
    }
    stack.update(resolvedId, {
      dismissOnEscape,
      preserveImeEscape,
      canHandleEscape: hasCanHandleEscape
        ? (event) => latestRef.current.canHandleEscape?.(event) ?? true
        : undefined,
      onEscape: hasOnEscape
        ? (event) => latestRef.current.onEscape?.(event)
        : undefined,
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
  const snapshot = useSyncExternalStore(
    stack.subscribe,
    stack.getSnapshot,
    stack.getSnapshot,
  );
  return band !== undefined
    ? snapshot.counts[band] > 0
    : snapshot.entries.length > 0;
}
