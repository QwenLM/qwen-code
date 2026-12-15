/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef } from 'react';
import { useSharedNow } from '../../hooks/useSharedNow';
import { formatRuntime } from '../../utils/formatRuntime';

export const SHELL_SILENCE_WARNING_THRESHOLD_MS = 60_000;
export const SHELL_LARGE_TAIL_BYTES = 64 * 1024;
export const MONITOR_QUOTA_WARNING_RATIO = 0.8;

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

export function formatClockTime(timestamp: number, language: string): string {
  if (!Number.isFinite(timestamp)) return '—';
  const date = new Date(timestamp);
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString(language)
    : date.toLocaleString(language);
}

export function formatCpuDuration(cpuTimeMs: number): string {
  if (!Number.isFinite(cpuTimeMs) || cpuTimeMs < 0) return '—';
  if (cpuTimeMs < 1000) return `${Math.floor(cpuTimeMs)} ms`;
  if (cpuTimeMs < 60_000) {
    const tenths = Math.min(599, Math.floor(cpuTimeMs / 100));
    return `${(tenths / 10).toFixed(1)}s`;
  }
  return formatRuntime(cpuTimeMs);
}

export function formatDeltaMs(deltaMs: number): string {
  if (!Number.isFinite(deltaMs) || deltaMs <= 0) return '0 ms';
  if (deltaMs < 1000) return `${Math.min(999, Math.floor(deltaMs))} ms`;
  return `${(deltaMs / 1000).toFixed(1)}s`;
}

export function processStateTone(
  state: string | undefined,
): 'active' | 'idle' | 'warning' | 'danger' {
  switch (state) {
    case 'R':
      return 'active';
    case 'D':
    case 'T':
      return 'warning';
    case 'Z':
      return 'danger';
    default:
      return 'idle';
  }
}

export function processStateI18nKey(state: string | undefined): string | null {
  switch (state) {
    case 'R':
    case 'S':
    case 'D':
    case 'T':
    case 'Z':
      return `tasks.obs.state.${state}`;
    default:
      return null;
  }
}

export function sanitizeLogFilename(
  taskId: string,
  options?: { partial?: boolean },
): string {
  const cleaned = taskId
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const stem = cleaned || 'shell-task';
  return `${stem.slice(0, 80)}${options?.partial ? '.partial' : ''}.log`;
}

export function buildStableEventKeys(
  events: readonly { at: number; line: string }[],
): string[] {
  const seen = new Map<string, number>();
  return events.map((ev) => {
    const base = `${ev.at}:${ev.line.length}:${ev.line}`;
    const occurrence = seen.get(base) ?? 0;
    seen.set(base, occurrence + 1);
    return occurrence === 0 ? base : `${base}#${occurrence}`;
  });
}

export interface TextHighlightPart {
  text: string;
  match: boolean;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function splitHighlightParts(
  line: string,
  query: string,
): TextHighlightPart[] {
  const trimmed = query.trim();
  if (!trimmed) return [{ text: line, match: false }];
  const matcher = new RegExp(escapeRegExp(trimmed), 'gi');
  const parts: TextHighlightPart[] = [];
  let cursor = 0;
  let found = matcher.exec(line);
  while (found !== null) {
    if (found.index > cursor) {
      parts.push({ text: line.slice(cursor, found.index), match: false });
    }
    const matchedText = found[0];
    if (matchedText.length === 0) break;
    parts.push({ text: matchedText, match: true });
    cursor = found.index + matchedText.length;
    found = matcher.exec(line);
  }
  if (cursor < line.length) {
    parts.push({ text: line.slice(cursor), match: false });
  }
  return parts.length > 0 ? parts : [{ text: line, match: false }];
}

/**
 * Smooth 1-second duration anchored to each daemon snapshot's authoritative
 * `runtimeMs`. Avoids 3s poll jumps while remaining immune to client/server
 * clock skew and synthetic timestamps in tests.
 */
export function useLiveRuntimeMs(
  taskId: string,
  running: boolean,
  runtimeMs: number,
): { liveRuntimeMs: number; now: number } {
  const now = useSharedNow(running);
  const anchorRef = useRef({
    taskId,
    baseRuntimeMs: runtimeMs,
    syncedAt: Date.now(),
  });

  if (
    anchorRef.current.taskId !== taskId ||
    anchorRef.current.baseRuntimeMs !== runtimeMs
  ) {
    anchorRef.current = {
      taskId,
      baseRuntimeMs: runtimeMs,
      syncedAt: now,
    };
  }

  useEffect(() => {
    anchorRef.current = {
      taskId,
      baseRuntimeMs: runtimeMs,
      syncedAt: Date.now(),
    };
  }, [taskId, runtimeMs]);

  const liveRuntimeMs = running
    ? anchorRef.current.baseRuntimeMs +
      Math.max(0, now - anchorRef.current.syncedAt)
    : runtimeMs;

  return { liveRuntimeMs, now };
}
