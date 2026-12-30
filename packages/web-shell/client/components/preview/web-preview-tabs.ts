/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { randomUUID } from '../../utils/random-uuid.js';
import type { ArtifactPanelTab } from '../artifacts/ArtifactPanel';

type PreviewTab = Extract<ArtifactPanelTab, { kind: 'web_preview' }>;

export function blankPreviewTab(
  tabs: readonly ArtifactPanelTab[],
  activeId: string | null,
  title: string,
): PreviewTab {
  const blanks = tabs.filter(
    (tab): tab is PreviewTab => tab.kind === 'web_preview' && !tab.url,
  );
  return (
    blanks.find((tab) => tab.id === activeId) ??
    blanks[0] ?? {
      id: `web-preview:${randomUUID()}`,
      kind: 'web_preview',
      title,
      url: '',
      viewport: 'desktop',
    }
  );
}

export function livePreviewTab(
  tabs: readonly ArtifactPanelTab[],
  url: URL,
  title: string,
  sessionId: string | null | undefined,
  workspaceId?: string,
  cwd?: string,
): PreviewTab {
  const liveSource = sessionId
    ? JSON.stringify([workspaceId, cwd, sessionId])
    : undefined;
  const existing =
    liveSource &&
    tabs.find(
      (tab): tab is PreviewTab =>
        tab.kind === 'web_preview' &&
        tab.liveSource === liveSource &&
        tab.url === url.href,
    );
  if (existing)
    return existing.title === title ? existing : { ...existing, title };
  return {
    id: `web-preview:${randomUUID()}`,
    kind: 'web_preview',
    title,
    liveSource,
    url: url.href,
    viewport: 'desktop',
  };
}
