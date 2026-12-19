/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PrPanelSection } from './pr-link';

export type PrTabState = 'open' | 'draft' | 'merged' | 'closed';

export interface PrPanelTabData {
  id: string;
  kind: 'pr';
  title: string;
  workspaceCwd: string;
  workspaceId?: string;
  prNumber: number;
  prUrl: string;
  repo?: string;
  prState?: PrTabState;
  initialSection?: PrPanelSection;
  initialFragment?: string;
  navigationSeq?: number;
  gitCwd?: string;
  gitSessionId?: string;
}

const VALID_PR_STATES = new Set<string>(['open', 'draft', 'merged', 'closed']);
const VALID_PR_SECTIONS = new Set<string>(['summary', 'changes']);

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isSafeHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || hasControlChars(trimmed) || /\s/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      !parsed.username &&
      !parsed.password &&
      parsed.host.length > 0
    );
  } catch {
    return false;
  }
}

function readOptionalString(
  raw: Record<string, unknown>,
  key: string,
): { valid: true; value: string | undefined } | { valid: false } {
  const value = raw[key];
  if (value === undefined) return { valid: true, value: undefined };
  if (typeof value !== 'string') return { valid: false };
  return { valid: true, value: value.length > 0 ? value : undefined };
}

export function makePrTabId(prNumber: number, repo?: string): string {
  return `pr:${(repo ?? '').trim().toLowerCase()}#${prNumber}`;
}

export function parsePersistedPrTab(
  raw: Record<string, unknown>,
  common: { id: string; title: string },
): PrPanelTabData | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  if (typeof common.id !== 'string' || !common.id) return undefined;
  if (typeof common.title !== 'string') return undefined;
  if (raw['kind'] !== undefined && raw['kind'] !== 'pr') return undefined;

  const workspaceCwd = raw['workspaceCwd'];
  if (typeof workspaceCwd !== 'string' || !workspaceCwd.trim()) {
    return undefined;
  }

  const prNumber = raw['prNumber'];
  if (
    typeof prNumber !== 'number' ||
    !Number.isSafeInteger(prNumber) ||
    prNumber < 1
  ) {
    return undefined;
  }

  const prUrl = raw['prUrl'];
  if (!isSafeHttpUrl(prUrl)) {
    return undefined;
  }

  const workspaceId = readOptionalString(raw, 'workspaceId');
  const repo = readOptionalString(raw, 'repo');
  const gitCwd = readOptionalString(raw, 'gitCwd');
  const gitSessionId = readOptionalString(raw, 'gitSessionId');
  if (
    !workspaceId.valid ||
    !repo.valid ||
    !gitCwd.valid ||
    !gitSessionId.valid
  ) {
    return undefined;
  }

  const rawState = raw['prState'];
  if (
    rawState !== undefined &&
    (typeof rawState !== 'string' || !VALID_PR_STATES.has(rawState))
  ) {
    return undefined;
  }

  const rawSection = raw['initialSection'];
  if (
    rawSection !== undefined &&
    (typeof rawSection !== 'string' || !VALID_PR_SECTIONS.has(rawSection))
  ) {
    return undefined;
  }

  return {
    id: common.id,
    kind: 'pr',
    title: common.title,
    workspaceCwd,
    prNumber,
    prUrl: prUrl.trim(),
    ...(workspaceId.value !== undefined
      ? { workspaceId: workspaceId.value }
      : {}),
    ...(repo.value !== undefined ? { repo: repo.value } : {}),
    ...(rawState !== undefined ? { prState: rawState as PrTabState } : {}),
    ...(rawSection !== undefined
      ? { initialSection: rawSection as PrPanelSection }
      : {}),
    ...(gitCwd.value !== undefined ? { gitCwd: gitCwd.value } : {}),
    ...(gitSessionId.value !== undefined
      ? { gitSessionId: gitSessionId.value }
      : {}),
  };
}

export function serializePersistedPrTab(tab: PrPanelTabData): PrPanelTabData {
  return {
    id: tab.id,
    kind: 'pr',
    title: tab.title,
    workspaceCwd: tab.workspaceCwd,
    prNumber: tab.prNumber,
    prUrl: tab.prUrl,
    ...(tab.workspaceId ? { workspaceId: tab.workspaceId } : {}),
    ...(tab.repo ? { repo: tab.repo } : {}),
    ...(tab.prState ? { prState: tab.prState } : {}),
    ...(tab.initialSection ? { initialSection: tab.initialSection } : {}),
    ...(tab.gitCwd ? { gitCwd: tab.gitCwd } : {}),
    ...(tab.gitSessionId ? { gitSessionId: tab.gitSessionId } : {}),
  };
}

export function upsertPrTab<T extends { id: string }>(
  tabs: readonly T[],
  nextTab: T,
): T[] {
  const index = tabs.findIndex((tab) => tab.id === nextTab.id);
  if (index === -1) return [...tabs, nextTab];
  const next = tabs.slice();
  next[index] = nextTab;
  return next;
}
