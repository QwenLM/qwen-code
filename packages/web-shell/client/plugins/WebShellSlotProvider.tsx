/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { ErrorBoundary } from '../components/ErrorBoundary';
import {
  createWebShellSlotRegistry,
  EMPTY_WEB_SHELL_SLOT_REGISTRY,
  type WebShellChainSlotEntry,
  type WebShellKeyedSlotEntry,
  type WebShellListSlotEntry,
  type WebShellPlugin,
  type WebShellSingleSlotEntry,
  type WebShellSlotDisposer,
  type WebShellSlotRegistry,
} from './slot-registry';
import type {
  WebShellSlotKey,
  WebShellSlotName,
  WebShellSlotNamesByKind,
  WebShellSlotProps,
} from './slot-types';

const WebShellSlotContext = createContext<WebShellSlotRegistry>(
  EMPTY_WEB_SHELL_SLOT_REGISTRY,
);

const IS_BROWSER = typeof window !== 'undefined';
const useIsomorphicLayoutEffect = IS_BROWSER ? useLayoutEffect : useEffect;

export function useWebShellSlotRegistry(): WebShellSlotRegistry {
  return useContext(WebShellSlotContext);
}

function mountPluginsIntoRegistry(
  registry: WebShellSlotRegistry,
  plugins: readonly WebShellPlugin[],
): WebShellSlotDisposer[] {
  const disposers: WebShellSlotDisposer[] = [];
  for (const plugin of plugins) {
    try {
      disposers.push(registry.use(plugin));
    } catch (error) {
      console.error(
        `[web-shell] failed to setup plugin "${plugin?.id ?? 'unknown'}":`,
        error,
      );
    }
  }
  return disposers;
}

function disposeAll(disposers: WebShellSlotDisposer[]): void {
  for (let i = disposers.length - 1; i >= 0; i -= 1) {
    try {
      disposers[i]();
    } catch (error) {
      console.error('[web-shell] failed to dispose plugin:', error);
    }
  }
  disposers.length = 0;
}

/**
 * Shallow-stabilizes a declarative `plugins` array so inline literals like
 * `<WebShell plugins={[myPlugin]} />` do not tear down and re-run plugin setup
 * on every parent render.
 */
function useStablePlugins(
  plugins: readonly WebShellPlugin[] | undefined,
): readonly WebShellPlugin[] | undefined {
  const ref = useRef<readonly WebShellPlugin[] | undefined>(undefined);
  const next = plugins && plugins.length > 0 ? plugins : undefined;
  const prev = ref.current;
  if (
    prev === next ||
    (prev !== undefined &&
      next !== undefined &&
      prev.length === next.length &&
      prev.every((item, index) => item === next[index]))
  ) {
    return prev;
  }
  ref.current = next;
  return next;
}

/**
 * Resolves the active `WebShellSlotRegistry` for a shell boundary.
 *
 * - Neither `registry` nor `plugins`: inherits the ancestor provider.
 * - `registry` only: uses `registry` directly without taking ownership.
 * - `plugins` only: reuses a single local registry and mounts `plugins` in
 *   `useLayoutEffect` (before browser paint, StrictMode-safe with zero leaked
 *   setup calls); during static SSR (`window === undefined`), populates
 *   synchronously so static transcript HTML renders plugin slots.
 * - Both `registry` and `plugins`: mounts `plugins` onto `registry` for the
 *   provider's lifetime and disposes only those handles on unmount/change.
 */
export function useResolvedWebShellSlotRegistry(
  registry?: WebShellSlotRegistry,
  plugins?: readonly WebShellPlugin[],
): WebShellSlotRegistry {
  const parentRegistry = useContext(WebShellSlotContext);
  const stablePlugins = useStablePlugins(plugins);
  const localRegistryRef = useRef<WebShellSlotRegistry | null>(null);
  const ssrPopulatedRef = useRef<readonly WebShellPlugin[] | undefined>(
    undefined,
  );

  let localRegistry: WebShellSlotRegistry | null = null;
  if (!registry && stablePlugins) {
    if (localRegistryRef.current === null) {
      localRegistryRef.current = createWebShellSlotRegistry();
    }
    localRegistry = localRegistryRef.current;
    if (!IS_BROWSER && ssrPopulatedRef.current !== stablePlugins) {
      // Static SSR / HTML export never runs effects; populate once inline.
      ssrPopulatedRef.current = stablePlugins;
      mountPluginsIntoRegistry(localRegistry, stablePlugins);
    }
  }

  const targetRegistry = registry ?? localRegistry;

  useIsomorphicLayoutEffect(() => {
    if (!targetRegistry || !stablePlugins) return undefined;
    const disposers = mountPluginsIntoRegistry(targetRegistry, stablePlugins);
    return () => {
      disposeAll(disposers);
    };
  }, [stablePlugins, targetRegistry]);

  if (registry) return registry;
  if (localRegistry) return localRegistry;
  return parentRegistry;
}

