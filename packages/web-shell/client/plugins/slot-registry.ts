/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import type {
  WebShellSlotKey,
  WebShellSlotName,
  WebShellSlotNamesByKind,
  WebShellSlotProps,
} from './slot-types';

export type WebShellSlotDisposer = () => void;

export type WebShellSlotConflictReason =
  | 'duplicate-priority'
  | 'duplicate-id'
  | 'invalid-id'
  | 'invalid-key'
  | 'duplicate-plugin';

export class WebShellSlotConflictError extends Error {
  readonly slotName: string;
  readonly reason: WebShellSlotConflictReason;

  constructor(
    slotName: string,
    reason: WebShellSlotConflictReason,
    message: string,
  ) {
    super(message);
    this.name = 'WebShellSlotConflictError';
    this.slotName = slotName;
    this.reason = reason;
  }
}

export interface WebShellSingleSlotRegistration<P> {
  readonly id?: string;
  /** Higher priority wins. Defaults to `0`. Same-priority collisions throw. */
  readonly priority?: number;
  readonly render: (props: P) => ReactNode;
}

export interface WebShellListSlotRegistration<P> {
  /** Stable unique identifier within this list slot. */
  readonly id: string;
  /** Ascending sort order. Defaults to `0`; ties preserve registration order. */
  readonly order?: number;
  readonly render: (props: P) => ReactNode;
}

export interface WebShellKeyedSlotRegistration<P, K extends string = string> {
  /** Exact dispatch key (for example a tool name). */
  readonly key: K;
  readonly id?: string;
  /** Higher priority wins within the same key. Defaults to `0`. */
  readonly priority?: number;
  readonly render: (props: P) => ReactNode;
}

export interface WebShellChainSlotRegistration<P> {
  /** Stable unique identifier within this chain slot. */
  readonly id: string;
  /** Descending evaluation priority. Defaults to `0`. */
  readonly priority?: number;
  /**
   * Optional pure predicate. Return `false` to skip this entry and let lower-
   * priority entries (or the default view) handle the render. Omitting `match`
   * claims every invocation that reaches this priority level.
   */
  readonly match?: (props: P) => boolean;
  readonly render: (props: P) => ReactNode;
}

export interface WebShellSingleSlotEntry<P = unknown> {
  readonly id: string;
  readonly pluginId?: string;
  readonly priority: number;
  readonly render: (props: P) => ReactNode;
}

export interface WebShellListSlotEntry<P = unknown> {
  readonly id: string;
  readonly pluginId?: string;
  readonly order: number;
  readonly render: (props: P) => ReactNode;
}

export interface WebShellKeyedSlotEntry<
  P = unknown,
  K extends string = string,
> {
  readonly key: K;
  readonly id: string;
  readonly pluginId?: string;
  readonly priority: number;
  readonly render: (props: P) => ReactNode;
}

export interface WebShellChainSlotEntry<P = unknown> {
  readonly id: string;
  readonly pluginId?: string;
  readonly priority: number;
  readonly match?: (props: P) => boolean;
  readonly render: (props: P) => ReactNode;
}

export interface WebShellPluginApi {
  readonly pluginId: string;
  registerSingle<N extends WebShellSlotNamesByKind<'single'>>(
    name: N,
    entry: WebShellSingleSlotRegistration<WebShellSlotProps<N>>,
  ): WebShellSlotDisposer;
  registerList<N extends WebShellSlotNamesByKind<'list'>>(
    name: N,
    entry: WebShellListSlotRegistration<WebShellSlotProps<N>>,
  ): WebShellSlotDisposer;
  registerKeyed<N extends WebShellSlotNamesByKind<'keyed'>>(
    name: N,
    entry: WebShellKeyedSlotRegistration<
      WebShellSlotProps<N>,
      WebShellSlotKey<N>
    >,
  ): WebShellSlotDisposer;
  registerChain<N extends WebShellSlotNamesByKind<'chain'>>(
    name: N,
    entry: WebShellChainSlotRegistration<WebShellSlotProps<N>>,
  ): WebShellSlotDisposer;
}

