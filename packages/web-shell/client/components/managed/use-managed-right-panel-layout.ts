/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import { setBoundedMapEntry } from '../../utils/bounded-map';
import { newManagedTerminalId } from './managed-terminal-protocol';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';

export const MANAGED_RIGHT_PANEL_MIN_WIDTH = 320;
export const MANAGED_RIGHT_PANEL_DEFAULT_WIDTH = 500;
export const MANAGED_RIGHT_PANEL_MIN_CHAT_WIDTH = 500;
export const MANAGED_RIGHT_PANEL_WIDTH_STORAGE_KEY =
  'qwen-managed-right-panel-width';
export const MANAGED_RIGHT_PANEL_SESSIONS_STORAGE_KEY =
  'qwen-managed-right-panel-sessions';
const MAX_PERSISTED_PANEL_SESSIONS = 20;
const KEYBOARD_RESIZE_STEP = 16;

export interface PersistedManagedPanelTab {
  readonly id: string;
  readonly kind: string;
  readonly itemId?: string;
}

export interface PersistedManagedPanelSessionState {
  readonly open: boolean;
  readonly tabs: readonly PersistedManagedPanelTab[];
  readonly activeTabId: string | null;
}

function safeLocalStorage(): Storage | undefined {
  try {
    if (typeof window === 'undefined') return undefined;
    const storage = window.localStorage;
    if (
      !storage ||
      typeof storage.getItem !== 'function' ||
      typeof storage.setItem !== 'function'
    ) {
      return undefined;
    }
    return storage;
  } catch {
    return undefined;
  }
}

export function clampManagedRightPanelWidth(
  width: number,
  maxWidth: number,
): number {
  const upper = Math.max(MANAGED_RIGHT_PANEL_MIN_WIDTH, Math.round(maxWidth));
  if (!Number.isFinite(width)) {
    return Math.min(MANAGED_RIGHT_PANEL_DEFAULT_WIDTH, upper);
  }
  return Math.max(
    MANAGED_RIGHT_PANEL_MIN_WIDTH,
    Math.min(upper, Math.round(width)),
  );
}

export function readPersistedManagedRightPanelWidth(): number {
  const storage = safeLocalStorage();
  if (!storage) return MANAGED_RIGHT_PANEL_DEFAULT_WIDTH;
  try {
    const raw = storage.getItem(MANAGED_RIGHT_PANEL_WIDTH_STORAGE_KEY);
    if (!raw) return MANAGED_RIGHT_PANEL_DEFAULT_WIDTH;
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= MANAGED_RIGHT_PANEL_MIN_WIDTH) {
      return Math.round(parsed);
    }
  } catch {
    // Ignore storage read errors.
  }
  return MANAGED_RIGHT_PANEL_DEFAULT_WIDTH;
}

export function writePersistedManagedRightPanelWidth(width: number): void {
  const storage = safeLocalStorage();
  if (!storage || !Number.isFinite(width)) return;
  try {
    storage.setItem(
      MANAGED_RIGHT_PANEL_WIDTH_STORAGE_KEY,
      String(Math.round(width)),
    );
  } catch {
    // Ignore quota/privacy storage errors.
  }
}

function readAllPersistedSessionStates(): Map<
  string,
  PersistedManagedPanelSessionState