export interface WebShellSlotProviderProps {
  registry?: WebShellSlotRegistry;
  plugins?: readonly WebShellPlugin[];
  children: ReactNode;
}

export function WebShellSlotProvider({
  registry,
  plugins,
  children,
}: WebShellSlotProviderProps) {
  const activeRegistry = useResolvedWebShellSlotRegistry(registry, plugins);
  return (
    <WebShellSlotContext.Provider value={activeRegistry}>
      {children}
    </WebShellSlotContext.Provider>
  );
}

export function useSingleSlotEntry<N extends WebShellSlotNamesByKind<'single'>>(
  name: N,
  registryOverride?: WebShellSlotRegistry,
): WebShellSingleSlotEntry<WebShellSlotProps<N>> | undefined {
  const contextRegistry = useWebShellSlotRegistry();
  const registry = registryOverride ?? contextRegistry;
  const subscribe = useCallback(
    (listener: () => void) => registry.subscribeSlot(name, listener),
    [name, registry],
  );
  const getSnapshot = useCallback(
    () => registry.getSingle(name),
    [name, registry],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useListSlotEntries<N extends WebShellSlotNamesByKind<'list'>>(
  name: N,
  registryOverride?: WebShellSlotRegistry,
): readonly WebShellListSlotEntry<WebShellSlotProps<N>>[] {
  const contextRegistry = useWebShellSlotRegistry();
  const registry = registryOverride ?? contextRegistry;
  const subscribe = useCallback(
    (listener: () => void) => registry.subscribeSlot(name, listener),
    [name, registry],
  );
  const getSnapshot = useCallback(
    () => registry.getList(name),
    [name, registry],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useKeyedSlotEntry<N extends WebShellSlotNamesByKind<'keyed'>>(
  name: N,
  key: WebShellSlotKey<N>,
  registryOverride?: WebShellSlotRegistry,
):
  | WebShellKeyedSlotEntry<WebShellSlotProps<N>, WebShellSlotKey<N>>
  | undefined {
  const contextRegistry = useWebShellSlotRegistry();
  const registry = registryOverride ?? contextRegistry;
  const subscribe = useCallback(
    (listener: () => void) => registry.subscribeSlot(name, listener),
    [name, registry],
  );
  const getSnapshot = useCallback(
    () => registry.getKeyed(name, key),
    [key, name, registry],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useChainSlotEntries<N extends WebShellSlotNamesByKind<'chain'>>(
  name: N,
  registryOverride?: WebShellSlotRegistry,
): readonly WebShellChainSlotEntry<WebShellSlotProps<N>>[] {
  const contextRegistry = useWebShellSlotRegistry();
  const registry = registryOverride ?? contextRegistry;
  const subscribe = useCallback(
    (listener: () => void) => registry.subscribeSlot(name, listener),
    [name, registry],
  );
  const getSnapshot = useCallback(
    () => registry.getChain(name),
    [name, registry],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useHasSlotEntries(
  name: WebShellSlotName,
  registryOverride?: WebShellSlotRegistry,
): boolean {
  const contextRegistry = useWebShellSlotRegistry();
  const registry = registryOverride ?? contextRegistry;
  const subscribe = useCallback(
    (listener: () => void) => registry.subscribeSlot(name, listener),
    [name, registry],
  );
  const getSnapshot = useCallback(
    () => registry.hasSlotEntries(name),
    [name, registry],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function SlotRenderInvoker<P>({
  render,
  slotProps,
}: {
  render: (props: P) => ReactNode;
  slotProps: P;
}) {
  return <>{render(slotProps)}</>;
}

/**
 * Isolates a single slot entry render inside an `ErrorBoundary`. Executing
 * `render(slotProps)` inside a child component ensures synchronous throws in
 * `render` itself are caught by the boundary rather than escaping to the host.
 */
export function SlotEntryBoundary<P>({
  slotName,
  entryId,
  render,
  slotProps,
  fallback = null,
  resetKeys,
}: {
  slotName: string;
  entryId: string;
  render: (props: P) => ReactNode;
  slotProps: P;
  fallback?: ReactNode | ((error: Error, reset: () => void) => ReactNode);
  resetKeys?: ReadonlyArray<unknown>;
}) {
  return (
    <ErrorBoundary
      label={`slot:${slotName}:${entryId}`}
      fallback={fallback}
      resetKeys={resetKeys ?? [render]}
    >
      <SlotRenderInvoker render={render} slotProps={slotProps} />
    </ErrorBoundary>
  );
}