export interface WebShellPlugin {
  readonly id: string;
  readonly setup: (api: WebShellPluginApi) => void | WebShellSlotDisposer;
}

export interface WebShellSlotRegistry {
  registerSingle<N extends WebShellSlotNamesByKind<'single'>>(
    name: N,
    entry: WebShellSingleSlotRegistration<WebShellSlotProps<N>>,
  ): WebShellSlotDisposer;
  registerList<N extends WebShellSlotNamesByKind<'list'>>(
    name: N,
    entry: WebShellListSlotRegistration<WebShellSlotProps<N>>,
  ): WebShellSlotDisposer;
  registerKeyed<N extends WebShellSlotNamesByKind<'keyed'>>(
    name: N,
    entry: WebShellKeyedSlotRegistration<
      WebShellSlotProps<N>,
      WebShellSlotKey<N>
    >,
  ): WebShellSlotDisposer;
  registerChain<N extends WebShellSlotNamesByKind<'chain'>>(
    name: N,
    entry: WebShellChainSlotRegistration<WebShellSlotProps<N>>,
  ): WebShellSlotDisposer;
  use(plugin: WebShellPlugin): WebShellSlotDisposer;
  hasPlugin(pluginId: string): boolean;
  getPluginIds(): readonly string[];
  getSingle<N extends WebShellSlotNamesByKind<'single'>>(
    name: N,
  ): WebShellSingleSlotEntry<WebShellSlotProps<N>> | undefined;
  getList<N extends WebShellSlotNamesByKind<'list'>>(
    name: N,
  ): readonly WebShellListSlotEntry<WebShellSlotProps<N>>[];
  getKeyed<N extends WebShellSlotNamesByKind<'keyed'>>(
    name: N,
    key: WebShellSlotKey<N>,
  ):
    | WebShellKeyedSlotEntry<WebShellSlotProps<N>, WebShellSlotKey<N>>
    | undefined;
  getChain<N extends WebShellSlotNamesByKind<'chain'>>(
    name: N,
  ): readonly WebShellChainSlotEntry<WebShellSlotProps<N>>[];
  resolveChain<N extends WebShellSlotNamesByKind<'chain'>>(
    name: N,
    props: WebShellSlotProps<N>,
  ): WebShellChainSlotEntry<WebShellSlotProps<N>> | undefined;
  hasSlotEntries(name: WebShellSlotName): boolean;
  subscribeSlot(
    name: WebShellSlotName,
    listener: () => void,
  ): WebShellSlotDisposer;
}

interface InternalSingleEntry {
  readonly id: string;
  readonly pluginId?: string;
  readonly priority: number;
  readonly seq: number;
  readonly render: (props: unknown) => ReactNode;
}

interface InternalListEntry {
  readonly id: string;
  readonly pluginId?: string;
  readonly order: number;
  readonly seq: number;
  readonly render: (props: unknown) => ReactNode;
}

interface InternalKeyedEntry {
  readonly key: string;
  readonly id: string;
  readonly pluginId?: string;
  readonly priority: number;
  readonly seq: number;
  readonly render: (props: unknown) => ReactNode;
}

interface InternalChainEntry {
  readonly id: string;
  readonly pluginId?: string;
  readonly priority: number;
  readonly seq: number;
  readonly match?: (props: unknown) => boolean;
  readonly render: (props: unknown) => ReactNode;
}

const EMPTY_LIST: readonly never[] = Object.freeze([]);

function normalizeNonEmpty(
  value: string,
  slotName: string,
  reason: 'invalid-id' | 'invalid-key',
  label: string,
): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new WebShellSlotConflictError(
      slotName,
      reason,
      `Slot "${slotName}" requires a non-empty ${label}.`,
    );
  }
  return trimmed;
}

function normalizePriority(priority: number | undefined): number {
  if (priority === undefined) return 0;
  if (!Number.isFinite(priority)) {
    throw new RangeError(
      `Slot priority must be a finite number, got ${priority}.`,
    );
  }
  return priority;
}