> {
  const result = new Map<string, PersistedManagedPanelSessionState>();
  const storage = safeLocalStorage();
  if (!storage) return result;
  try {
    const raw = storage.getItem(MANAGED_RIGHT_PANEL_SESSIONS_STORAGE_KEY);
    if (!raw) return result;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return result;
    for (const entry of parsed) {
      if (!Array.isArray(entry) || entry.length !== 2) continue;
      const [key, value] = entry;
      if (typeof key !== 'string' || !value || typeof value !== 'object') {
        continue;
      }
      const record = value as Record<string, unknown>;
      const open = record['open'] === true;
      const activeTabId =
        typeof record['activeTabId'] === 'string'
          ? record['activeTabId']
          : null;
      const rawTabs = Array.isArray(record['tabs']) ? record['tabs'] : [];
      const tabs: PersistedManagedPanelTab[] = [];
      for (const item of rawTabs) {
        if (!item || typeof item !== 'object') continue;
        const tab = item as Record<string, unknown>;
        if (typeof tab['id'] !== 'string' || typeof tab['kind'] !== 'string') {
          continue;
        }
        tabs.push({
          id: tab['id'],
          kind: tab['kind'],
          ...(typeof tab['itemId'] === 'string'
            ? { itemId: tab['itemId'] }
            : {}),
        });
      }
      setBoundedMapEntry(
        result,
        key,
        { open, tabs, activeTabId },
        MAX_PERSISTED_PANEL_SESSIONS,
      );
    }
  } catch {
    // Ignore malformed persisted entries.
  }
  return result;
}

export function readPersistedManagedPanelSession(
  sessionKey: string,
): PersistedManagedPanelSessionState | undefined {
  return readAllPersistedSessionStates().get(sessionKey);
}

export function writePersistedManagedPanelSession(
  sessionKey: string,
  state: PersistedManagedPanelSessionState,
): void {
  const storage = safeLocalStorage();
  if (!storage) return;
  try {
    const map = readAllPersistedSessionStates();
    setBoundedMapEntry(map, sessionKey, state, MAX_PERSISTED_PANEL_SESSIONS);
    storage.setItem(
      MANAGED_RIGHT_PANEL_SESSIONS_STORAGE_KEY,
      JSON.stringify([...map.entries()]),
    );
  } catch {
    // Ignore quota/privacy storage errors.
  }
}

export function markManagedPanelClosed(sessionKey: string): void {
  const persisted = readPersistedManagedPanelSession(sessionKey);
  writePersistedManagedPanelSession(sessionKey, {
    open: false,
    tabs: persisted?.tabs ?? [],
    activeTabId: persisted?.activeTabId ?? null,
  });
}

export function managedPanelFiles(
  provider: ManagedAgentProvider,
  sessionId: string | undefined,
  summary: ManagedAgentSessionSummary | undefined,
) {
  const workspace = summary?.workspace;
  const worktree = summary?.worktree;
  if (
    typeof provider.workspaceFiles?.query !== 'function' ||
    typeof provider.workspaceFiles.read !== 'function' ||
    !sessionId?.trim() ||
    sessionId === 'new' ||
    summary?.sessionId !== sessionId ||
    summary.capabilities.workspaceTurns !== true ||
    (summary.lifecycleStatus !== undefined &&
      summary.lifecycleStatus !== 'active') ||
    !workspace?.workspaceId?.trim() ||
    !workspace.cwdRelative ||
    (workspace.filesSupported === false &&
      workspace.filePreviewSupported !== true) ||
    (workspace.filePreviewSupported === true && worktree) ||
    (workspace.state !== undefined && workspace.state !== 'ready') ||
    (worktree &&
      (worktree.state !== 'ready' ||
        worktree.sessionId !== sessionId ||
        worktree.workspaceId !== workspace.workspaceId ||
        worktree.cwdRelative !== workspace.cwdRelative))
  )
    return undefined;

  return {
    api: provider.workspaceFiles,
    sessionId,
    readOnly: workspace.filePreviewSupported === true,
    key: JSON.stringify([
      provider.storageKey,
      sessionId,
      workspace.workspaceId,
      workspace.cwdRelative,
      workspace.contextRevision,
      worktree?.id,
      worktree?.revision,
      ...(workspace.filePreviewSupported ? ['preview'] : []),
    ]),
  };
}

export type ManagedPanelFiles = NonNullable<
  ReturnType<typeof managedPanelFiles>
>;