function normalizeOrder(order: number | undefined): number {
  if (order === undefined) return 0;
  if (!Number.isFinite(order)) {
    throw new RangeError(`Slot order must be a finite number, got ${order}.`);
  }
  return order;
}

export function createWebShellSlotRegistry(): WebShellSlotRegistry {
  let nextSeq = 0;

  const singles = new Map<string, InternalSingleEntry[]>();
  const lists = new Map<string, InternalListEntry[]>();
  const keyeds = new Map<string, Map<string, InternalKeyedEntry[]>>();
  const chains = new Map<string, InternalChainEntry[]>();

  // Cached immutable snapshots keep `useSyncExternalStore` stable between writes.
  const singleSnapshots = new Map<
    string,
    WebShellSingleSlotEntry | undefined
  >();
  const listSnapshots = new Map<string, readonly WebShellListSlotEntry[]>();
  const keyedSnapshots = new Map<
    string,
    Map<string, WebShellKeyedSlotEntry | undefined>
  >();
  const chainSnapshots = new Map<string, readonly WebShellChainSlotEntry[]>();

  const slotListeners = new Map<string, Set<() => void>>();
  const activePlugins = new Map<string, WebShellSlotDisposer>();

  function notifySlot(name: string): void {
    const listeners = slotListeners.get(name);
    if (!listeners || listeners.size === 0) return;
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function rebuildSingleSnapshot(name: string): void {
    const entries = singles.get(name);
    if (!entries || entries.length === 0) {
      singleSnapshots.delete(name);
      return;
    }
    const top = entries[0];
    singleSnapshots.set(
      name,
      Object.freeze({
        id: top.id,
        pluginId: top.pluginId,
        priority: top.priority,
        render: top.render,
      }),
    );
  }

  function rebuildListSnapshot(name: string): void {
    const entries = lists.get(name);
    if (!entries || entries.length === 0) {
      listSnapshots.delete(name);
      return;
    }
    listSnapshots.set(
      name,
      Object.freeze(
        entries.map((entry) =>
          Object.freeze({
            id: entry.id,
            pluginId: entry.pluginId,
            order: entry.order,
            render: entry.render,
          }),
        ),
      ),
    );
  }

  function rebuildKeyedSnapshot(name: string, key: string): void {
    let perKey = keyedSnapshots.get(name);
    const byKey = keyeds.get(name);
    const entries = byKey?.get(key);
    if (!entries || entries.length === 0) {
      perKey?.delete(key);
      if (perKey && perKey.size === 0) {
        keyedSnapshots.delete(name);
      }
      return;
    }
    if (!perKey) {
      perKey = new Map();
      keyedSnapshots.set(name, perKey);
    }
    const top = entries[0];
    perKey.set(
      key,
      Object.freeze({
        key: top.key,
        id: top.id,
        pluginId: top.pluginId,
        priority: top.priority,
        render: top.render,
      }),
    );
  }

  function rebuildChainSnapshot(name: string): void {
    const entries = chains.get(name);
    if (!entries || entries.length === 0) {
      chainSnapshots.delete(name);
      return;
    }
    chainSnapshots.set(
      name,
      Object.freeze(
        entries.map((entry) =>
          Object.freeze({
            id: entry.id,
            pluginId: entry.pluginId,
            priority: entry.priority,
            match: entry.match,
            render: entry.render,
          }),
        ),
      ),
    );
  }

  function registerSingleInternal(
    name: string,
    entry: WebShellSingleSlotRegistration<unknown>,
    pluginId?: string,
  ): WebShellSlotDisposer {
    const priority = normalizePriority(entry.priority);
    const seq = ++nextSeq;
    const id = entry.id
      ? normalizeNonEmpty(entry.id, name, 'invalid-id', 'id')
      : `${pluginId ?? 'slot'}#${seq}`;
    let bucket = singles.get(name);
    if (!bucket) {
      bucket = [];
      singles.set(name, bucket);
    }
    const collision = bucket.find((item) => item.priority === priority);
    if (collision) {
      throw new WebShellSlotConflictError(
        name,
        'duplicate-priority',
        `Single slot "${name}" already has an entry ("${collision.id}") at priority ${priority}. Use a distinct priority to shadow it.`,
      );
    }
    const record: InternalSingleEntry = {
      id,
      pluginId,
      priority,
      seq,
      render: entry.render,
    };
    bucket.push(record);
    bucket.sort((a, b) => b.priority - a.priority || a.seq - b.seq);
    rebuildSingleSnapshot(name);
    notifySlot(name);

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      const current = singles.get(name);
      if (!current) return;
      const index = current.indexOf(record);
      if (index === -1) return;
      current.splice(index, 1);
      if (current.length === 0) {
        singles.delete(name);
      }
      rebuildSingleSnapshot(name);
      notifySlot(name);
    };
  }

  function registerListInternal(
    name: string,
    entry: WebShellListSlotRegistration<unknown>,
    pluginId?: string,
  ): WebShellSlotDisposer {
    const id = normalizeNonEmpty(entry.id, name, 'invalid-id', 'id');
    const order = normalizeOrder(entry.order);
    const seq = ++nextSeq;
    let bucket = lists.get(name);
    if (!bucket) {
      bucket = [];
      lists.set(name, bucket);
    }
    if (bucket.some((item) => item.id === id)) {
      throw new WebShellSlotConflictError(
        name,
        'duplicate-id',
        `List slot "${name}" already has an entry with id "${id}".`,
      );
    }
    const record: InternalListEntry = {
      id,
      pluginId,
      order,
      seq,
      render: entry.render,
    };
    bucket.push(record);
    bucket.sort((a, b) => a.order - b.order || a.seq - b.seq);
    rebuildListSnapshot(name);
    notifySlot(name);

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      const current = lists.get(name);
      if (!current) return;
      const index = current.indexOf(record);
      if (index === -1) return;
      current.splice(index, 1);
      if (current.length === 0) {
        lists.delete(name);
      }
      rebuildListSnapshot(name);
      notifySlot(name);
    };
  }

  function registerKeyedInternal(
    name: string,
    entry: WebShellKeyedSlotRegistration<unknown, string>,
    pluginId?: string,
  ): WebShellSlotDisposer {
    const key = normalizeNonEmpty(entry.key, name, 'invalid-key', 'key');
    const priority = normalizePriority(entry.priority);
    const seq = ++nextSeq;
    const id = entry.id
      ? normalizeNonEmpty(entry.id, name, 'invalid-id', 'id')
      : `${pluginId ?? key}#${seq}`;
    let byKey = keyeds.get(name);
    if (!byKey) {
      byKey = new Map();
      keyeds.set(name, byKey);
    }
    let bucket = byKey.get(key);
    if (!bucket) {
      bucket = [];
      byKey.set(key, bucket);
    }
    const collision = bucket.find((item) => item.priority === priority);
    if (collision) {
      throw new WebShellSlotConflictError(
        name,
        'duplicate-priority',
        `Keyed slot "${name}" key "${key}" already has an entry ("${collision.id}") at priority ${priority}.`,
      );
    }
    const record: InternalKeyedEntry = {
      key,
      id,
      pluginId,
      priority,
      seq,
      render: entry.render,
    };
    bucket.push(record);
    bucket.sort((a, b) => b.priority - a.priority || a.seq - b.seq);
    rebuildKeyedSnapshot(name, key);
    notifySlot(name);

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      const currentByKey = keyeds.get(name);
      const current = currentByKey?.get(key);
      if (!currentByKey || !current) return;
      const index = current.indexOf(record);
      if (index === -1) return;
      current.splice(index, 1);
      if (current.length === 0) {
        currentByKey.delete(key);
      }
      if (currentByKey.size === 0) {
        keyeds.delete(name);
      }
      rebuildKeyedSnapshot(name, key);
      notifySlot(name);
    };
  }

  function registerChainInternal(
    name: string,
    entry: WebShellChainSlotRegistration<unknown>,
    pluginId?: string,
  ): WebShellSlotDisposer {
    const id = normalizeNonEmpty(entry.id, name, 'invalid-id', 'id');
    const priority = normalizePriority(entry.priority);
    const seq = ++nextSeq;
    let bucket = chains.get(name);
    if (!bucket) {
      bucket = [];
      chains.set(name, bucket);
    }
    if (bucket.some((item) => item.id === id)) {
      throw new WebShellSlotConflictError(
        name,
        'duplicate-id',
        `Chain slot "${name}" already has an entry with id "${id}".`,
      );
    }
    const record: InternalChainEntry = {
      id,
      pluginId,
      priority,
      seq,
      match: entry.match,
      render: entry.render,
    };
    bucket.push(record);
    bucket.sort((a, b) => b.priority - a.priority || a.seq - b.seq);
    rebuildChainSnapshot(name);
    notifySlot(name);

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      const current = chains.get(name);
      if (!current) return;
      const index = current.indexOf(record);
      if (index === -1) return;
      current.splice(index, 1);
      if (current.length === 0) {
        chains.delete(name);
      }
      rebuildChainSnapshot(name);
      notifySlot(name);
    };
  }

  const registry: WebShellSlotRegistry = {
    registerSingle(name, entry) {
      return registerSingleInternal(
        name,
        entry as WebShellSingleSlotRegistration<unknown>,
      );
    },
    registerList(name, entry) {
      return registerListInternal(
        name,
        entry as WebShellListSlotRegistration<unknown>,
      );
    },
    registerKeyed(name, entry) {
      return registerKeyedInternal(
        name,
        entry as WebShellKeyedSlotRegistration<unknown, string>,
      );
    },
    registerChain(name, entry) {
      return registerChainInternal(
        name,
        entry as WebShellChainSlotRegistration<unknown>,
      );
    },
    use(plugin) {
      const pluginId = normalizeNonEmpty(
        plugin.id,
        'plugin',
        'invalid-id',
        'plugin id',
      );
      if (activePlugins.has(pluginId)) {
        throw new WebShellSlotConflictError(
          'plugin',
          'duplicate-plugin',
          `Web Shell plugin "${pluginId}" is already registered.`,
        );
      }

      const disposers: WebShellSlotDisposer[] = [];
      let disposed = false;
      const track = (disposer: WebShellSlotDisposer): WebShellSlotDisposer => {
        disposers.push(disposer);
        return disposer;
      };

      const api: WebShellPluginApi = {
        pluginId,
        registerSingle(name, entry) {
          if (disposed) return NOOP_DISPOSER;
          return track(
            registerSingleInternal(
              name,
              entry as WebShellSingleSlotRegistration<unknown>,
              pluginId,
            ),
          );
        },
        registerList(name, entry) {
          if (disposed) return NOOP_DISPOSER;
          return track(
            registerListInternal(
              name,
              entry as WebShellListSlotRegistration<unknown>,
              pluginId,
            ),
          );
        },
        registerKeyed(name, entry) {
          if (disposed) return NOOP_DISPOSER;
          return track(
            registerKeyedInternal(
              name,
              entry as WebShellKeyedSlotRegistration<unknown, string>,
              pluginId,
            ),
          );
        },
        registerChain(name, entry) {
          if (disposed) return NOOP_DISPOSER;
          return track(
            registerChainInternal(
              name,
              entry as WebShellChainSlotRegistration<unknown>,
              pluginId,
            ),
          );
        },
      };

      const rollbackRegistrations = () => {
        for (let i = disposers.length - 1; i >= 0; i -= 1) {
          try {
            disposers[i]();
          } catch (error) {
            console.error(
              `[web-shell] failed to dispose slot registration for plugin "${pluginId}":`,
              error,
            );
          }
        }
        disposers.length = 0;
      };

      let pluginCleanup: void | WebShellSlotDisposer;
      try {
        pluginCleanup = plugin.setup(api);
      } catch (error) {
        disposed = true;
        rollbackRegistrations();
        throw error;
      }

      const disposePlugin: WebShellSlotDisposer = () => {
        if (disposed) return;
        disposed = true;
        activePlugins.delete(pluginId);
        if (typeof pluginCleanup === 'function') {
          try {
            pluginCleanup();
          } catch (error) {
            console.error(
              `[web-shell] plugin "${pluginId}" cleanup failed:`,
              error,
            );
          }
        }
        rollbackRegistrations();
      };

      activePlugins.set(pluginId, disposePlugin);
      return disposePlugin;
    },
    hasPlugin(pluginId) {
      return activePlugins.has(pluginId);
    },
    getPluginIds() {
      return [...activePlugins.keys()];
    },
    getSingle(name) {
      return singleSnapshots.get(name) as
        | WebShellSingleSlotEntry<WebShellSlotProps<typeof name>>
        | undefined;
    },
    getList(name) {
      return (listSnapshots.get(name) ??
        EMPTY_LIST) as readonly WebShellListSlotEntry<
        WebShellSlotProps<typeof name>
      >[];
    },
    getKeyed(name, key) {
      return keyedSnapshots.get(name)?.get(key) as
        | WebShellKeyedSlotEntry<
            WebShellSlotProps<typeof name>,
            WebShellSlotKey<typeof name>
          >
        | undefined;
    },
    getChain(name) {
      return (chainSnapshots.get(name) ??
        EMPTY_LIST) as readonly WebShellChainSlotEntry<
        WebShellSlotProps<typeof name>
      >[];
    },
    resolveChain(name, props) {
      const entries = (chainSnapshots.get(name) ??
        EMPTY_LIST) as readonly WebShellChainSlotEntry<
        WebShellSlotProps<typeof name>
      >[];
      for (const entry of entries) {
        if (!entry.match) return entry;
        try {
          if (entry.match(props)) return entry;
        } catch (error) {
          console.error(
            `[web-shell] chain slot "${name}" matcher "${entry.id}" failed:`,
            error,
          );
        }
      }
      return undefined;
    },
    hasSlotEntries(name) {
      if (singleSnapshots.has(name)) return true;
      if ((listSnapshots.get(name)?.length ?? 0) > 0) return true;
      if ((keyedSnapshots.get(name)?.size ?? 0) > 0) return true;
      if ((chainSnapshots.get(name)?.length ?? 0) > 0) return true;
      return false;
    },
    subscribeSlot(name, listener) {
      let listeners = slotListeners.get(name);
      if (!listeners) {
        listeners = new Set();
        slotListeners.set(name, listeners);
      }
      listeners.add(listener);
      return () => {
        const current = slotListeners.get(name);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) {
          slotListeners.delete(name);
        }
      };
    },
  };

  return registry;
}

const NOOP_DISPOSER: WebShellSlotDisposer = () => {};

function throwReadOnlyEmptyRegistry(): never {
  throw new Error(
    'Cannot register slots on EMPTY_WEB_SHELL_SLOT_REGISTRY. Create a registry with createWebShellSlotRegistry() or pass plugins to WebShell.',
  );
}

/**
 * Frozen empty fallback registry used when a component renders outside any
 * `WebShellSlotProvider`.
 */
export const EMPTY_WEB_SHELL_SLOT_REGISTRY: WebShellSlotRegistry =
  Object.freeze({
    registerSingle: throwReadOnlyEmptyRegistry,
    registerList: throwReadOnlyEmptyRegistry,
    registerKeyed: throwReadOnlyEmptyRegistry,
    registerChain: throwReadOnlyEmptyRegistry,
    use: throwReadOnlyEmptyRegistry,
    hasPlugin: () => false,
    getPluginIds: () => EMPTY_LIST,
    getSingle: () => undefined,
    getList: () => EMPTY_LIST,
    getKeyed: () => undefined,
    getChain: () => EMPTY_LIST,
    resolveChain: () => undefined,
    hasSlotEntries: () => false,
    subscribeSlot: () => NOOP_DISPOSER,
  });