export function hasAnyManagedRightPanelSurface(
  provider: ManagedAgentProvider,
): boolean {
  return Boolean(
    provider.toolResults ||
      provider.diagnostics ||
      typeof provider.getTranscript === 'function' ||
      provider.terminal ||
      provider.workspaceFiles,
  );
}

export function isManagedRightPanelAvailable(
  provider: ManagedAgentProvider,
  capabilities: ManagedAgentSessionSummary['capabilities'] | undefined,
  files?: ManagedPanelFiles,
): boolean {
  return Boolean(
    (capabilities?.artifacts && provider.toolResults) ||
      (capabilities?.diagnostics && provider.diagnostics) ||
      files ||
      typeof provider.getTranscript === 'function' ||
      (capabilities?.terminal === true && provider.terminal),
  );
}

export function defaultManagedRightPanelKind(
  provider: ManagedAgentProvider,
  capabilities: ManagedAgentSessionSummary['capabilities'] | undefined,
  files?: ManagedPanelFiles,
): 'tool_results' | 'usage' | 'files' | 'trajectory' | 'terminal' {
  if (capabilities?.artifacts && provider.toolResults) return 'tool_results';
  if (capabilities?.diagnostics && provider.diagnostics) return 'usage';
  if (files) return 'files';
  if (typeof provider.getTranscript === 'function') return 'trajectory';
  return 'terminal';
}

export function defaultManagedRightPanelLabelKey(
  provider: ManagedAgentProvider,
  capabilities: ManagedAgentSessionSummary['capabilities'] | undefined,
  files?: ManagedPanelFiles,
):
  | 'managed.result.outputs'
  | 'tokenUsage.title'
  | 'files.title'
  | 'trajectory.title'
  | 'terminal.title' {
  const kind = defaultManagedRightPanelKind(provider, capabilities, files);
  if (kind === 'tool_results') return 'managed.result.outputs';
  if (kind === 'usage') return 'tokenUsage.title';
  if (kind === 'files') return 'files.title';
  if (kind === 'trajectory') return 'trajectory.title';
  return 'terminal.title';
}

export function useManagedTerminalRegistry(
  storageKey: string,
  sessionId: string | undefined,
) {
  const terminalIds = useRef(new Map<string, string>());
  const terminalKey = sessionId ? `${storageKey}:${sessionId}` : undefined;
  const terminalId = terminalKey
    ? terminalIds.current.get(terminalKey)
    : undefined;
  const ensureTerminalId = useCallback(() => {
    if (!terminalKey) return newManagedTerminalId();
    const existing = terminalIds.current.get(terminalKey);
    if (existing) return existing;
    const created = newManagedTerminalId();
    terminalIds.current.set(terminalKey, created);
    return created;
  }, [terminalKey]);
  const clearTerminalId = useCallback(() => {
    if (terminalKey) terminalIds.current.delete(terminalKey);
  }, [terminalKey]);
  return { terminalId, ensureTerminalId, clearTerminalId };
}

export interface ManagedRightPanelLayout {
  readonly width: number;
  readonly maxWidth: number;
  readonly minWidth: number;
  readonly fullscreen: boolean;
  readonly setFullscreen: (next: boolean) => void;
  readonly toggleFullscreen: () => void;
  readonly startResize: (event: ReactPointerEvent<HTMLDivElement>) => void;
  readonly handleResizeKeyDown: (
    event: ReactKeyboardEvent<HTMLDivElement>,
  ) => void;
}

export function useManagedRightPanelLayout({
  containerRef,
  interactive,
  isRtl,
  active,
}: {
  containerRef: RefObject<HTMLElement | null>;
  interactive: boolean;
  isRtl: boolean;
  active: boolean;
}): ManagedRightPanelLayout {
  const computeMaxWidth = useCallback(() => {
    const measured =
      containerRef.current?.clientWidth ||
      (typeof window !== 'undefined' ? window.innerWidth : 0);
    if (!measured || measured <= 0) {
      return MANAGED_RIGHT_PANEL_DEFAULT_WIDTH + 300;
    }
    return Math.max(
      MANAGED_RIGHT_PANEL_MIN_WIDTH,
      measured - MANAGED_RIGHT_PANEL_MIN_CHAT_WIDTH,
    );
  }, [containerRef]);

  const [maxWidth, setMaxWidth] = useState<number>(computeMaxWidth);
  const [rawWidth, setRawWidth] = useState<number>(
    readPersistedManagedRightPanelWidth,
  );
  const [fullscreen, setFullscreen] = useState(false);

  const width = clampManagedRightPanelWidth(rawWidth, maxWidth);
  const widthRef = useRef(width);
  widthRef.current = width;
  const maxWidthRef = useRef(maxWidth);
  maxWidthRef.current = maxWidth;

  useEffect(() => {
    const sync = () => setMaxWidth(computeMaxWidth());
    sync();
    window.addEventListener('resize', sync);
    const node = containerRef.current;
    if (node && typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(sync);
      observer.observe(node);
      return () => {
        observer.disconnect();
        window.removeEventListener('resize', sync);
      };
    }
    return () => window.removeEventListener('resize', sync);
  }, [computeMaxWidth, containerRef]);

  // Never keep a fixed fullscreen overlay visible after switching away from
  // Managed mode or closing the right panel.
  useEffect(() => {
    if (!interactive || !active) {
      setFullscreen(false);
    }
  }, [interactive, active]);

  useEffect(() => {
    if (!fullscreen || !interactive || !active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229
      ) {
        return;
      }
      const target = event.target;
      if (target instanceof Element && target.closest('[data-sidebar-shell]')) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setFullscreen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [fullscreen, interactive, active]);

  const dragCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => dragCleanupRef.current?.(), []);

  const commitWidth = useCallback((candidate: number) => {
    const clamped = clampManagedRightPanelWidth(candidate, maxWidthRef.current);
    setRawWidth(clamped);
    writePersistedManagedRightPanelWidth(clamped);
  }, []);

  const startResize = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      dragCleanupRef.current?.();
      const startX = event.clientX;
      const startWidth = widthRef.current;
      let latest = startWidth;
      const onMove = (moveEvent: PointerEvent) => {
        const delta = moveEvent.clientX - startX;
        const candidate = isRtl ? startWidth + delta : startWidth - delta;
        latest = clampManagedRightPanelWidth(candidate, maxWidthRef.current);
        setRawWidth(latest);
      };
      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        if (dragCleanupRef.current === cleanup) {
          dragCleanupRef.current = null;
        }
      };
      const onUp = () => {
        cleanup();
        writePersistedManagedRightPanelWidth(latest);
      };
      dragCleanupRef.current = cleanup;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [isRtl],
  );

  const handleResizeKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        commitWidth(
          widthRef.current +
            (isRtl ? -KEYBOARD_RESIZE_STEP : KEYBOARD_RESIZE_STEP),
        );
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        commitWidth(
          widthRef.current +
            (isRtl ? KEYBOARD_RESIZE_STEP : -KEYBOARD_RESIZE_STEP),
        );
      } else if (event.key === 'Home') {
        event.preventDefault();
        commitWidth(MANAGED_RIGHT_PANEL_MIN_WIDTH);
      } else if (event.key === 'End') {
        event.preventDefault();
        commitWidth(maxWidthRef.current);
      }
    },
    [commitWidth, isRtl],
  );

  const toggleFullscreen = useCallback(() => {
    setFullscreen((value) => !value);
  }, []);

  return useMemo(
    () => ({
      width,
      maxWidth,
      minWidth: MANAGED_RIGHT_PANEL_MIN_WIDTH,
      fullscreen,
      setFullscreen,
      toggleFullscreen,
      startResize,
      handleResizeKeyDown,
    }),
    [
      width,
      maxWidth,
      fullscreen,
      toggleFullscreen,
      startResize,
      handleResizeKeyDown,
    ],
  );
}
